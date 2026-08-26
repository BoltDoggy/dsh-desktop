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
}

export interface DshApi {
  getStatus(): Promise<DshStatus | null>
  restart(): Promise<DshStatus | null>
  /** Open the workspace folder picker; a pick reboots the sidecar in it. */
  selectWorkspace(): Promise<string | null>
  /** Subscribe to state transitions; returns an unsubscribe function. */
  onState(listener: (status: DshStatus) => void): () => void
}
