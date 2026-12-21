import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CallerGrant, CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import {
  MultiplayerFailure,
  multiplayerExposure,
  multiplayerRevoke,
  multiplayerRevokeAll,
  multiplayerSummary,
  operations,
} from '@notrecode/multiplayer/contracts'
import { makeMultiplayerPlugin } from '@notrecode/multiplayer/plugin'
import { summaryOf } from '@notrecode/multiplayer/summary'
import { Effect, Option, Schema } from 'effect'

/**
 * Multiplayer reads every row from the plugin that owns it and revokes through that plugin's own operation. The fixtures
 * below stand in for those plugins and answer EVERY row whoever asks, so what a caller sees here is multiplayer's own
 * filter: the installation owner sees everyone's rows, anyone else only what they shared, a guest nothing.
 */

const now = 1_000_000
const later = 2_000_000

/** What the stand-in operations read of their input (and the mutations record): every field multiplayer passes them. */
const FixtureInput = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  thread: Schema.optionalKey(Schema.String),
  with: Schema.optionalKey(Schema.String),
  org: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
  key: Schema.optionalKey(Schema.String),
  guest: Schema.optionalKey(Schema.String),
  confirm: Schema.optionalKey(Schema.Boolean),
})
type FixtureInput = typeof FixtureInput.Type

const op = (id: string, kind: 'query' | 'mutation' = 'query') => defineOperation({ id, kind, description: 'fixture', input: FixtureInput, output: Schema.Json })

interface World {
  readonly origin: string | null
  /** `web-auth.publicUrl` as config answers it: the address the owner set, not a running public URL. */
  readonly publicUrl: string | null
  readonly calls: Array<string>
  /** More rows than the shared fixtures: invitations, grants on t2, project rules (members' `orgs.rules.list`), a thread nobody may read. */
  readonly more?: {
    readonly invites?: ReadonlyArray<ReturnType<typeof invite>>
    readonly grants?: ReadonlyArray<typeof Schema.Json.Type>
    readonly rules?: typeof Schema.Json.Type
    readonly unreadable?: string
    /** members' `mayShare` on t2: false for an org member who manages it only to rename or archive it. */
    readonly mayShare?: boolean
  }
}

const owner = (input: FixtureInput) => input.thread

const links = [
  {
    id: 'sl_1',
    thread: 't1',
    mode: 'snapshot',
    include: 'messages',
    protected: false,
    createdBy: { id: 'root', kind: 'human' },
    createdAt: 10,
    expiresAt: later,
    revokedAt: null,
    views: 3,
    lastViewedAt: 50,
  },
  {
    id: 'sl_2',
    thread: 't2',
    mode: 'live',
    include: 'messages',
    protected: true,
    createdBy: { id: 'sam', kind: 'human' },
    createdAt: 20,
    expiresAt: null,
    revokedAt: null,
    views: 0,
    lastViewedAt: null,
  },
  // Revoked and expired links are not exposure.
  {
    id: 'sl_old',
    thread: 't2',
    mode: 'live',
    include: 'messages',
    protected: false,
    createdBy: { id: 'sam', kind: 'human' },
    createdAt: 5,
    expiresAt: 100,
    revokedAt: null,
    views: 0,
    lastViewedAt: null,
  },
]

const invite = (fields: {
  id: string
  thread: string
  createdBy: string
  joined: ReadonlyArray<{ participant: string; name: string | null; at: number }>
  expiresAt?: number
  target?: 'person' | 'anyone'
}) => ({
  id: fields.id,
  thread: fields.thread,
  role: 'commenter',
  target: fields.target ?? 'person',
  name: fields.id === 'inv_1' ? 'Bea' : null,
  rights: ['read', 'comment'],
  createdBy: fields.createdBy,
  createdAt: 30,
  expiresAt: fields.expiresAt ?? later,
  maxUses: 1,
  uses: fields.joined.length,
  revokedAt: null,
  // invites' own order: expired before joined (plugins/invites/src/plugin.ts statusOf).
  status: (fields.expiresAt ?? later) <= now ? 'expired' : fields.joined.length > 0 ? 'joined' : 'pending',
  joined: fields.joined,
})

