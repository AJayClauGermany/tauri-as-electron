/**
 * Files dropped on a page (docs/ROADMAP.md E12): `File` objects with the
 * dropped files' contents, which tauri-plugin-electron reads for the page
 * (only files dropped on it). `webUtils.getPathForFile()` gives their paths.
 */
import { native } from '../internal/native.js'
import { registerFilePath } from './web-utils.js'

const MIME = {
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
  json: 'application/json', xml: 'application/xml', pdf: 'application/pdf', zip: 'application/zip', svg: 'image/svg+xml', png: 'image/png',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', mp3: 'audio/mpeg', wav: 'audio/wav',
  mp4: 'video/mp4', webm: 'video/webm',
}

/** `File`s for dropped paths, with their contents (empty for folders and files that cannot be read). */
export function withContents(paths, read = (path) => native('read_dropped_file', { path })) {
  const basename = (p) => p.split(/[\\/]/).filter(Boolean).pop() ?? p
  return Promise.all(paths.map(async (path) => {
    const name = basename(path)
    const type = MIME[/\.([^.]+)$/.exec(name)?.[1]?.toLowerCase()] ?? ''
    let parts = []
    try {
      parts = [new Uint8Array(await read(path))]
    } catch {
      /* a folder, too large, or not readable: a File without contents, as before */
    }
    return registerFilePath(new File(parts, name, { type }), path)
  }))
}

