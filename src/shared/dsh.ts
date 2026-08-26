/**
 * Shared sidecar status vocabulary across main, preload, and renderer
 * (docs/dsh-electron-desktop.md §3). Pure types — safe to import from every
 * build target.
 */

/** Sidecar lifecycle as seen by the renderer. */
export type DshState = 'starting' | 'ready' | 'crashed' | 'stopped'

export interface DshStatus {
  state: DshState
  /** Workspace root the sidecar runs in (its cwd). */
  workspace: string
  port: number | null
  url: string | null
  exitCode: number | null
  /** Signal name when the child was killed by a signal, else null. */
  signal: string | null
  logTail: readonly string[]
  /** Crash dump written under userData/logs, or null while none exists. */
  logFile: string | null
  /**
   * Whether the dsh credential chain resolves anything (docs §3.6): env
   * DEEPSEEK_API_KEY, $DSH_HOME/.credentials.yaml, or a .env holding the key.
   */
  credentials: boolean
}

export interface DshApi {
  getStatus(): Promise<DshStatus | null>
  restart(): Promise<DshStatus | null>
  /** Open the workspace folder picker; a pick reboots the sidecar in it. */
  selectWorkspace(): Promise<string | null>
  /** Re-run the credential chain detection (docs §3.6). */
  recheckCredentials(): Promise<boolean>
  /** Reveal the last crash log in the OS file manager, if one exists. */
  revealLog(): Promise<boolean>
  /** Subscribe to state transitions; returns an unsubscribe function. */
  onState(listener: (status: DshStatus) => void): () => void
}
