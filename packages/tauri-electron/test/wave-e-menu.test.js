// Roadmap wave E, E13: menu fidelity. Template ordering (before / after /
// group containment, separators), `visible` changed after the menu is built,
// accelerators of hidden items, and accelerators Tauri cannot parse.
import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'

const state = vi.hoisted(() => ({ ops: [], windows: [] }))

vi.mock('@tauri-apps/api/menu', () => {
  const kind = (name) => ({
    new: async (options) => {
      const native = {
        kind: name,
        options,
        items: [...(options.items ?? [])],
        async insert(item, position) { state.ops.push(['insert', options.text ?? name, item.options.text ?? item.kind, position]); this.items.splice(position, 0, item) },
        async remove(item) { state.ops.push(['remove', options.text ?? name, item.options.text ?? item.kind]); this.items.splice(this.items.indexOf(item), 1) },
        async setAsAppMenu() {},
        async setText() {},
        async setEnabled() {},
      }
      return native
    },
  })
  return { Menu: kind('Menu'), MenuItem: kind('MenuItem'), Submenu: kind('Submenu'), PredefinedMenuItem: kind('PredefinedMenuItem'), CheckMenuItem: kind('CheckMenuItem'), IconMenuItem: kind('IconMenuItem') }
})
vi.mock('../src/main/browser-window.js', () => ({
  BrowserWindow: {
    getAllWindows: () => state.windows,
    getFocusedWindow: () => state.windows[0] ?? null,
    fromWebContents: (contents) => state.windows.find((win) => win.webContents === contents) ?? null,
  },
}))

const { Menu, MenuItem } = await import('../src/main/menu.js')
const { toTauriAccelerator, matchesAccelerator } = await import('../src/internal/accelerator.js')
const { sortMenuItems, removeExtraSeparators } = await import('../src/internal/menu-sort.js')

const labels = (menu) => menu.items.map((item) => (item.type === 'separator' ? '-' : item.label))

describe('E13: template ordering', () => {
  it('moves items before / after others in their group', () => {
    const menu = Menu.buildFromTemplate([
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B', before: ['a'] },
      { id: 'c', label: 'C' },
      { id: 'd', label: 'D', after: ['c'] },
      { id: 'e', label: 'E', after: ['a'] },
    ])
    const order = labels(menu)
    expect(order.indexOf('B')).toBeLessThan(order.indexOf('A'))
    expect(order.indexOf('E')).toBeGreaterThan(order.indexOf('A'))
    expect(order.indexOf('D')).toBeGreaterThan(order.indexOf('C'))
  })

  it("matches Electron's documented examples", () => {
    // docs/api/menu.md, "Examples": before / after across separators merge the groups.
    const sorted = sortMenuItems([{ id: '1', label: 'one' }, { id: '2', label: 'two', before: ['1'] }])
    expect(sorted.map((i) => i.label)).toEqual(['two', 'one'])
    const groups = sortMenuItems([
      { id: '1', label: 'one', afterGroupContaining: ['2'] },
      { type: 'separator' },
      { id: '2', label: 'two' },
      { id: '3', label: 'three' },
    ])
    expect(groups.map((i) => i.label ?? '-')).toEqual(['two', 'three', '-', 'one'])
    const before = sortMenuItems([
      { id: '1', label: 'one' },
      { type: 'separator' },
      { id: '3', label: 'three', beforeGroupContaining: ['1'] },
      { id: '4', label: 'four' },
    ])
    expect(before.map((i) => i.label ?? '-')).toEqual(['three', 'four', '-', 'one'])
  })

  it('folds separators at the ends and next to each other', () => {
    const items = removeExtraSeparators([{ type: 'separator' }, { label: 'a' }, { type: 'separator' }, { type: 'separator' }, { label: 'b' }, { type: 'separator' }])
    expect(items.map((i) => i.label ?? '-')).toEqual(['a', '-', 'b'])
    expect(labels(Menu.buildFromTemplate([{ type: 'separator' }, { label: 'x' }]))).toEqual(['x'])
  })

  it('sorts submenus too and rejects invalid templates', () => {
    const menu = Menu.buildFromTemplate([{ label: 'File', submenu: [{ id: 'q', label: 'Quit' }, { label: 'Open', before: ['q'] }] }])
    expect(labels(menu.items[0].submenu)).toEqual(['Open', 'Quit'])
    expect(() => Menu.buildFromTemplate([{ click() {} }])).toThrow(TypeError)
    expect(() => Menu.buildFromTemplate([null])).toThrow(TypeError)
  })
})

