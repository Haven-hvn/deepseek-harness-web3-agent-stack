/**
 * Download/acquisition tools for dsh: the missing arm between
 * `prowlarr_search` and `synapse_pin`.
 *
 * Registers three tools (names prefixed by `toolPrefix`):
 *
 * - `<prefix>_file` — download one source to a local file: a magnet link, a direct
 *   http(s) URL, or a Prowlarr release reference (`downloadUrl` /
 *   `magnetUrl` from `prowlarr_search`). Torrents go to a download
 *   client (qBittorrent, then Transmission); direct files are fetched
 *   under guardrails. Returns an opaque id plus the first state.
 * - `<prefix>_status` — poll a download id; finalizes (select + import) when
 *   the client reports completion. Handles persist across restarts.
 * - `list_<prefix>s` — list this session's in-progress downloads to rediscover this session's pending downloads
 *   without the exact id (the telephone-recovery path when
 *   compaction or context decay drops the id from the transcript).
 *
 * Handles are session-scoped ({@link DownloadService} stamps the
 * submitting agent's session id): only the owning session may list or
 * poll a download id. Two host-backed paths reach the terminal state and
 * either suffices: pull (the model polls `_status` / `list_<prefix>s`
 * against the host-side store) and push (the watcher wakes the owning
 * session on terminal transitions). Neither depends on the other or on
 * the model remembering; the host-side store is the source of truth.
 *
 * Secrets (Prowlarr key, client passwords) live in config or env and are
 * never exposed to the model: tool outputs carry redacted URLs and local
 * paths only.
 *
 * @module dsh-tool-download
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
// Type-only: the read-back hook contract (runtime access to the guard stays
// optional via `ctx.reflect.get`, so this plugin mounts cleanly unguarded).
import type { CheckContext, CheckDecision } from 'dsh-exactly-once'
import { DownloadService } from './download.ts'
import type { DownloadServiceOptions } from './download.ts'
import { DownloadError } from './errors.ts'
import { describeUrl } from './redact.ts'
import type { ImportMode, SelectMode, TorrentClientName } from './types.ts'
import { TORRENT_CLIENTS } from './types.ts'
import type { DownloadResult, PendingList } from './types.ts'

export { DownloadService } from './download.ts'
export type { DownloadServiceOptions, DownloadSubmitInput } from './download.ts'
export * from './types.ts'
export * from './errors.ts'
export * from './redact.ts'
export * from './fetchSafety.ts'
export * from './filetype.ts'
export * from './bencode.ts'
export * from './fetch.ts'
export * from './prowlarr.ts'
export * from './qbittorrent.ts'
export * from './transmission.ts'
export * from './selection.ts'
export * from './importer.ts'
export * from './store.ts'
export * from './watcher.ts'

/** Cordis plugin name. */
export const name = 'tool-download'
/** The tool registry this plugin registers into. */
export const inject = ['tools']

/** Environment variable consulted when `prowlarrApiKey` is not configured. */
export const PROWLARR_API_KEY_ENV = 'PROWLARR_API_KEY'
/** Environment variable consulted when `prowlarrUrl` is not configured. */
export const PROWLARR_URL_ENV = 'PROWLARR_URL'
/** Environment variable consulted when `qbittorrentPassword` is not configured. */
export const QBITTORRENT_PASSWORD_ENV = 'QBITTORRENT_PASSWORD'
/** Environment variable consulted when `transmissionPassword` is not configured. */
export const TRANSMISSION_PASSWORD_ENV = 'TRANSMISSION_PASSWORD'
/** Environment variable consulted when `downloadDir` is not configured. */
export const DOWNLOAD_DIR_ENV = 'DOWNLOAD_DIR'

export const DEFAULT_PROWLARR_URL = 'http://localhost:9696'
export const DEFAULT_TOOL_PREFIX = 'download'
export const DEFAULT_DOWNLOAD_DIR = './downloads'
export const DEFAULT_USER_AGENT = 'dsh-tool-download/0.1.0'

