import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { Effect, Layer, Schema } from 'effect'
import { local } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

/**
 * Settings › Multiplayer's list on the real plugins (multiplayer M56, VISION §6 item 35): public pages from share-links
 * and project rules from members, under the visibility the rest of the list keeps. The installation owner sees everyone's,
 * a member the ones they made, a member who made none an empty list, and a guest is refused. Each Revoke goes through the
 * owning plugin, whose own rights decide.
 */

const owner = human('local', { correlationId: 'corr-owner' })
const bea = human('bea', { correlationId: 'corr-bea' })
const cy = human('cy', { correlationId: 'corr-cy' })
const guest: Invocation = { participant: { id: 'guest:inv_x:1', kind: 'human' }, scope: {}, correlationId: 'corr-guest' }

const Row = Schema.Struct({
  kind: Schema.String,
  id: Schema.String,
  thread: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  org: Schema.NullOr(Schema.String),
  sharedBy: Schema.NullOr(Schema.String),
  audience: Schema.String,
  role: Schema.String,
  createdAt: Schema.NullOr(Schema.Int),
  expiresAt: Schema.NullOr(Schema.Int),
})
const Inventory = Schema.Struct({
  admin: Schema.Boolean,
  rows: Schema.Array(Row),
  unavailable: Schema.Array(Schema.Struct({ source: Schema.String, reason: Schema.String })),
})
const Created = Schema.Struct({ id: Schema.String })
const Status = Schema.Struct({ counts: Schema.Struct({ publicPages: Schema.Int, rules: Schema.Int }) })

const shown = (rows: ReadonlyArray<typeof Row.Type>) =>
  rows
    .filter(row => row.kind === 'public-page' || row.kind === 'rule')
    .map(row => `${row.kind} ${row.kind === 'rule' ? `${row.org ?? '-'}/${row.id}` : (row.title ?? '-')} by ${row.sharedBy ?? '-'} · ${row.role}`)
    .toSorted()

/** One home that shares with a team: the team profile (multiplayer on since M42) plus public pages. */
const session = <A, E>(use: Effect.Effect<A, E, Kernel>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* dirs.writeJson(dirs.installationFile, {
      sharing: true,
      profile: { default: 'team' },
      plugins: { builtin: { 'share-links': { enabled: true } } },
    })
    return yield* use.pipe(Effect.provide(local({ project: dirs.project, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))))
  }).pipe(Effect.provide(platform))

describe('multiplayer: public pages and project rules on the real plugins (M56)', () => {
  it.live(
    'the owner sees every public page and project rule, a member only the ones they made, a guest nothing; Revoke goes through the owning plugin',
    () =>
      session(
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const call = <A>(who: Invocation, operation: string, input: Schema.Json, schema: Schema.Codec<A, unknown>) =>
            kernel.invokeEncoded(operation, input).pipe(
              withInvocation(who),
              Effect.flatMap(output => Schema.decodeUnknownEffect(schema)(output)),
            )
          const Json = Schema.Json
          yield* call(owner, 'orgs.create', { id: 'acme', name: 'Acme' }, Json)
          yield* call(owner, 'members.add', { org: 'acme', participant: 'bea', role: 'admin' }, Json)
          yield* call(owner, 'members.add', { org: 'acme', participant: 'cy', role: 'member' }, Json)
          const notes = yield* call(owner, 'threads.create', { title: 'Release notes' }, Created)
          const design = yield* call(bea, 'threads.create', { title: 'Design' }, Created)
          yield* call(owner, 'shareLinks.create', { thread: notes.id }, Json)
          yield* call(bea, 'shareLinks.create', { thread: design.id }, Json)
          yield* call(owner, 'orgs.rules.set', { org: 'acme', project: 'web', role: 'viewer', confirm: true }, Json)
          yield* call(bea, 'orgs.rules.set', { org: 'acme', project: 'api', role: 'commenter', confirm: true }, Json)

          const asOwner = yield* call(owner, 'multiplayer.exposure', {}, Inventory)
          assert.isTrue(asOwner.admin)
          assert.deepStrictEqual(asOwner.unavailable, [])
          assert.deepStrictEqual(shown(asOwner.rows), [
            'public-page Design by bea · view (live)',
            'public-page Release notes by local · view (live)',
            'rule acme/api by bea · commenter',
            'rule acme/web by local · viewer',
          ])
          const page = asOwner.rows.find(row => row.kind === 'public-page' && row.title === 'Release notes')
          assert.isDefined(page)
          assert.strictEqual(page?.audience, 'Anyone with the link')
          assert.isNotNull(page?.createdAt ?? null, 'a public page says when it was made')
          assert.isNotNull(page?.expiresAt ?? null, 'and when it expires (share-links’ default expiry)')
          const rule = asOwner.rows.find(row => row.kind === 'rule' && row.id === 'web')
          assert.isNotNull(rule?.createdAt ?? null, 'a project rule says when it was set')

          const asBea = yield* call(bea, 'multiplayer.exposure', {}, Inventory)
          assert.isFalse(asBea.admin)
          assert.deepStrictEqual(shown(asBea.rows), ['public-page Design by bea · view (live)', 'rule acme/api by bea · commenter'])
          assert.deepStrictEqual((yield* call(bea, 'multiplayer.status', {}, Status)).counts, { publicPages: 1, rules: 1 })

          const asCy = yield* call(cy, 'multiplayer.exposure', {}, Inventory)
          assert.deepStrictEqual(shown(asCy.rows), [], 'a member who shared nothing reads an empty list, never someone else’s')
          const refused = yield* Effect.flip(call(guest, 'multiplayer.exposure', {}, Inventory))
          assert.include(JSON.stringify(refused), 'forbidden')

          // Revoke through the owning plugin: Bea her own page and rule; Cy may not remove Bea's rule.
          const beaPage = asBea.rows.find(row => row.kind === 'public-page')
          yield* call(bea, 'multiplayer.revoke', { kind: 'public-page', id: beaPage?.id ?? '', confirm: true }, Json)
          const cyRefused = yield* Effect.flip(call(cy, 'multiplayer.revoke', { kind: 'rule', id: 'api', org: 'acme', confirm: true }, Json))
          // members' own refusal comes back with its reason and its words, not an empty `refused:` (M56).
          assert.include(JSON.stringify(cyRefused), '"reason":"forbidden"')
          assert.match(JSON.stringify(cyRefused), /orgs\.rules\.remove refused: \w/u)
          yield* call(bea, 'multiplayer.revoke', { kind: 'rule', id: 'api', org: 'acme', confirm: true }, Json)
          assert.deepStrictEqual(shown((yield* call(owner, 'multiplayer.exposure', {}, Inventory)).rows), [
            'public-page Release notes by local · view (live)',
            'rule acme/web by local · viewer',
          ])
        }),
      ),
    60_000,
  )
})
