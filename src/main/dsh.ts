import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent
} from 'node:fs'
import { homedir } from 'node:os'
import net from 'node:net'
import { join } from 'node:path'
import { app } from 'electron'
import type { DshState, DshStatus } from '../shared/dsh'

/**
 * Sidecar manager for the `dsh web` child process (docs/dsh-electron-desktop.md §3).
 *
 * Owns the full lifecycle of the local dsh server: reserve a free loopback
 * port, spawn `dsh web --no-open --port <p>` with the user's workspace as
 * cwd, poll until the HTTP server answers, report state transitions, and tear
 * the child down with a single SIGTERM (dsh escalates to a force kill on a
 * second signal, so the SIGKILL fallback here is the only other step) before
 * falling back to SIGKILL.
 */

/**
 * First launch may auto-initialize the profile, and a cold `npx` run must
 * download dsh first; the probe covers both, so stay generous (the happy path
 * answers in well under a second once the server is up).
 */
const READY_TIMEOUT_MS = 300_000
const READY_POLL_INTERVAL_MS = 150
const PROBE_TIMEOUT_MS = 2_000
/** dsh drains its plugin tree within 5s; keep one second of slack before SIGKILL. */
const TEARDOWN_TIMEOUT_MS = 6_000
const KILL_TIMEOUT_MS = 2_000
const LOG_TAIL_LIMIT = 400

interface SpawnSpec {
  command: string
  args: string[]
  /** Windows resolves .cmd shims (npx.cmd) through a shell only. */
  shell: boolean
  env?: NodeJS.ProcessEnv
}

/**
 * The bundled CLI entry under the app's resources, or null when absent
 * (packaged app built without the dsh runtime, or a dev run).
 */
/** Extracted-runtime lookup root under userData: <userData>/dsh-runtime/<version>/ */
function runtimeRoot(): string {
  return join(app.getPath('userData'), 'dsh-runtime')
}