/** Plugin configuration. Every field is optional; flat by stack convention. */
export interface Config {
  /** Prowlarr origin plus URL base. Falls back to `$PROWLARR_URL`, then `http://localhost:9696`. */
  prowlarrUrl?: string
  /** Prowlarr API key (server-side only). Falls back to `$PROWLARR_API_KEY`. */
  prowlarrApiKey?: string
  /** Tool-name prefix; distinguishes parallel mounts. */
  toolPrefix?: string
  /** Torrent backends in try order. Empty = `['qbittorrent', 'transmission']`. */
  torrentClients?: string[]
  /** qBittorrent Web UI origin, e.g. `http://localhost:8080`. Empty = backend disabled. */
  qbittorrentUrl?: string
  qbittorrentUsername?: string
  /** Falls back to `$QBITTORRENT_PASSWORD`. */
  qbittorrentPassword?: string
  qbittorrentCategory?: string
  qbittorrentSavePath?: string
  /** `remote=local` path mappings. */
  qbittorrentPathMappings?: string[]
  /** Transmission RPC origin, e.g. `http://localhost:9091`. Empty = backend disabled. */
  transmissionUrl?: string
  transmissionUsername?: string
  /** Falls back to `$TRANSMISSION_PASSWORD`. */
  transmissionPassword?: string
  transmissionDownloadDir?: string
  transmissionLabels?: boolean
  /** `remote=local` path mappings. */
  transmissionPathMappings?: string[]
  /** Work dir for spool files, imports, and the download store. Falls back to `$DOWNLOAD_DIR`. */
  downloadDir?: string
  /** Byte cap for a single direct/Prowlarr-body fetch. */
  maxBytes?: number
  /** Per-request timeout for fetches (ms). */
  fetchTimeoutMs?: number
  /** Per-request timeout for client/Prowlarr API calls (ms). */
  clientTimeoutMs?: number
  /** Redirect hops followed per fetch. */
  maxRedirects?: number
  /** Host allowlist for third-party fetches. Empty = any public host. */
  allowedHosts?: string[]
  /** Permit loopback/private/link-local fetch targets (tests, LAN indexers). */
  allowPrivateHosts?: boolean
  /** User-Agent for outbound fetches. */
  userAgent?: string
  /** Accepted content types (kinds, `*`, or MIME globs). Empty = accept everything. */
  accept?: string[]
  /** Rejected content types. */
  reject?: string[]
  /** `all` keeps every match; `largest` keeps only the biggest file. */
  selectMode?: string
  /** Max files kept per acquisition. */
  maxFiles?: number
  /** Min/max accepted file size in bytes (0 max = unlimited). */
  minFileBytes?: number
  maxFileBytes?: number
  /** `hardlink` (default), `copy`, `move`, or `inplace`. */
  importMode?: string
  /** Poll interval while waiting (ms). */
  pollIntervalMs?: number
  /** Inline wait budget per submit when the call names none (ms). */
  defaultWaitMs?: number
  /** Hard upper bound on `waitMs` (ms). */
  maxWaitMs?: number
  /**
   * Host-driven completion watcher (push): scan interval in ms.
   * Active only when `ctx.agents` is present (there is no session to
   * wake without it; pull works regardless). Defaults to 10_000.
   * `0` disables push; pull still carries all work.
   */
  watcherPollMs?: number
}

const TOOL_PREFIX_PATTERN = /^[a-z][a-z0-9_]{0,31}$/

export const Config: z<Config> = z.object({
  prowlarrUrl: z.string(),
  prowlarrApiKey: z.string(),
  toolPrefix: z.string().pattern(TOOL_PREFIX_PATTERN),
  torrentClients: z.array(z.string()),
  qbittorrentUrl: z.string(),
  qbittorrentUsername: z.string(),
  qbittorrentPassword: z.string(),
  qbittorrentCategory: z.string(),
  qbittorrentSavePath: z.string(),
  qbittorrentPathMappings: z.array(z.string()),
  transmissionUrl: z.string(),
  transmissionUsername: z.string(),
  transmissionPassword: z.string(),
  transmissionDownloadDir: z.string(),
  transmissionLabels: z.boolean(),
  transmissionPathMappings: z.array(z.string()),
  downloadDir: z.string(),
  maxBytes: z.number().step(1).min(1),
  fetchTimeoutMs: z.number().step(1).min(1),
  clientTimeoutMs: z.number().step(1).min(1),
  maxRedirects: z.number().step(1).min(0),
  allowedHosts: z.array(z.string()),
  allowPrivateHosts: z.boolean(),
  userAgent: z.string(),
  accept: z.array(z.string()),
  reject: z.array(z.string()),
  selectMode: z.string(),
  maxFiles: z.number().step(1).min(1),
  minFileBytes: z.number().step(1).min(0),
  maxFileBytes: z.number().step(1).min(0),
  importMode: z.string(),
  pollIntervalMs: z.number().step(1).min(100),
  defaultWaitMs: z.number().step(1).min(0),
  maxWaitMs: z.number().step(1).min(0),
  watcherPollMs: z.number().step(1).min(0),
})

