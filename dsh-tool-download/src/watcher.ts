/**
 * Host-driven completion watcher (the push path of telephone recovery).
 *
 * Two host-backed paths reach the terminal state and either suffices:
 * pull (the model polls `_status` / `_pending` against the host-side
 * store) and this watcher, which scans every session's pending
 * acquisitions, refreshes each from its backend (finalizing completed
 * ones), and wakes the owning session when a download reaches a
 * terminal state — so a turn that forgot its id, or a turn
 * cancelled by the XMTP stall watchdog, still reaches the terminal
 * state through a fresh host-injected turn. The watcher never lists
 * one session's handles to another: each wake names only the owning
 * session's download id and title.
 *
 * The watcher needs the agents seam (`ctx.agents`); without it there is
 * no session to wake and pull alone carries the work. Pull never
 * depends on the watcher.
 *
 * @module dsh-tool-download/watcher
 */

import type { DownloadService } from './download.ts'
import { isTerminalState } from './types.ts'
import type { DownloadState, StoredDownload } from './types.ts'

/** Wake one owning session with a completion notice. */
export type WakeAgent = (sessionId: string, text: string) => void | Promise<void>

/** Default window for resume recovery (6h). */
export const RECENT_TERMINAL_WINDOW_MS = 6 * 60 * 60 * 1000

/** Options for {@link PendingWatcher}. */
export interface PendingWatcherOptions {
  /** Scan interval in ms. Defaults to 10_000. */
  pollMs?: number
  /** Resume window: how far back a re-created session still gets its completed downloads (ms). Defaults to 6h. */
  recentWindowMs?: number
  /** Delivery-failure reset: dedup window for already-woken handles. Defaults to 24h. */
  dedupMs?: number
  /** Now (tests pin this; production uses `Date.now`). */
  now?: () => number
  /** Timer seam (tests inject a manual clock). */
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

/** Model-facing wake text for one terminal transition. */
export function wakeText(record: StoredDownload, result: { id: string; state: string; files: readonly { path: string }[]; error?: string }): string {
  if (result.state === 'completed') {
    const files = result.files.map(file => `- ${file.path}`).join('\n')
    return [
      `Your background download "${record.title}" (id ${result.id}) completed${files ? `:\n${files}` : '.'}`,
      `Files are container-local, not user-accessible until shipped. Run Prepare → Seal → Pin → Catalog → Announce from durable state.`,
    ].join('\n')
  }
  if (result.state === 'failed' || result.state === 'missing') {
    const why = result.error ?? 'download failed'
    return `Your background download "${record.title}" (id ${result.id}) ${result.state}: ${why}. Poll download_status with id "${result.id}" for details, or re-submit.`
  }
  return `Your background download "${record.title}" changed state to ${result.state}.`
}

/**
 * Polls all pending acquisitions and wakes owners on terminal transitions.
 * Tick is single-flight: overlapping scans coalesce.
 */
export class PendingWatcher {
  private timer: unknown
  private ticking = false
  private readonly pollMs: number
  private readonly recentWindowMs: number
  private readonly dedupMs: number
  private readonly nowFn: () => number
  private readonly setTimerFn: (fn: () => void, ms: number) => unknown
  private readonly clearTimerFn: (handle: unknown) => void
  /** Handle ids already woken (value: wake time); pruned past dedupMs. */
  private readonly woken = new Map<string, number>()

  constructor(
    private readonly service: DownloadService,
    private readonly wake: WakeAgent,
    options: PendingWatcherOptions = {},
  ) {
    this.pollMs = options.pollMs ?? 10_000
    this.recentWindowMs = options.recentWindowMs ?? RECENT_TERMINAL_WINDOW_MS
    this.dedupMs = options.dedupMs ?? 24 * 60 * 60 * 1000
    this.nowFn = options.now ?? Date.now
    this.setTimerFn = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
    this.clearTimerFn = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  /** Start periodic scans. Idempotent. */
  start(): void {
    if (this.timer !== undefined) return
    const schedule = (): void => {
      this.timer = this.setTimerFn(() => {
        this.timer = undefined
        void this.tick().finally(() => {
          if (this.timer === undefined && this.stopped === false) schedule()
        })
      }, this.pollMs)
    }
    this.stopped = false
    schedule()
  }

  /** Stop periodic scans. */
  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) {
      this.clearTimerFn(this.timer)
      this.timer = undefined
    }
  }

  private stopped = false

  /** One scan: refresh every pending record, wake owners on terminal transitions. */
  async tick(): Promise<string[]> {
    if (this.ticking) return []
    this.ticking = true
    const wokenNow: string[] = []
    try {
      const pending = await this.service.listAllPending().catch(() => [] as StoredDownload[])
      for (const record of pending) {
        if (record.ownerSessionId === undefined) continue
        let result: { id: string; state: DownloadState; files: readonly { path: string }[]; error?: string }
        try {
          result = await this.service.status(record.id)
        } catch {
          continue
        }
        if (!isTerminalState(result.state)) continue
        if (this.woken.has(record.id)) continue
        this.woken.set(record.id, this.nowFn())
        await this.wake(record.ownerSessionId, wakeText(record, result))
        wokenNow.push(record.id)
      }
      const cutoff = this.nowFn() - this.dedupMs
      for (const [id, at] of this.woken) {
        if (at < cutoff) this.woken.delete(id)
      }
      return wokenNow
    } finally {
      this.ticking = false
    }
  }

  /**
   * Resume recovery: wake one session with every download that reached a
   * terminal state while it was away (window-bounded, deduped). Called on
   * `agent/created` so a re-created session re-discovers its results
   * without the handles and without the model choosing to look.
   * @param sessionId - the (re)created session.
   * @returns handle ids woken by this call.
   */
  async wakeRecentTerminals(sessionId: string): Promise<string[]> {
    const now = this.nowFn()
    const recent = await this.service.recentTerminalForSession(sessionId, this.recentWindowMs, now).catch(() => [] as StoredDownload[])
    const wokenNow: string[] = []
    for (const record of recent) {
      if (this.woken.has(record.id)) continue
      let result: { id: string; state: DownloadState; files: readonly { path: string }[]; error?: string }
      try {
        result = await this.service.status(record.id)
      } catch {
        continue
      }
      if (!isTerminalState(result.state)) continue
      this.woken.set(record.id, now)
      await this.wake(sessionId, wakeText(record, result))
      wokenNow.push(record.id)
    }
    return wokenNow
  }

  /** Diagnostic view of the dedup set (tests). */
  wokenIds(): string[] {
    return [...this.woken.keys()]
  }
}
