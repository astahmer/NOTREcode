import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path } from 'effect'
import { configEnvironmentNames, QueueConfigRules } from '../src/landing-config.ts'

/**
 * `landq.conf` is decoded from a fixed list of environment variables the consumer copies out of its own environment
 * (`configEnvironmentNames`). A knob the decoder reads but the list omits is silently its default: 2026-12-14,
 * `LANDQ_LAUNCHER` was missing, `config.launcher` read `None`, and the consumer's system tick logged "LANDQ_LAUNCHER is
 * unset" on every turn while `main-system/reds.txt` stayed missing — the gates then counted main's system reds as new.
 * The two lists live in one module; this reads its source so a new knob cannot ship without the list.
 */
describe('landq.conf environment', () => {
  it.effect('lists every variable the decoder reads', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const source = yield* fs.readFileString(path.join(import.meta.dirname, '..', 'src', 'landing-config.ts'))
      const read = new Set([...source.matchAll(/(?:env|value|positive|count|on)\(\s*'([A-Z][A-Z0-9_]+)'/gu)].map(match => match[1] ?? ''))
      const listed = new Set<string>(configEnvironmentNames)
      const missing = [...read].filter(name => !listed.has(name))
      assert.deepStrictEqual(
        missing,
        [],
        'a LANDQ_* / NOTRECODE_* variable the decoder reads is not in configEnvironmentNames, so the consumer never copies it',
      )
      assert.include([...listed], 'LANDQ_LAUNCHER')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  /**
   * The decoder keeps only the `landq.conf` lines whose key is in `confKeys`; a key it reads but that set omits is always
   * unset. 2026-12-20: `delete_landed_jj` was missing, so the delete-landed hook never forgot a landed line's local jj
   * bookmarks and 300 of them piled up in the lead's repository.
   */
  it.effect('keeps every landq.conf key the decoder reads', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const source = yield* fs.readFileString(path.join(import.meta.dirname, '..', 'src', 'landing-config.ts'))
      const read = new Set(
        [...source.matchAll(/value\(\s*'[A-Z][A-Z0-9_]+',\s*'([a-z_]+)'\s*\)|keys\.get\('([a-z_]+)'\)/gu)].map(match => match[1] ?? match[2] ?? ''),
      )
      const block = /const confKeys = new Set\(\[([^\]]*)\]\)/u.exec(source)?.[1] ?? ''
      const kept = new Set([...block.matchAll(/'([a-z_]+)'/gu)].map(match => match[1] ?? ''))
      assert.deepStrictEqual(
        [...read].filter(key => !kept.has(key)),
        [],
        'a landq.conf key the decoder reads is not in confKeys, so its line is dropped',
      )
      assert.include([...read], 'delete_landed_jj')
      assert.include([...read], 'delete_landed_replaced')
      assert.include([...read], 'delete_landed_untouched')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a landq.conf naming delete_landed_jj decodes it', () =>
    Effect.sync(() => {
      const text = [
        'fleet=/f',
        'repo=/f/git',
        'delete_landed=/f/delete-landed.ts',
        'delete_landed_jj=/f/jj',
        'delete_landed_replaced=delete',
        'delete_landed_local=off',
        'delete_landed_untouched=l-cutoff l-cache',
        'host m1,config=/f/lander.conf',
      ].join('\n')
      const decoded = QueueConfigRules.decode('/f/landq.conf', text, () => Option.none())
      if ('message' in decoded) return assert.fail(decoded.message)
      assert.deepStrictEqual(decoded.deleteLandedJj, Option.some('/f/jj'))
      assert.deepStrictEqual(decoded.deleteLandedReplaced, Option.some('delete'))
      assert.deepStrictEqual(decoded.deleteLandedLocal, Option.some('off'))
      assert.deepStrictEqual(decoded.deleteLandedUntouched, ['l-cutoff', 'l-cache'])
    }),
  )

  it.effect('a landq.conf naming main_system_workers reads its launcher from the environment', () =>
    Effect.sync(() => {
      const text = ['fleet=/f', 'repo=/f/git', 'main_system_workers=/f/workers.json', 'main_check=/f/main-check.ts', 'host m1,config=/f/lander.conf'].join('\n')
      const env = new Map([
        ['LANDQ_LAUNCHER', '/f/landq.sh'],
        ['LANDQ_MAIN_SYSTEM_EVERY', '60'],
      ])
      const decoded = QueueConfigRules.decode('/f/landq.conf', text, name => Option.fromNullishOr(env.get(name)))
      assert.notProperty(decoded, 'message')
      if ('message' in decoded) return assert.fail(decoded.message)

      assert.isTrue(Option.isSome(decoded.mainSystem))
      assert.strictEqual(Option.isSome(decoded.launcher) ? decoded.launcher.value : '', '/f/landq.sh')
      assert.strictEqual(
        decoded.mainSystem.pipe(
          Option.map(settings => settings.every),
          Option.getOrElse(() => 0),
        ),
        60,
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