/** Fully defaulted configuration used by the tools. */
export interface ResolvedConfig {
  prowlarrUrl: string
  prowlarrApiKey: string
  toolPrefix: string
  torrentClients: TorrentClientName[]
  qbittorrentUrl: string
  qbittorrentUsername: string
  qbittorrentPassword: string
  qbittorrentCategory: string
  qbittorrentSavePath: string
  qbittorrentPathMappings: string[]
  transmissionUrl: string
  transmissionUsername: string
  transmissionPassword: string
  transmissionDownloadDir: string
  transmissionLabels: boolean
  transmissionPathMappings: string[]
  downloadDir: string
  maxBytes: number
  fetchTimeoutMs: number
  clientTimeoutMs: number
  maxRedirects: number
  allowedHosts: string[]
  allowPrivateHosts: boolean
  userAgent: string
  accept: string[]
  reject: string[]
  selectMode: SelectMode
  maxFiles: number
  minFileBytes: number
  maxFileBytes: number
  importMode: ImportMode
  pollIntervalMs: number
  defaultWaitMs: number
  maxWaitMs: number
  watcherPollMs: number
}

const SELECT_MODES: ReadonlyArray<string> = ['all', 'largest']
const IMPORT_MODES: ReadonlyArray<string> = ['hardlink', 'copy', 'move', 'inplace']

/**
 * Apply environment and constant defaults; fail loud on invalid enums.
 * @param config - validated plugin config.
 * @param env - variable lookup (the launch environment in production).
 * @returns resolved config.
 */
export function resolveConfig(config: Config, env: (name: string) => string | undefined): ResolvedConfig {
  // Schemastery fills missing arrays as [] (see Config({})), so empty
  // means "default" here, matching the stack's "empty = all" convention.
  const rawClients = config.torrentClients ?? []
  for (const client of rawClients) {
    if (!(TORRENT_CLIENTS as ReadonlyArray<string>).includes(client)) {
      throw new Error(`torrentClients: unknown backend '${client}' (want ${TORRENT_CLIENTS.join(', ')})`)
    }
  }
  const clients = rawClients.length > 0 ? rawClients : [...TORRENT_CLIENTS]
  const accept = config.accept ?? []
  const toolPrefix = config.toolPrefix ?? DEFAULT_TOOL_PREFIX
  const selectMode = config.selectMode ?? 'all'
  if (!SELECT_MODES.includes(selectMode)) throw new Error(`selectMode: want one of ${SELECT_MODES.join(', ')}; got '${selectMode}'`)
  const importMode = config.importMode ?? 'hardlink'
  if (!IMPORT_MODES.includes(importMode)) throw new Error(`importMode: want one of ${IMPORT_MODES.join(', ')}; got '${importMode}'`)
  return {
    prowlarrUrl: config.prowlarrUrl ?? env(PROWLARR_URL_ENV) ?? DEFAULT_PROWLARR_URL,
    prowlarrApiKey: config.prowlarrApiKey ?? env(PROWLARR_API_KEY_ENV) ?? '',
    toolPrefix,
    torrentClients: clients as TorrentClientName[],
    qbittorrentUrl: config.qbittorrentUrl ?? '',
    qbittorrentUsername: config.qbittorrentUsername ?? '',
    qbittorrentPassword: config.qbittorrentPassword ?? env(QBITTORRENT_PASSWORD_ENV) ?? '',
    qbittorrentCategory: config.qbittorrentCategory ?? '',
    qbittorrentSavePath: config.qbittorrentSavePath ?? '',
    qbittorrentPathMappings: config.qbittorrentPathMappings ?? [],
    transmissionUrl: config.transmissionUrl ?? '',
    transmissionUsername: config.transmissionUsername ?? '',
    transmissionPassword: config.transmissionPassword ?? env(TRANSMISSION_PASSWORD_ENV) ?? '',
    transmissionDownloadDir: config.transmissionDownloadDir ?? '',
    transmissionLabels: config.transmissionLabels ?? true,
    transmissionPathMappings: config.transmissionPathMappings ?? [],
    downloadDir: config.downloadDir ?? env(DOWNLOAD_DIR_ENV) ?? DEFAULT_DOWNLOAD_DIR,
    maxBytes: config.maxBytes ?? 2 * 1024 ** 3,
    fetchTimeoutMs: config.fetchTimeoutMs ?? 120_000,
    clientTimeoutMs: config.clientTimeoutMs ?? 30_000,
    maxRedirects: config.maxRedirects ?? 5,
    allowedHosts: config.allowedHosts ?? [],
    allowPrivateHosts: config.allowPrivateHosts ?? false,
    userAgent: config.userAgent ?? DEFAULT_USER_AGENT,
    accept: accept.length > 0 ? accept : ['*'],
    reject: config.reject ?? [],
    selectMode: selectMode as SelectMode,
    maxFiles: config.maxFiles ?? 1000,
    minFileBytes: config.minFileBytes ?? 0,
    maxFileBytes: config.maxFileBytes ?? 0,
    importMode: importMode as ImportMode,
    pollIntervalMs: config.pollIntervalMs ?? 2_000,
    defaultWaitMs: config.defaultWaitMs ?? 30_000,
    maxWaitMs: config.maxWaitMs ?? 280_000,
    watcherPollMs: config.watcherPollMs ?? 10_000,
  }
}