function extractedDshBin(): string | null {
  const marker = join(runtimeRoot(), 'DSH_VERSION')
  if (!existsSync(marker)) return null
  const version = readFileSync(marker, 'utf8').trim()
  if (version === '') return null
  const bin = join(runtimeRoot(), version, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  return existsSync(bin) ? bin : null
}

/**
 * The runtime ships as one tarball under resources (electron-builder's
 * copier hard-excludes node_modules from extraResources, so a plain
 * directory cannot be bundled). First launch extracts it into userData.
 * Returns the archive path, or null in dev without one.
 */
function bundledDshArchive(): string | null {
  const resources = process.resourcesPath
  let match: Dirent | null = null
  for (const entry of readdirSync(resources, { withFileTypes: true })) {
    if (entry.isFile() && /^dsh-runtime-[0-9][^/]*\.tgz$/.test(entry.name)) {
      if (match !== null) {
        console.error(`[dsh] multiple dsh-runtime tarballs in ${resources} — using ${match.name}`)
        break
      }
      match = entry
    }
  }
  return match === null ? null : join(resources, match.name)
}

/** Extract the bundled tarball into userData; returns the CLI entry. */
function extractBundledRuntime(): string | null {
  const archive = bundledDshArchive()
  if (archive === null) return null
  const version = archive.match(/dsh-runtime-([0-9][^/]*)\.tgz$/)?.[1]
  if (version === undefined) return null
  const dest = join(runtimeRoot(), version)
  if (!existsSync(join(dest, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))) {
    console.log(`[dsh] extracting runtime ${version} from ${archive}`)
    const staging = `${dest}.tmp`
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(staging, { recursive: true })
    execFileSync('tar', ['-xzf', archive, '-C', staging], { stdio: 'inherit' })
    rmSync(dest, { recursive: true, force: true })
    renameSync(staging, dest)
    // Marker consumed by extractedDshBin's next lookup.
    writeFileSync(join(runtimeRoot(), 'DSH_VERSION'), `${version}\n`)
  }
  const bin = join(dest, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  return existsSync(bin) ? bin : null
}

/**
 * Resolve the dsh launcher. `DSH_COMMAND` overrides the base command
 * (whitespace-split, no quoting), e.g. a source checkout:
 * `DSH_COMMAND="node --import tsx/esm /path/to/deepseek-harness/apps/cli/src/bin.ts"`.
 * Packaged apps run the bundled CLI under this app's own binary with
 * ELECTRON_RUN_AS_NODE (docs §4.2); dev falls back to `npx -y @deepseek-ai/dsh`.
 */
function resolveSpawnSpec(): SpawnSpec {
  const raw = process.env.DSH_COMMAND?.trim()
  if (raw) {
    const [command, ...args] = raw.split(/\s+/)
    return { command, args, shell: process.platform === 'win32' }
  }
  const bundled = extractedDshBin() ?? extractBundledRuntime()
  if (app.isPackaged || bundled !== null) {
    if (bundled === null) {
      console.error(
        '[dsh] bundled dsh runtime tarball missing under resources — build with prepare:dsh'
      )
    }
    // --expose-internals: the web profile's HMR receiver needs Node
    // internals; under Electron-as-Node the node-addon-require-builtin
    // fallback does not resolve them (verified), the flag always does.
    return {
      command: process.execPath,
      args: ['--expose-internals', bundled ?? 'MISSING-dsh-runtime'],
      shell: false,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    }
  }
  return process.platform === 'win32'
    ? { command: 'npx.cmd', args: ['-y', '@deepseek-ai/dsh'], shell: true }
    : { command: 'npx', args: ['-y', '@deepseek-ai/dsh'], shell: false }
}

/** Persisted workspace choice (the in-app folder picker), under userData. */
function workspacePrefPath(): string {
  return join(app.getPath('userData'), 'workspace.json')
}

function readPersistedWorkspace(): string | null {
  try {
    const value = JSON.parse(readFileSync(workspacePrefPath(), 'utf8')).workspace
    // A directory that vanished since the pick is worthless — fall back.
    return typeof value === 'string' && value !== '' && statSync(value).isDirectory() ? value : null
  } catch {
    return null
  }
}

function persistWorkspace(dir: string): void {
  try {
    writeFileSync(workspacePrefPath(), `${JSON.stringify({ workspace: dir }, null, 2)}\n`)
  } catch (error) {
    console.error(`[dsh] could not persist workspace choice: ${String(error)}`)
  }
}

/** Sidecar cwd = dsh workspace root: DSH_WORKSPACE beats the pick, homedir is the floor. */
function resolveWorkspace(): string {
  const fromEnv = process.env.DSH_WORKSPACE?.trim()
  if (fromEnv) return fromEnv
  return readPersistedWorkspace() ?? homedir()
}

/**
 * Mirror dsh's own credential chain (docs §3.6): inherited env, then
 * $DSH_HOME/.credentials.yaml, then .env files (workspace before home).
 * Used only to steer first-launch guidance — the app never proxies keys.
 */
function hasCredentials(workspace: string): boolean {
  if (process.env.DEEPSEEK_API_KEY && process.env.DEEPSEEK_API_KEY !== '') return true
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  if (existsSync(join(home, '.credentials.yaml'))) {
    try {
      if (readFileSync(join(home, '.credentials.yaml'), 'utf8').trim() !== '') return true
    } catch {
      // unreadable — let the later candidates decide
    }
  }
  for (const envPath of [join(workspace, '.env'), join(home, '.env')]) {
    try {
      if (/^DEEPSEEK_API_KEY=.+/m.test(readFileSync(envPath, 'utf8'))) return true
    } catch {
      // missing file — next candidate
    }
  }
  return false
}

/** Ask the OS for a free loopback port (listen on 0, read it back, release). */
function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error(`unexpected listen address: ${String(address)}`)))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.()
  })
}

/** Resolve true when the promise settles before the timeout, false otherwise. */
function withTimeout(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    promise.then(
      () => {
        clearTimeout(timer)
        resolve(true)
      },
      () => {
        clearTimeout(timer)
        resolve(true)
      }
    )
  })
}

export class DshManager {
  private child: ChildProcess | null = null
  private state: DshState = 'stopped'
  private port: number | null = null
  private exitCode: number | null = null
  private signal: string | null = null
  private readonly logTail: string[] = []
  private tearingDown = false
  private startPromise: Promise<void> | null = null
  private readonly listeners = new Set<(status: DshStatus) => void>()
  /** Resolves when the current child has exited; never rejects. */
  private exited: Promise<void> = Promise.resolve()
  /** Serializes restarts so two callers cannot interleave teardown/start. */
  private restartChain: Promise<void> = Promise.resolve()
  /** Workspace root used as the sidecar cwd (docs §3.5). */
  private workspace: string = resolveWorkspace()
  /** Latest credential-chain detection result (docs §3.6). */
  private credentials: boolean = false
  /** Crash dump path under userData/logs, null until one is written. */
  private crashLogFile: string | null = null
  /**
   * Bumped whenever the current boot is abandoned (restart). An in-flight
   * doStart from an older generation must stop silently instead of emitting
   * terminal states over the newer boot's.
   */
  private generation = 0

