/**
 * Persistent handle store. Submit records outlive the agent process in a
 * JSON file (atomic tmp+rename writes), so `download_status` resolves a
 * handle after a restart — the same role as the reference
 * `AcquisitionStore`, minus retry bookkeeping (the agent owns retries).
 *
 * @module dsh-tool-download/store
 */

import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { DownloadError } from './errors.ts'
import { isTerminalState } from './types.ts'
import type { StoredDownload } from './types.ts'

const STORE_VERSION = 1

interface StoreFile {
  version: number
  records: Record<string, StoredDownload>
}

/** JSON-file acquisition record store with a process-local write mutex. */
export class DownloadStore {
  private mutex: Promise<void> = Promise.resolve()

  constructor(private readonly file: string) {}

  private async withLock<T>(work: () => Promise<T>): Promise<T> {
    const run = this.mutex.then(work)
    this.mutex = run.then(() => undefined, () => undefined)
    return run
  }

  private async load(): Promise<StoreFile> {
    try {
      const raw = await fs.readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw) as Partial<StoreFile>
      if (parsed.version !== STORE_VERSION || typeof parsed.records !== 'object' || parsed.records === null) {
        return { version: STORE_VERSION, records: {} }
      }
      return { version: STORE_VERSION, records: parsed.records as Record<string, StoredDownload> }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { version: STORE_VERSION, records: {} }
      throw new DownloadError(`cannot read handle store: ${String(error)}`, 'DOWNLOAD_BACKEND_ERROR', { cause: error })
    }
  }

  private async save(store: StoreFile): Promise<void> {
    await fs.mkdir(dirname(this.file), { recursive: true })
    const tmp = join(dirname(this.file), `.${Date.now()}.${Math.floor(Math.random() * 1e9)}.tmp`)
    await fs.writeFile(tmp, JSON.stringify(store))
    await fs.rename(tmp, this.file)
  }

  /** Insert or replace a record. */
  async put(record: StoredDownload): Promise<void> {
    await this.withLock(async () => {
      const store = await this.load()
      store.records[record.id] = record
      await this.save(store)
    })
  }

  /** Fetch a record by handle id. */
  async get(id: string): Promise<StoredDownload | undefined> {
    const store = await this.load()
    return store.records[id]
  }

  /**
   * Fetch the live record for one content key: a non-terminal record when
   * one exists, else the newest completed one. Failed/missing records are
   * retryable, so they never match — a resubmit after one starts fresh.
   */
  async findByContentKey(key: string): Promise<StoredDownload | undefined> {
    let completed: StoredDownload | undefined
    for (const record of Object.values((await this.load()).records)) {
      if (record.contentKey !== key && !(record.aliases ?? []).includes(key)) continue
      if (record.state === 'completed') {
        completed = record
        continue
      }
      if (record.state === 'failed' || record.state === 'missing') continue
      return record
    }
    return completed
  }

  /** Delete a record. */
  async remove(id: string): Promise<void> {
    await this.withLock(async () => {
      const store = await this.load()
      delete store.records[id]
      await this.save(store)
    })
  }

  /** Every record (diagnostics). */
  async all(): Promise<StoredDownload[]> {
    return Object.values((await this.load()).records)
  }

  /**
   * Pending (non-terminal) records, newest-first by `createdAt`.
   * Session-scoped: a defined session sees only its own records plus
   * legacy records without an owner (pre-session records, already
   * globally visible — included so a store written before scoping
   * still recovers); `undefined` (host-side caller, e.g. the watcher)
   * sees all. New records are always scoped.
   */
  async pending(sessionId?: string): Promise<StoredDownload[]> {
    const all = Object.values((await this.load()).records)
    const pending = all.filter(record => {
      if (isTerminalState(record.state)) return false
      if (sessionId === undefined) return true
      if (record.ownerSessionId === undefined) return true
      return record.ownerSessionId === sessionId
    })
    pending.sort((a, b) => {
      const at = Date.parse(a.createdAt)
      const bt = Date.parse(b.createdAt)
      const ad = Number.isNaN(at) ? 0 : at
      const bd = Number.isNaN(bt) ? 0 : bt
      if (bd !== ad) return bd - ad
      return b.id.localeCompare(a.id)
    })
    return pending
  }

  /**
   * Terminal records for one session with `updatedAt` inside the window
   * (host-side resume recovery: a session that was away while its
   * downloads completed re-discovers them without the handle). Newest
   * first. Legacy records without an owner are included, same as
   * {@link pending}. `sessionId === undefined` lists all sessions.
   */
  async recentTerminal(sessionId: string | undefined, windowMs: number, now: number = Date.now()): Promise<StoredDownload[]> {
    const cutoff = now - Math.max(0, windowMs)
    const all = Object.values((await this.load()).records)
    const terminal = all.filter(record => {
      if (!isTerminalState(record.state)) return false
      if (sessionId !== undefined) {
        if (record.ownerSessionId !== undefined && record.ownerSessionId !== sessionId) return false
      }
      const updated = Date.parse(record.updatedAt)
      if (!Number.isFinite(updated) || updated < cutoff) return false
      return true
    })
    terminal.sort((a, b) => {
      const at = Date.parse(a.updatedAt)
      const bt = Date.parse(b.updatedAt)
      const ad = Number.isNaN(at) ? 0 : at
      const bd = Number.isNaN(bt) ? 0 : bt
      if (bd !== ad) return bd - ad
      return b.id.localeCompare(a.id)
    })
    return terminal
  }

  /** Whether a record's owner permits the caller session (legacy records: open). */
  static ownerPermits(record: StoredDownload, sessionId?: string): boolean {
    if (sessionId === undefined) return true
    if (record.ownerSessionId === undefined) return true
    return record.ownerSessionId === sessionId
  }
}
