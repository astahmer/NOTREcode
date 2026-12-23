import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { readDistribution } from '../distribution.ts'
import { PluginIndexBuild } from '../plugin-index-build.ts'

/**
 * plans/work/composition-from-profiles.md A23 (composability P10): each slim surface is built from its profile document
 * (`node apps/cli/build.ts --profile <surface>`) into a bundle whose plugin index names only that surface's packages, the
 * bundle boots from a directory with no `node_modules` (a left-out package is exactly one that is not installed), and on
 * each CLI row of composability §3 it is no slower and no heavier than the full build beside it.
 *
 * Rows M1 (plans/work/solo-and-team.md) adds or redefines go in `surfaces`.
 */
/**
 * The CLI rows of composability §3 a Node bundle can show: cold start and help. A read boot (`threads list`) is not a row
 * yet: the chunk it loads imports `@notrecode/relay` statically, which neither surface names (the `static imports outside
 * the surface` row lists every such package).
 */
const start = [['--version'], ['--help']] as const

const surfaces = [
  { name: 'core', boots: start },
  { name: 'minimal-distribution', boots: start },
] as const

/** Composability §3's noise band for the closure-graph rows. */
const noiseBand = 1.1
const runs = 9

/** A static `import … from "@notrecode/x…"` or bare `import "@notrecode/x…"` in minified output; `import("…")` is not one. */
const staticImport = /(?:\bfrom|\bimport)\s*"(@notrecode\/[a-z0-9-]+)[/"]/gu

const decodeIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginIndexBuild.ReleaseIndex))

/**
 * Printed by the child as it exits: its resident set then. Not `resourceUsage().maxRSS`: Linux carries that peak across
 * exec, so every child would report the spawning test worker's own.
 */
const exitRss = `data:text/javascript,process.on('exit',()=>process.stderr.write('\\nexit-rss\\t'+Math.round(process.memoryUsage.rss()/1024)+'\\n'))`

interface Sample {
  readonly wallMs: number
  readonly rssKiB: number
}

const median = (values: ReadonlyArray<number>) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0

const node = (options: { readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env?: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const started = yield* Clock.currentTimeMillis
      const child = yield* spawner.spawn(
        ChildProcess.make(globalThis.process.execPath, [...options.args], { cwd: options.cwd, env: options.env, extendEnv: true, stdin: 'ignore' }),
      )
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )
      const wallMs = (yield* Clock.currentTimeMillis) - started
      const rssKiB = Number(/exit-rss\t(\d+)/u.exec(stderr)?.[1] ?? Number.NaN)

      return { stdout, stderr, exitCode: Number(exitCode), wallMs, rssKiB }
    }),
  )