  /** Subscribe to state transitions; returns an unsubscribe function. */
  onState(listener: (status: DshStatus) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  get status(): DshStatus {
    return {
      state: this.state,
      workspace: this.workspace,
      port: this.port,
      url: this.port === null ? null : `http://127.0.0.1:${this.port}`,
      exitCode: this.exitCode,
      signal: this.signal,
      logTail: [...this.logTail],
      logFile: this.crashLogFile,
      credentials: this.credentials
    }
  }

  /** Re-run the credential chain against the current workspace/home. */
  recheckCredentials(): boolean {
    this.credentials = hasCredentials(this.workspace)
    return this.credentials
  }

  /** Boot the sidecar; resolves once the outcome is known (ready or crashed). */
  start(): Promise<void> {
    this.startPromise ??= this.doStart()
    return this.startPromise
  }

  /** Stop whatever runs, then boot again. Serialized: concurrent callers queue. */
  restart(): Promise<void> {
    const previous = this.restartChain
    const next = previous.then(
      () => this.doRestart(),
      () => this.doRestart()
    )
    this.restartChain = next
    return next
  }

  private async doRestart(): Promise<void> {
    // Invalidate any in-flight boot before awaiting teardown so its doStart
    // stops at the next generation check instead of racing this one.
    this.generation++
    await this.teardown(null)
    this.startPromise = null
    await this.start()
  }

  /**
   * Switch the dsh workspace root (the sidecar cwd), persist the choice, and
   * reboot the sidecar into it. An explicit in-app pick outranks the
   * DSH_WORKSPACE env default for the rest of the session.
   */
  async setWorkspace(dir: string): Promise<void> {
    this.workspace = dir
    delete process.env.DSH_WORKSPACE
    persistWorkspace(dir)
    this.logLine(`workspace set to ${dir}; restarting sidecar`)
    await this.restart()
  }

  /**
   * Graceful shutdown: one SIGTERM, wait out dsh's drain window, then SIGKILL.
   * `finalState` is emitted when the child is gone (null stays silent).
   */
  async teardown(finalState: DshState | null = 'stopped'): Promise<void> {
    this.tearingDown = true
    const child = this.child
    if (!child || child.exitCode !== null) {
      if (finalState) this.setState(finalState)
      return
    }
    this.logLine(`sending SIGTERM to dsh (pid ${String(child.pid)})`)
    this.killTree(child, 'SIGTERM')
    if (!(await withTimeout(this.exited, TEARDOWN_TIMEOUT_MS))) {
      this.logLine(`dsh did not exit within ${TEARDOWN_TIMEOUT_MS / 1000}s, sending SIGKILL`)
      this.killTree(child, 'SIGKILL')
      await withTimeout(this.exited, KILL_TIMEOUT_MS)
    }
    this.child = null
    if (finalState) this.setState(finalState)
  }

  /**
   * Signal the child and everything it spawned. POSIX children run in their
   * own process group (spawn detached), so a group signal reaches the CLI
   * behind launcher shims that wait instead of exec. Windows has no process
   * groups here: only SIGKILL maps to a tree kill (taskkill /T); graceful
   * termination falls back to the direct child.
   */
  private killTree(child: ChildProcess, signal: NodeJS.Signals): void {
    if (child.pid === undefined) return
    if (process.platform !== 'win32') {
      try {
        process.kill(-child.pid, signal)
        return
      } catch (error) {
        // Group already gone (ESRCH) — fall through to the direct child.
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
          this.logLine(`group kill failed: ${String(error)}`)
        }
      }
    }
    try {
      child.kill(signal)
    } catch {
      // already dead — nothing to do
    }
  }

