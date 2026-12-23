/* oxlint-disable no-restricted-imports -- measurement tool, outside any Effect runtime */
// alternate.mjs ROOT SAVES OUT.jsonl : ROOT holds two equal checkouts (tree for Vite, tree-b for Rspack) and tools/ (Rspack).
// Both watchers stay up; every save goes to one, then the other, the order swapping each round. Linux (reads /proc).
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import path from 'node:path'

const commandOf = pid => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8')
  } catch {
    return ''
  }
}

const [root, saves, out] = process.argv.slice(2)
const others = readdirSync('/proc').filter(pid => /^\d+$/u.test(pid) && commandOf(pid).includes(path.join(import.meta.dirname, 'worker.mjs')))
if (others.length > 0) throw new Error(`workers of an earlier run are still up (${others.join(', ')}): stop them first`)
const trees = { vite: path.join(root, 'tree'), rspack: path.join(root, 'tree-b') }
const core = path.join(root, 'tools/node_modules/@rspack/core/dist/index.js')
const results = path.dirname(out)
mkdirSync(results, { recursive: true })
const say = line => {
  console.log(JSON.stringify(line))
  appendFileSync(out, `${JSON.stringify(line)}\n`)
}
const load = () => Number(loadavg()[0].toFixed(1))

// The saved view, with one width read from a constant through a barrel: the longest reach YumCSS folds.
const ui = 'plugins/threads/src/ui'
const view = `${ui}/composer-tray-component.ts`
const constant = `${ui}/bench-width.ts`
const original = readFileSync(path.join(root, 'composer-tray-component.original.ts'), 'utf8')
const state = { mark: 0, gap: 11, width: 240 }
const viewText = () =>
  `import { benchWidth } from './bench-barrel.ts'\n${original.replace("width: '240px'", 'width: benchWidth').replace("width: '28px'", `width: '${state.gap}.5px'`)}\nObject.assign(globalThis, { benchMark: 'mark-${state.mark}' })\n`
const constantText = () => `export const benchWidth = '${state.width}.25px'\n`
if (!original.includes("width: '240px'") || !original.includes("width: '28px'")) throw new Error('the view moved: pick other literals')
for (const tree of Object.values(trees)) {
  writeFileSync(path.join(tree, view), viewText())
  writeFileSync(path.join(tree, constant), constantText())
  writeFileSync(path.join(tree, `${ui}/bench-barrel.ts`), `export * from './bench-width.ts'\n`)
}

const start = (bundler, folder, ...mode) => {
  const child = fork(path.join(import.meta.dirname, 'worker.mjs'), [bundler, trees[bundler], path.join(root, 'out', folder), core, ...mode], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  let take
  const queue = []
  child.on('message', message => (take === undefined ? queue.push(message) : take(message)))
  child.on('exit', code => code !== 0 && (console.error(`${bundler} worker ended with ${code}`), process.exit(1)))
  const next = () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(resolve => (take = message => ((take = undefined), resolve(message)))))
  const ended = new Promise(resolve => child.on('exit', resolve))
  return { child, next, ended }
}

const sha = text => createHash('sha256').update(text).digest('hex').slice(0, 12)
/** YumCSS's part of the stylesheet, untouched: everything before the one authored file. */
const rules = css => css.slice(0, css.indexOf('/* The only authored CSS')).trimEnd()
/** The whole file without what a bundler writes around it: a font's name hash, url() quotes, blank lines, Vite's end marker. */
const canonical = css =>
  css
    .replaceAll(/(\/assets\/[\w.-]+?)-[\w-]{8}(\.woff2)/gu, '$1-HASH$2')
    .replaceAll(/url\((["'])(.*?)\1\)/gu, 'url($2)')
    .replace('/*$vite$:1*/', '')
    .replaceAll('/* The only authored CSS', '\n/* The only authored CSS')
    .replaceAll(/\n\s*\n/gu, '\n')
    .trim()
const relative = (bundler, files) =>
  new Set(
    files.filter(file => file.startsWith(trees[bundler]) && !file.includes('/node_modules/')).map(file => file.slice(trees[bundler].length).split('?')[0]),
  )

const workers = {}
for (const bundler of ['vite', 'rspack']) {
  workers[bundler] = start(bundler, bundler)
  const first = await workers[bundler].next()
  workers[bundler].first = first
  say({
    first: bundler,
    ms: first.ms,
    load: load(),
    cssBytes: first.css.length,
    scripts: first.js.length,
    sources: relative(bundler, first.files).size,
    errors: first.errors,
    detail: first.detail,
  })
  writeFileSync(path.join(results, `first-${bundler}.css`), first.css)
}
const [a, b] = ['vite', 'rspack'].map(bundler => relative(bundler, workers[bundler].first.files))
writeFileSync(
  path.join(results, 'sources.json'),
  JSON.stringify({ onlyVite: [...a].filter(file => !b.has(file)), onlyRspack: [...b].filter(file => !a.has(file)) }, null, 1),
)

const kinds = ['view', 'style', 'view', 'constant']
const last = {}
for (let round = 0; round < Number(saves); round++) {
  const kind = kinds[round % kinds.length]
  if (kind === 'view') state.mark++
  if (kind === 'style') state.gap++
  if (kind === 'constant') state.width++
  const message = kind === 'constant' ? { file: constant, text: constantText() } : { file: view, text: viewText() }
  const order = round % 2 === 0 ? ['vite', 'rspack'] : ['rspack', 'vite']
  for (const bundler of order) {
    // Longer than either watcher's own settling, so no save lands on a build still closing.
    await new Promise(resolve => setTimeout(resolve, 400))
    const at = load()
    workers[bundler].child.send(message)
    const done = await workers[bundler].next()
    last[bundler] = done.css
    const fresh = done.css.includes(`${state.gap}.5px`) && done.css.includes(`${state.width}.25px`)
    const stale = kind !== 'view' && (kind === 'style' ? done.css.includes(`${state.gap - 1}.5px`) : done.css.includes(`${state.width - 1}.25px`))
    const inScript = done.js.some(
      file => readFileSync(file, 'utf8').includes(`mark-${state.mark}'`) || readFileSync(file, 'utf8').includes(`mark-${state.mark}"`),
    )
    say({
      round,
      kind,
      bundler,
      ms: done.ms,
      load: at,
      rules: sha(rules(done.css)),
      css: sha(canonical(done.css)),
      fresh,
      stale,
      inScript,
      errors: done.errors,
      detail: done.detail,
    })
  }
  if (canonical(last.vite) !== canonical(last.rspack)) for (const bundler of order) writeFileSync(path.join(results, `differs-${bundler}.css`), last[bundler])
}
for (const bundler of ['vite', 'rspack']) workers[bundler].child.send({ stop: true })
await Promise.all(Object.values(workers).map(worker => worker.ended))

// What a watcher holds after the last save against a build that never saw the earlier ones.
for (const bundler of ['vite', 'rspack']) {
  const fresh = await start(bundler, `${bundler}-fresh`, 'once').next()
  say({ fresh: bundler, ms: fresh.ms, sameRules: rules(fresh.css) === rules(last[bundler]), sameCss: fresh.css === last[bundler] })
}
say({
  rulesEqual: rules(last.vite) === rules(last.rspack),
  ruleBytes: Buffer.byteLength(rules(last.vite)),
  cssEqual: canonical(last.vite) === canonical(last.rspack),
})
