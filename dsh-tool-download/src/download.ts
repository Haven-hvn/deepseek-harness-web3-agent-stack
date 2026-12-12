/**
 * Acquisition orchestration: turn one submit call (magnet, direct URL, or
 * Prowlarr release reference) into local files. Ports the strategy of
 * the reference Prowlarr plugin (`_acquire`/`_submit`/`_wait`):
 *
 * - magnets and `.torrent` bodies go to a torrent client (qBittorrent,
 *   then Transmission), polled until the wait budget runs out
 * - direct URLs and Prowlarr bodies that sniff as content are fetched,
 *   type-checked, and imported inline
 * - NZBs are refused: Usenet backends (SABnzbd/NZBGet) are out of scope
 *   for this arm
 *
 * Every submit persists a record, so `status` replays terminal results
 * and resumes polling pending ones — including after a restart.
 *
 * @module dsh-tool-download/download
 */

import { createHash, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, join } from 'node:path'
// Type-only: the exactly-once read-back verdict (no runtime dependency).
import type { CheckDecision } from 'dsh-exactly-once'
import { isTorrent, magnetDisplayName, magnetInfoHash, parseTorrent } from './bencode.ts'
import { DownloadError } from './errors.ts'
import type { FetchFn, FetchedFile, FetchPolicy } from './fetch.ts'
import { fetchDirect, safeFilename } from './fetch.ts'
import { mediaKind } from './filetype.ts'
import { importFiles } from './importer.ts'
import { takeReleaseLinks } from 'dsh-tool-prowlarr/links'
import { ProwlarrDownload } from './prowlarr.ts'
import { QBittorrentClient } from './qbittorrent.ts'
import type { QBittorrentOptions } from './qbittorrent.ts'
import { describeUrl } from './redact.ts'
import { SelectionPolicy } from './selection.ts'
import type { SelectionOptions } from './selection.ts'
import { DownloadStore } from './store.ts'
import { TransmissionClient } from './transmission.ts'
import type { TransmissionOptions } from './transmission.ts'
import { isTerminalState } from './types.ts'
import type { DownloadedFile, DownloadResult, DownloadState, BackendStatus, ImportMode, PendingDownload, PendingList, StoredDownload, TorrentClientName, TorrentPayload } from './types.ts'

/** One submit call (flat: mirrors the tool parameters). */
export interface DownloadSubmitInput {
  magnet?: string
  url?: string
  /** Short server-side ref from prowlarr_search (preferred over copying links). */
  ref?: string
  downloadUrl?: string
  magnetUrl?: string
  guid?: string
  indexerId?: number
  protocol?: string
  title?: string
  waitMs?: number
}

/** Options for {@link DownloadService}. */
export interface DownloadServiceOptions {
  prowlarrBaseUrl: string
  prowlarrApiKey: string
  prowlarrTimeoutMs: number
  torrentClients: TorrentClientName[]
  qbittorrent?: Omit<QBittorrentOptions, 'fetchFn' | 'timeoutMs'>
  transmission?: Omit<TransmissionOptions, 'fetchFn' | 'timeoutMs'>
  clientTimeoutMs: number
  downloadDir: string
  fetchPolicy: Omit<FetchPolicy, 'extraHeaders'>
  selection: SelectionOptions
  importMode: ImportMode
  pollIntervalMs: number
  defaultWaitMs: number
  maxWaitMs: number
  fetchFn?: FetchFn
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(new Error('aborted'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function terminal(state: DownloadState): boolean {
  return isTerminalState(state)
}

/**
 * Content identity for a torrent payload: the infohash both backends key
 * status by. Unparseable magnets (no `btih`) yield no key and never dedup.
 */
export function torrentKeyFor(payload: TorrentPayload): string | undefined {
  const infoHash = payload.infoHash ?? (payload.magnet !== undefined ? magnetInfoHash(payload.magnet) : undefined)
  if (infoHash === undefined || infoHash === '') return undefined
  return `torrent:${infoHash.toLowerCase()}`
}

/**
 * Content identity for a direct URL. Hashed, not stored: fetch URLs may
 * carry credentials or signed query strings that must never land in the
 * handle store in cleartext. Fragments are stripped (never sent).
 */
export function urlKeyFor(url: string): string {
  const hash = createHash('sha256')
  hash.update(url.trim().split('#', 1)[0] ?? '')
  return `url-sha:${hash.digest('hex')}`
}

/** Content identity for a Prowlarr release reference (hashed: proxy links may carry keys). */
export function refKeyFor(link: string): string {
  const hash = createHash('sha256')
  hash.update(link.trim())
  return `ref-sha:${hash.digest('hex')}`
}

/**
 * Transport failures that prove the submit POST never reached the backend:
 * nothing was queued, so failing over is safe. Everything else
 * non-permanent (timeouts, resets, 5xx) is ambiguous — the torrent may be
 * queued — and must be verified before another backend is tried.
 */
const PRE_QUEUE_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EHOSTDOWN',
])

/** Whether a submit failure's cause chain proves the request never arrived. */
export function isDefinitePreQueue(error: DownloadError): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current)
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && PRE_QUEUE_CODES.has(code)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

