/**
 * Glob patterns the way Node 22 reads them in `path.matchesGlob()` and
 * `fs.glob()` (minimatch with `windowsPathsNoEscape`): `*`, `?`, `[a-z]`,
 * `[!a]`, `[[:alpha:]]`, `**`, `{a,b}`, `{1..3}` and the extglobs
 * `?(a|b)`, `*(…)`, `+(…)`, `@(…)`, `!(…)`.
 *
 * - `\` is a path separator, never an escape (a literal `*` is `[*]`).
 * - `*`, `?`, `[…]` and `**` do not match a leading `.`; a segment that
 *   starts with a literal `.` does.
 * - A leading `!` and `#` are ordinary characters.
 */

/** Marks a `**` segment in a parsed pattern. */
export const GLOBSTAR = Symbol('globstar')

const POSIX_CLASSES = {
  alnum: '\\p{L}\\p{Nl}\\p{Nd}', alpha: '\\p{L}\\p{Nl}', ascii: '\\x00-\\x7f', blank: '\\p{Zs}\\t', cntrl: '\\p{Cc}',
  digit: '\\p{Nd}', graph: '\\x21-\\x7e', lower: '\\p{Ll}', print: '\\x20-\\x7e', punct: '\\p{P}', space: '\\p{Z}\\t\\r\\n\\v\\f',
  upper: '\\p{Lu}', word: '\\p{L}\\p{Nl}\\p{Nd}\\p{Pc}', xdigit: 'A-Fa-f0-9',
}

const escapeRegExp = (text) => text.replace(/[|\\{}()[\]^$+*?.\-/]/g, '\\$&')

function sequence(body) {
  const numeric = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(body)
  const alpha = numeric ? null : /^([a-zA-Z])\.\.([a-zA-Z])(?:\.\.(-?\d+))?$/.exec(body)
  if (!numeric && !alpha) return null
  const [from, to] = numeric ? [Number(numeric[1]), Number(numeric[2])] : [alpha[1].charCodeAt(0), alpha[2].charCodeAt(0)]
  const step = Math.max(1, Math.abs(Number((numeric ?? alpha)[3] ?? 1)))
  const width = numeric && [numeric[1], numeric[2]].some((n) => /^-?0\d/.test(n)) ? Math.max(numeric[1].length, numeric[2].length) : 0
  const out = []
  for (let n = from; from <= to ? n <= to : n >= to; n += from <= to ? step : -step) {
    if (alpha) out.push(String.fromCharCode(n))
    else out.push(width ? (n < 0 ? '-' : '') + String(Math.abs(n)).padStart(width - (n < 0 ? 1 : 0), '0') : String(n))
    if (out.length > 10000) break
  }
  return out
}

/** The alternatives of a brace body (`a,b{c,d}` → `['a', 'b{c,d}']`), or null when it is not a set. */
function braceOptions(body) {
  const parts = []
  let depth = 0
  let last = 0
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '{') depth++
    else if (body[i] === '}') depth--
    else if (body[i] === ',' && depth === 0) {
      parts.push(body.slice(last, i))
      last = i + 1
    }
  }
  if (parts.length === 0) return sequence(body)
  parts.push(body.slice(last))
  return parts
}

/** `a{b,c}d` → `['abd', 'acd']`; `{1..3}` → `['1', '2', '3']`; `{a}` stays as it is. */
export function expandBraces(pattern) {
  let depth = 0
  let start = -1
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '{') {
      if (depth++ === 0) start = i
    } else if (c === '}' && depth > 0 && --depth === 0) {
      const options = braceOptions(pattern.slice(start + 1, i))
      if (!options) {
        // Not a set: its braces are literal, sets inside it still expand.
        i = start
        start = -1
        continue
      }
      const before = pattern.slice(0, start)
      const after = expandBraces(pattern.slice(i + 1))
      const out = []
      for (const option of options) {
        for (const expanded of expandBraces(option)) for (const rest of after) out.push(before + expanded + rest)
      }
      return out
    }
  }
  return [pattern]
}

/** `[…]` at `text[at]` → `{ source, end }`, or null when the bracket is not closed. */
function parseClass(text, at) {
  let i = at + 1
  let negate = false
  if (text[i] === '!' || text[i] === '^') {
    negate = true
    i++
  }
  let source = ''
  let first = true
  for (; i < text.length; i++) {
    const c = text[i]
    if (c === ']' && !first) return { source: source ? `[${negate ? '^' : ''}${source}]` : negate ? '[^/]' : '(?!)', end: i + 1 }
    first = false
    if (c === '[' && text[i + 1] === ':') {
      const close = text.indexOf(':]', i + 2)
      const named = close === -1 ? undefined : POSIX_CLASSES[text.slice(i + 2, close)]
      if (named) {
        source += named
        i = close + 1
        continue
      }
    }
    if (c === '/') return null
    source += c === '-' && text[i + 1] !== ']' && source ? '-' : escapeRegExp(c)
  }
  return null
}