describe('a slim distribution built from its profile document', () => {
  // reason: bundles the CLI with rolldown once per surface plus the full build, then boots each bundle
  // runs × boots × 2 times; a loaded fleet host takes several times the 4 s a bundle takes on an idle one
  it.live(
    'ships only its surface, boots, and is no slower or heavier than the full build',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
          const distribution = yield* readDistribution({ root })
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-slim-distribution-' })
          const cwd = path.join(scratch, 'cwd')
          yield* fs.makeDirectory(cwd)

          const build = Effect.fn('slim distribution build')(function* (name: string, profile: ReadonlyArray<string>) {
            const dist = path.join(scratch, name)
            const built = yield* node({ args: [path.join(root, 'apps/cli/build.ts'), '--no-binaries', '--no-web', ...profile, '--out-dir', dist], cwd: root })
            assert.strictEqual(built.exitCode, 0, `build ${name}: ${built.stderr}`)
            const chunks = (yield* fs.readDirectory(path.join(dist, 'chunks')))
              .filter(file => file.endsWith('.mjs'))
              .map(file => path.join(dist, 'chunks', file))
            // `notre.mjs` only imports the build's own entry (`notre-<build>.mjs`), which holds the code.
            const entries = (yield* fs.readDirectory(dist)).filter(file => /^notre(?:-[\w-]+)?\.mjs$/u.test(file))
            assert.lengthOf(entries, 2, `build ${name}: \`notre.mjs\` and the build's own entry`)
            const files = [...entries.map(file => path.join(dist, file)), ...chunks]
            const sizes = yield* Effect.forEach(files, file => Effect.map(fs.stat(file), info => Number(info.size)))
            const texts = yield* Effect.forEach(files, file => fs.readFileString(file))

            return {
              name,
              dist,
              index: yield* decodeIndex(yield* fs.readFileString(path.join(dist, 'plugin-index.json'))),
              chunks: chunks.length,
              bytes: sizes.reduce((sum, size) => sum + size, 0),
              /** Plugin packages the bundle imports statically but does not carry: a boot that loads one such chunk fails. */
              staticImports: [...new Set(texts.flatMap(text => Array.from(text.matchAll(staticImport), match => match[1] ?? '')))].sort(),
            }
          })
          type Bundle = Effect.Success<ReturnType<typeof build>>

          const notre = (bundle: Bundle, args: ReadonlyArray<string>) =>
            node({
              args: ['--import', exitRss, path.join(bundle.dist, 'notre.mjs'), ...args],
              cwd,
              env: { NOTRECODE_HOME: path.join(scratch, `home-${bundle.name}`), NOTRECODE_PROJECT: cwd, NOTRECODE_LKG_ID: '', NO_COLOR: '1' },
            })

          const full = yield* build('full', [])
          // Every row is measured before any is judged, so one run reports the whole table.
          const rows = Array.of<string>()
          const slower = Array.of<string>()
          const judge = (row: string, measure: string, slim: number, full: number) => {
            rows.push(`${row}\t${measure} ${slim} / ${full}`)
            if (slim > full * noiseBand) slower.push(`${row}: ${measure} ${slim} against the full build's ${full}`)
          }
          for (const { name: surface, boots } of surfaces) {
            const keep = new Set(distribution.surfaces.get(surface) ?? [])
            assert.isNotEmpty([...keep], `packages/runtime/profiles/${surface}.json names its packages`)
            const slim = yield* build(surface, ['--profile', surface])

            const entries = slim.index.entries.map(entry => entry.package)
            assert.isNotEmpty(entries, `${surface}: the bundle embeds its surface's built-in entries`)
            assert.deepStrictEqual(
              [...new Set([...entries, ...slim.index.commands.map(row => row.package)])].filter(name => !keep.has(name)).sort(),
              [],
              `${surface}: the plugin index names a package outside packages/runtime/profiles/${surface}.json`,
            )
            assert.isBelow(slim.chunks, full.chunks, `${surface}: chunk count`)
            assert.isBelow(slim.bytes, full.bytes, `${surface}: bundle bytes`)
            const missing = slim.staticImports.filter(name => !keep.has(name))
            rows.push(`${surface}: static imports outside the surface\t${missing.join(' ') || 'none'}`)
            rows.push(`${surface}: bundle\tchunks ${slim.chunks} / ${full.chunks}\tbytes ${slim.bytes} / ${full.bytes}`)

            for (const args of boots) {
              const samples = { full: Array.of<Sample>(), slim: Array.of<Sample>() }
              // Interleaved, so a load spike on the host lands on both bundles rather than on one.
              for (let run = 0; run < runs; run++)
                for (const [side, bundle] of [
                  ['full', full],
                  ['slim', slim],
                ] as const) {
                  const ran = yield* notre(bundle, args)
                  assert.strictEqual(ran.exitCode, 0, `${surface} (${side}) notre ${args.join(' ')}: ${ran.stderr}`)
                  assert.notInclude(ran.stderr, 'Cannot find package', `${surface} (${side}) notre ${args.join(' ')} reached a package it does not ship`)
                  assert.isTrue(Number.isFinite(ran.rssKiB), `${surface} (${side}) notre ${args.join(' ')} printed its exit RSS`)
                  samples[side].push({ wallMs: ran.wallMs, rssKiB: ran.rssKiB })
                }
              const row = `${surface}: notre ${args.join(' ')}`
              judge(row, 'median wall ms', median(samples.slim.map(sample => sample.wallMs)), median(samples.full.map(sample => sample.wallMs)))
              judge(row, 'median exit RSS KiB', median(samples.slim.map(sample => sample.rssKiB)), median(samples.full.map(sample => sample.rssKiB)))
            }
          }
          console.log(rows.map(row => `slim-distribution\t${row}`).join('\n'))
          assert.deepStrictEqual(slower, [], 'a slim build is slower or heavier than the full build beyond the noise band')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    600_000,
  )
})