/**
 * Mint a short, transcription-safe handle id (`dl_` + 12 hex chars).
 * Short enough to copy exactly (the `pl_` ref length class); the
 * host-side store remains the source of truth, so a lost handle is
 * recovered via `_pending`, never by spelling.
 */
export function mintHandleId(): string {
  return `dl_${randomBytes(6).toString('hex')}`
}

/** Whether the caller session may see a record (legacy records: open). */
export function ownerPermits(record: StoredDownload, sessionId?: string): boolean {
  if (sessionId === undefined) return true
  if (record.ownerSessionId === undefined) return true
  return record.ownerSessionId === sessionId
}

/**
 * A Prowlarr release reference must resolve to bytes, never a login/info
 * page: when the model passes an indexer's details-page URL as
 * `downloadUrl`, the tracker answers with HTML (often a login gate) and
 * importing that as a completed acquisition is a silent wrong answer.
 * Fail loud with the correction instead.
 */
function rejectInfoPage(file: FetchedFile, link: string): void {
  const sniffed = file.mime.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  const declared = file.contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (sniffed !== 'text/html' && declared !== 'text/html') return
  throw new DownloadError(
    `Prowlarr reference resolved to an HTML page, not downloadable bytes — this is usually an indexer info/details page (often a login gate), not the release link. Pass the downloadUrl/magnetUrl link from prowlarr_search, not the info URL: ${describeUrl(link)}`,
    'DOWNLOAD_INVALID_REQUEST',
    { permanent: true },
  )
}

/** Submits downloads and polls them to completion. */
export class DownloadService {
  private readonly store: DownloadStore
  private readonly fetchFn: FetchFn | undefined

  constructor(private readonly options: DownloadServiceOptions) {
    this.store = new DownloadStore(join(options.downloadDir, 'downloads.json'))
    this.fetchFn = options.fetchFn
  }

  /** Backend handle store (diagnostics, tests). */
  handles(): DownloadStore {
    return this.store
  }

  private clientTimeout(): number {
    return this.options.clientTimeoutMs
  }

  private makeBackend(name: TorrentClientName): QBittorrentClient | TransmissionClient {
    if (name === 'qbittorrent') {
      const cfg = this.options.qbittorrent
      if (cfg === undefined || cfg.url === '') throw new DownloadError('qbittorrent is not configured', 'DOWNLOAD_NOT_CONFIGURED')
      return new QBittorrentClient({ ...cfg, timeoutMs: this.clientTimeout(), ...(this.fetchFn !== undefined ? { fetchFn: this.fetchFn } : {}) })
    }
    const cfg = this.options.transmission
    if (cfg === undefined || cfg.url === '') throw new DownloadError('transmission is not configured', 'DOWNLOAD_NOT_CONFIGURED')
    return new TransmissionClient({ ...cfg, timeoutMs: this.clientTimeout(), ...(this.fetchFn !== undefined ? { fetchFn: this.fetchFn } : {}) })
  }

  private prowlarr(): ProwlarrDownload {
    return new ProwlarrDownload({
      baseUrl: this.options.prowlarrBaseUrl,
      apiKey: this.options.prowlarrApiKey,
      timeoutMs: this.options.prowlarrTimeoutMs,
      maxBytes: this.options.fetchPolicy.maxBytes,
      userAgent: this.options.fetchPolicy.userAgent,
      ...(this.fetchFn !== undefined ? { fetchFn: this.fetchFn } : {}),
    })
  }

