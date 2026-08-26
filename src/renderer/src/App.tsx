import { useCallback, useEffect, useState } from 'react'
import type { DshStatus } from '../../shared/dsh'

/**
 * Startup and error surface for the dsh sidecar (docs/dsh-electron-desktop.md §3).
 * The main process swaps this page out for the dsh Web UI via loadURL once the
 * sidecar reports ready, and swaps it back in when the sidecar dies.
 */

function describeExit(status: DshStatus): string {
  if (status.exitCode !== null) return `退出码 ${status.exitCode}`
  if (status.signal !== null) return `被信号 ${status.signal} 终止`
  return '无退出记录'
}

function basename(dir: string): string {
  const trimmed = dir.replace(/[/\\]+$/, '')
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

/** Small persistent footer: current workspace + switch entry. */
function WorkspaceBar({ status }: { status: DshStatus }): React.JSX.Element {
  const handleSwitch = (): void => {
    void window.api.dsh.selectWorkspace()
  }
  return (
    <footer className="dsh__workspace">
      <span className="dsh__workspace-label" title={status.workspace}>
        工作区：{basename(status.workspace) || status.workspace}
      </span>
      <button type="button" className="dsh__link" onClick={handleSwitch}>
        切换…
      </button>
    </footer>
  )
}

/** First-launch guidance when the dsh credential chain resolves nothing (docs §3.6). */
function CredentialsHint(): React.JSX.Element | null {
  const [present, setPresent] = useState<boolean | null>(null)

  useEffect(() => {
    void window.api.dsh.getStatus().then((s) => setPresent(s?.credentials ?? null))
    return window.api.dsh.onState((s) => setPresent(s.credentials))
  }, [])

  if (present !== false) return null
  return (
    <div className="dsh__creds">
      <p>未检测到 DeepSeek API 凭据，dsh 可能无法调用模型。</p>
      <p>
        在终端运行一次 <code>dsh</code> 完成登录，或设置 <code>DEEPSEEK_API_KEY</code>{' '}
        环境变量后再启动本应用。
      </p>
      <button
        type="button"
        className="dsh__link"
        onClick={() => void window.api.dsh.recheckCredentials().then(setPresent)}
      >
        重新检测
      </button>
    </div>
  )
}

function App(): React.JSX.Element {
  const [status, setStatus] = useState<DshStatus | null>(null)
  const [restarting, setRestarting] = useState(false)
  const [startedAt, setStartedAt] = useState(0)
  const [elapsed, setElapsed] = useState(0)

  /** Arrival of a status is the right moment to arm the wait clock. */
  const applyStatus = useCallback((next: DshStatus | null): void => {
    setStatus(next)
    if (next?.state === 'starting') setStartedAt(Date.now())
    if (next && next.state !== 'starting') setRestarting(false)
  }, [])

  useEffect(() => {
    void window.api.dsh.getStatus().then(applyStatus)
    return window.api.dsh.onState(applyStatus)
  }, [applyStatus])

  const starting = status === null || status.state === 'starting' || restarting
  useEffect(() => {
    if (!starting) return
    const timer = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAt) / 1000))
    }, 1000)
    return () => clearInterval(timer)
  }, [starting, startedAt])

  const handleRestart = (): void => {
    setRestarting(true)
    setStartedAt(Date.now())
    void window.api.dsh.restart()
  }

  const copyLogs = (): void => {
    if (status) void navigator.clipboard.writeText(status.logTail.join('\n'))
  }

  if (starting) {
    return (
      <main className="dsh dsh--starting">
        <div className="dsh__spinner" aria-hidden="true" />
        <h1>正在启动 DeepSeek Harness</h1>
        <p className="dsh__hint">
          首次启动需要初始化本地 profile（首次通过 npx 运行还会下载 dsh），可能需要一些时间。
        </p>
        {elapsed > 0 && <p className="dsh__elapsed">已等待 {elapsed} 秒…</p>}
        {status && <CredentialsHint />}
        {status && <WorkspaceBar status={status} />}
      </main>
    )
  }

  if (status.state === 'ready') {
    return (
      <main className="dsh dsh--starting">
        <h1>正在打开 DeepSeek Harness…</h1>
        <WorkspaceBar status={status} />
      </main>
    )
  }

  const crashed = status.state === 'crashed'
  return (
    <main className={`dsh ${crashed ? 'dsh--crashed' : 'dsh--stopped'}`}>
      <h1>{crashed ? 'dsh 服务异常退出' : 'dsh 服务已停止'}</h1>
      <p className="dsh__reason">{describeExit(status)}</p>
      <div className="dsh__actions">
        <button type="button" onClick={handleRestart}>
          {crashed ? '重新启动' : '启动'}
        </button>
        <button type="button" className="dsh__secondary" onClick={copyLogs}>
          复制日志
        </button>
      </div>
      {status.logTail.length > 0 && <pre className="dsh__log">{status.logTail.join('\n')}</pre>}
      {status.logFile && (
        <p className="dsh__logfile">
          日志已保存到 <code>{status.logFile}</code>
          <button
            type="button"
            className="dsh__link"
            onClick={() => void window.api.dsh.revealLog()}
          >
            打开位置
          </button>
        </p>
      )}
      <WorkspaceBar status={status} />
    </main>
  )
}

export default App
