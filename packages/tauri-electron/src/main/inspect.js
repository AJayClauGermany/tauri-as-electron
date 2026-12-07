/**
 * Debugging the main process (docs/ROADMAP.md E10). There is no Node
 * inspector: the hidden `electron-main` window's devtools are the debugger.
 * With `--inspect` (or `TAURI_ELECTRON_INSPECT=1`) tauri-plugin-electron opens
 * them at start-up; with `--inspect-brk` (or `TAURI_ELECTRON_INSPECT=brk`)
 * the main script also stops at a `debugger` statement before its first line,
 * once the devtools are there to stop it (waited for up to 15 s).
 *
 * Imported by the bundler plugins' main entry, before the main script.
 */
import { bridgeUrl } from '../internal/native.js'

function request(query = '') {
  const xhr = new XMLHttpRequest()
  xhr.open('GET', bridgeUrl('inspect') + query, false)
  xhr.send(null)
  return xhr.status === 200 ? JSON.parse(xhr.responseText) : null
}

/** Runs `pause` (a function holding a `debugger` statement) until it stops in the debugger. */
export function breakWhenAttached(pause, wait, limit = 15_000) {
  const started = Date.now()
  while (Date.now() - started < limit) {
    const before = Date.now()
    pause()
    // A statement that stopped took the time the developer spent there.
    if (Date.now() - before > 50) return true
    wait(250)
  }
  return false
}

export function startInspector() {
  let answer
  try {
    answer = request()
  } catch {
    return null // no tauri-plugin-electron
  }
  if (!answer?.inspect) return answer
  if (answer.brk && answer.devtools) {
    console.info('[tauri-electron] --inspect-brk: waiting for the devtools of the main process (electron-main)…')
    const stopped = breakWhenAttached(
      () => {
        // eslint-disable-next-line no-debugger
        debugger // --inspect-brk: resume to run the main script.
      },
      (ms) => {
        try {
          request(`?wait=${ms}`)
        } catch {
          /* keep trying */
        }
      },
    )
    if (!stopped) console.warn('[tauri-electron] --inspect-brk: the devtools did not stop at the breakpoint; the main script runs on.')
  }
  return answer
}

startInspector()