const invites = [
  invite({ id: 'inv_1', thread: 't1', createdBy: 'root', joined: [{ participant: 'guest:inv_1:1', name: 'Bea', at: 60 }] }),
  invite({ id: 'inv_2', thread: 't2', createdBy: 'sam', joined: [] }),
]

const access = {
  t1: {
    thread: 't1',
    org: null,
    visibility: 'private',
    approvals: 'everyone',
    createdBy: 'root',
    grants: [
      { participant: 'root', rights: ['read', 'manage'], grantedBy: 'root', at: 1 },
      { participant: 'lee', rights: ['read', 'queue'], grantedBy: 'root', at: 40 },
      { participant: 'guest:inv_1:*', rights: ['read', 'comment'], grantedBy: 'root', at: 30 },
    ],
    rights: ['read', 'manage'],
    mayShare: true,
    enforced: true,
  },
  t2: {
    thread: 't2',
    org: 'acme',
    visibility: 'shared',
    approvals: 'everyone',
    createdBy: 'sam',
    grants: [
      { participant: 'sam', rights: ['read', 'manage'], grantedBy: 'sam', at: 1 },
      { participant: 'kim', rights: ['read'], grantedBy: 'sam', at: 45, until: later },
    ],
    rights: ['read', 'manage'],
    mayShare: true,
    enforced: true,
  },
} as const

const fixtures = (world: World) => {
  const call = (id: string, kind: 'query' | 'mutation' = 'query', run: (input: FixtureInput) => Schema.Json = () => ({})) => {
    const operation = op(id, kind)
    return {
      operation,
      contribution: contribute(operation).impl({
        name: 'fixture',
        run: (input: FixtureInput) =>
          // A throw is the owning plugin's refusal: a failure, as a real operation answers one.
          Effect.try({
            try: () => {
              if (kind === 'mutation') world.calls.push(`${id} ${JSON.stringify(input)}`)
              return run(input)
            },
            catch: error => new OperationDenied({ operationId: id, reason: error instanceof Error ? error.message : String(error), by: 'fixture' }),
          }),
      }),
    }
  }
  const me = op('members.me')
  const entries = [
    call('threads.access', 'query', input => {
      if (owner(input) === world.more?.unreadable) throw new Error('not found')
      return owner(input) === 't2'
        ? { ...access.t2, grants: [...access.t2.grants, ...(world.more?.grants ?? [])], mayShare: world.more?.mayShare ?? access.t2.mayShare }
        : access.t1
    }),
    // threads.get takes `{thread}` (plugins/threads/src/contracts.ts); any other input reads no title.
    call('threads.get', 'query', input => {
      const id = input.thread
      if (id === undefined) throw new Error('threads.get needs its thread')
      return { id, title: id === 't1' ? 'Release notes' : 'Design' }
    }),
    call('threads.unshare', 'mutation'),
    call('shareLinks.list', 'query', input => links.filter(link => owner(input) === undefined || link.thread === owner(input))),
    call('shareLinks.revoke', 'mutation'),
    call('invites.list', 'query', input => ({
      thread: owner(input) ?? null,
      invites: [...invites, ...(world.more?.invites ?? [])].filter(row => owner(input) === undefined || row.thread === owner(input)),
    })),
    call('invites.revoke', 'mutation'),
    call('invites.removeGuest', 'mutation'),
    call('web.publicOrigin', 'query', () => ({ origin: world.origin })),
    call('tunnel.status', 'query', () => ({
      url: world.origin,
      provider: 'tailscale-funnel',
      startedBy: 'root',
      startedAt: 70,
      providers: [],
      preferred: null,
    })),
    call('tunnel.stop', 'mutation'),
    call('participants.resolve', 'query', () => ({
      profiles: [
        { participant: 'sam', name: 'Sam' },
        { participant: 'kim', name: 'Kim' },
        // Nobody named root: participants.resolve falls back to the id.
        { participant: 'root', name: 'root' },
      ],
    })),
    call('config.get', 'query', input => {
      const key = input.key ?? ''
      // share-links is not loaded: its keys are unknown to config, which refuses them.
      if (key.startsWith('share-links.')) throw new Error('unknown key')
      if (key === 'web-auth.publicUrl') return { settings: [{ key, plugin: 'web-auth', value: world.publicUrl }] }
      return { settings: [{ key, plugin: key.slice(0, key.indexOf('.')), value: key === 'invites.maxUses' ? 3 : 'shared' }] }
    }),
    ...(world.more?.rules === undefined ? [] : [call('orgs.rules.list', 'query', () => world.more?.rules ?? null)]),
  ]
  return definePlugin({
    id: 'sharing-fixture',
    version: '1.0.0',
    operations: [...entries.map(entry => entry.operation), me],
    setup: Effect.succeed([
      ...entries.map(entry => entry.contribution),
      contribute(me).impl({
        name: 'fixture',
        run: () =>
          Effect.gen(function* () {
            const id = (yield* CurrentInvocation).participant.id

            return { participant: id, subject: id, installationOwner: id === 'root', enforced: true, memberships: [] }
          }),
      }),
    ]),
  })
}

