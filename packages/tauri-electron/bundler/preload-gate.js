/**
 * Per-window preloads (docs/ROADMAP.md E19): every preload is bundled into
 * every renderer page, so each one is wrapped to run only in the windows that
 * asked for it. Its static imports stay at the top (ES modules cannot import
 * conditionally); the rest of its code goes in
 * `if (globalThis.__TAURI_ELECTRON_PRELOAD_RUNS__?.(file, all) !== false) { … }`,
 * which the renderer bootstrap answers (src/renderer/preload-gate.js).
 *
 * A preload that exports something is left as it is (and runs everywhere).
 */
import { init, parse } from 'es-module-lexer'

/** `code` (JavaScript) of the preload `file` (as the plugin's option names it) wrapped, or null when it cannot be. */
export async function gatePreload(code, file, all) {
  await init
  let imports, exports
  try {
    ;[imports, exports] = parse(code)
  } catch {
    return null
  }
  if (exports.length) return null
  const statics = imports.filter((entry) => entry.d === -1 && entry.ss >= 0 && entry.se > entry.ss).sort((a, b) => a.ss - b.ss)
  let head = ''
  let body = ''
  let at = 0
  for (const entry of statics) {
    body += code.slice(at, entry.ss)
    let end = entry.se
    if (code[end] === ';') end++
    head += code.slice(entry.ss, end).replace(/;?\s*$/, ';') + '\n'
    // Keep the line count, so stack traces and source maps stay close.
    body += code.slice(entry.ss, end).replace(/[^\n]/g, '')
    at = end
  }
  body += code.slice(at)
  const test = `globalThis.__TAURI_ELECTRON_PRELOAD_RUNS__?.(${JSON.stringify(file)}, ${JSON.stringify(all)}) !== false`
  return `${head}if (${test}) {\n${body}\n}\n`
}