/** Build an {@link DownloadService} from resolved config. */
export function createService(config: ResolvedConfig): DownloadService {
  const options: DownloadServiceOptions = {
    prowlarrBaseUrl: config.prowlarrUrl,
    prowlarrApiKey: config.prowlarrApiKey,
    prowlarrTimeoutMs: config.clientTimeoutMs,
    torrentClients: config.torrentClients,
    clientTimeoutMs: config.clientTimeoutMs,
    downloadDir: config.downloadDir,
    fetchPolicy: {
      maxBytes: config.maxBytes,
      timeoutMs: config.fetchTimeoutMs,
      maxRedirects: config.maxRedirects,
      allowedHosts: config.allowedHosts,
      allowPrivateHosts: config.allowPrivateHosts,
      userAgent: config.userAgent,
    },
    selection: {
      accept: config.accept,
      reject: config.reject,
      minSize: config.minFileBytes,
      maxSize: config.maxFileBytes,
      mode: config.selectMode,
      maxFiles: config.maxFiles,
    },
    importMode: config.importMode,
    pollIntervalMs: config.pollIntervalMs,
    defaultWaitMs: config.defaultWaitMs,
    maxWaitMs: config.maxWaitMs,
  }
  if (config.qbittorrentUrl !== '') {
    options.qbittorrent = {
      url: config.qbittorrentUrl,
      username: config.qbittorrentUsername,
      password: config.qbittorrentPassword,
      category: config.qbittorrentCategory,
      savePath: config.qbittorrentSavePath,
      pathMappings: config.qbittorrentPathMappings,
    }
  }
  if (config.transmissionUrl !== '') {
    options.transmission = {
      url: config.transmissionUrl,
      username: config.transmissionUsername,
      password: config.transmissionPassword,
      downloadDir: config.transmissionDownloadDir,
      labels: config.transmissionLabels,
      pathMappings: config.transmissionPathMappings,
    }
  }
  return new DownloadService(options)
}

// ── Output schemas ─────────────────────────────────────────────────────────

const downloadedFileSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    size: { type: 'integer', required: true, description: 'Bytes' },
    mime: { type: 'string', required: true },
  },
} as const

const downloadResultSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true, description: 'Download id for download_status (recoverable via list_downloads if lost)' },
    state: { type: 'string', enum: ['queued', 'downloading', 'completed', 'failed', 'missing'], required: true },
    progress: { type: 'number', required: true, description: '0..1' },
    files: { type: 'array', items: downloadedFileSchema, required: true },
    error: { type: 'string' },
    backend: { type: 'string', description: 'qbittorrent, transmission, or absent for direct fetches' },
  },
} as const

const pendingDownloadSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true, description: 'Download id for download_status' },
    title: { type: 'string', required: true },
    state: { type: 'string', enum: ['queued', 'downloading'], required: true },
    progress: { type: 'number', required: true, description: '0..1' },
    backend: { type: 'string' },
    createdAt: { type: 'string', required: true },
    updatedAt: { type: 'string', required: true },
    ageMs: { type: 'integer', required: true },
    error: { type: 'string' },
  },
} as const

const pendingListSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    pending: { type: 'array', items: pendingDownloadSchema, required: true },
  },
} as const

// ── Rendering ──────────────────────────────────────────────────────────────

/** Human-readable byte size. */
export function formatSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`
}

/** Model-facing text for a submit/poll result. */
export function formatDownload(value: DownloadResult, statusTool: string, pendingTool?: string): string {
  const lines = [`${value.id}: ${value.state} (${Math.round(value.progress * 100)}%)${value.backend !== undefined ? ` via ${value.backend}` : ''}`]
  for (const file of value.files) {
    lines.push(`- ${file.path} (${formatSize(file.size)}, ${file.mime})`)
  }
  if (value.error !== undefined) lines.push(`error: ${value.error}`)
  if (value.state === 'queued' || value.state === 'downloading') {
    lines.push(`Download "${value.id}". Do not call ${statusTool} in a loop; the host will wake this session when the download reaches a terminal state. Use ${statusTool} only when you need an on-demand check.`)
    if (pendingTool !== undefined) {
      lines.push(`If this id is lost (compaction or long context), call ${pendingTool} to rediscover this session's pending downloads without the exact id.`)
    }
  }
  return lines.join('\n')
}

/** Model-facing text for a pending (rediscovery) result. */
export function formatPending(value: PendingList, statusTool: string): string {
  if (value.pending.length === 0) return 'No pending downloads. If a download was started but is not listed, it is already terminal (completed/failed) — poll its id directly directly to replay the result.'
  const lines: string[] = [`${value.pending.length} pending download(s) for this session (newest first):`]
  for (const item of value.pending) {
    const age = item.ageMs > 60_000 ? `${Math.round(item.ageMs / 60_000)}m ago` : `${Math.round(item.ageMs / 1000)}s ago`
    lines.push(`- ${item.id}: "${item.title}" ${item.state} (${Math.round(item.progress * 100)}%)${item.backend !== undefined ? ` via ${item.backend}` : ''} — started ${age}`)
    if (item.error !== undefined) lines.push(`  note: ${item.error}`)
  }
  lines.push(`Poll the one you mean with ${statusTool} (id "<id>" above). When several are pending, pick by title — never guess.`)
  return lines.join('\n')
}

// ── Tools ──────────────────────────────────────────────────────────────────

/** Throw a validation failure the model can act on. */
function invalid(message: string): never {
  throw new DownloadError(message, 'DOWNLOAD_INVALID_REQUEST', { permanent: true })
}

/**
 * Secret-free one-line source label for ops logs. URLs collapse to
 * `scheme://host/…` (never params, userinfo, or raw magnets); refs are
 * server-minted shorts; titles are bounded.
 */
export function describeDownloadSource(input: {
  magnet?: string; url?: string; ref?: string; downloadUrl?: string; magnetUrl?: string; title?: string
}): string {
  const parts: string[] = []
  if (input.ref !== undefined) parts.push(`ref=${input.ref}`)
  else if (input.magnet !== undefined) parts.push(`magnet=${describeUrl(input.magnet)}`)
  else if (input.magnetUrl !== undefined) parts.push(`magnetUrl=${describeUrl(input.magnetUrl)}`)
  else if (input.downloadUrl !== undefined) parts.push(`downloadUrl=${describeUrl(input.downloadUrl)}`)
  else if (input.url !== undefined) parts.push(`url=${describeUrl(input.url)}`)
  else parts.push('source=(none)')
  if (input.title !== undefined && input.title !== '') {
    parts.push(`title="${input.title.length <= 60 ? input.title : `${input.title.slice(0, 60)}…`}"`)
  }
  return parts.join(' ')
}

/** Optional exactly-once wiring for the submit tool (registrar closes over the host ctx). */
export interface CreateToolsHooks {
  ensureSubmitHook?: () => void
}

/** Caller session id from a tool execution (`String(agent.id)`; `undefined` for agentless calls). */
export function sessionIdOf(exec: { agent?: { id?: unknown } }): string | undefined {
  const id = exec.agent?.id
  if (id === undefined || id === null) return undefined
  const text = String(id)
  return text !== '' ? text : undefined
}

