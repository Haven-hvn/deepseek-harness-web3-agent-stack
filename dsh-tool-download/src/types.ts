/**
 * Shared shapes for the acquisition arm.
 *
 * The lifecycle mirrors the reference `DownloadClient`/`ClientStatus` pair:
 * submit a payload, get back an opaque id, poll the id until it
 * reaches a terminal state. Ids are persisted in a JSON store so a
 * poll after an agent restart still resolves.
 *
 * @module dsh-tool-download/types
 */

/** Torrent backends, tried in configured order. */
export const TORRENT_CLIENTS = ['qbittorrent', 'transmission'] as const
/** One torrent backend. */
export type TorrentClientName = (typeof TORRENT_CLIENTS)[number]

/** Download states. `completed`/`failed`/`missing` are terminal. */
export type DownloadState = 'queued' | 'downloading' | 'completed' | 'failed' | 'missing'

/** How completed files enter the workspace (the *arr convention). */
export type ImportMode = 'hardlink' | 'copy' | 'move' | 'inplace'

/** `all` keeps every match; `largest` keeps only the biggest file. */
export type SelectMode = 'all' | 'largest'

/** Stable failure codes. Messages never contain secrets. */
export type DownloadErrorCode =
  | 'DOWNLOAD_NOT_CONFIGURED'
  | 'DOWNLOAD_INVALID_REQUEST'
  | 'DOWNLOAD_UNSAFE_URL'
  | 'DOWNLOAD_FETCH_ERROR'
  | 'DOWNLOAD_TOO_LARGE'
  | 'DOWNLOAD_INVALID_TORRENT'
  | 'DOWNLOAD_NO_BACKEND'
  | 'DOWNLOAD_BACKEND_ERROR'
  | 'DOWNLOAD_BACKEND_AUTH'
  | 'DOWNLOAD_PROWLARR_AUTH'
  | 'DOWNLOAD_NOT_FOUND'
  | 'DOWNLOAD_UNSUPPORTED'
  | 'DOWNLOAD_SELECT_REJECTED'

/** A Prowlarr release reference, as returned by `prowlarr_search` (redacted form). */
export interface ProwlarrReleaseRef {
  /** Short server-side ref resolving to the byte-exact links (preferred). */
  ref?: string
  /** Redacted proxy link; the arm re-attaches the API key server-side. Never model-supplied with a key. */
  downloadUrl?: string
  magnetUrl?: string
  guid?: string
  indexerId?: number
  protocol?: string
  title?: string
}

/** One downloaded content file. */
export interface DownloadedFile {
  path: string
  size: number
  mime: string
}

/** Submit/poll result. `files` is populated once `state` is `completed`. */
export interface DownloadResult {
  id: string
  state: DownloadState
  progress: number
  files: DownloadedFile[]
  error?: string
  backend?: string
}

/** Backend poll answer (Haven `ClientStatus` shape). */
export interface BackendStatus {
  state: DownloadState
  progress: number
  contentPath?: string
  files: string[]
  error?: string
}

/** A torrent payload: magnet URI or raw `.torrent` bytes. */
export interface TorrentPayload {
  magnet?: string
  torrent?: Uint8Array
  infoHash?: string
}

/** Persisted submit record. The `backendHandle` is backend-opaque JSON. */
export interface StoredDownload {
  id: string
  backend: string
  backendHandle: Record<string, unknown>
  title: string
  createdAt: string
  updatedAt: string
  state: DownloadState
  progress: number
  files: DownloadedFile[]
  error?: string
  /**
   * Owning session id (`String(agent.id)` of the submitting agent).
   * Recovery is session-scoped: only this session may list or poll the
   * id. Absent only on agentless submits (visible to any caller).
   */
  ownerSessionId?: string
  /**
   * Content identity for exactly-once resubmits (`torrent:<infohash>`,
   * `url-sha:<hex>`, `ref-sha:<hex>`). Absent on pre-exactly-once records
   * and unparseable magnets, which never dedup.
   */
  contentKey?: string
  /** Alias keys resolving to the same record (e.g. the URL that discovered the torrent). */
  aliases?: string[]
}

/** One pending download as returned to the model by `list_downloads`. */
export interface PendingDownload {
  id: string
  title: string
  state: 'queued' | 'downloading'
  progress: number
  backend?: string
  createdAt: string
  updatedAt: string
  ageMs: number
  error?: string
}

/** Rediscovery result: every pending download owned by the caller session. */
export interface PendingList {
  pending: PendingDownload[]
}

/** Whether a state is terminal (`completed`/`failed`/`missing`). */
export function isTerminalState(state: DownloadState): boolean {
  return state === 'completed' || state === 'failed' || state === 'missing'
}