const as = (id: string) => Effect.provideService(CurrentInvocation, { participant: { id, kind: 'human' }, scope: {}, correlationId: 'test' })

/** Sam: a member's browser, granted the sharing operations but never `tunnel.*` (an admin exposure). */
const samGrant = new Set([
  ...operations.map(entry => entry.id),
  'shareLinks.list',
  'shareLinks.revoke',
  'invites.list',
  'invites.revoke',
  'invites.removeGuest',
  'threads.access',
  'threads.unshare',
])
const asSam = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(as('sam'), Effect.provideService(CallerGrant, samGrant))
const asRoot = as('root')

const scene = (origin: string | null = 'https://box.ts.net:8443', publicUrl: string | null = null, more?: World['more']) =>
  Effect.gen(function* () {
    const world: World = { origin, publicUrl, calls: [], ...(more === undefined ? {} : { more }) }
    const kernel = yield* makeKernel([fixtures(world), makeMultiplayerPlugin({ now: Effect.succeed(now) })])

    return { kernel, world }
  })

const failureOf = <A, R>(effect: Effect.Effect<A, unknown, R>) =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(effect)
    const decoded = Schema.decodeUnknownOption(MultiplayerFailure)(failure)

    return Option.isSome(decoded) ? decoded.value : yield* Effect.die(`expected MultiplayerFailure, got ${String(failure)}`)
  })

const keys = (rows: ReadonlyArray<{ readonly kind: string; readonly id: string }>) => rows.map(row => `${row.kind}:${row.id}`).toSorted()

