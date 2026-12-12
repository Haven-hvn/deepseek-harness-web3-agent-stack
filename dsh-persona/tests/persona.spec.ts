import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

// Media-request steering must survive outside Docker: it lives in the
// versioned dsh-persona bundle, in every deployment persona that shadows
// that bundle (its system-prompt row replaces the bundle's whole config),
// and in the tool descriptions themselves (persona-independent).
const PERSONA_FILES = [
  '../cordis.patch.yml', // dsh-persona bundle — the durable, non-Docker home
  '../../docker/profile.patch.yml',
  '../../docker/mausbot/profile.acp.patch.yml',
  '../../native/herald.patch.yml',
]

describe('media-request steering', () => {
  for (const file of PERSONA_FILES) {
    it(`${file} routes listen/play requests to prowlarr_search, not the browser`, async () => {
      const text = await readFile(new URL(file, import.meta.url), 'utf8')
      expect(text).toContain('MEDIA REQUESTS')
      expect(text).toContain('prowlarr_search')
      expect(text).toContain('random <artist> album')
      expect(text).toMatch(/never (say playback|open)/)
      expect(text).toContain('Wikipedia')
      expect(text).toContain('download_file')
      expect(text).toContain('never silently fall back to')
    })
  }

  it('tool descriptions carry the same routing without any persona', async () => {
    const prowlarr = await readFile(new URL('../../../dsh-arrr/dsh-tool-prowlarr/src/index.ts', import.meta.url), 'utf8')
    const acquisition = await readFile(new URL('../../../dsh-arrr/dsh-tool-download/src/index.ts', import.meta.url), 'utf8')
    expect(prowlarr).toContain('FIRST tool for any media request')
    expect(prowlarr).toContain('a random <artist> album')
    expect(acquisition).toContain('how listen/play/watch/read requests are fulfilled')
  })
})
