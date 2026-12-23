/**
 * Putting the renderer script (bootstrap + preloads, one classic script; see
 * bundler/app-build.cjs) into an app's HTML page: by the bundler for built pages,
 * by `protocol.handle()` for pages the app serves from its own scheme.
 */

/** `html` with `<script src>` as the first thing in its head, so before any script of the page. */
export function injectRendererScript(html, src) {
  const tag = `<script src="${src}"></script>`
  const at = /<head\b[^>]*>/i.exec(html) ?? /<html\b[^>]*>/i.exec(html) ?? /<!doctype\b[^>]*>/i.exec(html)
  const end = at ? at.index + at[0].length : 0
  return html.slice(0, end) + tag + html.slice(end)
}

/** What tauri-electron's runtime connects to from every page (bundler/shared.cjs has the same list, for bundlers). */
const RUNTIME_CONNECT_SOURCES = ['ipc:', 'http://ipc.localhost', 'tauri-electron:', 'http://tauri-electron.localhost']

/**
 * A Content-Security-Policy that also lets the runtime work: its connections, and
 * on pages of the app's own scheme (`ownScript`) the renderer script from it.
 * `fileUrls`: the app uses file:// URLs (./renderer/file-urls.js), which 'self' and
 * `file:` allow on Electron's own file:// pages.
 */
export function allowRuntimeInPolicy(policy, { ownScript = false, fileUrls = false } = {}) {
  const directives = policy.split(';').map((d) => d.trim().split(/\s+/)).filter(([name]) => name)
  const find = (name) => directives.find((d) => d[0].toLowerCase() === name)
  const allow = (names, extra) => {
    const own = names.map(find).find(Boolean)
    const [, ...sources] = own ?? find('default-src') ?? []
    if (!own && !find('default-src')) return
    const kept = sources.filter((source) => source !== "'none'")
    const list = [own?.[0] ?? names.at(-1), ...kept, ...extra.filter((source) => !kept.includes(source))]
    if (own) own.splice(0, own.length, ...list)
    else directives.push(list)
  }
  if (fileUrls) {
    for (const directive of directives) {
      if (/^(?:default|img|media|style|script|font|connect)-src$/i.test(directive[0]) && directive.some((source) => /^(?:'self'|file:|\*)/i.test(source))) directive.push('http://127.0.0.1:*')
    }
  }
  allow(['connect-src'], RUNTIME_CONNECT_SOURCES)
  if (ownScript) allow(['script-src-elem', 'script-src'], ["'self'"])
  return directives.map((d) => d.join(' ')).join('; ')
}

const CSP_META = /<meta\b(?=[^>]*\bhttp-equiv\s*=\s*["']?content-security-policy\b)[^>]*>/gi
const CSP_CONTENT = /(\bcontent\s*=\s*)(["'])([\s\S]*?)\2/i

/** allowRuntimeInPolicy() on a page's `<meta http-equiv="Content-Security-Policy">`. */
export function allowRuntimeInCsp(html, options) {
  return html.replace(CSP_META, (meta) => meta.replace(CSP_CONTENT, (_match, prefix, quote, content) => `${prefix}${quote}${allowRuntimeInPolicy(content, options)}${quote}`))
}
