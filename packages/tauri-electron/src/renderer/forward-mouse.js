/**
 * `win.setIgnoreMouseEvents(true, { forward: true })` (docs/ROADMAP.md E16):
 * the window lets clicks through, but the page still sees the pointer move.
 * The main process follows the cursor and sends its position; here it
 * becomes `mousemove`, and `mouseover` / `mouseout` / `mouseenter` /
 * `mouseleave` when the element under it changes, so the tutorial's pattern
 * (stop ignoring on `mouseenter`) works. They are synthetic events
 * (`isTrusted` is false).
 */
export function createMouseForwarder(doc = document, win = window) {
  let hovered = null
  const chain = (element) => {
    const list = []
    for (let el = element; el && el.nodeType === 1; el = el.parentElement) list.push(el)
    return list
  }
  return ({ x = 0, y = 0, leave = false, reset = false } = {}) => {
    if (reset) {
      hovered = null
      return
    }
    const target = leave ? null : doc.elementFromPoint(x, y)
    const init = { clientX: x, clientY: y, screenX: x, screenY: y, bubbles: true, cancelable: true, view: win }
    if (target !== hovered) {
      const before = chain(hovered)
      const after = chain(target)
      if (hovered) hovered.dispatchEvent(new MouseEvent('mouseout', { ...init, relatedTarget: target }))
      for (const el of before) if (!after.includes(el)) el.dispatchEvent(new MouseEvent('mouseleave', { ...init, bubbles: false, relatedTarget: target }))
      const previous = hovered
      hovered = target
      if (target) target.dispatchEvent(new MouseEvent('mouseover', { ...init, relatedTarget: previous }))
      for (const el of after.reverse()) if (!before.includes(el)) el.dispatchEvent(new MouseEvent('mouseenter', { ...init, bubbles: false, relatedTarget: previous }))
    }
    if (target) target.dispatchEvent(new MouseEvent('mousemove', init))
  }
}