  /** Mint a fresh handle id, skipping ids already in the store. */
  private async mintHandle(): Promise<string> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = mintHandleId()
      if ((await this.store.get(id)) === undefined) return id
    }
    throw new DownloadError('could not mint a unique handle id', 'DOWNLOAD_BACKEND_ERROR')
  }

  /**
   * Submit one source for download.
   * @param input - exactly one of `magnet`, `url`, or (`downloadUrl`/`magnetUrl`).
   * @param signal - caller cancellation.
   * @param ownerSessionId - owning session (`String(agent.id)`); stamped on the
   * record so only that session may later list or poll it. Omitted for
   * agentless service calls (tests, host-side), which see all records.
   */
  async submit(input: DownloadSubmitInput, signal?: AbortSignal, ownerSessionId?: string): Promise<DownloadResult> {
    const sources = [
      input.magnet !== undefined && input.magnet !== '' ? 'magnet' : undefined,
      input.url !== undefined && input.url !== '' ? 'url' : undefined,
      input.ref !== undefined && input.ref !== '' ? 'ref' : undefined,
      (input.downloadUrl !== undefined && input.downloadUrl !== '') || (input.magnetUrl !== undefined && input.magnetUrl !== '') ? 'prowlarr' : undefined,
    ].filter((s): s is string => s !== undefined)
    if (sources.length === 0) {
      throw new DownloadError('one source is required: magnet, url, ref, or downloadUrl/magnetUrl', 'DOWNLOAD_INVALID_REQUEST', { permanent: true })
    }
    if (sources.length > 1) {
      throw new DownloadError(`only one source per call; got ${sources.join(' + ')}`, 'DOWNLOAD_INVALID_REQUEST', { permanent: true })
    }
    const waitMs = Math.min(Math.max(0, input.waitMs ?? this.options.defaultWaitMs), this.options.maxWaitMs)
    const id = await this.mintHandle()
    const workDir = join(this.options.downloadDir, 'files', id)

    const title = DownloadService.displayTitle(input, id)
    if (input.magnet !== undefined && input.magnet !== '') {
      return await this.submitTorrent(id, { magnet: input.magnet }, title, waitMs, signal, undefined, ownerSessionId)
    }
    if (input.url !== undefined && input.url !== '') {
      // Resubmit by content identity: the same URL resolves to its record
      // without re-fetching. A match owned by another session is not
      // visible — it starts fresh instead of leaking the handle.
      const key = urlKeyFor(input.url)
      const existing = await this.resolveExistingScoped(await this.store.findByContentKey(key), signal, ownerSessionId)
      if (existing !== undefined) return existing
      const outcome = await fetchDirect(input.url, workDir, { ...this.options.fetchPolicy }, {
        filenameHint: safeFilename(title),
        ...(this.fetchFn !== undefined ? { fetchFn: this.fetchFn } : {}),
        ...(signal !== undefined ? { signal } : {}),
      })
      if (outcome.kind === 'magnet') {
        return await this.submitTorrent(id, { magnet: outcome.magnet }, title, waitMs, signal, key, ownerSessionId)
      }
      return await this.branchFetchedFile(id, outcome.file, title, waitMs, signal, key, ownerSessionId)
    }
    // Prowlarr release reference. Either field may hold the proxy link
    // (indexers disagree) or a real magnet; resolve() sorts out all three.
    // A `ref` resolves server-side to the byte-exact links, so the model
    // never transcribes the ~330 opaque characters (one wrong char fails
    // the download at Prowlarr with "Failed to normalize").
    let link: string
    if (input.ref !== undefined && input.ref !== '') {
      const stored = takeReleaseLinks(input.ref)
      if (stored === undefined) {
        throw new DownloadError(
          `unknown or expired release ref '${input.ref}' (refs die with the process) — re-run prowlarr_search and pass a fresh ref`,
          'DOWNLOAD_INVALID_REQUEST',
          { permanent: true },
        )
      }
      link = stored.downloadUrl ?? stored.magnetUrl ?? ''
    } else {
      link = input.downloadUrl !== undefined && input.downloadUrl !== ''
        ? input.downloadUrl
        : (input.magnetUrl ?? '')
    }
    if (link === '') {
      throw new DownloadError('prowlarr reference needs ref, downloadUrl, or magnetUrl', 'DOWNLOAD_INVALID_REQUEST', { permanent: true })
    }
    const refKey = refKeyFor(link)
    const existing = await this.resolveExistingScoped(await this.store.findByContentKey(refKey), signal, ownerSessionId)
    if (existing !== undefined) return existing
    const resolved = await this.prowlarr().resolve(link, workDir, safeFilename(title), signal)
    if (resolved.kind === 'magnet') {
      return await this.submitTorrent(id, { magnet: resolved.magnet }, title, waitMs, signal, refKey, ownerSessionId)
    }
    if (resolved.kind === 'redirect') {
      const outcome = await fetchDirect(resolved.target, workDir, { ...this.options.fetchPolicy }, {
        filenameHint: safeFilename(title),
        ...(this.fetchFn !== undefined ? { fetchFn: this.fetchFn } : {}),
        ...(signal !== undefined ? { signal } : {}),
      })
      if (outcome.kind === 'magnet') {
        return await this.submitTorrent(id, { magnet: outcome.magnet }, title, waitMs, signal, refKey, ownerSessionId)
      }
      rejectInfoPage(outcome.file, link)
      return await this.branchFetchedFile(id, outcome.file, title, waitMs, signal, refKey, ownerSessionId)
    }
    rejectInfoPage(resolved.file, link)
    return await this.branchFetchedFile(id, resolved.file, title, waitMs, signal, refKey, ownerSessionId)
  }

  /**
   * Read-back hook for `<prefix>_submit` repeats after ambiguous outcomes:
   * resolve by content identity (no network beyond a backend status check)
   * and replay the record. Never `proceed`: a missing record proves
   * nothing (the first attempt may have queued, then crashed before
   * persisting), so the body re-resolves and the backends dedup by
   * infohash anyway.
   */
  async checkSubmit(input: unknown): Promise<CheckDecision> {
    const args = (input ?? {}) as { magnet?: unknown; url?: unknown; ref?: unknown; downloadUrl?: unknown; magnetUrl?: unknown }
    const keys: string[] = []
    if (typeof args.magnet === 'string' && args.magnet !== '') {
      const key = torrentKeyFor({ magnet: args.magnet })
      if (key !== undefined) keys.push(key)
    }
    if (typeof args.url === 'string' && args.url !== '') keys.push(urlKeyFor(args.url))
    if (typeof args.ref === 'string' && args.ref !== '') {
      const stored = takeReleaseLinks(args.ref)
      const resolved = stored?.downloadUrl ?? stored?.magnetUrl ?? ''
      keys.push(refKeyFor(resolved !== '' ? resolved : args.ref))
    }
    const link = typeof args.downloadUrl === 'string' && args.downloadUrl !== ''
      ? args.downloadUrl
      : (typeof args.magnetUrl === 'string' ? args.magnetUrl : '')
    if (link !== '') keys.push(refKeyFor(link))
    for (const key of keys) {
      const record = await this.store.findByContentKey(key).catch(() => undefined)
      if (record === undefined) continue
      // The read-back hook carries no caller session, so it must not
      // replay a session-scoped record (that would leak the handle to
      // whichever session retries). Scoped dedup happens in the submit
      // body via `resolveExistingScoped`; unknown here lets it dispatch.
      if (record.ownerSessionId !== undefined) continue
      try {
        const resolved = await this.resolveExisting(record, undefined)
        if (resolved !== undefined) return { kind: 'replay', value: resolved }
      } catch {
        return { kind: 'unknown' }
      }
    }
    return { kind: 'unknown' }
  }

  /**
   * Resolve one content-identity match to a result: completed replays,
   * live records refresh from the backend. Returns `undefined` when the
   * caller should start fresh (no match, or the backend reports the
   * torrent gone).
   */
  private async resolveExisting(record: StoredDownload | undefined, signal: AbortSignal | undefined): Promise<DownloadResult | undefined> {
    if (record === undefined) return undefined
    if (record.state === 'completed') return this.render(record)
    const refreshed = await this.status(record.id, signal)
    if (refreshed.state === 'missing') return undefined
    return refreshed
  }

  /**
   * Session-scoped variant of {@link resolveExisting}: a match owned by a
   * different session is treated as absent (no handle leak), so the
   * caller starts fresh with its own record.
   */
  private async resolveExistingScoped(
    record: StoredDownload | undefined,
    signal: AbortSignal | undefined,
    ownerSessionId?: string,
  ): Promise<DownloadResult | undefined> {
    if (record === undefined) return undefined
    if (!ownerPermits(record, ownerSessionId)) return undefined
    if (record.state === 'completed') return this.render(record)
    const refreshed = await this.status(record.id, signal, ownerSessionId)
    if (refreshed.state === 'missing') return undefined
    return refreshed
  }

  /**
   * Current state of a handle; finalizes (select+import) on completion.
   * @param handleId - handle id from a prior submit.
   * @param signal - caller cancellation.
   * @param ownerSessionId - caller session. A handle owned by another
   * session reports `DOWNLOAD_NOT_FOUND` (existence is not leaked). Omit
   * for agentless host-side calls (tests, watcher), which see all.
   */
  async status(handleId: string, signal?: AbortSignal, ownerSessionId?: string): Promise<DownloadResult> {
    const record = await this.store.get(handleId)
    if (record === undefined || !ownerPermits(record, ownerSessionId)) {
      throw new DownloadError(`unknown handle '${handleId}'`, 'DOWNLOAD_NOT_FOUND', { permanent: true })
    }
    if (terminal(record.state)) return this.render(record)
    const backend = this.makeBackend(record.backend as TorrentClientName)
    let current: BackendStatus
    try {
      current = await backend.status(record.backendHandle, ...(signal !== undefined ? [signal] : []))
    } catch (error: unknown) {
      if (error instanceof DownloadError && error.code === 'DOWNLOAD_NOT_CONFIGURED') throw error
      throw error
    }
    if (current.state === 'completed' && current.contentPath !== undefined) {
      return await this.finalize(record, current.contentPath)
    }
    if (current.state === 'failed' || current.state === 'missing') {
      const updated: StoredDownload = {
        ...record,
        state: current.state,
        progress: current.progress,
        updatedAt: new Date().toISOString(),
        ...(current.error !== undefined && current.error !== '' ? { error: current.error } : {}),
      }
      await this.store.put(updated)
      return this.render(updated)
    }
    // A live backend answer clears a stale record error (e.g. the
    // submit-uncertain note once the torrent is confirmed queued).
    const { error: _stale, ...rest } = record
    void _stale
    const updated: StoredDownload = {
      ...rest,
      state: current.state,
      progress: current.progress,
      updatedAt: new Date().toISOString(),
      ...(current.error !== undefined && current.error !== '' ? { error: current.error } : {}),
    }
    await this.store.put(updated)
    return this.render(updated)
  }

  private render(record: StoredDownload): DownloadResult {
    return {
      id: record.id,
      state: record.state,
      progress: record.progress,
      files: record.files,
      ...(record.error !== undefined ? { error: record.error } : {}),
      ...(record.backend !== 'direct' ? { backend: record.backend } : {}),
    }
  }

  /** One pending record refreshed from its backend (finalizes when completed). */
  private async refreshPending(record: StoredDownload, signal?: AbortSignal): Promise<StoredDownload> {
    if (isTerminalState(record.state)) return record
    const refreshed = await this.status(record.id, signal)
    const stored = (await this.store.get(record.id)) ?? record
    void refreshed
    return stored
  }

  /**
   * Rediscover this session's pending acquisitions without the exact
   * handle (the telephone-recovery path). Each pending record is
   * refreshed from its backend, so progress is live and a record that
   * completed since the handle was forgotten finalizes here — but only
   * still-pending records are returned, never terminal ones, so stale
   * completed/failed handles are not resurfaced forever. When several
   * items are pending all are returned (newest first) and the caller
   * chooses by title; no candidate is ever guessed.
   * @param ownerSessionId - caller session (agentless callers see all).
   * @param now - clock (tests pin this; production uses `Date.now`).
   */
  async pending(ownerSessionId?: string, now: number = Date.now(), signal?: AbortSignal): Promise<PendingList> {
    const records = await this.store.pending(ownerSessionId)
    const list: PendingDownload[] = []
    for (const record of records) {
      let current = record
      try {
        current = await this.refreshPending(record, signal)
      } catch {
        current = record
      }
      if (isTerminalState(current.state)) continue
      const created = Date.parse(current.createdAt)
      list.push({
        id: current.id,
        title: current.title,
        state: current.state as 'queued' | 'downloading',
        progress: current.progress,
        ...(current.backend !== 'direct' ? { backend: current.backend } : {}),
        createdAt: current.createdAt,
        updatedAt: current.updatedAt,
        ageMs: Number.isFinite(created) ? Math.max(0, now - created) : 0,
        ...(current.error !== undefined ? { error: current.error } : {}),
      })
    }
    return { pending: list }
  }

  /**
   * Every pending record across sessions (host-side only, for the
   * completion watcher — never exposed to the model).
   */
  async listAllPending(): Promise<StoredDownload[]> {
    return this.store.pending(undefined)
  }

  /**
   * Recently-terminal records for one session (host-side resume:
   * the session was away while its downloads completed). Newest
   * first; bounded by `windowMs` so stale work is never resurfaced.
   * @param sessionId - owning session.
   * @param windowMs - how far back `updatedAt` still counts.
   * @param now - clock (tests pin this).
   */
  async recentTerminalForSession(sessionId: string, windowMs: number, now: number = Date.now()): Promise<StoredDownload[]> {
    return this.store.recentTerminal(sessionId, windowMs, now)
  }

  /** Route one fetched file: torrent pointer → client, NZB → refused, content → select+import. */
  private async branchFetchedFile(
    id: string,
    file: FetchedFile,
    title: string,
    waitMs: number,
    signal: AbortSignal | undefined,
    contentKey?: string,
    ownerSessionId?: string,
  ): Promise<DownloadResult> {
    const kind = mediaKind(file.mime)
    if (kind === 'torrent') {
      return await this.submitTorrentBytes(id, await fs.readFile(file.path), file.path, title, waitMs, signal, ownerSessionId)
    }
    if (kind === 'nzb') {
      await fs.unlink(file.path).catch(() => undefined)
      throw new DownloadError(
        'release is an NZB but no Usenet backend is configured (this arm supports torrents and direct downloads only)',
        'DOWNLOAD_UNSUPPORTED',
        { permanent: true },
      )
    }
    if (file.mime === 'application/octet-stream') {
      const data = await fs.readFile(file.path)
      if (isTorrent(data)) return await this.submitTorrentBytes(id, data, file.path, title, waitMs, signal, ownerSessionId)
    }
    // Content file: type check only (no name-based exclusions for a single download).
    const single = new SelectionPolicy({
      accept: [...(this.options.selection.accept ?? ['*'])],
      reject: [...(this.options.selection.reject ?? [])],
      ...(this.options.selection.minSize !== undefined ? { minSize: this.options.selection.minSize } : {}),
      ...(this.options.selection.maxSize !== undefined ? { maxSize: this.options.selection.maxSize } : {}),
      excludePatterns: [],
      mode: 'all',
      maxFiles: 1,
    })
    const chosen = single.selectFiles(file.path)
    if (chosen.length === 0) {
      await fs.unlink(file.path).catch(() => undefined)
      throw new DownloadError(
        `downloaded file is ${file.mime}, which accept/reject does not allow`,
        'DOWNLOAD_SELECT_REJECTED',
        { permanent: true },
      )
    }
    const destDir = join(this.options.downloadDir, 'imports', id)
    const imported = importFiles([file.path], destDir, { mode: this.options.importMode, root: dirname(file.path) })
    const first = imported[0] as string
    const record: StoredDownload = {
      id,
      backend: 'direct',
      backendHandle: {},
      title,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      state: 'completed',
      progress: 1,
      files: [{ path: first, size: file.size, mime: file.mime }],
      ...(ownerSessionId !== undefined ? { ownerSessionId } : {}),
      ...(contentKey !== undefined ? { contentKey } : {}),
    }
    await this.store.put(record)
    return this.render(record)
  }

  /** Submit a torrent payload, trying backends in order, then poll within the wait budget. */
  private async submitTorrent(
    id: string,
    payload: TorrentPayload,
    title: string,
    waitMs: number,
    signal: AbortSignal | undefined,
    aliasKey?: string,
    ownerSessionId?: string,
  ): Promise<DownloadResult> {
    if (this.options.torrentClients.length === 0) {
      throw new DownloadError('release is a torrent but no torrent client is configured', 'DOWNLOAD_NO_BACKEND', { permanent: true })
    }
    // Resubmit by content identity: the same torrent resolves to its
    // record (refreshed from the backend) instead of queueing twice.
    // A match owned by another session starts fresh (no handle leak).
    const contentKey = torrentKeyFor(payload)
    if (contentKey !== undefined) {
      const existing = await this.resolveExistingScoped(await this.store.findByContentKey(contentKey), signal, ownerSessionId)
      if (existing !== undefined) return existing
    }
    const label = `acquire-${id}`
    let handle: Record<string, unknown> | undefined
    let backendName: TorrentClientName | undefined
    let lastError: DownloadError | undefined
    for (const name of this.options.torrentClients) {
      let backend: QBittorrentClient | TransmissionClient
      try {
        backend = this.makeBackend(name)
      } catch (error: unknown) {
        // Disabled backends (no URL) are skipped, not fatal: "empty =
        // backend disabled" per the config docs.
        if (error instanceof DownloadError && error.code === 'DOWNLOAD_NOT_CONFIGURED') {
          lastError = error
          continue
        }
        throw error
      }
      try {
        handle = await backend.submit(payload, label, ...(signal !== undefined ? [signal] : []))
        backendName = name
        break
      } catch (error: unknown) {
        if (!(error instanceof DownloadError)) throw error
        // The payload's fault (or otherwise hopeless): no other backend can help.
        if (error.permanent) throw error
        // The request provably never arrived: failing over is safe.
        if (isDefinitePreQueue(error)) {
          lastError = error
          continue
        }
        // Ambiguous (timeout, reset, 5xx): the torrent may be queued, so
        // verify on THIS backend before another one is tried — a blind
        // failover would queue the same torrent twice.
        const probe = await this.probeSubmit(backend, payload, label, signal).catch(() => 'unknown' as const)
        if (probe === 'queued') {
          handle = { info_hash: payload.infoHash ?? magnetInfoHash(payload.magnet ?? '') ?? '', tag: label }
          backendName = name
          break
        }
        if (probe === 'absent') {
          lastError = error
          continue
        }
        // The backend cannot answer either: persist an uncertain record so
        // the retry resolves instead of double-queueing, then throw
        // ambiguous (the guard stamps it; the model polls status).
        const now = new Date().toISOString()
        const uncertain: StoredDownload = {
          id, backend: name, backendHandle: { info_hash: payload.infoHash ?? magnetInfoHash(payload.magnet ?? '') ?? '', tag: label },
          title, createdAt: now, updatedAt: now, state: 'queued', progress: 0, files: [],
          error: `submit to ${name} was interrupted after the request was sent; the torrent may be queued — poll status (handle "${id}") instead of resubmitting elsewhere`,
          ...(ownerSessionId !== undefined ? { ownerSessionId } : {}),
          ...(contentKey !== undefined ? { contentKey } : {}),
          ...(aliasKey !== undefined && aliasKey !== contentKey ? { aliases: [aliasKey] } : {}),
        }
        await this.store.put(uncertain)
        throw new DownloadError(
          `submit to ${name} is uncertain (the torrent may be queued): ${error.message} — poll status (handle "${id}"); the record resolves once ${name} answers`,
          'DOWNLOAD_BACKEND_ERROR',
          { cause: error },
        )
      }
    }
    if (handle === undefined || backendName === undefined) {
      throw lastError ?? new DownloadError('no torrent client is configured', 'DOWNLOAD_NO_BACKEND', { permanent: true })
    }
    const backend = this.makeBackend(backendName)
    const now = new Date().toISOString()
    let record: StoredDownload = {
      id, backend: backendName, backendHandle: handle, title,
      createdAt: now, updatedAt: now, state: 'queued', progress: 0, files: [],
      ...(ownerSessionId !== undefined ? { ownerSessionId } : {}),
      ...(contentKey !== undefined ? { contentKey } : {}),
      ...(aliasKey !== undefined && aliasKey !== contentKey ? { aliases: [aliasKey] } : {}),
    }
    await this.store.put(record)

    const deadline = Date.now() + waitMs
    for (;;) {
      let current: BackendStatus
      try {
        current = await backend.status(record.backendHandle, ...(signal !== undefined ? [signal] : []))
      } catch (error: unknown) {
        if (error instanceof DownloadError && error.code === 'DOWNLOAD_NOT_CONFIGURED') throw error
        throw error
      }
      if (current.state === 'completed' && current.contentPath !== undefined) return await this.finalize(record, current.contentPath)
      if (current.state === 'failed' || current.state === 'missing') {
        record = {
          ...record,
          state: current.state,
          progress: current.progress,
          updatedAt: new Date().toISOString(),
          ...(current.error !== undefined && current.error !== '' ? { error: current.error } : {}),
        }
        await this.store.put(record)
        return this.render(record)
      }
      record = { ...record, state: current.state, progress: current.progress, updatedAt: new Date().toISOString() }
      await this.store.put(record)
      if (Date.now() >= deadline) return this.render(record)
      try {
        await sleep(Math.min(this.options.pollIntervalMs, Math.max(0, deadline - Date.now())), ...(signal !== undefined ? [signal] : []))
      } catch {
        return this.render(record)
      }
    }
  }

  /**
   * Verify whether an ambiguous submit actually queued: ask the backend
   * for the torrent by infohash (both backends key status by it;
   * qBittorrent falls back to our tag when the hash is unknown).
   */
  private async probeSubmit(
    backend: QBittorrentClient | TransmissionClient,
    payload: TorrentPayload,
    label: string,
    signal: AbortSignal | undefined,
  ): Promise<'queued' | 'absent'> {
    const probe = { info_hash: payload.infoHash ?? magnetInfoHash(payload.magnet ?? '') ?? '', tag: label }
    const current = await backend.status(probe, ...(signal !== undefined ? [signal] : []))
    return current.state === 'missing' ? 'absent' : 'queued'
  }

  /** Select content files out of a completed download and import them. */
  private async finalize(record: StoredDownload, contentPath: string): Promise<DownloadResult> {
    const selection = new SelectionPolicy({ ...this.options.selection })
    const files = selection.selectFiles(contentPath)
    if (files.length === 0) {
      const updated: StoredDownload = {
        ...record, state: 'failed', progress: 1, updatedAt: new Date().toISOString(),
        error: 'no files matched the accepted types',
      }
      await this.store.put(updated)
      return this.render(updated)
    }
    let root: string | undefined
    try {
      root = (await fs.stat(contentPath)).isDirectory() ? contentPath : dirname(contentPath)
    } catch {
      root = undefined
    }
    const destDir = join(this.options.downloadDir, 'imports', record.id)
    // importFiles preserves order: imported[i] holds the content of files[i].
    const imported = importFiles(files.map(f => f.path), destDir, {
      mode: this.options.importMode,
      ...(root !== undefined ? { root } : {}),
    })
    const resolved: DownloadedFile[] = []
    for (const [index, path] of imported.entries()) {
      const source = files[index] as DownloadedFile
      let size = source.size
      try {
        size = (await fs.stat(path)).size
      } catch {
        // Keep the selected size.
      }
      resolved.push({ path, size, mime: source.mime })
    }
    const updated: StoredDownload = { ...record, state: 'completed', progress: 1, updatedAt: new Date().toISOString(), files: resolved }
    await this.store.put(updated)
    return this.render(updated)
  }

  /** Submit raw `.torrent` bytes (the spool file is removed once parsed). */
  private async submitTorrentBytes(
    id: string,
    data: Uint8Array,
    spoolPath: string,
    title: string,
    waitMs: number,
    signal: AbortSignal | undefined,
    ownerSessionId?: string,
  ): Promise<DownloadResult> {
    const meta = parseTorrent(data)
    await fs.unlink(spoolPath).catch(() => undefined)
    const payload: TorrentPayload = {
      torrent: data,
      ...(meta.infoHash !== '' ? { infoHash: meta.infoHash } : {}),
    }
    return await this.submitTorrent(id, payload, title, waitMs, signal, undefined, ownerSessionId)
  }

  /** Display title for a source (exported for tests). */
  static displayTitle(input: DownloadSubmitInput, fallback: string): string {
    if (input.title !== undefined && input.title !== '') return input.title
    for (const candidate of [input.magnet, input.magnetUrl]) {
      if (candidate !== undefined && candidate !== '') {
        const dn = magnetDisplayName(candidate)
        if (dn !== undefined) return dn
      }
    }
    if (input.url !== undefined && input.url !== '') {
      try {
        const base = decodeURIComponent(basename(new URL(input.url).pathname))
        if (base !== '') return base
      } catch {
        // Fall through to the link/guid fallbacks.
      }
    }
    const link = (input.downloadUrl !== undefined && input.downloadUrl !== '' ? input.downloadUrl : undefined)
      ?? input.magnetUrl
    if (link !== undefined && link !== '') return describeUrl(link)
    return input.guid ?? fallback
  }
}
