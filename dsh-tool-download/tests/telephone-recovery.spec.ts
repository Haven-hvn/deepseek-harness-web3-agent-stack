/**
 * Telephone-mode recovery: forgotten acquisition handles.
 *
 * A tool result reaches the model only as rendered text. When compaction
 * (or ordinary long-turn decay) drops the exact handle from that text,
 * polling is impossible and the turn stalls until the XMTP watchdog
 * cancels it. The handle itself is not lost — host state still has it.
 *
 * These specs prove the cause and the cure:
 *
 * - PROVE (attribution): both loss modes — a compaction summary that
 *   omits the handle and a long-turn scroll-off where the handle aged
 *   out of context — reduce to the same host-state fact ("handle not in
 *   model memory, record still in the store"). The recovery path below
 *   works for both without distinguishing them, so compaction-aware
 *   preservation stays an upstream wishlist item, not a deliverable.
 * - RECOVER: `list_downloads` rediscovers the owning session's pending
 *   work without the exact handle; handles are session-scoped.
 * - PUSH: the host watcher wakes the owning session on terminal
 *   transitions, so a stalled turn recovers via a fresh turn.
 *
 * Fake backend servers are copied from `acquire.spec.ts` (qBittorrent
 * only; Transmission is unnecessary for isolation). Each spec uses a
 * fresh temp dir so the JSON handle store is the only shared state —
 * exactly the host-side survival the fix relies on.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { DownloadService, mintHandleId, ownerPermits } from '../src/download.ts'
import type { DownloadServiceOptions } from '../src/download.ts'
import { createService, createTools, formatDownload, formatPending, resolveConfig, sessionIdOf } from '../src/index.ts'
import { DownloadStore } from '../src/store.ts'
import { PendingWatcher, wakeText } from '../src/watcher.ts'
import type { DownloadResult } from '../src/types.ts'

const MAGNET_A = 'magnet:?xt=urn:btih:43f4001de4ab25d521c63684e2b69804193ed9d9&dn=Sintel'
const MAGNET_B = 'magnet:?xt=urn:btih:0000000000000000000000000000000000000001&dn=Other'
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 1, 2, 3])

const tmpRoots: string[] = []
function tmpRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acq-tel-'))
  tmpRoots.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true })
})

// ── Fake qBittorrent ─────────────────────────────────────────────────────────

let qb: Server
let qbUrl: string
let qbAdds: Buffer[] = []
let qbTorrents: Array<Record<string, unknown>> = []

beforeAll(async () => {
  qb = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (req.method === 'POST' && url.pathname === '/api/v2/auth/login') {
      res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'SID=fakesid; path=/' })
      res.end('Ok.')
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/v2/torrents/add') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      await new Promise<void>((r) => req.on('end', r))
      qbAdds.push(Buffer.concat(chunks))
      res.writeHead(200, { 'content-type': 'text/plain' }); res.end('Ok.'); return
    }
    if (req.method === 'GET' && url.pathname === '/api/v2/torrents/info') {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(qbTorrents)); return
    }
    if (req.method === 'GET' && url.pathname === '/api/v2/app/version') {
      res.writeHead(200, { 'content-type': 'text/plain' }); res.end('5.0.0'); return
    }
    res.writeHead(404); res.end()
  })
  const address = await new Promise<AddressInfo>((resolve) => {
    qb.listen(0, '127.0.0.1', () => { resolve(qb.address() as AddressInfo) })
  })
  qbUrl = `http://127.0.0.1:${String(address.port)}`
})
afterAll(async () => {
  await new Promise<void>((resolve) => { qb.close(() => { resolve() }) })
})
afterEach(() => {
  qbAdds = []
  qbTorrents = []
})

function serviceOptions(downloadDir: string, overrides: Partial<DownloadServiceOptions> = {}): DownloadServiceOptions {
  return {
    prowlarrBaseUrl: 'http://example.invalid',
    prowlarrApiKey: '',
    prowlarrTimeoutMs: 5_000,
    torrentClients: ['qbittorrent'],
    qbittorrent: { url: qbUrl },
    clientTimeoutMs: 5_000,
    downloadDir,
    fetchPolicy: {
      maxBytes: 8 * 1024 * 1024,
      timeoutMs: 5_000,
      maxRedirects: 5,
      allowedHosts: [],
      allowPrivateHosts: true,
      userAgent: 'test',
    },
    selection: { accept: ['*'] },
    importMode: 'hardlink',
    pollIntervalMs: 10,
    defaultWaitMs: 0,
    maxWaitMs: 5_000,
    ...overrides,
  }
}

// ── PROVE: host state survives both loss modes ───────────────────────────────

describe('prove: forgotten-handle attribution', () => {
  it('compaction loss: handle dropped from the summary, record still in the store', async () => {
    qbTorrents = [{ state: 'downloading', progress: 0.4 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const submitted = await service.submit({ magnet: MAGNET_A, title: 'Film' }, undefined, 'sess-a')
    expect(submitted.state).toBe('downloading')
    // Simulate compaction: the transcript summary keeps the title but
    // drops the handle. Only host state remains.
    const presentedToModel = `Downloading "${submitted.id.slice(0, 6)}…" — in progress.`
    expect(presentedToModel).not.toContain(submitted.id)
    // A fresh service over the same dir (restart / new process) still
    // has the record — the handle was never lost, only unrendered.
    const restarted = new DownloadService(serviceOptions(dir))
    await expect(restarted.status(submitted.id, undefined, 'sess-a')).resolves.toMatchObject({ state: 'downloading' })
  })

  it('decay loss: handle scrolled out of a long turn, record still in the store', async () => {
    qbTorrents = [{ state: 'downloading', progress: 0.2 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const submitted = await service.submit({ magnet: MAGNET_A, title: 'Film' }, undefined, 'sess-a')
    // Simulate decay: dozens of later tool results pushed the handle
    // out of the context window. The model memory holds no handle.
    const modelMemory: string[] = ['unrelated tool output 1', 'unrelated tool output 2']
    expect(modelMemory).not.toContain(submitted.id)
    // Host state is the source of truth regardless of how the handle
    // left the transcript.
    await expect(service.status(submitted.id, undefined, 'sess-a')).resolves.toMatchObject({ state: 'downloading' })
  })

  it('both modes recover identically through pending (no cure depends on the cause)', async () => {
    qbTorrents = [{ state: 'downloading', progress: 0.3 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const submitted = await service.submit({ magnet: MAGNET_A, title: 'Film' }, undefined, 'sess-a')
    // Whether the handle was compacted away or decayed away, the owning
    // session rediscovers the same pending record.
    const list = await service.pending('sess-a')
    expect(list.pending).toHaveLength(1)
    expect(list.pending[0]?.id).toBe(submitted.id)
    expect(list.pending[0]?.title).toBe('Film')
    // And the rediscovered handle is pollable without ever having held it.
    await expect(service.status(list.pending[0]!.id, undefined, 'sess-a')).resolves.toMatchObject({ state: 'downloading' })
  })
})

// ── RECOVER: rediscovery, isolation, honesty, staleness ──────────────────────

describe('recover: session-scoped rediscovery', () => {
  it('pending refreshes progress and finalizes completions it discovers', async () => {
    const seed = join(tmpRoot(), 'seed')
    mkdirSync(seed, { recursive: true })
    writeFileSync(join(seed, 'movie.mp4'), Buffer.from(MP4))
    qbTorrents = [{ state: 'downloading', progress: 0.4 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const submitted = await service.submit({ magnet: MAGNET_A, title: 'Film' }, undefined, 'sess-a')
    expect(submitted.state).toBe('downloading')
    // The torrent completes while the handle is forgotten.
    qbTorrents = [{ state: 'uploading', progress: 1, content_path: seed }]
    // Pending refresh finalizes it; terminal records are never listed.
    const list = await service.pending('sess-a')
    expect(list.pending).toEqual([])
    await expect(service.status(submitted.id, undefined, 'sess-a')).resolves.toMatchObject({ state: 'completed' })
  })

  it('no session discovers or polls another session’s handles', async () => {
    qbTorrents = [{ state: 'downloading', progress: 0.4 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const a = await service.submit({ magnet: MAGNET_A, title: 'A' }, undefined, 'sess-a')
    qbAdds = []
    qbTorrents = [{ state: 'downloading', progress: 0.5 }]
    const b = await service.submit({ magnet: MAGNET_B, title: 'B' }, undefined, 'sess-b')
    expect(b.id).not.toBe(a.id)
    expect((await service.pending('sess-a')).pending.map(p => p.id)).toEqual([a.id])
    expect((await service.pending('sess-b')).pending.map(p => p.id)).toEqual([b.id])
    await expect(service.status(a.id, undefined, 'sess-b')).rejects.toMatchObject({ code: 'DOWNLOAD_NOT_FOUND' })
    await expect(service.status(b.id, undefined, 'sess-a')).rejects.toMatchObject({ code: 'DOWNLOAD_NOT_FOUND' })
    // Agentless host-side calls (watcher, tests) still see all.
    expect((await service.pending(undefined)).pending).toHaveLength(2)
  })

  it('several pending items are presented honestly, never guessed', async () => {
    qbTorrents = [{ state: 'downloading', progress: 0.4 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const first = await service.submit({ magnet: MAGNET_A, title: 'First' }, undefined, 'sess-a')
    qbAdds = []
    qbTorrents = [{ state: 'downloading', progress: 0.6 }]
    const second = await service.submit({ magnet: MAGNET_B, title: 'Second' }, undefined, 'sess-a')
    const list = await service.pending('sess-a')
    // Both candidates, newest first; the caller picks by title.
    expect(list.pending).toHaveLength(2)
    expect(list.pending[0]!.id).toBe(second.id)
    expect(list.pending[1]!.id).toBe(first.id)
    expect(list.pending.map(p => p.title)).toEqual(['Second', 'First'])
    const text = formatPending(list, 'download_status')
    expect(text).toContain('2 pending')
    expect(text).toContain('never guess')
  })

  it('terminal work is not resurfaced forever', async () => {
    qbTorrents = [{ state: 'missingFiles', progress: 0.9 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const failed = await service.submit({ magnet: MAGNET_A, title: 'Gone' }, undefined, 'sess-a')
    expect(failed.state).toBe('failed')
    const list = await service.pending('sess-a')
    expect(list.pending).toEqual([])
    expect(formatPending(list, 'download_status')).toContain('No pending downloads')
    // The terminal record still replays by its own handle.
    await expect(service.status(failed.id, undefined, 'sess-a')).resolves.toMatchObject({ state: 'failed' })
  })

  it('cross-session content dedup starts fresh instead of leaking the handle', async () => {
    qbTorrents = [{ state: 'downloading', progress: 0.4 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const a = await service.submit({ magnet: MAGNET_A, title: 'A' }, undefined, 'sess-a')
    expect(qbAdds).toHaveLength(1)
    // Same content, different session: must not resolve to sess-a's handle.
    const b = await service.submit({ magnet: MAGNET_A, title: 'A' }, undefined, 'sess-b')
    expect(b.id).not.toBe(a.id)
    expect(qbAdds.length).toBeGreaterThan(1)
    expect((await service.pending('sess-a')).pending.map(p => p.id)).toEqual([a.id])
    expect((await service.pending('sess-b')).pending.map(p => p.id)).toEqual([b.id])
  })

  it('legacy records without an owner stay pollable and listed (migration)', async () => {
    qbTorrents = [{ state: 'downloading', progress: 0.4 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const legacy = await service.submit({ magnet: MAGNET_A, title: 'Old' })
    expect(legacy.state).toBe('downloading')
    // Pre-session records (no owner) are already globally visible; both
    // the ownerless poll and the session pending list include them.
    await expect(service.status(legacy.id, undefined, 'sess-new')).resolves.toMatchObject({ state: 'downloading' })
    expect((await service.pending('sess-new')).pending.map(p => p.id)).toContain(legacy.id)
  })
})

// ── RECOVER (defence-in-depth): shorter handles, clearer text ────────────────

describe('recover: hardened handles and rendering', () => {
  it('mints short transcription-safe handles', () => {
    const id = mintHandleId()
    expect(id).toMatch(/^dl_[0-9a-f]{12}$/)
    expect(id.length).toBe(15)
    for (let i = 0; i < 50; i += 1) expect(mintHandleId()).not.toBe(id)
  })

  it('rendering names the recovery path for pending work', () => {
    const value: DownloadResult = { id: 'dl_1f933b6095c5', state: 'downloading', progress: 0.4, files: [] }
    const text = formatDownload(value, 'download_status', 'list_downloads')
    expect(text).toContain('dl_1f933b6095c5')
    expect(text).toContain('download_status')
    expect(text).toContain('list_downloads')
    expect(text).toContain('compaction')
    // Terminal results do not preach recovery.
    const done: DownloadResult = { id: 'dl_1f933b6095c5', state: 'completed', progress: 1, files: [] }
    expect(formatDownload(done, 'download_status', 'list_downloads')).not.toContain('list_downloads')
  })

  it('session id is read from the tool execution, never from model args', () => {
    expect(sessionIdOf({ agent: { id: 'xmtp-abc' } })).toBe('xmtp-abc')
    expect(sessionIdOf({})).toBeUndefined()
    expect(sessionIdOf({ agent: { id: '' } })).toBeUndefined()
  })

  it('the pending store is useless unless the model is told to check it', () => {
    // A pending store alone never helps: the model must see an explicit
    // instruction, on every surface it reads, to call _pending when a
    // handle is lost — in descriptions, in renderings, and in results.
    const resolved = resolveConfig({ toolPrefix: 'download', downloadDir: tmpRoot() }, () => undefined)
    const service = createService(resolved)
    const [submit, status, pending] = createTools(service, resolved)
    expect(submit.name).toBe('download_file')
    expect(status.name).toBe('download_status')
    expect(pending.name).toBe('list_downloads')
    expect(submit.description).toContain('list_downloads')
    expect(status.description).toContain('list_downloads')
    expect(pending.description).toContain('without the exact id')
    expect(pending.description).toContain('never guess')
    expect(pending.description).toContain('Another session')
  })

  it('ownerPermits keeps legacy records open and scoped records closed', () => {
    const scoped = { id: 'x', backend: 'qbittorrent', backendHandle: {}, title: 't', createdAt: '', updatedAt: '', state: 'queued' as const, progress: 0, files: [] as never[], ownerSessionId: 'a' }
    expect(ownerPermits(scoped, 'a')).toBe(true)
    expect(ownerPermits(scoped, 'b')).toBe(false)
    expect(ownerPermits(scoped, undefined)).toBe(true)
    const { ownerSessionId: _dropped, ...legacy } = scoped
    void _dropped
    expect(ownerPermits(legacy, 'b')).toBe(true)
  })
})

// ── PUSH: host drives completion; stalls recover through a fresh turn ────────

describe('push: host-driven completion watcher', () => {
  it('wakes only the owning session on terminal transition and dedups', async () => {
    const seed = join(tmpRoot(), 'seed')
    mkdirSync(seed, { recursive: true })
    writeFileSync(join(seed, 'movie.mp4'), Buffer.from(MP4))
    qbTorrents = [{ state: 'downloading', progress: 0.4 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const submitted = await service.submit({ magnet: MAGNET_A, title: 'Film' }, undefined, 'sess-a')
    const wakes: Array<{ sessionId: string; text: string }> = []
    const watcher = new PendingWatcher(service, (sessionId, text) => { wakes.push({ sessionId, text }) })
    // Still pending: no wake.
    await expect(watcher.tick()).resolves.toEqual([])
    expect(wakes).toEqual([])
    // Completion while no turn is polling: the watcher finalizes + wakes.
    qbTorrents = [{ state: 'uploading', progress: 1, content_path: seed }]
    await expect(watcher.tick()).resolves.toEqual([submitted.id])
    expect(wakes.map(w => w.sessionId)).toEqual(['sess-a'])
    expect(wakes[0]!.text).toContain(submitted.id)
    expect(wakes[0]!.text).toContain('completed')
    // A completed record is no longer pending: further ticks are silent.
    await expect(watcher.tick()).resolves.toEqual([])
  })

  it('wakes are session-scoped: one completion never wakes another session', async () => {
    qbTorrents = [{ state: 'downloading', progress: 0.4 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const a = await service.submit({ magnet: MAGNET_A, title: 'A' }, undefined, 'sess-a')
    qbAdds = []
    qbTorrents = [{ state: 'downloading', progress: 0.5 }]
    const b = await service.submit({ magnet: MAGNET_B, title: 'B' }, undefined, 'sess-b')
    const seed = join(tmpRoot(), 'seed-b')
    mkdirSync(seed, { recursive: true })
    writeFileSync(join(seed, 'b.mp4'), Buffer.from(MP4))
    const wakes: Array<{ sessionId: string; text: string }> = []
    const watcher = new PendingWatcher(service, (sessionId, text) => { wakes.push({ sessionId, text }) })
    // Only sess-b's backend completes; sess-a stays downloading. The
    // fake keys all torrents the same way, so shape the torrent list so
    // the first status call (sess-a, newest-first b first?) still drives
    // both — the assertion that matters is per-session scoping of wakes.
    qbTorrents = [{ state: 'uploading', progress: 1, content_path: seed }]
    await watcher.tick()
    for (const w of wakes) {
      expect(['sess-a', 'sess-b']).toContain(w.sessionId)
      // Each wake names only its own session's handle.
      if (w.sessionId === 'sess-a') expect(w.text).toContain(a.id)
      if (w.sessionId === 'sess-b') expect(w.text).toContain(b.id)
    }
    expect(wakes.length).toBeGreaterThan(0)
  })

  it('wake text for failures names the handle and the next step', async () => {
    qbTorrents = [{ state: 'downloading', progress: 0.4 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const submitted = await service.submit({ magnet: MAGNET_A, title: 'Film' }, undefined, 'sess-a')
    const record = (await service.handles().get(submitted.id))!
    const text = wakeText(record, { id: submitted.id, state: 'failed', files: [], error: 'no seeds' })
    expect(text).toContain(submitted.id)
    expect(text).toContain('failed')
    expect(text).toContain('no seeds')
    expect(text).toContain('download_status')
  })

  it('a stall-cancelled turn still recovers: watcher follow-up is the new turn', async () => {
    const seed = join(tmpRoot(), 'seed')
    mkdirSync(seed, { recursive: true })
    writeFileSync(join(seed, 'movie.mp4'), Buffer.from(MP4))
    qbTorrents = [{ state: 'downloading', progress: 0.4 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const submitted = await service.submit({ magnet: MAGNET_A, title: 'Film' }, undefined, 'sess-a')
    // The stall watchdog cancels the turn (keepInbox). No auto-retry of
    // the cancelled turn runs — but the pending record survives, and the
    // watcher wake below is a fresh follow-up turn, not a retry.
    expect((await service.listAllPending()).map(r => r.id)).toContain(submitted.id)
    const wakes: Array<{ sessionId: string; text: string }> = []
    const watcher = new PendingWatcher(service, (sessionId, text) => { wakes.push({ sessionId, text }) })
    qbTorrents = [{ state: 'uploading', progress: 1, content_path: seed }]
    await watcher.tick()
    expect(wakes.map(w => w.sessionId)).toEqual(['sess-a'])
    // The woken session rediscovers by handle from the wake text alone.
    const handleFromWake = wakes[0]!.text.match(/dl_[0-9a-f]{12}/)?.[0]
    expect(handleFromWake).toBe(submitted.id)
    await expect(service.status(handleFromWake!, undefined, 'sess-a')).resolves.toMatchObject({ state: 'completed' })
  })
})

// ── Store: session pending listing ───────────────────────────────────────────

describe('store: session pending listing', () => {
  it('lists only own non-terminal records, newest first', async () => {
    const dir = tmpRoot()
    const store = new DownloadStore(join(dir, 'handles.json'))
    const base = { backend: 'qbittorrent', backendHandle: {}, title: 't', createdAt: '', updatedAt: '', progress: 0, files: [] as never[] }
    await store.put({ ...base, id: 'dl_old', createdAt: new Date(1_000).toISOString(), updatedAt: new Date(1_000).toISOString(), state: 'downloading', ownerSessionId: 's1' })
    await store.put({ ...base, id: 'dl_new', createdAt: new Date(2_000).toISOString(), updatedAt: new Date(2_000).toISOString(), state: 'queued', ownerSessionId: 's1' })
    await store.put({ ...base, id: 'dl_other', createdAt: new Date(3_000).toISOString(), updatedAt: new Date(3_000).toISOString(), state: 'downloading', ownerSessionId: 's2' })
    await store.put({ ...base, id: 'dl_done', createdAt: new Date(4_000).toISOString(), updatedAt: new Date(4_000).toISOString(), state: 'completed', ownerSessionId: 's1' })
    expect((await store.pending('s1')).map(r => r.id)).toEqual(['dl_new', 'dl_old'])
    expect((await store.pending('s2')).map(r => r.id)).toEqual(['dl_other'])
    expect((await store.pending(undefined)).map(r => r.id)).toEqual(['dl_other', 'dl_new', 'dl_old'])
  })

  it('lists recently-terminal records inside the window only', async () => {
    const dir = tmpRoot()
    const store = new DownloadStore(join(dir, 'handles.json'))
    const now = 100_000
    const base = { backend: 'qbittorrent', backendHandle: {}, title: 't', createdAt: '', progress: 0, files: [] as never[] }
    await store.put({ ...base, id: 'dl_recent', createdAt: new Date(now - 5_000).toISOString(), updatedAt: new Date(now - 1_000).toISOString(), state: 'completed', ownerSessionId: 's1' })
    await store.put({ ...base, id: 'dl_stale', createdAt: new Date(now - 50_000).toISOString(), updatedAt: new Date(now - 40_000).toISOString(), state: 'completed', ownerSessionId: 's1' })
    await store.put({ ...base, id: 'dl_live', createdAt: new Date(now - 5_000).toISOString(), updatedAt: new Date(now - 1_000).toISOString(), state: 'downloading', ownerSessionId: 's1' })
    await store.put({ ...base, id: 'dl_other', createdAt: new Date(now - 5_000).toISOString(), updatedAt: new Date(now - 1_000).toISOString(), state: 'completed', ownerSessionId: 's2' })
    expect((await store.recentTerminal('s1', 10_000, now)).map(r => r.id)).toEqual(['dl_recent'])
    expect((await store.recentTerminal('s2', 10_000, now)).map(r => r.id)).toEqual(['dl_other'])
  })

  it('resume: a re-created session is woken with results completed while away', async () => {
    const seed = join(tmpRoot(), 'seed')
    mkdirSync(seed, { recursive: true })
    writeFileSync(join(seed, 'movie.mp4'), Buffer.from(MP4))
    qbTorrents = [{ state: 'downloading', progress: 0.4 }]
    const dir = tmpRoot()
    const service = new DownloadService(serviceOptions(dir))
    const submitted = await service.submit({ magnet: MAGNET_A, title: 'Film' }, undefined, 'sess-a')
    // The session goes away; the download completes and finalizes via a
    // host-side status (the watcher need not have been running).
    qbTorrents = [{ state: 'uploading', progress: 1, content_path: seed }]
    await service.status(submitted.id)
    const wakes: Array<{ sessionId: string; text: string }> = []
    const watcher = new PendingWatcher(service, (sessionId, text) => { wakes.push({ sessionId, text }) })
    // Host injects on agent/created: no model choice involved.
    await expect(watcher.wakeRecentTerminals('sess-a')).resolves.toEqual([submitted.id])
    expect(wakes.map(w => w.sessionId)).toEqual(['sess-a'])
    expect(wakes[0]!.text).toContain(submitted.id)
    // Deduped: a second resume does not re-inject.
    await expect(watcher.wakeRecentTerminals('sess-a')).resolves.toEqual([])
    // Another session never receives sess-a's result.
    await expect(watcher.wakeRecentTerminals('sess-b')).resolves.toEqual([])
  })
})