describe('multiplayer.exposure', () => {
  it.effect('a member sees only what they shared, even when a source answers everyone’s rows', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel } = yield* scene()
        const inventory = yield* kernel.invoke(multiplayerExposure, {}).pipe(asSam)
        assert.isFalse(inventory.admin)
        assert.deepStrictEqual(keys(inventory.rows), ['grant:kim', 'invitation:inv_2', 'public-page:sl_2'])
        const grant = inventory.rows.find(row => row.kind === 'grant')
        assert.deepInclude(grant, { thread: 't2', title: 'Design', audience: 'Kim', role: 'read', expiresAt: later, sharedByName: 'Sam' })
        const page = inventory.rows.find(row => row.kind === 'public-page')
        assert.deepInclude(page, { audience: 'Anyone with the link and passphrase', role: 'view (live)', lastOpenedAt: null })
        // No tunnel row: Sam's grant does not reach `tunnel.*`. Members here has no project rules: Sam reads that they are
        // unknown, the same answer the owner gets (M56), never an empty list that says nothing is shared by rule.
        assert.deepStrictEqual(
          inventory.unavailable.map(entry => entry.source),
          ['rules'],
        )
      }),
    ),
  )

  it.effect('the installation owner sees everyone’s rows, the guests, the public URL, and that rules are unavailable', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel } = yield* scene()
        const inventory = yield* kernel.invoke(multiplayerExposure, {}).pipe(asRoot)
        assert.isTrue(inventory.admin)
        assert.deepStrictEqual(keys(inventory.rows), [
          'grant:kim',
          'grant:lee',
          'guest:guest:inv_1:1',
          'invitation:inv_1',
          'invitation:inv_2',
          'public-page:sl_1',
          'public-page:sl_2',
          'tunnel:tunnel',
        ])
        const guest = inventory.rows.find(row => row.kind === 'guest')
        assert.deepInclude(guest, { thread: 't1', title: 'Release notes', audience: 'Bea', role: 'commenter', lastOpenedAt: 60 })
        const invitation = inventory.rows.find(row => row.id === 'inv_1')
        assert.deepInclude(invitation, { audience: 'Bea', expiresAt: later, lastOpenedAt: 60 })
        const tunnel = inventory.rows.find(row => row.kind === 'tunnel')
        assert.deepInclude(tunnel, { audience: 'The internet, at https://box.ts.net:8443', sharedBy: 'root' })
        // A name that is only the id again is no name: the row says `root` once, never `root · root`.
        assert.isNull(tunnel?.sharedByName)
        assert.deepStrictEqual(
          inventory.unavailable.map(entry => entry.source),
          ['rules'],
        )
        assert.strictEqual(inventory.publicOrigin, 'https://box.ts.net:8443')
      }),
    ),
  )

  it.effect('one thread narrows the rows to it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel } = yield* scene()
        const inventory = yield* kernel.invoke(multiplayerExposure, { thread: 't1' }).pipe(asRoot)
        assert.deepStrictEqual(keys(inventory.rows), ['grant:lee', 'guest:guest:inv_1:1', 'invitation:inv_1', 'public-page:sl_1'])
      }),
    ),
  )

  it.effect('an expired invitation whose guests are still signed in stays exposure, and Revoke all revokes it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        // The link no longer redeems, but the sessions it opened stand until the invitation is revoked.
        const { kernel, world } = yield* scene(null, null, {
          invites: [
            invite({ id: 'inv_3', thread: 't2', createdBy: 'sam', joined: [{ participant: 'guest:inv_3:1', name: 'Cy', at: 400 }], expiresAt: 500 }),
            invite({ id: 'inv_4', thread: 't2', createdBy: 'sam', joined: [], expiresAt: 500 }),
          ],
        })
        const inventory = yield* kernel.invoke(multiplayerExposure, {}).pipe(asSam)
        assert.deepStrictEqual(keys(inventory.rows), ['grant:kim', 'guest:guest:inv_3:1', 'invitation:inv_2', 'invitation:inv_3', 'public-page:sl_2'])
        const summary = yield* kernel.invoke(multiplayerSummary, { thread: 't2' }).pipe(asSam)
        assert.strictEqual(summary.counts.guests, 1)
        const result = yield* kernel.invoke(multiplayerRevokeAll, { scope: 'mine', confirm: true }).pipe(asSam)
        assert.deepStrictEqual(result.failed, [])
        assert.include(world.calls, 'invites.revoke {"id":"inv_3","confirm":true}')
        assert.notInclude(world.calls, 'invites.revoke {"id":"inv_4","confirm":true}')
      }),
    ),
  )

  it.effect('a person share that stands until removed (`until: null`) is listed with no end', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel } = yield* scene(null, null, { grants: [{ participant: 'max', rights: ['read'], grantedBy: 'sam', at: 46, until: null }] })
        const inventory = yield* kernel.invoke(multiplayerExposure, {}).pipe(asSam)
        assert.deepStrictEqual(keys(inventory.rows), ['grant:kim', 'grant:max', 'invitation:inv_2', 'public-page:sl_2'])
        assert.isNull(inventory.rows.find(row => row.id === 'max')?.expiresAt)
        const summary = yield* kernel.invoke(multiplayerSummary, { thread: 't2' }).pipe(asSam)
        assert.strictEqual(summary.counts.people, 2)
        // Sam manages t2: the header draws Share beside the chip, which then keeps a quiet reach to itself.
        assert.strictEqual(summary.manages, true)
      }),
    ),
  )

  it.effect('a member who manages t2 only to rename or archive it has no Share, so the chip keeps naming its reach (PR #82 review)', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel } = yield* scene(null, null, { mayShare: false })
        const summary = yield* kernel.invoke(multiplayerSummary, { thread: 't2' }).pipe(asSam)
        assert.isUndefined(summary.manages)
      }),
    ),
  )

  it.effect('a share with an organization (`org:<id>`) reads as that organization, not as one person', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel } = yield* scene(null, null, { grants: [{ participant: 'org:acme', rights: ['read'], grantedBy: 'sam', at: 47 }] })
        const inventory = yield* kernel.invoke(multiplayerExposure, {}).pipe(asSam)
        assert.deepInclude(
          inventory.rows.find(row => row.id === 'org:acme'),
          { kind: 'grant', audience: 'Organization acme' },
        )
        const summary = yield* kernel.invoke(multiplayerSummary, { thread: 't2' }).pipe(asSam)
        assert.deepStrictEqual(summary.counts.people, 1)
        assert.include(summary.detail, 'and its organization by role')
      }),
    ),
  )

  it.effect('the owner sees each project rule as members lists it: who set it and when', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel } = yield* scene(null, null, { rules: { rules: [{ org: 'acme', project: 'p1', role: 'viewer', setBy: 'root', setAt: 80 }] } })
        const inventory = yield* kernel.invoke(multiplayerExposure, {}).pipe(asRoot)
        assert.deepInclude(
          inventory.rows.find(row => row.kind === 'rule'),
          { id: 'p1', org: 'acme', role: 'viewer', sharedBy: 'root', createdAt: 80 },
        )
        assert.notInclude(
          inventory.unavailable.map(entry => entry.source),
          'rules',
        )
      }),
    ),
  )

  it.effect('a project rule without setBy is not guessed from another field: the rules read as unavailable (PR #82 review 2, point 6)', () =>
    Effect.scoped(
      Effect.gen(function* () {
        // members' ProjectRule always names `setBy` and `setAt`; an answer under other names is a renamed contract, and
        // reading `addedBy` or `createdBy` in its place would hide the rename instead of failing on it.
        const { kernel } = yield* scene(null, null, { rules: { rules: [{ org: 'acme', project: 'p1', role: 'viewer', addedBy: 'root', addedAt: 80 }] } })
        const inventory = yield* kernel.invoke(multiplayerExposure, {}).pipe(asRoot)
        assert.isFalse(inventory.rows.some(row => row.kind === 'rule'))
        assert.deepInclude(inventory.unavailable, { source: 'rules', reason: 'orgs.rules.list returned an answer multiplayer does not read' })
      }),
    ),
  )

  it.effect('a member sees the project rules they set and never anyone else’s, as the rest of the list (M56)', () =>
    Effect.scoped(
      Effect.gen(function* () {
        // members answers the rules of the caller's organizations: Sam's and the owner's alike.
        const rules = {
          rules: [
            { org: 'acme', project: 'p1', role: 'viewer', setBy: 'root', setAt: 80 },
            { org: 'acme', project: 'p2', role: 'commenter', setBy: 'sam', setAt: 90 },
          ],
        }
        const { kernel } = yield* scene(null, null, { rules })
        const asMember = yield* kernel.invoke(multiplayerExposure, {}).pipe(asSam)
        assert.deepStrictEqual(
          asMember.rows.filter(row => row.kind === 'rule').map(row => `${row.id} ${row.sharedBy ?? '-'} ${row.sharedByName ?? '-'}`),
          ['p2 sam Sam'],
        )
        assert.notInclude(
          asMember.unavailable.map(entry => entry.source),
          'rules',
        )
        const asOwner = yield* kernel.invoke(multiplayerExposure, {}).pipe(asRoot)
        assert.deepStrictEqual(
          asOwner.rows
            .filter(row => row.kind === 'rule')
            .map(row => row.id)
            .toSorted(),
          ['p1', 'p2'],
        )
        // One thread's rows never carry a rule: a rule shares new threads of a project, not this one.
        const narrowed = yield* kernel.invoke(multiplayerExposure, { thread: 't2' }).pipe(asSam)
        assert.isFalse(narrowed.rows.some(row => row.kind === 'rule'))
      }),
    ),
  )

  it.effect('a guest is refused every multiplayer operation', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel } = yield* scene()
        const exposure = yield* failureOf(kernel.invoke(multiplayerExposure, {}).pipe(as('guest:inv_1:1')))
        assert.strictEqual(exposure.reason, 'forbidden')
        const summary = yield* failureOf(kernel.invoke(multiplayerSummary, { thread: 't1' }).pipe(as('guest:inv_1:1')))
        assert.strictEqual(summary.reason, 'forbidden')
        const revoke = yield* failureOf(kernel.invoke(multiplayerRevokeAll, { confirm: true }).pipe(as('guest:inv_1:1')))
        assert.strictEqual(revoke.reason, 'forbidden')
      }),
    ),
  )

  it.effect('a bridged Discord guest is a guest too: refused every multiplayer operation (M50)', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel } = yield* scene()
        const exposure = yield* failureOf(kernel.invoke(multiplayerExposure, {}).pipe(as('bridge:discord:42')))
        assert.strictEqual(exposure.reason, 'forbidden')
        const summary = yield* failureOf(kernel.invoke(multiplayerSummary, { thread: 't1' }).pipe(as('bridge:discord:42')))
        assert.strictEqual(summary.reason, 'forbidden')
      }),
    ),
  )
})

