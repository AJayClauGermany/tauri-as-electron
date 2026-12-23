/**
 * Running an app's own build output (`tauri-electron/vite`'s `electronBuild()`).
 *
 * `electron .` runs `package.json#main` and whatever that script loads: it does
 * not care whether webpack, electron-vite, Next.js or plain `tsc` produced the
 * files. This does the same for Tauri. The main script and the preloads are
 * bundled for the webview (they need `electron` and the Node built-ins), and the
 * built pages are copied as they are, with one classic script added at the top
 * of each: the renderer bootstrap and the preloads, which so run before any of
 * the page's scripts, as Electron's do.
 *
 * What to copy is read from the built main script: the paths it names
 * (`path.join(__dirname, '../renderer/index.html')`, `preload: …`).
 */
'use strict'

const fs = require('node:fs')
const { createRequire } = require('node:module')
const path = require('node:path')

/** The renderer script every built page starts with, under the output root. */
const RENDERER_FILE = '__tauri-electron/renderer.js'

const SCRIPT = /\.[cm]?js$/i
const SKIPPED_DIRS = new Set(['node_modules', 'src-tauri', '.git'])
const MAX_SCRIPT = 16 * 1024 * 1024
const MAX_FILES = 4000

// Quoted strings that look like a file or folder name (no spaces-only, no regex or markup).
const STRING = /(['"`])((?:(?!\1)[^\\\n<>|*?"'`${}]){1,240})\1/g
const PRELOAD_OPTION = /\bpreload\s*:\s*([^\n]{1,300})/g

const toPosix = (p) => p.split(path.sep).join('/')

const isFile = (file) => {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

const hasPages = (dir) => {
  try {
    return fs.readdirSync(dir).some((name) => /\.html?$/i.test(name))
  } catch {
    return false
  }
}

/** The scripts of the built main process: `main` and those next to it and below (tsc output, chunks). */
function mainScripts(root, main) {
  const files = [main]
  const walk = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length > MAX_FILES) return
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(file)
      } else if (SCRIPT.test(entry.name) && file !== main) files.push(file)
    }
  }
  // A main script in the project root (`main.js`): only that file, not the whole project.
  if (path.dirname(main) !== root) walk(path.dirname(main))
  return files
}

/**
 * What the built app consists of. Paths are project-relative, with `/`.
 * `options.pages` (folders or HTML files) and `options.preload` replace what
 * the main script's strings say.
 *
 * @param {string} root Project folder.
 * @param {{ main?: string, preload?: string|string[]|false, pages?: string|string[] }} [options]
 * @returns {{ main: string, preloads: string[], pageDirs: string[] }}
 */
function findAppBuild(root, options = {}) {
  const declared = options.main ?? readMain(root)
  const main = resolveMain(root, declared)
  if (!main) {
    throw new Error(
      `tauri-electron: the app's main script ${JSON.stringify(declared)} does not exist. Build the Electron app first (the "tauri:app" script in package.json), or set \`main\` in electronBuild().`,
    )
  }
  const mainDir = path.dirname(main)
  const inProject = (file) => {
    const relative = path.relative(root, file)
    return !relative.startsWith('..') && !path.isAbsolute(relative) && !relative.split(path.sep).some((part) => SKIPPED_DIRS.has(part))
  }
  const preloads = new Set()
  const pageDirs = new Set()

  const wantPages = options.pages === undefined
  const wantPreloads = options.preload === undefined
  if (wantPages || wantPreloads) {
    for (const file of mainScripts(root, main)) {
      let code
      try {
        if (fs.statSync(file).size > MAX_SCRIPT) continue
        code = fs.readFileSync(file, 'utf8')
      } catch {
        continue
      }
      // A page's own scripts can sit next to the main script: only code that can open windows counts.
      const candidates = (name) => [...new Set([path.dirname(file), mainDir, root])].map((dir) => path.resolve(dir, name.replace(/^\/+/, ''))).filter(inProject)
      const named = new Set()
      if (wantPreloads) {
        for (const option of code.matchAll(PRELOAD_OPTION)) for (const m of option[1].matchAll(STRING)) if (SCRIPT.test(m[2])) named.add(m[2])
      }
      for (const m of code.matchAll(STRING)) {
        const text = m[2]
        if (wantPreloads && /preload/i.test(text) && SCRIPT.test(text)) named.add(text)
        if (!wantPages) continue
        if (/\.html?$/i.test(text)) {
          const page = candidates(text).find(isFile)
          if (page) pageDirs.add(path.dirname(page))
        } else if (/[\\/]/.test(text) && /^[\w@.\-\\/ ]+$/.test(text)) {
          // `path.join(__dirname, '../renderer', name)`
          const dir = candidates(text).find((d) => d !== root && hasPages(d))
          if (dir) pageDirs.add(dir)
        }
      }
      for (const name of named) {
        const preload = candidates(name).find(isFile)
        if (preload && preload !== main) preloads.add(preload)
      }
    }
  }
  if (!wantPreloads) for (const name of [options.preload].flat().filter(Boolean)) preloads.add(path.resolve(root, name))
  if (!wantPages) {
    for (const name of [options.pages].flat().filter(Boolean)) {
      const full = path.resolve(root, name)
      pageDirs.add(isFile(full) ? path.dirname(full) : full)
    }
  }
  const relative = (file) => toPosix(path.relative(root, file))
  // A folder inside another one is copied with it.
  const dirs = [...pageDirs].filter((dir) => ![...pageDirs].some((other) => other !== dir && dir.startsWith(other + path.sep)))
  return { main: relative(main), preloads: [...preloads].map(relative), pageDirs: dirs.map(relative) }
}

