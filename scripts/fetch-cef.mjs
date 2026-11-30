#!/usr/bin/env node
// Download the CEF (Chromium Embedded Framework) binaries the `cef` feature of
// tauri-plugin-electron builds against, into $CEF_PATH (default
// ~/.local/share/cef), in the layout the `cef-dll-sys` crate expects:
//
//   $CEF_PATH/<cef version>/cef_<os>_<arch>/{libcef.so, *.pak, include/, cmake/, archive.json, …}
//
// The crate can download them itself, but its downloader refuses the build
// index of cef-builds.spotifycdn.com now that it is over 10 MB, so do it here.
// Needs `curl` and `tar` (with bzip2), which Linux, macOS and Windows 10+ have.
//
//   node scripts/fetch-cef.mjs            # the host platform; the version of ./src-tauri/Cargo.lock,
//                                         # ./Cargo.lock or --lock <file>
//   node scripts/fetch-cef.mjs --print    # only print the directory to use as CEF_PATH
//
// Then build with CEF_PATH set (see docs/CEF.md).

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CDN = 'https://cef-builds.spotifycdn.com'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** The app's Cargo.lock: `--lock <file>`, the project in the current directory, or this repository's. */
export function findLockfile(argv = process.argv, cwd = process.cwd()) {
  const flag = argv.indexOf('--lock')
  if (flag !== -1 && argv[flag + 1]) return path.resolve(cwd, argv[flag + 1])
  const candidates = [path.join(cwd, 'src-tauri/Cargo.lock'), path.join(cwd, 'Cargo.lock'), path.join(root, 'Cargo.lock')]
  return candidates.find((file) => fs.existsSync(file)) ?? candidates.at(-1)
}

/** The CEF version cef-dll-sys is locked to: the build metadata of its crate version. */
export function lockedCefVersion(lockfile = findLockfile()) {
  const lock = fs.readFileSync(lockfile, 'utf8')
  const match = lock.match(/name = "cef-dll-sys"\nversion = "[^"+]+\+([^"]+)"/)
  if (!match) throw new Error(`no cef-dll-sys in ${lockfile}: is the "cef" feature in the build?`)
  return match[1]
}

/** [index.json platform, directory name] for the host. */
export function hostPlatform(platform = process.platform, arch = process.arch) {
  const table = {
    'linux-x64': ['linux64', 'cef_linux_x86_64'],
    'linux-arm64': ['linuxarm64', 'cef_linux_aarch64'],
    'darwin-x64': ['macosx64', 'cef_macos_x86_64'],
    'darwin-arm64': ['macosarm64', 'cef_macos_aarch64'],
    'win32-x64': ['windows64', 'cef_windows_x86_64'],
    'win32-arm64': ['windowsarm64', 'cef_windows_aarch64'],
  }
  const found = table[`${platform}-${arch}`]
  if (!found) throw new Error(`CEF has no build for ${platform}-${arch}`)
  return found
}

/** The minimal distribution of `version` for `platform` in the CDN's index. */
export function findArchive(index, platform, version) {
  const build = index[platform]?.versions?.find((v) => v.cef_version.startsWith(`${version}+`))
  const file = build?.files?.find((f) => f.type === 'minimal')
  if (!file) throw new Error(`CEF ${version} (minimal) is not in the index for ${platform}`)
  return file
}

function main() {
  const version = lockedCefVersion()
  const [platform, dirName] = hostPlatform()
  const cefPath = process.env.CEF_PATH || path.join(os.homedir(), '.local', 'share', 'cef')
  const location = path.join(cefPath, version)
  const target = path.join(location, dirName)
  if (process.argv.includes('--print')) return console.log(cefPath)
  if (fs.existsSync(path.join(target, 'archive.json'))) {
    console.log(`CEF ${version} is already in ${target}`)
    return console.log(`CEF_PATH=${cefPath}`)
  }

  fs.mkdirSync(location, { recursive: true })
  const curl = (args) => execFileSync('curl', ['-fL', '--retry', '3', ...args], { stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 28 })
  console.log(`Reading ${CDN}/index.json`)
  const file = findArchive(JSON.parse(curl(['-s', `${CDN}/index.json`])), platform, version)

  const archive = path.join(location, file.name)
  console.log(`Downloading ${file.name}`)
  curl([process.stderr.isTTY ? '-#' : '-sS', '-o', archive, `${CDN}/${encodeURIComponent(file.name)}`])
  const sha1 = createHash('sha1').update(fs.readFileSync(archive)).digest('hex')
  if (sha1 !== file.sha1) throw new Error(`${file.name}: SHA-1 ${sha1}, expected ${file.sha1}`)

  console.log('Extracting')
  execFileSync('tar', ['-xjf', archive, '-C', location], { stdio: 'inherit' })
  const extracted = path.join(location, file.name.replace(/\.tar\.bz2$/, ''))
  // The layout of download-cef's extract_target_archive: Release/ becomes the
  // directory, with the resources (not on macOS, where they are in the
  // framework) and what the wrapper library is built from next to the binaries.
  fs.rmSync(target, { recursive: true, force: true })
  fs.renameSync(path.join(extracted, 'Release'), target)
  if (process.platform !== 'darwin') {
    for (const entry of fs.readdirSync(path.join(extracted, 'Resources'))) {
      fs.renameSync(path.join(extracted, 'Resources', entry), path.join(target, entry))
    }
  }
  for (const entry of ['CMakeLists.txt', 'cmake', 'include', 'libcef_dll', 'CREDITS.html']) {
    fs.renameSync(path.join(extracted, entry), path.join(target, entry))
  }
  fs.rmSync(extracted, { recursive: true, force: true })
  fs.rmSync(archive)
  fs.writeFileSync(
    path.join(target, 'archive.json'),
    JSON.stringify({ type: file.type, name: file.name, sha1: file.sha1 }, null, 2),
  )
  console.log(`CEF ${version} is in ${target}`)
  console.log(`CEF_PATH=${cefPath}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
