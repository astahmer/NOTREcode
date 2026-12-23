/* oxlint-disable no-restricted-imports -- measurement tool, outside any Effect runtime */
// worker.mjs vite|rspack TREE OUT RSPACK_CORE [once] : the web UI's hot build on one bundler, told what to save over IPC.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { YumcssRspack } from './yumcss-rspack.mjs'

const [bundler, tree, out, rspackCore, mode] = process.argv.slice(2)
const app = path.join(tree, 'apps/web')
const watch = mode !== 'once'
const load = file => import(pathToFileURL(file).href)
process.chdir(app)
process.env.NODE_ENV = 'production'
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

const { webViteConfig, StylesheetSources, hotBuildDefine } = await load(`${app}/src/vite-config.ts`)
const { TransformMemo } = await load(`${app}/src/transform-memo.ts`)
let settle
const settled = () => new Promise(resolve => (settle = resolve))
/** What the last build wrote: the stylesheets, the scripts' names, the sources in the output, and the errors. */
const built = { css: [], js: [], files: [], errors: [], detail: {} }
const started = performance.now()
let close

if (bundler === 'vite') {
  const { build } = await load(`${app}/node_modules/vite/dist/node/index.js`)
  const config = webViteConfig({ root: app })
  // The same wiring as `watchWeb` in apps/web/src/build.ts.
  // HOOKS=1 times each of our plugins' hooks, to size the work only this side does (page, manifest, preloads). Off in a timed run.
  const timed = plugin => {
    if (process.env.HOOKS !== '1') return plugin
    const copy = { ...plugin }
    for (const hook of ['resolveId', 'load', 'transform', 'generateBundle', 'watchChange']) {
      const handler = typeof plugin[hook] === 'function' ? plugin[hook] : plugin[hook]?.handler
      if (handler === undefined) continue
      const key = `${plugin.name} ${hook}`
      const run = async function (...input) {
        const start = performance.now()
        try {
          return await handler.apply(this, input)
        } finally {
          built.detail[key] = (built.detail[key] ?? 0) + performance.now() - start
        }
      }
      copy[hook] = typeof plugin[hook] === 'function' ? run : { ...plugin[hook], handler: run }
    }
    return copy
  }
  const plugins = config.plugins
    .flat(9)
    .filter(plugin => plugin && plugin.apply !== 'serve')
    .map(plugin => timed(plugin.name === 'yumcss:extract-css' ? TransformMemo.wrap(plugin) : plugin))
  const record = {
    name: 'record',
    writeBundle: (_, bundle) => {
      const outputs = Object.values(bundle)
      built.css = outputs.filter(file => file.fileName.endsWith('.css')).map(file => file.fileName)
      built.js = outputs.filter(file => file.type === 'chunk').map(file => file.fileName)
      built.files = outputs.flatMap(file => (file.type === 'chunk' ? file.moduleIds : []))
    },
  }
  const first = settled()
  const watcher = await build({
    ...config,
    plugins: [...plugins, record],
    define: { ...config.define, [hotBuildDefine]: 'true' },
    build: { ...config.build, outDir: out, emptyOutDir: false, write: true, minify: false, ...(watch ? { watch: {} } : {}) },
  })
  if (watch) {
    watcher.on('event', event => {
      if (event.code === 'START') built.errors = []
      if (event.code === 'ERROR') built.errors.push(String(event.error).slice(0, 600))
      if (event.code === 'BUNDLE_END' || event.code === 'ERROR') event.result?.close()
      if (event.code === 'END') settle?.()
    })
    close = () => watcher.close()
    await first
  }
} else {
  const { rspack } = await load(rspackCore)
  const yumcss = new YumcssRspack({ plugin: TransformMemo.wrap(StylesheetSources.extractor()), app })
  const compiler = rspack({
    mode: 'production',
    context: app,
    target: ['web', 'es2022'],
    entry: { main: './src/web/entry.ts' },
    devtool: false,
    cache: watch,
    output: {
      path: out,
      filename: 'assets/[name]-[contenthash:8].js',
      chunkFilename: 'assets/[name]-[contenthash:8].js',
      cssFilename: 'assets/style.css',
      cssChunkFilename: 'assets/style.css',
      assetModuleFilename: 'assets/[name]-[contenthash:8][ext]',
      module: true,
      chunkFormat: 'module',
      chunkLoading: 'import',
      publicPath: '/',
    },
    experiments: { css: true },
    performance: { hints: false },
    infrastructureLogging: { level: 'error' },
    resolve: { extensions: ['.ts', '.tsx', '.mjs', '.js', '.json'], conditionNames: ['import', 'module', 'browser', 'production', 'style', 'default'] },
    module: {
      parser: { javascript: { importMeta: true } },
      rules: [
        { test: /\.m?js$/, resolve: { fullySpecified: false } },
        { resourceQuery: /yumcss=/, use: [yumcss.loader()] },
        { test: /\.tsx?$/, enforce: 'pre', exclude: /node_modules/, use: [yumcss.loader()] },
        {
          test: /\.tsx?$/,
          loader: 'builtin:swc-loader',
          options: { detectSyntax: 'auto', jsc: { target: 'es2022', parser: { syntax: 'typescript' } } },
          type: 'javascript/auto',
        },
        { test: /\.css$/, oneOf: [{ resourceQuery: /inline|raw/, type: 'asset/source' }, { type: 'css/auto' }] },
      ],
    },
    optimization: {
      minimize: false,
      realContentHash: false,
      moduleIds: 'deterministic',
      splitChunks: {
        chunks: 'all',
        cacheGroups: {
          vendor: { test: /node_modules[\\/](effect|@effect[\\/]platform-browser)[\\/]/, name: 'vendor', chunks: 'initial', priority: 2 },
          style: { type: /^css/, name: 'style', chunks: 'all', enforce: true, priority: 9 },
        },
      },
    },
    plugins: [
      new rspack.DefinePlugin({
        'import.meta.env.DEV': 'false',
        'import.meta.env.PROD': 'true',
        'import.meta.env.MODE': '"production"',
        [hotBuildDefine]: 'true',
      }),
      yumcss,
    ],
  })
  const report = (error, stats) => {
    const json = stats?.toJson({ all: false, errors: true })
    built.errors = [...(error ? [String(error)] : []), ...(json?.errors ?? []).map(found => `${found.moduleName} ${found.message}`.slice(0, 600))]
    // Not from the stats: a rebuild's stats list an unchanged asset without its name.
    const names = Object.keys(stats?.compilation.assets ?? {})
    built.css = names.filter(name => name.endsWith('.css'))
    built.js = names.filter(name => name.endsWith('.js'))
    built.files = [...(yumcss.moduleFiles ?? [])]
    built.detail = { ...yumcss.stats }
    yumcss.stats = { transforms: 0, transformMs: 0, sheetMs: 0 }
  }
  const first = settled()
  // `done` fires once the files are written; reading the stats is this script's cost, so it comes after the clock stops.
  if (watch) {
    const watching = compiler.watch({ aggregateTimeout: 0 }, (error, stats) => settle?.(() => report(error, stats)))
    close = () => new Promise(resolve => watching.close(resolve))
  } else compiler.run((error, stats) => settle?.(() => report(error, stats)))
  ;(await first)?.()
}

const answer = ms => ({
  ms: Math.round(ms),
  css: built.css
    .toSorted()
    .map(name => readFileSync(path.join(out, name), 'utf8'))
    .join('\n/* next file */\n'),
  js: built.js.map(name => path.join(out, name)),
  files: built.files,
  errors: built.errors,
  detail: built.detail,
})
// A watcher left behind by a stopped run would rebuild on the next run's saves, and slow only its own bundler.
process.on('disconnect', () => process.exit(0))
// Leaving before the message is flushed would lose it.
process.send({ first: true, ...answer(performance.now() - started) }, () => watch || process.exit(0))

process.on('message', async message => {
  if (message.stop) {
    await close()
    process.exit(0)
  }
  const next = settled()
  built.detail = {}
  const start = performance.now()
  writeFileSync(path.join(tree, message.file), message.text)
  const after = await next
  const ms = performance.now() - start
  after?.()
  process.send(answer(ms))
})