describe('multiplayer.revoke', () => {
  it.effect('dispatches each kind to the operation of the plugin that owns it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel, world } = yield* scene()
        yield* kernel.invoke(multiplayerRevoke, { kind: 'public-page', id: 'sl_1', confirm: true }).pipe(asRoot)
        yield* kernel.invoke(multiplayerRevoke, { kind: 'invitation', id: 'inv_2', confirm: true }).pipe(asRoot)
        const guest = yield* kernel.invoke(multiplayerRevoke, { kind: 'guest', id: 'guest:inv_1:1', thread: 't1', confirm: true }).pipe(asRoot)
        yield* kernel.invoke(multiplayerRevoke, { kind: 'grant', id: 'lee', thread: 't1', confirm: true }).pipe(asRoot)
        yield* kernel.invoke(multiplayerRevoke, { kind: 'tunnel', id: 'tunnel', confirm: true }).pipe(asRoot)
        assert.deepStrictEqual(guest, { kind: 'guest', id: 'guest:inv_1:1', thread: 't1' })
        assert.deepStrictEqual(world.calls, [
          'shareLinks.revoke {"id":"sl_1","confirm":true}',
          'invites.revoke {"id":"inv_2","confirm":true}',
          'invites.revoke {"id":"inv_1","confirm":true}',
          'threads.unshare {"thread":"t1","with":"lee"}',
          'tunnel.stop {}',
        ])
      }),
    ),
  )

  // D86: a guest of a link for anyone leaves alone, the link stays for the others; a named person's guest is the invitation.
  it.effect('a guest of a link for anyone is removed alone; the guest of a named invitation ends its invitation', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const link = invite({
          id: 'inv_4',
          thread: 't1',
          createdBy: 'root',
          target: 'anyone',
          joined: [
            { participant: 'guest:inv_4:1', name: null, at: 70 },
            { participant: 'guest:inv_4:2', name: 'Cy', at: 80 },
          ],
        })
        const { kernel, world } = yield* scene(undefined, null, { invites: [link] })
        const removed = yield* kernel.invoke(multiplayerRevoke, { kind: 'guest', id: 'guest:inv_4:2', thread: 't1', confirm: true }).pipe(asRoot)
        assert.deepStrictEqual(removed, { kind: 'guest', id: 'guest:inv_4:2', thread: 't1' })
        yield* kernel.invoke(multiplayerRevoke, { kind: 'guest', id: 'guest:inv_1:1', confirm: true }).pipe(asRoot)
        assert.deepStrictEqual(world.calls, [
          'invites.removeGuest {"id":"inv_4","guest":"guest:inv_4:2","confirm":true}',
          'invites.revoke {"id":"inv_1","confirm":true}',
        ])
      }),
    ),
  )

  // M71 (D168): a phone let in to t1 by inv_1 and then to t2 by its own invitation is listed on t2 as inv_1's guest, so
  // Remove there ends t2's invitation, the one that let that guest into t2, and never inv_1 on t1.
  it.effect('a guest on a thread its phone was added to is removed by that thread’s invitation (M71)', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const added = invite({ id: 'inv_add', thread: 't2', createdBy: 'root', joined: [{ participant: 'guest:inv_1:1', name: 'Bea', at: 90 }] })
        const { kernel, world } = yield* scene(undefined, null, { invites: [added] })
        const inventory = yield* kernel.invoke(multiplayerExposure, {}).pipe(asRoot)
        assert.isDefined(inventory.rows.find(row => row.kind === 'guest' && row.id === 'guest:inv_1:1' && row.thread === 't2'))
        const removed = yield* kernel.invoke(multiplayerRevoke, { kind: 'guest', id: 'guest:inv_1:1', thread: 't2', confirm: true }).pipe(asRoot)
        assert.deepStrictEqual(removed, { kind: 'guest', id: 'guest:inv_1:1', thread: 't2' })
        assert.deepStrictEqual(world.calls, ['invites.revoke {"id":"inv_add","confirm":true}'])
      }),
    ),
  )

  // D86: Remove on one guest never widens to its whole link when the invitation cannot be read.
  it.effect('a guest whose invitation is not listed is refused, and nothing is revoked', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel, world } = yield* scene()
        const failure = yield* failureOf(kernel.invoke(multiplayerRevoke, { kind: 'guest', id: 'guest:inv_9:1', thread: 't1', confirm: true }).pipe(asRoot))
        assert.strictEqual(failure.reason, 'not-found')
        assert.deepStrictEqual(world.calls, [])
      }),
    ),
  )

  it.effect('refuses the public URL to a member, without calling tunnel.stop', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel, world } = yield* scene()
        const failure = yield* failureOf(kernel.invoke(multiplayerRevoke, { kind: 'tunnel', id: 'tunnel', confirm: true }).pipe(asSam))
        assert.strictEqual(failure.reason, 'forbidden')
        assert.deepStrictEqual(world.calls, [])
      }),
    ),
  )

  it.effect('a person share needs its thread, and a project rule is unavailable until members has orgs.rules', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel, world } = yield* scene()
        const grant = yield* failureOf(kernel.invoke(multiplayerRevoke, { kind: 'grant', id: 'lee', confirm: true }).pipe(asRoot))
        assert.strictEqual(grant.reason, 'invalid')
        const rule = yield* failureOf(kernel.invoke(multiplayerRevoke, { kind: 'rule', id: 'p1', org: 'acme', confirm: true }).pipe(asRoot))
        assert.strictEqual(rule.reason, 'unavailable')
        assert.deepStrictEqual(world.calls, [])
      }),
    ),
  )
})

