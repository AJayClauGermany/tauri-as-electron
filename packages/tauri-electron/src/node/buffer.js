/**
 * Node's `buffer` module, from the `buffer` npm package (the implementation
 * browserify and webpack 4 used): `Buffer` is a Uint8Array subclass, so it
 * crosses IPC as bytes like in Electron.
 *
 * Imported as `buffer/index.js` so that the bundler aliases for the bare
 * `buffer` specifier (which point here) do not apply to it.
 */
import bufferPackage from 'buffer/index.js'

export const { Buffer, SlowBuffer, INSPECT_MAX_BYTES } = bufferPackage

// --- where the package differs from Node -------------------------------------------------------------
// Applied once to the package's Buffer (every importer shares it):
// - UTF-8 decoding of invalid bytes. Node replaces them the WHATWG way (one
//   U+FFFD per maximal invalid sequence); the package's own decoder gives
//   other strings for about one in five random inputs. Code that derives keys
//   from `randomBytes(16).toString()` (conf / electron-store's encryption)
//   needs Node's result, which TextDecoder gives.
// - The 'base64url' encoding (JWT libraries), which the package lacks.

const isUtf8Name = (encoding) => encoding === undefined || encoding === null || /^utf-?8$/i.test(String(encoding))
const isBase64Url = (encoding) => typeof encoding === 'string' && encoding.toLowerCase() === 'base64url'

if (!Buffer.prototype.__tauriElectronPatched) {
  Object.defineProperty(Buffer.prototype, '__tauriElectronPatched', { value: true })
  // ignoreBOM: Node keeps a leading byte order mark as U+FEFF.
  const utf8 = typeof TextDecoder === 'function' ? new TextDecoder('utf-8', { ignoreBOM: true }) : null
  const packageToString = Buffer.prototype.toString
  Buffer.prototype.toString = function toString(encoding, start, end) {
    const base64url = isBase64Url(encoding)
    if (base64url) {
      return packageToString.call(this, 'base64', start, end).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    }
    if (!utf8 || !isUtf8Name(encoding)) return packageToString.call(this, encoding, start, end)
    const length = this.length
    let from = start === undefined ? 0 : Math.trunc(Number(start)) || 0
    let to = end === undefined ? length : Math.trunc(Number(end)) || 0
    if (from < 0) from = 0
    if (to > length) to = length
    if (to <= from) return ''
    return utf8.decode(from === 0 && to === length ? this : this.subarray(from, to))
  }

  const packageFrom = Buffer.from
  Buffer.from = function from(value, encodingOrOffset, length) {
    if (typeof value === 'string' && isBase64Url(encodingOrOffset)) encodingOrOffset = 'base64'
    return packageFrom.call(this, value, encodingOrOffset, length)
  }
  const packageByteLength = Buffer.byteLength
  Buffer.byteLength = function byteLength(value, encoding) {
    return packageByteLength.call(this, value, isBase64Url(encoding) ? 'base64' : encoding)
  }
  const packageIsEncoding = Buffer.isEncoding
  Buffer.isEncoding = function isEncoding(encoding) {
    return isBase64Url(encoding) || packageIsEncoding.call(this, encoding)
  }
  const packageWrite = Buffer.prototype.write
  Buffer.prototype.write = function write(string, offset, length, encoding) {
    // write(string, encoding), write(string, offset, encoding), write(string, offset, length, encoding)
    if (isBase64Url(offset)) offset = 'base64'
    else if (isBase64Url(length)) length = 'base64'
    else if (isBase64Url(encoding)) encoding = 'base64'
    return packageWrite.call(this, string, offset, length, encoding)
  }
}
export const kMaxLength = bufferPackage.kMaxLength
export const kStringMaxLength = 2 ** 29 - 24
export const constants = Object.freeze({ MAX_LENGTH: kMaxLength, MAX_STRING_LENGTH: kStringMaxLength })

// Web platform classes Node also exports from `buffer`.
export const Blob = globalThis.Blob
export const File = globalThis.File
export const atob = (...args) => globalThis.atob(...args)
export const btoa = (...args) => globalThis.btoa(...args)

const bytesOf = (input) => {
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  throw new TypeError('The "input" argument must be an instance of ArrayBuffer, Buffer, TypedArray or DataView.')
}

export function isUtf8(input) {
  const bytes = bytesOf(input)
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return true
  } catch {
    return false
  }
}

export function isAscii(input) {
  return bytesOf(input).every((byte) => byte < 0x80)
}

export function transcode(source, fromEncoding, toEncoding) {
  return Buffer.from(Buffer.from(source).toString(fromEncoding), toEncoding)
}

/**
 * Node's `buffer.resolveObjectURL(id)`: the Blob behind a `blob:` URL.
 * A webview keeps that registry to itself (only an asynchronous `fetch(id)`
 * reads it), so this is always undefined, Node's answer for an unknown id.
 */
export function resolveObjectURL() {
  return undefined
}

const buffer = {
  Buffer,
  SlowBuffer,
  INSPECT_MAX_BYTES,
  kMaxLength,
  kStringMaxLength,
  constants,
  Blob,
  File,
  atob,
  btoa,
  isUtf8,
  isAscii,
  transcode,
  resolveObjectURL,
}

export default buffer
