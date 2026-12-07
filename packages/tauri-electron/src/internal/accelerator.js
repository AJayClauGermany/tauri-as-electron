/**
 * Convert an Electron accelerator ("CommandOrControl+Shift+Z") to the syntax
 * understood by Tauri's menu and global-shortcut parsers. The two are almost
 * identical; only a few modifier/key aliases differ. Keys neither parser
 * knows are dropped with a warning (a menu item with an accelerator Tauri
 * cannot parse is not created at all), and `matchesAccelerator()` tells
 * whether a key event (`before-input-event`'s input) is an accelerator.
 */
import { platform } from '../process.js'
import { warnOnce } from './runtime.js'

const MODIFIERS = {
  commandorcontrol: 'CommandOrControl',
  cmdorctrl: 'CommandOrControl',
  command: 'Command',
  cmd: 'Command',
  control: 'Control',
  ctrl: 'Control',
  alt: 'Alt',
  option: 'Alt',
  altgr: 'Alt',
  shift: 'Shift',
  super: 'Super',
  meta: 'Super',
}

const KEYS = {
  plus: '=',
  return: 'Enter',
  esc: 'Escape',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  volumeup: 'AudioVolumeUp',
  volumedown: 'AudioVolumeDown',
  volumemute: 'AudioVolumeMute',
  medianexttrack: 'MediaTrackNext',
  mediaprevioustrack: 'MediaTrackPrevious',
  mediastop: 'MediaStop',
  mediaplaypause: 'MediaPlayPause',
  numdec: 'NumpadDecimal',
  numadd: 'NumpadAdd',
  numsub: 'NumpadSubtract',
  nummult: 'NumpadMultiply',
  numdiv: 'NumpadDivide',
  capslock: 'CapsLock',
  numlock: 'NumLock',
  scrolllock: 'ScrollLock',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  printscreen: 'PrintScreen',
  backspace: 'Backspace',
  delete: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  space: 'Space',
  tab: 'Tab',
  enter: 'Enter',
  escape: 'Escape',
}
for (let i = 0; i <= 9; i++) KEYS[`num${i}`] = `Numpad${i}`

/** Characters typed with Shift on a US keyboard: Electron takes them as keys, Tauri wants the key and Shift. */
const SHIFTED = { ')': '0', '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ':': ';', '<': ',', _: '-', '>': '.', '?': '/', '~': '`', '{': '[', '|': '\\', '}': ']', '"': "'" }

/** Single characters Tauri (muda, global-hotkey) parses as keys. */
const CHARACTERS = new Set('abcdefghijklmnopqrstuvwxyz0123456789`\\[],=-.\';/')
/** Named keys Tauri parses (lowercase), besides F1-F24. */
const NAMED = new Set([
  'enter', 'escape', 'tab', 'space', 'backspace', 'delete', 'insert', 'home', 'end', 'pageup', 'pagedown',
  'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'capslock', 'numlock', 'scrolllock', 'printscreen', 'pause',
  'audiovolumeup', 'audiovolumedown', 'audiovolumemute', 'mediatracknext', 'mediatrackprevious', 'mediastop', 'mediaplaypause',
  'numpadadd', 'numpadsubtract', 'numpadmultiply', 'numpaddivide', 'numpaddecimal', 'numpadenter', 'numpadequal',
  'contextmenu', 'help',
  ...Array.from({ length: 10 }, (_, i) => `numpad${i}`),
])

function knownKey(key) {
  const lower = key.toLowerCase()
  return (lower.length === 1 && CHARACTERS.has(lower)) || NAMED.has(lower) || /^f([1-9]|1[0-9]|2[0-4])$/.test(lower)
}

/** `accelerator` split into its modifiers (lowercase) and key, as Electron reads it. */
export function parseAccelerator(accelerator) {
  const parts = String(accelerator).split('+')
  const modifiers = []
  let key = ''
  parts.forEach((part, index) => {
    // "CmdOrCtrl++" splits into ['CmdOrCtrl', '', ''] - treat as Plus.
    if (part === '' && index === parts.length - 1) key = 'plus'
    else if (part === '') return
    else if (index < parts.length - 1 && MODIFIERS[part.toLowerCase()]) modifiers.push(MODIFIERS[part.toLowerCase()])
    else key = part
  })
  return { modifiers, key }
}

export function toTauriAccelerator(accelerator) {
  if (!accelerator) return undefined
  const { modifiers, key } = parseAccelerator(accelerator)
  let mapped = KEYS[key.toLowerCase()] ?? key
  if (SHIFTED[mapped]) {
    mapped = SHIFTED[mapped]
    if (!modifiers.includes('Shift')) modifiers.push('Shift')
  }
  if (!knownKey(mapped)) {
    warnOnce(`accelerator:${accelerator}`, `Accelerator "${accelerator}": the key "${key}" is not supported by Tauri; the item has no accelerator.`)
    return undefined
  }
  return [...modifiers, mapped].join('+')
}

/** The DOM `KeyboardEvent#code` / `key` values that are the key of a (Tauri) accelerator. */
function keyMatches(key, input) {
  const lower = key.toLowerCase()
  const code = String(input.code ?? '')
  const pressed = String(input.key ?? '').toLowerCase()
  if (/^[a-z]$/.test(lower)) return code === `Key${lower.toUpperCase()}` || pressed === lower
  if (/^[0-9]$/.test(lower)) return code === `Digit${lower}` || pressed === lower
  if (lower === 'space') return code === 'Space' || pressed === ' '
  if (lower === '=') return code === 'Equal' || pressed === '=' || pressed === '+'
  return pressed === lower || code.toLowerCase() === lower
}

/** Whether a key event (`before-input-event`'s input) is `accelerator`. */
export function matchesAccelerator(accelerator, input, os = platform) {
  if (!accelerator || !input || input.type === 'keyUp') return false
  const tauri = toTauriAccelerator(accelerator)
  if (!tauri) return false
  const parts = tauri.split('+')
  const key = parts.pop()
  const want = { control: false, meta: false, alt: false, shift: false }
  for (const modifier of parts) {
    if (modifier === 'CommandOrControl') want[os === 'darwin' ? 'meta' : 'control'] = true
    else if (modifier === 'Command' || modifier === 'Super') want.meta = true
    else if (modifier === 'Control') want.control = true
    else if (modifier === 'Alt') want.alt = true
    else if (modifier === 'Shift') want.shift = true
  }
  for (const name of Object.keys(want)) if (Boolean(input[name]) !== want[name]) return false
  return keyMatches(key, input)
}