describe('multiplayer.revokeAll', () => {
  it.effect('without confirm it only lists what it would revoke', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel, world } = yield* scene()
        const preview = yield* kernel.invoke(multiplayerRevokeAll, {}).pipe(asSam)
        assert.deepInclude(preview, { scope: 'mine', confirmed: false, revoked: [], failed: [] })
        assert.deepStrictEqual(keys(preview.planned), ['grant:kim', 'invitation:inv_2', 'public-page:sl_2'])
        assert.deepStrictEqual(world.calls, [])
      }),
    ),
  )

  it.effect('mine revokes only what the caller shared', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel, world } = yield* scene()
        const result = yield* kernel.invoke(multiplayerRevokeAll, { scope: 'mine', confirm: true }).pipe(asSam)
        assert.isTrue(result.confirmed)
        assert.deepStrictEqual(keys(result.revoked), ['grant:kim', 'invitation:inv_2', 'public-page:sl_2'])
        assert.deepStrictEqual(world.calls.toSorted(), [
          'invites.revoke {"id":"inv_2","confirm":true}',
          'shareLinks.revoke {"id":"sl_2","confirm":true}',
          'threads.unshare {"thread":"t2","with":"kim"}',
        ])
      }),
    ),
  )

  it.effect('everything is the installation owner’s: refused to a member, and for the owner one revoke per invitation', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel, world } = yield* scene()
        const refused = yield* failureOf(kernel.invoke(multiplayerRevokeAll, { scope: 'everything', confirm: true }).pipe(asSam))
        assert.strictEqual(refused.reason, 'forbidden')
        assert.deepStrictEqual(world.calls, [])

        const result = yield* kernel.invoke(multiplayerRevokeAll, { scope: 'everything', confirm: true }).pipe(asRoot)
        assert.deepStrictEqual(result.failed, [])
        // The guest goes with its invitation: inv_1 is revoked once, not once more for its guest.
        assert.deepStrictEqual(world.calls.toSorted(), [
          'invites.revoke {"id":"inv_1","confirm":true}',
          'invites.revoke {"id":"inv_2","confirm":true}',
          'shareLinks.revoke {"id":"sl_1","confirm":true}',
          'shareLinks.revoke {"id":"sl_2","confirm":true}',
          'threads.unshare {"thread":"t1","with":"lee"}',
          'threads.unshare {"thread":"t2","with":"kim"}',
          'tunnel.stop {}',
        ])
      }),
    ),
  )
})

