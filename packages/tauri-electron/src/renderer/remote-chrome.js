/**
 * Window chrome for pages without the renderer bootstrap (remote pages in a
 * BrowserWindow, docs/ROADMAP.md E6): `-webkit-app-region: drag` areas,
 * the window controls of `titleBarOverlay`, the `--titlebar-area-*`
 * variables and `env(titlebar-area-*)`.
 *
 * The main process hands `remoteChromeScript(config)` to tauri-plugin-electron
 * as an initialization script of frameless windows; Rust grants that one
 * window's webview the window commands it calls (dragging, minimize,
 * maximize, close) on remote origins. The script stays out of pages that run
 * the bootstrap (the app's own pages, trusted origins), which do all this
 * themselves.
 *
 * `remoteChrome` is serialized with Function#toString: it must not use
 * anything outside its own body.
 */
export function remoteChrome(config) {
  if (window.top !== window || window.__TAURI_ELECTRON_REMOTE_CHROME__) return
  Object.defineProperty(window, '__TAURI_ELECTRON_REMOTE_CHROME__', { value: true })

  const invoke = (cmd) => {
    try {
      const internals = window.__TAURI_INTERNALS__
      return Promise.resolve(internals.invoke(cmd, { label: internals.metadata.currentWindow.label })).catch(() => undefined)
    } catch {
      return Promise.resolve(undefined)
    }
  }

  // --- env(titlebar-area-*) → var(--titlebar-area-*) ---------------------------------
  const ENV = /env\(\s*titlebar-area-(x|y|width|height)\b/g
  const rewrite = (text) => text.replace(ENV, 'var(--titlebar-area-$1')
  const rewriteRules = (rules) => {
    for (const rule of rules ?? []) {
      if (rule.style) {
        for (let i = 0; i < rule.style.length; i++) {
          const name = rule.style[i]
          const value = rule.style.getPropertyValue(name)
          if (value.includes('titlebar-area-') && /env\(/.test(value)) rule.style.setProperty(name, rewrite(value), rule.style.getPropertyPriority(name))
        }
      }
      try {
        if (rule.cssRules) rewriteRules(rule.cssRules)
      } catch {
        /* not readable */
      }
    }
  }

  // --- -webkit-app-region ----------------------------------------------------------------
  const REGION = /(?:-webkit-)?app-region\s*:\s*(no-drag|drag)/i
  const regionRules = []
  const seen = new WeakSet()
  const fetched = new Set()
  const scanCss = (text) => {
    const clean = text.replace(/\/\*[\s\S]*?\*\//g, '')
    for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const region = REGION.exec(match[2])
      if (!region) continue
      for (const selector of match[1].split(',').map((s) => s.trim()).filter(Boolean)) {
        if (!selector.startsWith('@')) regionRules.push({ selector, value: region[1].toLowerCase() })
      }
    }
  }
  const scanStyles = () => {
    for (const style of document.querySelectorAll('style')) {
      if (seen.has(style)) continue
      seen.add(style)
      const text = style.textContent ?? ''
      scanCss(text)
      if (ENV.test(text)) style.textContent = rewrite(text)
      ENV.lastIndex = 0
    }
    for (const link of document.querySelectorAll('link[rel~="stylesheet"][href]')) {
      const href = link.href
      if (fetched.has(href)) continue
      fetched.add(href)
      if (href.startsWith(location.origin)) fetch(href).then((r) => r.text()).then(scanCss).catch(() => {})
      const sheetRules = () => {
        try {
          rewriteRules(link.sheet?.cssRules)
        } catch {
          /* cross-origin sheet */
        }
      }
      if (link.sheet) sheetRules()
      else link.addEventListener('load', sheetRules, { once: true })
    }
  }
  const regionOf = (element) => {
    const inline = REGION.exec(element.getAttribute?.('style') ?? '')
    if (inline) return inline[1].toLowerCase()
    const computed = getComputedStyle(element)
    const value = computed.getPropertyValue('-webkit-app-region') || computed.getPropertyValue('app-region')
    if (value === 'drag' || value === 'no-drag') return value
    let result = null
    for (const rule of regionRules) {
      try {
        if (element.matches(rule.selector)) result = rule.value
      } catch {
        /* a selector WebKit cannot parse */
      }
    }
    return result
  }
  const inDragRegion = (element) => {
    for (let el = element; el && el.nodeType === 1; el = el.parentElement) {
      const region = regionOf(el)
      if (region) return region === 'drag'
    }
    return false
  }

  // --- titleBarOverlay controls ---------------------------------------------------------
  const BUTTON = 46
  const ICONS = {
    minimize: '<svg viewBox="0 0 10 10" width="10" height="10"><path d="M0 5.5h10" stroke="currentColor" fill="none"/></svg>',
    maximize: '<svg viewBox="0 0 10 10" width="10" height="10"><rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" fill="none"/></svg>',
    restore: '<svg viewBox="0 0 10 10" width="10" height="10"><path d="M2.5 2.5V0.5h7v7h-2M0.5 2.5h7v7h-7z" stroke="currentColor" fill="none"/></svg>',
    close: '<svg viewBox="0 0 10 10" width="10" height="10"><path d="M0.5 0.5l9 9M9.5 0.5l-9 9" stroke="currentColor" fill="none"/></svg>',
  }
  const drawControls = (overlay) => {
    const o = {
      color: overlay.color ?? 'transparent',
      symbolColor: overlay.symbolColor ?? '',
      height: Number(overlay.height) || 32,
      minimizable: overlay.minimizable !== false,
      maximizable: overlay.maximizable !== false,
      closable: overlay.closable !== false,
    }
    const host = document.createElement('div')
    host.setAttribute('data-tauri-electron', 'window-controls')
    host.setAttribute('style', 'position:fixed;top:0;right:0;z-index:2147483647;display:flex;-webkit-app-region:no-drag;app-region:no-drag')
    const root = host.attachShadow({ mode: 'closed' })
    root.innerHTML = `<style>
      :host { all: initial; }
      .bar { display: flex; height: ${o.height}px; background: ${o.color}; color: ${o.symbolColor || '#1f1f1f'}; }
      @media (prefers-color-scheme: dark) { .bar { color: ${o.symbolColor || '#f2f2f2'}; } }
      button { all: unset; width: ${BUTTON}px; height: 100%; display: grid; place-items: center; cursor: default; }
      button:hover { background: rgba(128, 128, 128, 0.25); }
      button.close:hover { background: #e81123; color: #fff; }
      button[hidden] { display: none; }
    </style><div class="bar"><button class="minimize" title="Minimize" aria-label="Minimize">${ICONS.minimize}</button><button class="maximize" title="Maximize" aria-label="Maximize">${ICONS.maximize}</button><button class="close" title="Close" aria-label="Close">${ICONS.close}</button></div>`
    const [minimize, maximize, close] = root.querySelectorAll('button')
    minimize.hidden = !o.minimizable
    maximize.hidden = !o.maximizable
    close.hidden = !o.closable
    const showMaximized = () =>
      invoke('plugin:window|is_maximized').then((maximized) => {
        maximize.innerHTML = maximized ? ICONS.restore : ICONS.maximize
        maximize.title = maximized ? 'Restore' : 'Maximize'
      })
    minimize.addEventListener('click', () => invoke('plugin:window|minimize'))
    maximize.addEventListener('click', () => invoke('plugin:window|toggle_maximize').then(showMaximized))
    close.addEventListener('click', () => invoke('plugin:window|close'))
    for (const button of [minimize, maximize, close]) button.addEventListener('dblclick', (event) => event.stopPropagation())
    ;(document.body ?? document.documentElement).appendChild(host)
    showMaximized()
    const buttons = [o.minimizable, o.maximizable, o.closable].filter(Boolean).length
    const area = () => {
      const css = document.documentElement.style
      css.setProperty('--titlebar-area-x', '0px')
      css.setProperty('--titlebar-area-y', '0px')
      css.setProperty('--titlebar-area-width', `${Math.max(0, innerWidth - buttons * BUTTON)}px`)
      css.setProperty('--titlebar-area-height', `${o.height}px`)
    }
    area()
    addEventListener('resize', () => {
      area()
      showMaximized()
    })
  }

  const start = () => {
    // Pages with the renderer bootstrap (the app's, trusted origins) draw their own.
    if (window.__TAURI_ELECTRON_BOOTSTRAP__ || window.__TAURI_ELECTRON_TRUSTED__) return
    scanStyles()
    new MutationObserver(scanStyles).observe(document.head ?? document.documentElement, { childList: true, subtree: true, characterData: true })
    if (config.titleBarOverlay) drawControls(config.titleBarOverlay)
    addEventListener('mousedown', (event) => {
      if (event.button !== 0 || event.detail > 1 || !inDragRegion(event.target)) return
      event.preventDefault()
      invoke('plugin:window|start_dragging')
    })
    addEventListener('dblclick', (event) => {
      if (event.button === 0 && inDragRegion(event.target)) invoke('plugin:window|internal_toggle_maximize')
    })
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true })
  else start()
}

/** The initialization script for a window: `config` is `{ titleBarOverlay }` (null for none). */
export function remoteChromeScript(config) {
  return `;(${remoteChrome})(${JSON.stringify(config)});`
}
