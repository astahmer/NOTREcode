import type { Plugin } from 'vite'

/**
 * `notre serve --hot` rebuilds the web UI on every save, and Vite's build watch runs every plugin's transform on every
 * module again: yumcss's took ~8 s of a ~9 s rebuild for one saved file (`.tmp/hmr-speed`, 2026-12-19; Rolldown's
 * `incrementalBuild` does not reach Vite's build watch). The memo answers a module's transform from the last build while
 * its code is unchanged. A saved file drops its own answer and its importers' two levels up: yumcss folds a constant
 * imported through one barrel into the importer's output (its cross-module contract), so their code is the same while
 * their answer is not. Only the watch build uses it.
 */

/** Relative import and re-export specifiers, static or dynamic. */
const relativeSpecifier = /(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/gu

const withoutExtension = (file: string) => file.replace(/\?.*$/u, '').replace(/\.[cm]?[jt]sx?$/u, '')

/** A relative specifier resolved against the importing module's id (Vite ids use `/` on every platform). */
const resolved = (input: { readonly from: string; readonly specifier: string }) => {
  const segments = input.from.split('/').slice(0, -1)
  for (const segment of input.specifier.split('/')) {
    if (segment === '..') segments.pop()
    if (segment !== '.' && segment !== '..') segments.push(segment)
  }
  return segments.join('/')
}

const importedStems = (input: { readonly code: string; readonly id: string }) =>
  [...input.code.matchAll(relativeSpecifier)].flatMap(match => {
    const stem = withoutExtension(resolved({ from: input.id.replace(/\?.*$/u, ''), specifier: match[1] ?? '' }))
    return [stem, `${stem}/index`]
  })

/** The importer levels a saved file's change can reach through yumcss's constant folding. */
const importerLevels = 2

const wrap = (plugin: Plugin): Plugin => {
  const hook = plugin.transform
  if (hook === undefined) return plugin
  const handler = typeof hook === 'function' ? hook : hook.handler
  const answers = new Map<string, { readonly code: string; readonly answer: Awaited<ReturnType<typeof handler>> }>()
  const importers = new Map<string, Set<string>>()
  const forget = (id: string) => {
    const reached = new Set([id])
    let level = [id]
    for (let depth = 0; depth < importerLevels; depth++) {
      level = level.flatMap(file => [...(importers.get(withoutExtension(file)) ?? [])]).filter(file => !reached.has(file))
      for (const file of level) reached.add(file)
    }
    for (const file of reached) answers.delete(file)
  }
  const transform: typeof handler = async function (code, id, options) {
    const known = answers.get(id)
    if (known !== undefined && known.code === code) return known.answer
    const answer = await handler.call(this, code, id, options)
    answers.set(id, { code, answer })
    for (const stem of importedStems({ code, id })) importers.set(stem, (importers.get(stem) ?? new Set()).add(id))
    return answer
  }
  const watchChange = plugin.watchChange
  return {
    ...plugin,
    transform: typeof hook === 'function' ? transform : { ...hook, handler: transform },
    watchChange: function (id, change) {
      forget(id)
      if (watchChange === undefined) return
      return (typeof watchChange === 'function' ? watchChange : watchChange.handler).call(this, id, change)
    },
  }
}

export const TransformMemo = { wrap }