describe('multiplayer.summary', () => {
  const facts = { thread: 't', people: 0, guests: 0, invitations: 0, publicPages: 0, organization: false, publicOrigin: null, internet: false }

  it('says Private, Organization, the parts, or Reachable from the internet', () => {
    assert.deepInclude(summaryOf(facts), { line: 'Private', reach: 'private' })
    assert.deepInclude(summaryOf({ ...facts, organization: true }), { line: 'Organization', reach: 'organization' })
    assert.deepInclude(summaryOf({ ...facts, guests: 2, publicPages: 1 }), { line: '2 guests · 1 public page', reach: 'shared', detail: '' })
    assert.deepInclude(summaryOf({ ...facts, people: 1, organization: true }), { line: '1 person', detail: 'and its organization by role' })
    assert.deepInclude(summaryOf({ ...facts, guests: 1, publicOrigin: 'https://box.ts.net', internet: true }), {
      line: 'Reachable from the internet',
      detail: '1 guest · on https://box.ts.net',
      reach: 'internet',
    })
    // People named on a thread are not strangers: a public address alone does not make it reachable from the internet.
    assert.deepInclude(summaryOf({ ...facts, people: 2, publicOrigin: 'https://box.ts.net', internet: true }), { line: '2 people', reach: 'shared' })
    // The address the owner set (a tailnet or LAN name) is not the internet: only a running public URL is.
    assert.deepInclude(summaryOf({ ...facts, guests: 1, publicOrigin: 'http://box.tail1234.ts.net:7340' }), {
      line: '1 guest',
      detail: 'Links open on http://box.tail1234.ts.net:7340',
      reach: 'shared',
    })
  })

  it.effect('reads one thread’s access, invitations, pages and address, never the tunnel', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel } = yield* scene(null)
        const t2 = yield* kernel.invoke(multiplayerSummary, { thread: 't2' }).pipe(asSam)
        assert.deepInclude(t2, { line: '1 person · 1 invitation · 1 public page', detail: 'and its organization by role', reach: 'shared' })
        assert.deepStrictEqual(t2.counts, { people: 1, guests: 0, invitations: 1, publicPages: 1 })
      }),
    ),
  )

  it.effect('a thread with a guest on a public address is reachable from the internet', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel } = yield* scene()
        const t1 = yield* kernel.invoke(multiplayerSummary, { thread: 't1' }).pipe(asRoot)
        assert.deepInclude(t1, { line: 'Reachable from the internet', reach: 'internet' })
        assert.strictEqual(t1.detail, '1 person · 1 guest · 1 public page · on https://box.ts.net:8443')
      }),
    ),
  )

  it.effect('a thread the caller may not read is not found, never Private', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel } = yield* scene(null, null, { unreadable: 't9' })
        const failure = yield* failureOf(kernel.invoke(multiplayerSummary, { thread: 't9' }).pipe(asSam))
        assert.strictEqual(failure.reason, 'not-found')
        assert.notInclude(failure.message, 't9')
      }),
    ),
  )

  it.effect('a guest on the address set in web-auth.publicUrl is shared, not on the internet', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kernel } = yield* scene('https://box.tail1234.ts.net', 'https://box.tail1234.ts.net/')
        const t1 = yield* kernel.invoke(multiplayerSummary, { thread: 't1' }).pipe(asRoot)
        assert.deepInclude(t1, { line: '1 person · 1 guest · 1 public page', reach: 'shared' })
      }),
    ),
  )
})