  /** Best-effort synchronous kill for process-exit paths with no async room. */
  killSync(): void {
    const child = this.child
    if (!child || child.pid === undefined) return
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // already dead — nothing to do
      }
    }
  }

  private async doStart(): Promise<void> {
    const gen = ++this.generation
    this.exitCode = null
    this.signal = null
    this.tearingDown = false
    this.setState('starting')

    let port: number
    try {
      port = await allocateLoopbackPort()
    } catch (error) {
      if (gen !== this.generation) return
      this.logLine(`could not reserve a loopback port: ${String(error)}`)
      this.setState('crashed')
      return
    }
    if (gen !== this.generation) return
    this.port = port

    const { command, args: baseArgs, shell, env: specEnv } = resolveSpawnSpec()
    const args = [...baseArgs, 'web', '--no-open', '--port', String(port)]
    const cwd = this.workspace
    this.credentials = hasCredentials(cwd)
    this.logLine(`spawn: ${command} ${args.join(' ')} (cwd: ${cwd})`)

    let child: ChildProcess
    try {
      // stdin stays an open, unwritten pipe: closing it (or /dev/null) would
      // hand the child an immediate EOF.
      child = spawn(command, args, {
        cwd,
        env: specEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell,
        // POSIX: new process group so teardown can signal the whole tree —
        // npm/npx launchers spawn the real CLI as a grandchild and do not
        // exec, so killing only the spawned shim would orphan it.
        detached: process.platform !== 'win32'
      })
    } catch (error) {
      this.logLine(`spawn failed: ${String(error)}`)
      this.setState('crashed')
      return
    }
    this.child = child

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    let stdoutRest = ''
    child.stdout?.on('data', (chunk: string) => {
      const lines = (stdoutRest + chunk).split('\n')
      stdoutRest = lines.pop() ?? ''
      for (const line of lines) this.logLine(line)
      // dsh prints its canonical host URL once the config tree settles; when
      // present, cross-check it against the port we asked for.
      const reported = /https?:\/\/127\.0\.0\.1:(\d+)/.exec(chunk)
      if (reported && Number(reported[1]) !== port) {
        this.logLine(`warning: dsh reported ${reported[0]}, expected port ${port}`)
      }
    })
    let stderrRest = ''
    child.stderr?.on('data', (chunk: string) => {
      const lines = (stderrRest + chunk).split('\n')
      stderrRest = lines.pop() ?? ''
      for (const line of lines) this.logLine(line)
    })

    const exited = new Promise<void>((resolveExit) => {
      child.once('exit', (code, signal) => {
        this.exitCode = code
        this.signal = signal ?? null
        resolveExit()
      })
    })
    this.exited = exited
    // Spawn failures (ENOENT etc.) surface as 'error' and may never emit 'exit'.
    const died = new Promise<void>((resolveDied) => {
      child.once('error', (error) => {
        this.logLine(`child process error: ${String(error)}`)
        resolveDied()
      })
      void exited.then(resolveDied)
    })

    // A crash while serving (after doStart already reported ready) is the only
    // transition not owned by the startup race below. Exits of superseded
    // children (workspace switch) belong to the newer boot, not to us.
    void died.then(() => {
      if (this.child !== child) return
      if (!this.tearingDown && this.state === 'ready') {
        this.logLine(
          `dsh exited unexpectedly (code=${String(this.exitCode)}, signal=${String(this.signal)})`
        )
        this.setState('crashed')
      }
    })

    const outcome = await Promise.race([
      this.probeUntilReady(port).then((ready) => (ready ? ('ready' as const) : ('died' as const))),
      died.then(() => 'died' as const),
      sleep(READY_TIMEOUT_MS).then(() => 'timeout' as const)
    ])

    if (gen !== this.generation) return
    if (outcome === 'ready') {
      this.setState('ready')
      return
    }
    await this.teardown(null)
    this.logLine(
      outcome === 'timeout'
        ? `dsh was not ready after ${READY_TIMEOUT_MS / 1000}s`
        : `dsh exited during startup (code=${String(this.exitCode)}, signal=${String(this.signal)})`
    )
    this.setState('crashed')
  }

  /** Poll the sidecar root until it answers or the child/timeout says stop. */
  private async probeUntilReady(port: number): Promise<boolean> {
    const url = `http://127.0.0.1:${port}/`
    const deadline = Date.now() + READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      const child = this.child
      if (!child || child.exitCode !== null || child.killed) return false
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
        if (response.status < 500) return true
      } catch {
        // not accepting connections yet — keep polling
      }
      await sleep(READY_POLL_INTERVAL_MS)
    }
    return false
  }

  private logLine(line: string): void {
    if (line === '') return
    this.logTail.push(line)
    if (this.logTail.length > LOG_TAIL_LIMIT) {
      this.logTail.splice(0, this.logTail.length - LOG_TAIL_LIMIT)
    }
    console.log(`[dsh] ${line}`)
  }

  private setState(state: DshState): void {
    this.state = state
    console.log(`[dsh] state -> ${state}`)
    if (state === 'crashed') this.dumpCrashLog()
    for (const listener of this.listeners) listener(this.status)
  }

  /**
   * Persist the in-memory log tail when the sidecar dies, so a crash is
   * diagnosable after the app restarts (docs §5 M3). Keeps the newest 20
   * dumps; failures to write never mask the state transition.
   */
  private dumpCrashLog(): void {
    try {
      const dir = join(app.getPath('userData'), 'logs')
      mkdirSync(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      const file = join(dir, `dsh-${stamp}.log`)
      writeFileSync(file, `${this.logTail.join('\n')}\n`)
      this.crashLogFile = file
      const dumps = readdirSync(dir)
        .filter((name) => /^dsh-.*\.log$/.test(name))
        .sort()
      while (dumps.length > 20) {
        const stale = dumps.shift()
        if (stale === undefined) break
        rmSync(join(dir, stale), { force: true })
      }
      console.log(`[dsh] crash log written to ${file}`)
    } catch (error) {
      console.error(`[dsh] could not write crash log: ${String(error)}`)
    }
  }
}