/** The end of the extglob group that opens at `text[open]` (`(`), with its alternatives. */
function parseGroup(text, open) {
  const alternatives = []
  let depth = 0
  let last = open + 1
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (c === '[') {
      const cls = parseClass(text, i)
      if (cls) i = cls.end - 1
    } else if (c === '(') {
      depth++
    } else if (c === '|' && depth === 1) {
      alternatives.push(text.slice(last, i))
      last = i + 1
    } else if (c === ')' && --depth === 0) {
      alternatives.push(text.slice(last, i))
      return { alternatives, end: i + 1 }
    }
  }
  return null
}

/** Regular expression source for (part of) one path segment. `state.magic` is set when it is not a literal. */
function translate(text, state) {
  let source = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if ('?*+@!'.includes(c) && text[i + 1] === '(') {
      const group = parseGroup(text, i + 1)
      if (group) {
        state.magic = true
        const inner = group.alternatives.map((alternative) => translate(alternative, state)).join('|')
        if (c === '!') {
          const rest = translate(text.slice(group.end), state)
          return `${source}(?:(?!(?:${inner})${rest}$)[^/]*?)${rest}`
        }
        source += `(?:${inner})${c === '@' ? '' : c}`
        i = group.end - 1
        continue
      }
    }
    if (c === '*') {
      state.magic = true
      while (text[i + 1] === '*') i++
      source += '[^/]*?'
    } else if (c === '?') {
      state.magic = true
      source += '[^/]'
    } else if (c === '[') {
      const cls = parseClass(text, i)
      if (cls) {
        state.magic = true
        source += cls.source
        i = cls.end - 1
      } else {
        source += '\\['
      }
    } else {
      source += escapeRegExp(c)
    }
  }
  return source
}

/**
 * One path segment of a pattern (braces already expanded): the literal
 * string when it has no wildcard (and case matters, or with `literals`,
 * for looking the name up rather than comparing it), else a RegExp for a
 * whole segment.
 */
export function segmentMatcher(segment, { nocase = false, literals = false } = {}) {
  const state = { magic: false }
  const source = translate(segment, state)
  if (!state.magic && (!nocase || literals)) return segment
  if (!state.magic) return new RegExp(`^${source}$`, 'iu')
  const dot = segment.startsWith('.') ? '(?!\\.{1,2}$)' : '(?!\\.)'
  const some = /^(?:[*?](?!\()|\[|!\()/.test(segment) ? '(?=.)' : ''
  return new RegExp(`^${dot}${some}${source}$`, nocase ? 'iu' : 'u')
}

// Remove what does not change the meaning: `a//b`, `a/./b`, `a/b/../c`, a repeated `**`.
function simplify(parts) {
  const out = []
  parts.forEach((part, index) => {
    const lastPart = index === parts.length - 1
    if (part === '' && index !== 0 && !lastPart) return
    if (part === '.' && index !== 0 && !lastPart) return
    if (part === '**' && out.at(-1) === '**') return
    if (part === '..' && out.length && !['', '.', '..', '**'].includes(out.at(-1))) {
      out.pop()
      if (lastPart && out.length) out.push('')
      return
    }
    if (part === '' && lastPart && out.at(-1) === '') return
    out.push(part)
  })
  return out
}

/**
 * A pattern as the lists of segments it expands to: each segment is a
 * string (literal), a RegExp or GLOBSTAR; '' first means an absolute
 * pattern, '' last a trailing slash.
 */
export function parsePattern(pattern, options = {}) {
  return expandBraces(String(pattern).replace(/\\/g, '/')).map((expanded) =>
    simplify(expanded.split('/')).map((part) => (part === '**' ? GLOBSTAR : part === '' || part === '.' || part === '..' ? part : segmentMatcher(part, options))),
  )
}

const hidden = (name) => name.startsWith('.')

function matchParts(file, pattern, fi, pi) {
  for (; fi < file.length && pi < pattern.length; fi++, pi++) {
    const p = pattern[pi]
    if (p === GLOBSTAR) {
      if (pi + 1 === pattern.length) {
        for (; fi < file.length; fi++) if (hidden(file[fi])) return false
        return true
      }
      for (let from = fi; from < file.length; from++) {
        if (matchParts(file, pattern, from, pi + 1)) return true
        if (hidden(file[from])) return false
      }
      return false
    }
    if (typeof p === 'string' ? p !== file[fi] : !p.test(file[fi])) return false
  }
  if (fi === file.length) return pi === pattern.length
  return fi === file.length - 1 && file[fi] === ''
}

/** Whether `path` matches `pattern` (Node's `path.matchesGlob`). `windows`: `\` separates the path's segments too. */
export function matchesGlob(path, pattern, { windows = false, nocase = false } = {}) {
  const file = simplify((windows ? path.replace(/\\/g, '/') : path).split('/'))
  return parsePattern(pattern, { nocase }).some((parts) => matchParts(file, parts, 0, 0))
}
