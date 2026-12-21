/**
 * What each compiler mode adds to a bundle, for the four schema families this bench measures.
 *
 *   node verification/bench/schema-compilers/bundle-size.ts
 *
 * Four entries are bundled with rolldown and compared: the schemas alone (the baseline), the schemas plus the global JIT
 * side-effect import, the schemas plus the generated AOT module and its `install` call, and a Zod mirror of the same
 * shapes. Each is reported raw, minified and gzip, because the number that matters for a phone on a slow
 * connection is the compressed one.
 *
 * Two things the table cannot show, and the README says instead:
 *
 * - The JIT import is a side effect; a bundler that drops unused side effects could remove it, so a build check must
 *   prove it survived. The `jit-global` entry keeps a reference to `SchemaJITCompiler.enable` for that reason.
 * - AOT does not add a runtime, it adds generated source: its cost is the generated module, which is already in the
 *   repo's tree, plus whatever it keeps from being tree-shaken.
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem } from 'effect'
import { rolldown } from 'rolldown'

const here = new URL('./', import.meta.url)
const scratch = new URL('.generated/bundle/', here)
/** Absolute, so a template below does not have to count  segments from where the entry is written. */
const repo = new URL('../../../', here).pathname

const entries: ReadonlyArray<{ readonly name: string; readonly source: string }> = [
  {
    name: 'baseline',
    source: `import { Schema } from 'effect'
import { ClientFrame, ServerFrame } from '${repo}packages/transport/src/protocol.ts'
import { Hello, PluginFrame } from '${repo}packages/language-host/src/protocol.ts'
import { LayoutDocument } from '${repo}packages/runtime-contracts/src/layout/document.ts'
import { ConformanceReport } from '${repo}packages/conformance/src/report.ts'
const all = [ClientFrame, ServerFrame, Hello, PluginFrame, LayoutDocument, ConformanceReport]
export const decode = all.map(codec => Schema.decodeUnknownSync(codec))
export const isValid = Schema.is(ClientFrame)
`,
  },
  {
    name: 'jit-global',
    source: `import 'effect/schema/SchemaJITCompiler/enable'
import * as JIT from 'effect/schema/SchemaJITCompiler'
import { Schema } from 'effect'
import { ClientFrame, ServerFrame } from '${repo}packages/transport/src/protocol.ts'
import { Hello, PluginFrame } from '${repo}packages/language-host/src/protocol.ts'
import { LayoutDocument } from '${repo}packages/runtime-contracts/src/layout/document.ts'
import { ConformanceReport } from '${repo}packages/conformance/src/report.ts'
const all = [ClientFrame, ServerFrame, Hello, PluginFrame, LayoutDocument, ConformanceReport]
export const decode = all.map(codec => Schema.decodeUnknownSync(codec))
export const isValid = Schema.is(ClientFrame)
// The import is a side effect; keeping a reference makes it survive a bundler that would otherwise drop it.
export const enable = JIT.enable
`,
  },
  {
    name: 'jit-selective',
    source: `import * as JIT from 'effect/schema/SchemaJITCompiler'
import { Schema } from 'effect'
import { ClientFrame, ServerFrame } from '${repo}packages/transport/src/protocol.ts'
import { Hello, PluginFrame } from '${repo}packages/language-host/src/protocol.ts'
import { LayoutDocument } from '${repo}packages/runtime-contracts/src/layout/document.ts'
import { ConformanceReport } from '${repo}packages/conformance/src/report.ts'
const all = [ClientFrame, ServerFrame, Hello, PluginFrame, LayoutDocument, ConformanceReport]
for (const codec of all) JIT.enable(codec.ast)
export const decode = all.map(codec => Schema.decodeUnknownSync(codec))
export const isValid = Schema.is(ClientFrame)
`,
  },
  {
    name: 'aot',
    source: `import { Schema } from 'effect'
import { install } from '${repo}verification/bench/schema-compilers/.generated/decoders.js'
import { ClientFrame, ServerFrame } from '${repo}packages/transport/src/protocol.ts'
import { Hello, PluginFrame } from '${repo}packages/language-host/src/protocol.ts'
import { LayoutDocument } from '${repo}packages/runtime-contracts/src/layout/document.ts'
import { ConformanceReport } from '${repo}packages/conformance/src/report.ts'
const all = [ClientFrame, ServerFrame, Hello, PluginFrame, LayoutDocument, ConformanceReport]
install(all.map(codec => codec.ast))
export const decode = all.map(codec => Schema.decodeUnknownSync(codec))
export const isValid = Schema.is(ClientFrame)
`,
  },
  {
    name: 'zod-mirror',
    source: `import { z } from '${repo}apps/cli/node_modules/zod/index.js'
const clientInfo = z.object({ kind: z.enum(['cli', 'web', 'tui', 'mcp', 'worker', 'sdk', 'other']), name: z.string().max(80).optional() })
const request = z.object({ id: z.string(), operation: z.string(), input: z.unknown() })
const clientFrame = z.discriminatedUnion('_tag', [
  z.object({ _tag: z.literal('Hello'), token: z.string(), client: clientInfo.optional() }),
  z.object({ _tag: z.literal('Invoke'), ...request.shape }),
  z.object({ _tag: z.literal('Cancel'), id: z.string() }),
])
const serverFrame = z.discriminatedUnion('_tag', [
  z.object({ _tag: z.literal('Result'), id: z.string(), output: z.unknown() }),
  z.object({ _tag: z.literal('Complete'), id: z.string() }),
])
const report = z.object({ plugin: z.string(), checks: z.array(z.object({ check: z.string(), findings: z.array(z.object({ message: z.string(), fix: z.string() })) })) })
export const schemas = [clientFrame, serverFrame, report]
export const decode = (input: unknown) => clientFrame.parse(input)
`,
  },
]

