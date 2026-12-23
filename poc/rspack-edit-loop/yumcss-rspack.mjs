/* oxlint-disable no-restricted-imports -- measurement tool, outside any Effect runtime */
// The web build's own YumCSS plugin, memo included, driven by Rspack: nothing in YumCSS or in `transform-memo.ts` changes.
// Vite hook -> Rspack: transform and load -> a loader; watchChange -> `watchRun`; generateBundle -> `processAssets`.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const relativeSpecifier = /(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/gu
/** As in `transform-memo.ts`: YumCSS folds a constant read through one barrel. */
const importerLevels = 2

const isFile = file => existsSync(file) && statSync(file).isFile()
const importedFiles = ({ code, file }) =>
  [...code.matchAll(relativeSpecifier)].flatMap(match => {
    const base = path.resolve(path.dirname(file), match[1])
    const found = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find(isFile)
    return found === undefined ? [] : [found]
  })

export class YumcssRspack {
  /** `plugin` is `TransformMemo.wrap(StylesheetSources.extractor())`; `app` is the folder virtual modules resolve from. */
  constructor({ plugin, app }) {
    this.plugin = plugin
    this.shims = path.join(app, '.yumcss-rspack')
    this.stats = { transforms: 0, transformMs: 0, sheetMs: 0 }
    mkdirSync(this.shims, { recursive: true })
    for (const name of ['virtual.css', 'virtual.js']) writeFileSync(path.join(this.shims, name), '')
    plugin.configResolved({ command: 'build', root: app, build: { ssr: false } })
  }

  loader() {
    return { loader: path.join(import.meta.dirname, 'yumcss-loader.cjs'), options: { adapter: this } }
  }

  async transform({ code, file, dependsOn }) {
    const start = performance.now()
    const answer = await this.plugin.transform.call({ warn: message => console.error(message) }, code, file, {})
    if (answer !== null && answer !== undefined) this.follow({ code, file, dependsOn })
    this.stats.transforms++
    this.stats.transformMs += performance.now() - start
    // Rspack reads `yumcss:` as a URL scheme, so a virtual module is a query on an empty file.
    return (answer?.code ?? code)
      .replaceAll(/(["'])(yumcss:[^"'\s]+)\1/gu, (_, quote, id) => {
        const shim = path.join(this.shims, id.startsWith('yumcss:css') ? 'virtual.css' : 'virtual.js')
        return `${quote}${shim}?yumcss=${encodeURIComponent(id)}${quote}`
      })
      .replaceAll('@vite-ignore', 'webpackIgnore: true')
  }

  /** Rspack keeps an unchanged module's answer, so a module names the files whose constants YumCSS folded into it. */
  follow({ code, file, dependsOn }) {
    let level = [{ code, file }]
    const seen = new Set([file])
    for (let depth = 0; depth < importerLevels; depth++)
      level = level.flatMap(importedFiles).flatMap(found => {
        if (seen.has(found) || !/\.tsx?$/u.test(found)) return []
        seen.add(found)
        dependsOn(found)
        return depth + 1 < importerLevels ? [{ code: readFileSync(found, 'utf8'), file: found }] : []
      })
  }

  load(id) {
    const answer = this.plugin.load(this.plugin.resolveId(id))
    return answer.code ?? answer
  }

  apply(compiler) {
    const { Compilation, sources } = compiler.webpack
    compiler.hooks.watchRun.tap('yumcss', running => {
      for (const file of [...(running.modifiedFiles ?? []), ...(running.removedFiles ?? [])]) this.plugin.watchChange(file, { event: 'update' })
    })
    compiler.hooks.thisCompilation.tap('yumcss', compilation => {
      compilation.hooks.processAssets.tap({ name: 'yumcss', stage: Compilation.PROCESS_ASSETS_STAGE_ADDITIONS }, assets => {
        const start = performance.now()
        const files = new Set()
        for (const module of compilation.modules)
          for (const inner of module.modules ?? [module]) {
            const file = inner.resource?.split('?', 1)[0]
            if (file === undefined || file.includes('/node_modules/') || compilation.chunkGraph.getModuleChunks(module).length === 0) continue
            files.add(file)
          }
        const bundle = { modules: { type: 'chunk', moduleIds: [...files] } }
        for (const name of Object.keys(assets))
          if (name.endsWith('.css')) bundle[name] = { type: 'asset', fileName: name, source: String(assets[name].source()) }
        this.plugin.generateBundle.handler.call(
          {
            error: message => {
              throw new Error(message)
            },
          },
          {},
          bundle,
        )
        for (const [name, output] of Object.entries(bundle)) if (output.type === 'asset') compilation.updateAsset(name, new sources.RawSource(output.source))
        this.moduleFiles = files
        this.stats.sheetMs += performance.now() - start
      })
    })
  }
}