/**
 * Build the three tool definitions over one service and resolved config.
 * Exposed for tests and for hosts that register tools themselves.
 * @param service - acquisition service.
 * @param config - resolved config.
 * @param hooks - optional exactly-once hook registrar (wired by `apply`).
 * @returns `[submitTool, statusTool, pendingTool]`.
 */
export function createTools(service: DownloadService, config: ResolvedConfig, hooks?: CreateToolsHooks): [ToolDefinition, ToolDefinition, ToolDefinition] {
  const submitName = `${config.toolPrefix}_file`
  const statusName = `${config.toolPrefix}_status`
  const pendingName = `list_${config.toolPrefix}s`

  const submit = defineTool({
    name: submitName,
    description: [
      'Download a file (music, film, TV, book, or any file) to local disk — this is how listen/play/watch/read requests are fulfilled: after prowlarr_search picks a hit, pass its ref here. There is no streaming/playback tool and none is needed, so never defer a download request to a browser or Wikipedia.',
      'Download one source into local files: a magnet link, a direct http(s) URL, or a Prowlarr release',
      'reference (ref, downloadUrl, or magnetUrl from prowlarr_search; the API key is attached server-side).',
      'Prefer ref: it resolves to the byte-exact links, while the long URLs are easy to mistranscribe.',
      'Torrents download via a torrent client; direct files are fetched with guardrails.',
      `Returns an opaque id. When the state is queued/downloading, poll ${statusName}.`,
      `If you ever lose the handle (compaction, long context), call ${pendingName} to rediscover this session's pending downloads without the exact id — never guess or respell it.`,
    ].join(' '),
    parameters: {
      magnet: { type: 'string', description: 'Magnet URI (exactly one source per call)' },
      url: { type: 'string', description: 'Direct http(s) URL (exactly one source per call)' },
      ref: { type: 'string', description: 'Short release ref from prowlarr_search (the ref: line; preferred over copying links)' },
      downloadUrl: { type: 'string', description: 'Prowlarr download link from prowlarr_search (the downloadUrl: line; redacted form is fine — never the info page URL, which fails)' },
      magnetUrl: { type: 'string', description: 'Prowlarr magnet link from prowlarr_search' },
      title: { type: 'string', description: 'Display title for the acquisition' },
      waitMs: { type: 'integer', description: `Inline wait budget in ms (default ${config.defaultWaitMs}, max ${config.maxWaitMs}; 0 returns after submit)` },
    },
    output: {
      schema: downloadResultSchema,
      render: (_args, value) => [{ type: 'text', text: formatDownload(value as DownloadResult, statusName, pendingName) }],
      presentationMeta: (_args, value) => {
        const result = value as DownloadResult
        return { state: result.state, files: result.files.length }
      },
    },
    timeoutMs: config.maxWaitMs + 60_000,
    // No isConcurrencySafe: submit mutates (queues a download), so parallel
    // identical submits must serialize instead of racing the attempt ledger.
    presentCall: args => ({
      card: 'generic',
      title: `Download ${(args as { title?: string }).title ?? (args as { magnet?: string }).magnet ?? (args as { url?: string }).url ?? (args as { downloadUrl?: string }).downloadUrl ?? 'download'}`,
      kind: 'execute',
    }),
    async execute(args, exec) {
      hooks?.ensureSubmitHook?.()
      const input = args as {
        magnet?: string; url?: string; ref?: string; downloadUrl?: string; magnetUrl?: string; title?: string; waitMs?: number
      }
      if (input.waitMs !== undefined && (!Number.isInteger(input.waitMs) || input.waitMs < 0)) {
        invalid('waitMs must be a non-negative integer')
      }
      console.log(`[${submitName}] called ${describeDownloadSource(input)}`)
      const submitted: DownloadResult = await service.submit(
        {
          ...(input.magnet !== undefined ? { magnet: input.magnet } : {}),
          ...(input.url !== undefined ? { url: input.url } : {}),
          ...(input.ref !== undefined ? { ref: input.ref } : {}),
          ...(input.downloadUrl !== undefined ? { downloadUrl: input.downloadUrl } : {}),
          ...(input.magnetUrl !== undefined ? { magnetUrl: input.magnetUrl } : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.waitMs !== undefined ? { waitMs: Math.min(input.waitMs, config.maxWaitMs) } : {}),
        },
        exec.signal,
        sessionIdOf(exec),
      )
      console.log(`[${submitName}] done id=${submitted.id} state=${submitted.state} files=${submitted.files.length}${submitted.error !== undefined ? ` error=${submitted.error.slice(0, 120)}` : ''}`)
      return submitted
    },
  })

  const status = defineTool({
    name: statusName,
    description: [
      'Check on a download started by',
      `${submitName}. Finalizes (selects and imports content files) when the download completes.`,
      'Handles persist across restarts; terminal states replay their stored result.',
      `Download ids are session-scoped: another session's id reports as unknown. If you lost your id, call ${pendingName} instead of guessing it.`,
    ].join(' '),
    parameters: {
      id: { type: 'string', required: true, description: 'Download id returned by download_file (or list_downloads)' },
    },
    output: {
      schema: downloadResultSchema,
      render: (_args, value) => [{ type: 'text', text: formatDownload(value as DownloadResult, statusName, pendingName) }],
    },
    timeoutMs: config.clientTimeoutMs + 60_000,
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', title: `Download status ${(args as { id?: string }).id ?? ''}`, kind: 'read' }),
    async execute(args, exec) {
      const handle = (args as { id?: string }).id ?? ''
      if (handle === '') invalid('id must not be empty (use the id returned by download_file, or list_downloads to find it)')
      const result: DownloadResult = await service.status(handle, exec.signal, sessionIdOf(exec))
      console.log(`[${statusName}] id=${handle} state=${result.state} progress=${result.progress} files=${result.files.length}`)
      return result
    },
  })

  const pending = defineTool({
    name: pendingName,
    description: [
      'Rediscover pending downloads owned by THIS session without the exact id.',
      'Call this when you lost a download id (compaction, long context, restart), when a turn was cancelled, or when you are unsure what is still downloading.',
      'Returns every non-terminal (queued/downloading) acquisition for this session, newest first, with fresh backend progress; terminal work is never listed.',
      `Poll the matching download with ${statusName}. When several are pending, pick by title — never guess. Another session's downloads are never listed.`,
    ].join(' '),
    parameters: {},
    output: {
      schema: pendingListSchema,
      render: (_args, value) => [{ type: 'text', text: formatPending(value as PendingList, statusName) }],
      presentationMeta: (_args, value) => ({ pending: (value as PendingList).pending.length }),
    },
    timeoutMs: config.clientTimeoutMs + 60_000,
    isConcurrencySafe: () => true,
    presentCall: () => ({ card: 'generic', title: 'Pending downloads', kind: 'read' }),
    async execute(_args, exec) {
      const list: PendingList = await service.pending(sessionIdOf(exec), Date.now(), exec.signal)
      console.log(`[${pendingName}] pending=${list.pending.length}`)
      return list
    },
  })

  return [submit, status, pending]
}

