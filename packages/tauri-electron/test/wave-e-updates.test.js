// Roadmap wave E, E14: autoUpdater.setFeedURL() at runtime and the
// update-electron-app alias. tauri-plugin-electron and the updater plugin are fakes.
import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ commands: [], checks: [] }))

vi.mock('@tauri-apps/plugin-updater', () => ({
  check: vi.fn(async (options) => (state.checks.push(options), null)),
  Update: class {
    constructor(metadata) {
      Object.assign(this, metadata)
    }
    async download() {}
    async install() {}
  },
}))
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn(async () => {}) }))
vi.mock('../src/internal/native.js', async (importOriginal) => ({
  ...(await importOriginal()),
  hasNativePlugin: () => true,
  hasFeature: () => true,
  async native(command, args) {
    state.commands.push({ command, args })
    return state.onCommand?.(command, args) ?? null
  },
}))

const { autoUpdater } = await import('../src/main/auto-updater.js')
const { feedURL, parseInterval, UpdateSourceType } = await import('../src/main/update-electron-app.js')
const shared = (await import('../bundler/shared.cjs')).default

describe('E14: autoUpdater.setFeedURL', () => {
  it('checks the feed URL instead of the configured endpoints', async () => {
    autoUpdater.setFeedURL({ url: 'https://example.com/{{target}}/latest.json', headers: { 'X-Token': 'a' } })
    state.onCommand = (command) => (command === 'check_update_feed' ? { rid: 7, version: '2.0.0', currentVersion: '1.0.0', body: 'notes', date: '2026-01-01T00:00:00Z' } : null)
    const downloaded = new Promise((resolve) => autoUpdater.once('update-downloaded', (...args) => resolve(args)))
    await autoUpdater.checkForUpdates()
    const [, notes, version, , url] = await downloaded
    expect(state.commands.at(-1)).toEqual({ command: 'check_update_feed', args: { endpoints: ['https://example.com/{{target}}/latest.json'], headers: [['X-Token', 'a']] } })
    expect([notes, version, url]).toEqual(['notes', '2.0.0', 'https://example.com/{{target}}/latest.json'])
    expect(state.checks).toEqual([])
  })
})

describe('E14: update-electron-app', () => {
  it('finds the latest.json of the GitHub release or of a static store', () => {
    expect(feedURL({ repo: 'me/app' })).toBe('https://github.com/me/app/releases/latest/download/latest.json')
    expect(feedURL({}, 'pkg/repo')).toBe('https://github.com/pkg/repo/releases/latest/download/latest.json')
    expect(feedURL({ updateSource: { type: UpdateSourceType.ElectronPublicUpdateService, repo: 'x/y' } })).toContain('/x/y/')
    expect(feedURL({ updateSource: { type: UpdateSourceType.StaticStorage, baseUrl: 'https://cdn.example/app/' } })).toBe('https://cdn.example/app/latest.json')
    expect(() => feedURL({}, undefined)).toThrow(/repository/)
  })

  it('parses update intervals', () => {
    expect(parseInterval('10 minutes')).toBe(600000)
    expect(parseInterval('1 hour')).toBe(3600000)
    expect(parseInterval('5m')).toBe(300000)
    expect(parseInterval('soon')).toBeNaN()
  })

  it("reads the repository from package.json", () => {
    expect(shared.githubRepository({ type: 'git', url: 'git+https://github.com/owner/name.git' })).toBe('owner/name')
    expect(shared.githubRepository('owner/name')).toBe('owner/name')
    expect(shared.githubRepository('https://gitlab.com/a/b')).toBeNull()
  })
})
