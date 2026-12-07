/**
 * Runs the page's `beforeunload` handlers, as Electron does before a window
 * closes, and tells whether the page cancelled (`event.returnValue = false`,
 * `event.preventDefault()`, or a non-empty string from `onbeforeunload`).
 * Electron shows no dialog: the window just stays open.
 *
 * Serialized with Function#toString for pages without the renderer bootstrap:
 * it must not use anything outside its own body.
 */
export function runBeforeUnload() {
  let event
  try {
    event = document.createEvent('BeforeUnloadEvent')
    event.initEvent('beforeunload', false, true)
  } catch {
    event = new Event('beforeunload', { cancelable: true })
  }
  window.dispatchEvent(event)
  const value = event.returnValue
  return Boolean(event.defaultPrevented || value === false || (typeof value === 'string' && value !== '' && value !== 'true'))
}
