/**
 * `node:url` for Electron code. The common use in a main script is
 *
 *   const __dirname = path.dirname(fileURLToPath(import.meta.url))
 *
 * which the Vite plugin rewrites at build time (so the result is a
 * project-relative path, not the bundle's URL). This module covers the
 * remaining calls with the WHATWG `URL` class the webview already has.
 */

/** `file:///a/b` → `/a/b`; an http(s)/tauri URL (a page of this app) → its path. */
export function fileURLToPath(url) {
  const parsed = url instanceof URL ? url : new URL(String(url))
  return decodeURIComponent(parsed.pathname)
}

/** A path → `file://` URL (absolute paths only make sense on the file system). */
export function pathToFileURL(path) {
  const normalized = String(path).replace(/\\/g, '/')
  // encodeURI leaves `#` and `?` alone; in a path they are characters, not URL syntax.
  const encoded = encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F')
  return new URL(`file://${normalized.startsWith('/') ? '' : '/'}${encoded}`)
}

/** Legacy `url.parse()` shaped on top of `URL`. */
export function parse(input, parseQueryString = false) {
  let parsed
  try {
    parsed = new URL(String(input))
  } catch {
    parsed = new URL(String(input), 'relative:///')
  }
  const relative = parsed.protocol === 'relative:'
  return {
    protocol: relative ? null : parsed.protocol,
    slashes: !relative && parsed.href.startsWith(`${parsed.protocol}//`),
    auth: parsed.username ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}` : null,
    host: relative ? null : parsed.host,
    port: parsed.port || null,
    hostname: relative ? null : parsed.hostname,
    hash: parsed.hash || null,
    search: parsed.search || null,
    query: parseQueryString ? Object.fromEntries(parsed.searchParams) : parsed.search ? parsed.search.slice(1) : null,
    pathname: parsed.pathname,
    path: `${parsed.pathname}${parsed.search}`,
    href: relative ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.href,
  }
}

/** Legacy `url.format()` for the objects `parse()` returns (and `URL`s). */
export function format(input) {
  if (input instanceof URL) return input.href
  if (typeof input === 'string') return input
  const { protocol = '', slashes, auth, host, hostname, port, pathname = '', search, query, hash } = input ?? {}
  const authority = host ?? (hostname ? `${hostname}${port ? `:${port}` : ''}` : '')
  const scheme = protocol ? `${protocol}${protocol.endsWith(':') ? '' : ':'}` : ''
  const withSlashes = slashes || /^(https?|file|ftp|ws|wss):?$/.test(protocol ?? '') ? '//' : ''
  const credentials = auth ? `${auth}@` : ''
  const queryString = search ?? (query ? `?${typeof query === 'string' ? query : new URLSearchParams(query)}` : '')
  return `${scheme}${withSlashes}${credentials}${authority}${pathname}${queryString}${hash ?? ''}`
}

export function resolve(from, to) {
  return new URL(String(to), new URL(String(from), 'relative:///')).href.replace(/^relative:\/\//, '')
}

/**
 * Node's legacy `url.Url`: the fields `parse()` returns, with `parse`,
 * `format`, `resolve` and `resolveObject` as methods. (`parse()` itself
 * returns a plain object with these fields, not a Url.)
 */
export class Url {
  constructor() {
    for (const field of ['protocol', 'slashes', 'auth', 'host', 'port', 'hostname', 'hash', 'search', 'query', 'pathname', 'path', 'href']) this[field] = null
  }

  parse(input, parseQueryString) {
    return Object.assign(this, parse(input, parseQueryString))
  }

  format() {
    return format(this)
  }

  resolve(relative) {
    return resolve(format(this), relative)
  }

  resolveObject(relative) {
    return resolveObject(this, relative)
  }
}

const toHref = (value) => (typeof value === 'string' ? value : format(value))

/** Legacy `url.resolveObject(source, relative)`: `resolve()` for parsed URLs (or strings), as a Url. */
export function resolveObject(source, relative) {
  if (!source) return relative
  return new Url().parse(resolve(toHref(source), toHref(relative)))
}

/** `xn--…` (without the prefix) → the label it encodes (RFC 3492). */
function punycodeDecode(input) {
  const output = []
  const basic = Math.max(input.lastIndexOf('-'), 0)
  for (let j = 0; j < basic; j++) output.push(input.charCodeAt(j))
  let [n, i, bias] = [128, 0, 72]
  for (let index = basic > 0 ? basic + 1 : 0; index < input.length; ) {
    const start = i
    for (let w = 1, k = 36; ; k += 36) {
      const code = input.charCodeAt(index++)
      const digit = code >= 48 && code <= 57 ? code - 22 : code >= 65 && code <= 90 ? code - 65 : code >= 97 && code <= 122 ? code - 97 : 36
      if (digit >= 36) throw new RangeError('Invalid input')
      i += digit * w
      const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias
      if (digit < t) break
      w *= 36 - t
    }
    const length = output.length + 1
    let delta = start === 0 ? Math.floor((i - start) / 700) : (i - start) >> 1
    delta += Math.floor(delta / length)
    let k = 0
    for (; delta > 455; k += 36) delta = Math.floor(delta / 35)
    bias = k + Math.floor((36 * delta) / (delta + 38))
    n += Math.floor(i / length)
    i %= length
    output.splice(i++, 0, n)
  }
  return String.fromCodePoint(...output)
}

/** Node's `url.domainToASCII(domain)`: the Punycode form, '' when the domain is invalid. */
export function domainToASCII(domain) {
  const input = `${domain}`
  if (input === '') return ''
  try {
    // The host parser of a special scheme: the setter leaves the host alone when the input is invalid.
    const probe = new URL('ws://x')
    probe.hostname = input
    return probe.hostname === 'x' && input.toLowerCase() !== 'x' ? '' : probe.hostname
  } catch {
    return ''
  }
}

/** Node's `url.domainToUnicode(domain)`: the Unicode form, '' when the domain is invalid. */
export function domainToUnicode(domain) {
  try {
    return domainToASCII(domain)
      .split('.')
      .map((label) => (label.startsWith('xn--') ? punycodeDecode(label.slice(4)) : label))
      .join('.')
  } catch {
    return ''
  }
}

/** Node's `url.urlToHttpOptions(url)`: a WHATWG URL as the options `http.request()` takes. */
export function urlToHttpOptions(url) {
  const { hostname, pathname, port, username, password, search } = url
  const options = {
    __proto__: null,
    ...url, // properties the caller added to the URL object
    protocol: url.protocol,
    hostname: hostname && hostname[0] === '[' ? hostname.slice(1, -1) : hostname,
    hash: url.hash,
    search,
    pathname,
    path: `${pathname || ''}${search || ''}`,
    href: url.href,
  }
  if (port !== '') options.port = Number(port)
  if (username || password) options.auth = `${decodeURIComponent(username)}:${decodeURIComponent(password)}`
  return options
}

/** Node's `url.fileURLToPathBuffer(url)`: the path's bytes (percent escapes need not be UTF-8); a Buffer where there is one. */
export function fileURLToPathBuffer(url) {
  const { pathname } = url instanceof URL ? url : new URL(String(url))
  const bytes = []
  const encoder = new TextEncoder()
  for (let i = 0; i < pathname.length; i++) {
    if (pathname[i] === '%' && /^[0-9a-fA-F]{2}$/.test(pathname.slice(i + 1, i + 3))) {
      bytes.push(parseInt(pathname.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      const point = pathname.codePointAt(i)
      bytes.push(...encoder.encode(String.fromCodePoint(point)))
      if (point > 0xffff) i++
    }
  }
  const array = Uint8Array.from(bytes)
  return typeof globalThis.Buffer?.from === 'function' ? globalThis.Buffer.from(array.buffer) : array
}

const WhatwgURL = globalThis.URL
const WhatwgURLSearchParams = globalThis.URLSearchParams
export { WhatwgURL as URL, WhatwgURLSearchParams as URLSearchParams }

export default {
  fileURLToPath, fileURLToPathBuffer, pathToFileURL, parse, format, resolve, resolveObject, Url, domainToASCII, domainToUnicode, urlToHttpOptions,
  URL: WhatwgURL, URLSearchParams: WhatwgURLSearchParams,
}
