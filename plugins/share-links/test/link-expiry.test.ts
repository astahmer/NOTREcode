import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { fieldsOf } from '@notrecode/runtime-contracts/schema-fields'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsCreate } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { shareLinksCreate, shareLinksReset, shareLinksPlugin } from '../src/index.ts'

/**
 * Multiplayer M67 (VISION §6 item 32): `notre share-links create --expires-in-hours 24` was refused as "both expiring and
 * never expiring", and a page made from the terminal read never expires. The cause was the contract: `neverExpires` was
 * an optional `true`, the shape every generated command reads as its confirm opt-in, so `--yes` (or a terminal's "yes")
 * set it. It is a plain boolean now, so the command gets a `--never-expires` flag of its own and `--yes` sets nothing.
 */
const alice = human('alice')
const hour = 60 * 60 * 1000
const day = 24 * hour
const start = 1_000_000

/** The flags a generated command reads from an operation's input, as `apps/cli` derives them. */
const flagsOf = (input: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(input)
  return fieldsOf({ ...document.schema, ...(Object.keys(document.definitions).length === 0 ? {} : { $defs: document.definitions }) })
}

const scenario = (title: string, body: (kernel: KernelShape) => Effect.Effect<void, unknown>) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'share-links.db')
      yield* TestClock.setTime(start)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin, shareLinksPlugin({ passphraseIterations: 1_000, owner: alice.participant })])
        yield* body(kernel)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

describe('a public page’s expiry from any caller (M67)', () => {
  it('neverExpires is a flag of its own, never the confirm opt-in a generated command sets with --yes', () => {
    const create = flagsOf(shareLinksCreate.input)
    assert.isUndefined(
      create.find(field => field.confirm),
      'shareLinks.create takes no confirmation, so --yes must set nothing',
    )
    assert.deepInclude(
      create.find(field => field.flag === 'never-expires'),
      { type: 'boolean', confirm: false },
    )
    assert.include(create.find(field => field.flag === 'never-expires')?.description ?? '', 'expires-in-hours')

    const reset = flagsOf(shareLinksReset.input)
    assert.deepStrictEqual(
      reset.filter(field => field.confirm).map(field => field.flag),
      ['confirm'],
      'reset’s only opt-in is confirm',
    )
    assert.deepInclude(
      reset.find(field => field.flag === 'never-expires'),
      { type: 'boolean', confirm: false },
    )
  })

  scenario('no expiry asked is the default days, hours are hours, never is never, and both are refused', kernel =>
    Effect.gen(function* () {
      const thread = (yield* kernel.invoke(threadsCreate, { title: 'Fix login' }).pipe(withInvocation(alice))).id
      const create = (input: { readonly expiresInHours?: number; readonly neverExpires?: boolean }) =>
        kernel.invokeEncoded(shareLinksCreate.id, { thread, ...input }).pipe(withInvocation(alice))
      const expiresAt = (output: Schema.Json) => Schema.decodeUnknownSync(shareLinksCreate.output)(output).share.expiresAt

      assert.strictEqual(expiresAt(yield* create({})), start + 7 * day, 'the default the Share sheet picks too')
      assert.strictEqual(expiresAt(yield* create({ expiresInHours: 24 })), start + 24 * hour)
      assert.strictEqual(expiresAt(yield* create({ expiresInHours: 24, neverExpires: false })), start + 24 * hour, 'false is no wish for never')
      assert.strictEqual(expiresAt(yield* create({ neverExpires: false })), start + 7 * day)
      assert.isNull(expiresAt(yield* create({ neverExpires: true })))

      const both = yield* Effect.flip(kernel.invoke(shareLinksCreate, { thread, expiresInHours: 24, neverExpires: true }).pipe(withInvocation(alice)))
      if (both._tag !== 'ShareLinksFailure') return assert.fail(`expected ShareLinksFailure, got ${both._tag}`)
      assert.strictEqual(both.reason, 'invalid')
      assert.include(both.message, 'cannot both expire and never expire')
      assert.include(both.hint, '--never-expires')
    }),
  )
})