/**
 * Gzip through the platform's CompressionStream: no `node:*` import, and the size a server actually sends.
 *
 * Brotli is not measured. Node's CompressionStream has no brotli, `/usr/bin/brotli` is not installed here, and `node:zlib`
 * is not allowed in a bench. Gzip bounds the conclusion: brotli lands 10–20% under gzip on the same input, so a delta
 * that is small in gzip is small in brotli, and one that is large stays large.
 */
const compressed = (text: string): Effect.Effect<number> =>
  Effect.promise(async () => {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))
    return (await new Response(stream).arrayBuffer()).byteLength
  })

const bundle = (name: string, minify: boolean): Effect.Effect<string> =>
  Effect.promise(async () => {
    const build = await rolldown({ input: new URL(`${name}.ts`, scratch).pathname, logLevel: 'silent' })
    try {
      const output = await build.generate({ format: 'esm', minify })
      return output.output.map(chunk => ('code' in chunk ? chunk.code : '')).join('')
    } finally {
      await build.close()
    }
  })

interface Size {
  readonly name: string
  readonly raw: number
  readonly minified: number
  readonly gzip: number
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(scratch, { recursive: true })
  yield* fs.makeDirectory(new URL('results/', here), { recursive: true })
  for (const entry of entries) yield* fs.writeFileString(new URL(`${entry.name}.ts`, scratch), entry.source)

  const sizes: Size[] = []
  for (const entry of entries) {
    const raw = yield* bundle(entry.name, false)
    const minified = yield* bundle(entry.name, true)
    sizes.push({
      name: entry.name,
      raw: new TextEncoder().encode(raw).length,
      minified: new TextEncoder().encode(minified).length,
      gzip: yield* compressed(minified),
    })
  }

  const base = sizes.find(size => size.name === 'baseline')
  const kilobytes = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`
  const delta = (value: number, reference: number) =>
    `${value - reference >= 0 ? '+' : ''}${kilobytes(value - reference)} (${reference === 0 ? '—' : `${((value / reference - 1) * 100).toFixed(1)}%`})`
  yield* Console.log('bundle size, tree-shaken ES module with Effect bundled in')
  yield* Console.log(`  ${'entry'.padEnd(16)}${'raw'.padStart(12)}${'minified'.padStart(12)}${'gzip'.padStart(12)}`)
  for (const size of sizes) {
    yield* Console.log(
      `  ${size.name.padEnd(16)}${kilobytes(size.raw).padStart(12)}${kilobytes(size.minified).padStart(12)}${kilobytes(size.gzip).padStart(12)}`,
    )
  }
  if (base !== undefined) {
    yield* Console.log('')
    yield* Console.log('against the baseline, by the compressed size a server sends')
    for (const size of sizes.filter(entry => entry.name !== 'baseline')) {
      yield* Console.log(
        `  ${size.name.padEnd(16)} raw ${delta(size.raw, base.raw)}  minified ${delta(size.minified, base.minified)}  gzip ${delta(size.gzip, base.gzip)}`,
      )
    }
  }

  yield* fs.writeFileString(
    new URL('results/bundle-size.json', here),
    `${JSON.stringify({ at: new Date().toISOString(), sizes, entries: entries.map(entry => entry.name) }, null, 2)}\n`,
  )
  yield* Console.log('')
  yield* Console.log(`wrote ${new URL('results/bundle-size.json', here).pathname}`)
})

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