/**
 * Completion-watcher wiring (push, host-driven): with `ctx.agents`
 * present, wake each owning session when its download reaches a terminal
 * state, and re-inject recently-terminal results when a session is
 * (re)created. Without the seam or with `watcherPollMs: 0`, pull carries
 * the work. No step here depends on the model remembering, being told to
 * poll, or choosing to plan: the host finalizes, the host wakes.
 * @param ctx - plugin context (sees `tools`, optionally `agents`).
 * @param service - acquisition service.
 * @param resolved - resolved config.
 * @returns the watcher (for disposal/diagnostics), or `undefined` when dormant.
 */
export function startWatcher(ctx: Context, service: DownloadService, resolved: ResolvedConfig): { stop(): void } | undefined {
  if (resolved.watcherPollMs <= 0) {
    console.log('[tool-download] completion watcher disabled (watcherPollMs=0); pull (status/pending) carries all work')
    return undefined
  }
  // `ctx.agents` is optional: bundles stay isolated. Without an agent
  // stack there is no session to wake and pull alone carries the work —
  // by scope, not by degradation (same pattern as the exactly-once hook
  // above — never an `inject` requirement).
  const get = (name: string): unknown => {
    try {
      const reflected = (ctx as unknown as { reflect?: { get?: (n: string) => unknown } }).reflect?.get?.(name)
      if (reflected !== undefined && reflected !== null) return reflected
      return (ctx as unknown as { get?: (n: string) => unknown }).get?.(name)
    } catch {
      return undefined
    }
  }
  const agents = get('agents') as { get: (id: string) => { followup?: (msg: unknown) => unknown } | undefined } | undefined
  if (agents === undefined || agents === null || typeof agents.get !== 'function') {
    console.log('[tool-download] completion watcher off (no agents seam); pull (status/pending) carries all work')
    return undefined
  }
  const wake = async (sessionId: string, text: string): Promise<void> => {
    const agent = agents.get(sessionId) as { followup?: (msg: unknown) => unknown } | undefined
    if (agent === undefined || typeof agent.followup !== 'function') return
    // The wake is built through the llm seam's own constructor. Without
    // it there is nothing valid to send, so log loudly and skip — never
    // hand the agent a hand-rolled message that skips validation.
    let message: unknown
    const llm = get('llm') as { createUserMessage?: (input: { content: unknown; source: unknown }) => unknown } | undefined
    if (llm !== undefined && typeof llm.createUserMessage === 'function') {
      message = llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    } else {
      try {
        const mod = (await import('@deepseek-ai/dsh-llm')) as { createUserMessage?: (input: { content: unknown; source: unknown }) => unknown }
        if (typeof mod.createUserMessage !== 'function') throw new Error('dsh-llm has no createUserMessage')
        message = mod.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
      } catch (error) {
        console.error(`[tool-download] cannot wake session ${sessionId} (no llm seam): ${error instanceof Error ? error.message : String(error)}`)
        return
      }
    }
    await agent.followup(message)
  }
  // Import the watcher lazily so test mounts without agents never pay for it.
  void import('./watcher.ts').then(({ PendingWatcher }) => {
    const watcher = new PendingWatcher(service, wake, { pollMs: resolved.watcherPollMs })
    watcher.start()
    // Resume recovery: a (re)created session gets its downloads that
    // completed while it was away — injected by the host, not polled.
    try {
      const on = (ctx as unknown as { on?: (name: string, fn: (...args: never[]) => unknown) => void }).on?.bind(ctx)
      if (typeof on === 'function') {
        on('agent/created', (payload: unknown) => {
          const id = (payload as { agent?: { id?: unknown } } | undefined)?.agent?.id
          if (id === undefined || id === null) return undefined
          return watcher.wakeRecentTerminals(String(id))
        })
      }
    } catch (error) {
      console.warn(`[tool-download] no agent/created seam; resume re-injection off: ${error instanceof Error ? error.message : String(error)}`)
    }
  }).catch((error: unknown) => {
    console.error(`[tool-download] completion watcher failed to start: ${error instanceof Error ? error.message : String(error)}`)
  })
  return undefined
}

