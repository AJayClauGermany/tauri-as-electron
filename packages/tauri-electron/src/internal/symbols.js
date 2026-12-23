/**
 * `Symbol.dispose` / `Symbol.asyncDispose`, which Node and Chromium have and WebKit
 * does not yet. Imported before anything that reads them: a library that finds none
 * makes its own symbol, and then does not find the method on our objects.
 */
for (const name of ['dispose', 'asyncDispose']) {
  if (!Symbol[name]) Object.defineProperty(Symbol, name, { value: Symbol.for(`nodejs.${name}`), configurable: false, enumerable: false, writable: false })
}