/** The built main process's code, as one string (to look for the APIs it uses). */
function mainCode(root, main) {
  return mainScripts(root, path.resolve(root, main))
    .filter((file) => (fs.statSync(file, { throwIfNoEntry: false })?.size ?? Infinity) <= MAX_SCRIPT)
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n')
}

/** The scripts of the built pages and the preloads, as one string. */
function pagesCode(root, { pageDirs, preloads }) {
  const texts = []
  const read = (file) => {
    if (fs.statSync(file).size <= MAX_SCRIPT) texts.push(fs.readFileSync(file, 'utf8'))
  }
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(file)
      } else if (entry.isFile() && /\.(?:[cm]?js|html?|css)$/i.test(entry.name)) read(file)
    }
  }
  for (const dir of pageDirs) walk(path.join(root, dir))
  for (const preload of preloads) read(path.join(root, preload))
  return texts.join('\n')
}

function readPackage(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  } catch {
    return {}
  }
}

const readMain = (root) => readPackage(root).main ?? 'index.js'

/** The project's `"tauri-electron"` section in package.json: `main`, `preload`, `pages`, `replace`, `features`. */
function projectSettings(root) {
  const settings = readPackage(root)['tauri-electron']
  return settings && typeof settings === 'object' ? settings : {}
}

/** Node's rules for `package.json#main`: the file, with an extension added, or a folder's index. */
function resolveMain(root, main) {
  const full = path.resolve(root, main)
  return [full, ...['.js', '.cjs', '.mjs', '.json'].map((ext) => full + ext), path.join(full, 'index.js')].find(isFile) ?? null
}

const REQUIRE_CALL = /(?<![.\w$])(?:(?:window|globalThis|self)\.)?require\(\s*(['"])([^'"\\\n]{1,200})\1\s*\)/g

/**
 * The modules the built pages `require()` at run time, which only pages of
 * nodeIntegration windows can: npm packages by name, project files by path
 * (`/renderer/util.js`), each with the file it is. `skip(name)`: names served otherwise
 * (`electron`, Node's own modules).
 */
function pageModules(root, pageDirs, skip) {
  const modules = {}
  const add = (name, from) => {
    if (skip(name)) return
    try {
      const file = createRequire(from).resolve(name)
      if (!/\.(?:[cm]?js|json)$/.test(file)) return
      const relative = /^\.{0,2}\//.test(name)
      if (relative && path.relative(root, file).startsWith('..')) return
      modules[relative ? '/' + toPosix(path.relative(root, file)) : name] = toPosix(file)
    } catch {
      /* not a module of this app: text that looks like a call, or a branch that never runs */
    }
  }
  const walk = (dir, page) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    // Scripts of a page resolve from the page, wherever they are.
    const html = entries.find((entry) => entry.isFile() && /\.html?$/i.test(entry.name))
    const from = html ? path.join(dir, html.name) : page
    for (const entry of entries) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(file, from)
      } else if (entry.isFile() && /\.(?:[cm]?js|html?)$/i.test(entry.name) && fs.statSync(file).size <= MAX_SCRIPT) {
        for (const call of fs.readFileSync(file, 'utf8').matchAll(REQUIRE_CALL)) add(call[2], from ?? file)
      }
    }
  }
  for (const dir of pageDirs) walk(path.join(root, dir), null)
  return modules
}

/** Root-absolute URLs a page links (`/_next/static/…`), without query and hash. */
function absoluteLinks(html) {
  return [...html.matchAll(/\b(?:src|href)\s*=\s*["']?(\/(?!\/)[^"'\s>?#]+)/gi)].map((m) => m[1])
}

/**
 * Copy the built pages' folders into `outDir`, at their project-relative
 * paths (what `loadFile(path.join(__dirname, …))` asks for), HTML pages through
 * `transformHtml`. A page that links files by root-absolute URLs which are in
 * its own folder (Next.js exports) gets that folder at the root as well.
 * Returns the pages copied.
 */
function copyPages(root, outDir, pageDirs, transformHtml) {
  const pages = []
  const out = path.resolve(root, outDir)
  const copy = (from, to, keep) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name)
      if (source === out || SKIPPED_DIRS.has(entry.name) || entry.name === '.git') continue
      const target = path.join(to, entry.name)
      const stat = entry.isSymbolicLink() ? fs.statSync(source, { throwIfNoEntry: false }) : entry
      if (!stat) continue
      if (stat.isDirectory()) copy(source, target, keep)
      else if (stat.isFile() && !(keep && fs.existsSync(target))) {
        if (entry.name.endsWith('.map')) continue
        fs.mkdirSync(to, { recursive: true })
        if (/\.html?$/i.test(entry.name)) {
          const html = fs.readFileSync(source, 'utf8')
          fs.writeFileSync(target, transformHtml(html))
          if (!keep) pages.push({ file: toPosix(path.relative(root, source)), html })
        } else fs.copyFileSync(source, target)
      }
    }
  }
  for (const dir of pageDirs) copy(path.join(root, dir), path.join(out, dir), false)
  for (const dir of pageDirs) {
    if (!dir) continue
    const missing = pages.some(
      (page) => (page.file.startsWith(dir + '/')) && absoluteLinks(page.html).some((link) => !isFile(path.join(out, link)) && isFile(path.join(root, dir, link))),
    )
    if (missing) copy(path.join(root, dir), out, true)
  }
  return pages.map((page) => page.file)
}

module.exports = { RENDERER_FILE, projectSettings, findAppBuild, mainCode, pagesCode, absoluteLinks, copyPages, pageModules, resolveMain }