/**
 * Register the acquisition tools.
 * @param ctx - plugin context carrying `ctx.tools`.
 * @param config - validated configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const environment = launchEnvironmentOf(ctx)
  // A blank variable counts as unset so an exported-but-empty value cannot blank a default.
  const resolved = resolveConfig(config, (varName) => {
    const value = environment.get(varName)?.value
    return value !== undefined && value !== '' ? value : undefined
  })
  if (resolved.qbittorrentUrl === '' && resolved.transmissionUrl === '') {
    console.warn('[tool-download] no torrent client configured (qbittorrentUrl/transmissionUrl); magnet and .torrent submits will fail with DOWNLOAD_NO_BACKEND')
  }
  const service = createService(resolved)
  // Exactly-once: the submit read-back hook registers lazily from the
  // submit path (mount-order-proof); unguarded mounts simply skip it. The
  // registration is process-lifetime, like the tools themselves.
  const submitName = `${resolved.toolPrefix}_file`
  let submitHooked = false
  const ensureSubmitHook = (): void => {
    if (submitHooked) return
    const guard = ctx.reflect.get('exactlyOnce') as
      | { registerCheck?: (name: string, fn: (check: CheckContext) => Promise<CheckDecision>) => () => void }
      | undefined
    if (guard === null || guard === undefined || typeof guard.registerCheck !== 'function') return
    guard.registerCheck(submitName, check => service.checkSubmit(check.args))
    submitHooked = true
  }
  for (const tool of createTools(service, resolved, { ensureSubmitHook })) ctx.tools.register(tool)
  // Host-driven completion (push): active with the agents seam; without
  // it pull (status/pending) carries all work (see startWatcher).
  void startWatcher(ctx, service, resolved)
}
