import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Effect, FileSystem } from 'effect'
import { heapFlags } from '../src/node-flags.ts'
import { serveProgram } from '../src/serve-successor.ts'
import { shimScript } from '../src/lkg/shim.ts'

/** 2026-12-19: a serve restarted through `serve restart` ran `node notre.mjs` without the shebang, so without its heap caps. */
describe('every node launch of the CLI carries the heap flags', () => {
  const bundled = Effect.gen(function* () {
    const host = yield* Host

    return { ...host, execPath: '/usr/bin/node', script: '/opt/notre/dist/notre.mjs' }
  })

  it.effect('the shebang names them', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const source = yield* fs.readFileString(new URL('../src/main.ts', import.meta.url).pathname)
      assert.strictEqual(source.split('\n')[0], `#!/usr/bin/env -S node ${heapFlags.join(' ')}`)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('the entry caps heap growth itself once it outlives a short command', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const source = yield* fs.readFileString(new URL('../src/main.ts', import.meta.url).pathname)
      assert.match(source, /^capHeapGrowth\(\{ afterMs: [\d_]+ \}\)$/mu)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('the lkg shim passes them', () => {
    assert.include(shimScript({ home: '/tmp/home', root: '/tmp/root' }), `exec "$NODE" ${heapFlags.join(' ')} "$DIR/dist/notre.mjs" "$@"`)
  })

  it.effect('a serve successor passes them before its script', () =>
    Effect.gen(function* () {
      const host = yield* bundled
      const words = (yield* serveProgram('/tmp/home').pipe(Effect.provideService(Host, host))).replaceAll("'", '').split(' ')
      assert.deepStrictEqual(words.slice(1, 1 + heapFlags.length), [...heapFlags])
      assert.include(words, '--diagnostic-dir=/tmp/home/diagnostics')
      assert.strictEqual(words.at(-1), host.script)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
