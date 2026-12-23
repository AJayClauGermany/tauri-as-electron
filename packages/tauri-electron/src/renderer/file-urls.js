/**
 * `file://` URLs in the app's pages: `<img src="file:///home/me/photo.png">`,
 * `<video>`, `background-image: url(file://…)`, `fetch('file://…')`.
 *
 * Electron loads an app's pages from file://, so they can show any file. Here they come
 * from the app's own origin, where webviews refuse file://. tauri-plugin-electron's
 * `file-urls` feature serves the files on a loopback address only this page knows
 * (crates/tauri-plugin-electron/src/file_urls.rs); this module points the page's
 * file:// URLs there, and turns the addresses back into file:// URLs when the page
 * reads them.
 */

/** Attributes that load a resource, by element. */
const ATTRIBUTES = {
  IMG: ['src', 'srcset'],
  VIDEO: ['src', 'poster'],
  AUDIO: ['src'],
  SOURCE: ['src', 'srcset'],
  TRACK: ['src'],
  SCRIPT: ['src'],
  LINK: ['href'],
  EMBED: ['src'],
  INPUT: ['src'],
}
const INTERFACES = {
  HTMLImageElement: ['src', 'srcset'],
  HTMLMediaElement: ['src'],
  HTMLVideoElement: ['poster'],
  HTMLSourceElement: ['src', 'srcset'],
  HTMLTrackElement: ['src'],
  HTMLScriptElement: ['src'],
  HTMLLinkElement: ['href'],
}
const SELECTOR = [...Object.entries(ATTRIBUTES).flatMap(([tag, names]) => names.map((name) => `${tag.toLowerCase()}[${name}*="file:" i]`)), '[style*="file:" i]'].join(',')

/**
 * `file:` URL → the address it is served at, and back. `base` is
 * `http://127.0.0.1:<port>/<token>`; `entries` the project's top-level names: a path
 * made from the bundled `__dirname` (`file:///src/assets/a.png`) is one of the app's
 * files, which its own origin serves.
 */
export function createFileUrls(base, entries = [], origin = globalThis.location?.origin ?? '') {
  const own = new Set(entries)
  const toServed = (url) => {
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      return url
    }
    // file://server/share: a Windows network folder.
    if (parsed.protocol !== 'file:' || (parsed.host && parsed.host !== 'localhost')) return url
    const rest = parsed.pathname + parsed.search + parsed.hash
    return (own.has(decode(parsed.pathname.split('/')[1])) ? origin : base) + rest
  }
  return {
    /** Every file: URL in `text`: one URL, a `srcset`, or CSS. */
    serve(text) {
      const value = String(text)
      if (!/file:/i.test(value)) return value
      if (/^\s*file:[^,]*$/i.test(value)) return toServed(value.trim())
      if (/url\(/i.test(value)) return value.replace(/url\(\s*(["']?)(file:.*?)\1\s*\)/gi, (_m, quote, url) => `url(${quote}${toServed(url)}${quote})`)
      return value.replace(/(^|[\s,])(file:\S*[^\s,])/gi, (_m, before, url) => before + toServed(url))
    },
    /** The file: URLs again, for the page's own code. */
    original(text) {
      return typeof text === 'string' && text.includes(base) ? text.replaceAll(base, 'file://') : text
    },
  }
}

function decode(text) {
  try {
    return decodeURIComponent(text ?? '')
  } catch {
    return text
  }
}

/** Redefine an accessor: what is set goes through `serve`, what is read through `original`. */
function wrapAccessor(prototype, name, { serve, original }) {
  const descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, name)
  if (!descriptor?.set || !descriptor.configurable) return
  Object.defineProperty(prototype, name, {
    ...descriptor,
    get() {
      return original(descriptor.get.call(this))
    },
    set(value) {
      descriptor.set.call(this, typeof value === 'string' || value instanceof URL ? serve(value) : value)
    },
  })
}

export function installFileUrls(base, entries, target = globalThis) {
  const urls = createFileUrls(base, entries, target.location.origin)
  const { serve, original } = urls
  for (const [name, properties] of Object.entries(INTERFACES)) for (const property of properties) wrapAccessor(target[name]?.prototype, property, urls)
  // Only what is read: setting it adds elements, which the observer below sees.
  for (const property of ['innerHTML', 'outerHTML']) wrapAccessor(target.Element.prototype, property, { serve: (value) => String(value), original })
  wrapAccessor(target.CSSStyleDeclaration?.prototype, 'cssText', urls)
  for (const property of ['background', 'backgroundImage', 'background-image']) wrapAccessor(target.CSSStyleDeclaration?.prototype, property, urls)

  const { Element, CSSStyleDeclaration } = target
  const { setAttribute, getAttribute } = Element.prototype
  Element.prototype.setAttribute = function (name, value) {
    const attribute = String(name).toLowerCase()
    return setAttribute.call(this, name, attribute === 'style' || ATTRIBUTES[this.tagName]?.includes(attribute) ? serve(value) : value)
  }
  Element.prototype.getAttribute = function (name) {
    return original(getAttribute.call(this, name))
  }
  const setProperty = CSSStyleDeclaration?.prototype.setProperty
  if (setProperty) {
    CSSStyleDeclaration.prototype.setProperty = function (name, value, ...rest) {
      return setProperty.call(this, name, typeof value === 'string' ? serve(value) : value, ...rest)
    }
  }

  const fetch = target.fetch
  target.fetch = function (input, init) {
    const url = typeof input === 'string' || input instanceof URL ? String(input) : null
    return fetch.call(this, url && /^file:/i.test(url) ? serve(url) : input, init)
  }
  const { open } = target.XMLHttpRequest.prototype
  target.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    return open.call(this, method, /^file:/i.test(String(url)) ? serve(url) : url, ...rest)
  }

  // Elements that come from HTML: the page's own, innerHTML, templates.
  const fix = (element) => {
    for (const name of [...(ATTRIBUTES[element.tagName] ?? []), 'style']) {
      const value = getAttribute.call(element, name)
      if (value && /file:/i.test(value)) {
        const served = serve(value)
        if (served !== value) setAttribute.call(element, name, served)
      }
    }
    // A <video> with <source> children has given up on them.
    if (element.tagName === 'SOURCE') element.parentElement?.load?.()
  }
  new target.MutationObserver((records) => {
    for (const { addedNodes } of records) {
      for (const node of addedNodes) {
        if (node.nodeType !== 1) continue
        if (node.matches(SELECTOR)) fix(node)
        for (const element of node.querySelectorAll(SELECTOR)) fix(element)
      }
    }
  }).observe(target.document, { childList: true, subtree: true })
  return urls
}