describe('E13: visible after the menu is built', () => {
  it('removes and re-inserts the native item at its position', async () => {
    const menu = Menu.buildFromTemplate([
      { label: 'Edit', submenu: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two', visible: false }, { type: 'separator' }, { id: 'three', label: 'Three' }] },
    ])
    const native = await menu._build()
    const submenu = native.items[0]
    expect(submenu.items.map((i) => i.options.text ?? i.kind)).toEqual(['One', 'PredefinedMenuItem', 'Three'])
    state.ops.length = 0
    menu.getMenuItemById('two').visible = true
    await menu.items[0].submenu._ops
    expect(state.ops).toEqual([['insert', 'Edit', 'Two', 1]])
    expect(submenu.items.map((i) => i.options.text ?? i.kind)).toEqual(['One', 'Two', 'PredefinedMenuItem', 'Three'])
    menu.getMenuItemById('one').visible = false
    await menu.items[0].submenu._ops
    expect(state.ops.at(-1)).toEqual(['remove', 'Edit', 'One'])
    expect(submenu.items.map((i) => i.options.text ?? i.kind)).toEqual(['Two', 'PredefinedMenuItem', 'Three'])
  })

  it('a menu not built yet just leaves the item out', async () => {
    const menu = Menu.buildFromTemplate([{ label: 'A' }, { label: 'B' }])
    menu.items[1].visible = false
    const native = await menu._build()
    expect(native.items.map((i) => i.options.text)).toEqual(['A'])
  })
})

describe('E13: accelerators', () => {
  it('maps more of Electronʼs key names and drops the ones Tauri cannot parse', () => {
    expect(toTauriAccelerator('CmdOrCtrl+numadd')).toBe('CommandOrControl+NumpadAdd')
    expect(toTauriAccelerator('Ctrl+num5')).toBe('Control+Numpad5')
    expect(toTauriAccelerator('Shift+PageDown')).toBe('Shift+PageDown')
    expect(toTauriAccelerator('Ctrl+!')).toBe('Control+Shift+1')
    expect(toTauriAccelerator('Shift+?')).toBe('Shift+/')
    expect(toTauriAccelerator('F24')).toBe('F24')
    expect(toTauriAccelerator('Ctrl+Space')).toBe('Control+Space')
    expect(toTauriAccelerator('Ctrl+Hyperdrive')).toBeUndefined()
  })

  it('matches key events', () => {
    const key = (key, code, mods = {}) => ({ type: 'keyDown', key, code, control: false, meta: false, alt: false, shift: false, ...mods })
    expect(matchesAccelerator('CmdOrCtrl+K', key('k', 'KeyK', { control: true }), 'linux')).toBe(true)
    expect(matchesAccelerator('CmdOrCtrl+K', key('k', 'KeyK', { meta: true }), 'darwin')).toBe(true)
    expect(matchesAccelerator('CmdOrCtrl+K', key('k', 'KeyK', { control: true, shift: true }), 'linux')).toBe(false)
    expect(matchesAccelerator('F5', key('F5', 'F5'), 'linux')).toBe(true)
    expect(matchesAccelerator('Ctrl+Plus', key('+', 'Equal', { control: true }), 'linux')).toBe(true)
    expect(matchesAccelerator('Alt+Up', key('ArrowUp', 'ArrowUp', { alt: true }), 'linux')).toBe(true)
    expect(matchesAccelerator('Alt+Up', { ...key('ArrowUp', 'ArrowUp', { alt: true }), type: 'keyUp' }, 'linux')).toBe(false)
  })

  it('hidden items keep their accelerators', async () => {
    const webContents = new EventEmitter()
    state.windows.push({ webContents, _menu: null })
    const click = vi.fn()
    const menu = Menu.buildFromTemplate([{ label: 'Dev', submenu: [{ label: 'Secret', accelerator: 'Ctrl+Shift+K', visible: false, click }] }])
    Menu.setApplicationMenu(menu)
    expect(webContents.listenerCount('before-input-event')).toBe(1)
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
    webContents.emit('before-input-event', event, { type: 'keyDown', key: 'K', code: 'KeyK', control: true, shift: true, alt: false, meta: false })
    expect(click).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(true)
    // Shown again: the native menu has the accelerator, nothing to listen to.
    menu.items[0].submenu.items[0].visible = true
    expect(webContents.listenerCount('before-input-event')).toBe(0)
    state.windows.length = 0
  })

  it('an item with an unknown key is still created, without the accelerator', async () => {
    const item = new MenuItem({ label: 'Odd', accelerator: 'Ctrl+Hyperdrive' })
    const native = await item._build()
    expect(native.options.accelerator).toBeUndefined()
  })
})
