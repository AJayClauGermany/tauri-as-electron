/**
 * `env(titlebar-area-x | y | width | height)` (Window Controls Overlay) in a
 * page's CSS. WebKit has no such environment variables, so the declarations
 * that use them are rewritten to the `--titlebar-area-*` custom properties
 * the window controls set (./window-controls.js). Without an overlay those
 * are not defined and the declarations take their fallback, as `env()` does
 * in Chromium when the overlay is off.
 */
const ENV = /env\(\s*titlebar-area-(x|y|width|height)\b/g

/** CSS text with `env(titlebar-area-*)` turned into `var(--titlebar-area-*)`. */
export function rewriteTitlebarEnv(text) {
  return String(text).replace(ENV, 'var(--titlebar-area-$1')
}

export function usesTitlebarEnv(text) {
  ENV.lastIndex = 0
  const found = ENV.test(String(text))
  ENV.lastIndex = 0
  return found
}

/** Rewrites the declarations of a CSSOM rule list (and nested ones) in place. */
export function rewriteTitlebarRules(rules) {
  for (const rule of rules ?? []) {
    const style = rule.style
    if (style) {
      for (let i = 0; i < style.length; i++) {
        const name = style[i]
        const value = style.getPropertyValue(name)
        if (usesTitlebarEnv(value)) style.setProperty(name, rewriteTitlebarEnv(value), style.getPropertyPriority(name))
      }
    }
    let nested
    try {
      nested = rule.cssRules
    } catch {
      nested = null
    }
    if (nested) rewriteTitlebarRules(nested)
  }
}

/** A `<style>` element: its text is rewritten (when it uses the variables). */
export function rewriteStyleElement(style) {
  const text = style.textContent ?? ''
  if (usesTitlebarEnv(text)) style.textContent = rewriteTitlebarEnv(text)
}

/** A `<link rel=stylesheet>`: its CSSOM, once loaded (same-origin sheets only). */
export function rewriteLinkedSheet(link) {
  const apply = () => {
    try {
      rewriteTitlebarRules(link.sheet?.cssRules)
    } catch {
      /* cross-origin sheet */
    }
  }
  if (link.sheet) apply()
  else link.addEventListener('load', apply, { once: true })
}
