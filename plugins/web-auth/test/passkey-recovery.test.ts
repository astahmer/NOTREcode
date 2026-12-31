import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Logger, Option, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import {
  webSignIn,
  webPasskeyChallenge,
  webPasskeyRecover,
  webPasskeyRecoverChallenge,
  webPasskeyRemove,
  webPasskeySave,
  webRedeem,
  webRevoke,
  webSessions,
} from '../src/contracts.ts'
import { webAuthPlugin } from '../src/plugin.ts'
import { WebSessions } from '../src/resolver.ts'
import { type Ceremony, makeSoftwarePasskey, type SoftwarePasskey } from './software-passkey.ts'

const owner = human('owner')
const start = 1_000_000
const host = 'mac.tail0000.ts.net'
const origin = `https://${host}`
const day = 24 * 60 * 60 * 1000

/** A phone's own passkey, made on the tailnet name it paired on. */
const makePhone = (options: { readonly synced?: boolean } = {}) => makeSoftwarePasskey({ rpId: host, origin, synced: options.synced ?? false })

type Phone = SoftwarePasskey

const codeOf = (link: string): string => link.slice(link.indexOf('#login=') + '#login='.length)

/** Pair a phone the usual way: the owner mints a device link, the phone opens it on the tailnet name. */
const pair = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const minted = yield* kernel.invoke(webSignIn, { origin, device: true }).pipe(withInvocation(owner))
    return yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.7', userAgent: 'phone-browser', host })
  })

/** A paired phone saves a passkey while it is signed in. */
const save = (kernel: KernelShape, phone: Phone, token: string, bend: Partial<Ceremony> = {}) =>
  Effect.gen(function* () {
    const asked = yield* kernel.invoke(webPasskeyChallenge, { token, host })
    const credential = yield* phone.create({ challenge: asked.challenge, userId: asked.userId, ...bend })
    return yield* kernel.invoke(webPasskeySave, { token, host, origin: bend.origin ?? origin, credential })
  })

/** A signed-out phone answers a recovery challenge with its passkey. */
const recover = (
  kernel: KernelShape,
  phone: Phone,
  bend: Partial<Ceremony> & { readonly at?: { readonly host: string; readonly origin: string }; readonly claimed?: string } = {},
) =>
  Effect.gen(function* () {
    const at = bend.at ?? { host, origin }
    const asked = yield* kernel.invoke(webPasskeyRecoverChallenge, { host: at.host, address: '100.64.0.7' })
    const credential = yield* phone.get({ challenge: asked.challenge, ...bend })
    return yield* kernel.invoke(webPasskeyRecover, { host: at.host, origin: bend.claimed ?? at.origin, credential, address: '100.64.0.7' })
  })

const refusal = 'this passkey does not sign in here'

/** The record a recovery leaves: the fields of each `web-auth: passkey recovery` line. */
const RecoveryRecord = Schema.Struct({
  person: Schema.NullOr(Schema.String),
  device: Schema.NullOr(Schema.String),
  host: Schema.String,
  result: Schema.Literals(['signed-in', 'refused']),
  reason: Schema.NullOr(Schema.String),
})
const records: Array<{ readonly record: typeof RecoveryRecord.Type; readonly fields: ReadonlyArray<string> }> = []
const recorder = Logger.make<unknown, void>(options => {
  const message: ReadonlyArray<unknown> = Array.isArray(options.message) ? options.message : [options.message]
  if (message[0] !== 'web-auth: passkey recovery') return
  const logged = message[1]
  const record = Schema.decodeUnknownOption(RecoveryRecord)(logged)
  if (Option.isSome(record)) records.push({ record: record.value, fields: typeof logged === 'object' && logged !== null ? Object.keys(logged) : [] })
})
const reasons = () => records.map(entry => entry.record.reason)

const scenario = (
  title: string,
  body: (kernel: KernelShape, credentials: Effect.Success<ReturnType<typeof WebSessions.fromSql>>) => Effect.Effect<void, unknown>,
) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      records.length = 0
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-auth.db')
      yield* TestClock.setTime(start)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([webAuthPlugin({ owner: { participantId: 'owner' } })])
        const credentials = yield* WebSessions.fromSql({ sql: yield* SqlClient.SqlClient })
        yield* body(kernel, credentials)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Logger.layer([recorder], { mergeWithExisting: false })])),
  )

/** Lets the paired session run out by not using it: the case recovery is for. */
const outlive = TestClock.adjust('91 days')

describe('passkey recovery', () => {
  scenario('a paired phone whose session ran out signs back in with the passkey it saved', (kernel, credentials) =>
    Effect.gen(function* () {
      const phone = yield* makePhone()
      const paired = yield* pair(kernel)
      yield* save(kernel, phone, paired.token)
      yield* outlive
      assert.isTrue(Option.isNone(yield* credentials(paired.token)), 'the paired session ended')
      const back = yield* recover(kernel, phone, { counter: 1 })
      assert.strictEqual(back.participant.id, 'owner', 'the same person, never a new one')
      assert.isTrue(Option.isSome(yield* credentials(back.token)), 'the new session is live')
      assert.strictEqual(back.expiresAt, start + 91 * day + 90 * day, 'a paired-device lifetime, counted fresh')
      assert.deepStrictEqual(records.at(-1)?.record, { person: 'owner', device: paired.sessionId, host, result: 'signed-in', reason: null })
      assert.deepStrictEqual(records.at(-1)?.fields, ['person', 'device', 'host', 'result', 'reason'], 'never the challenge or the signature')
    }),
  )

  scenario('the device list shows the passkey and its last recovery, and removing it alone keeps the device signed in', kernel =>
    Effect.gen(function* () {
      const phone = yield* makePhone({ synced: true })
      const paired = yield* pair(kernel)
      yield* save(kernel, phone, paired.token)
      const before = (yield* kernel.invoke(webSessions, {}).pipe(withInvocation(owner))).sessions.find(session => session.id === paired.sessionId)
      assert.deepStrictEqual(before?.passkey, { savedAt: start, lastRecoveredAt: null, synced: true }, 'a synced passkey says so')
      yield* TestClock.adjust('1 hour')
      const back = yield* recover(kernel, phone)
      const listed = (yield* kernel.invoke(webSessions, {}).pipe(withInvocation(owner))).sessions.find(session => session.id === back.sessionId)
      assert.strictEqual(listed?.passkey?.lastRecoveredAt, start + 60 * 60 * 1000)
      const removed = yield* kernel.invoke(webPasskeyRemove, { id: back.sessionId, confirm: true }).pipe(withInvocation(owner))
      assert.strictEqual(removed.removed, 1)
      const after = (yield* kernel.invoke(webSessions, {}).pipe(withInvocation(owner))).sessions.find(session => session.id === back.sessionId)
      assert.isDefined(after, 'the device is still signed in')
      assert.isUndefined(after?.passkey)
      const refused = yield* Effect.flip(recover(kernel, phone))
      assert.strictEqual(refused.message, refusal)
    }),
  )

  scenario('recovery replaces the device’s old session, so one device never holds two live ones', (kernel, credentials) =>
    Effect.gen(function* () {
      const phone = yield* makePhone()
      const paired = yield* pair(kernel)
      yield* save(kernel, phone, paired.token)
      const first = yield* recover(kernel, phone, { counter: 1 })
      assert.isTrue(Option.isNone(yield* credentials(paired.token)), 'the session that saved the passkey ended')
      const second = yield* recover(kernel, phone, { counter: 2 })
      assert.isTrue(Option.isNone(yield* credentials(first.token)), 'the first recovery ended')
      assert.isTrue(Option.isSome(yield* credentials(second.token)))
      const third = yield* recover(kernel, phone, { counter: 3 })
      assert.isTrue(Option.isSome(yield* credentials(third.token)), 'ended by expiry, so the passkey itself still works')
    }),
  )

  scenario('two recoveries answering the same challenge at the same moment: exactly one signs in', kernel =>
    Effect.gen(function* () {
      const phone = yield* makePhone()
      const paired = yield* pair(kernel)
      yield* save(kernel, phone, paired.token)
      const asked = yield* kernel.invoke(webPasskeyRecoverChallenge, { host })
      const credential = yield* phone.get({ challenge: asked.challenge, counter: 1 })
      const attempt = Effect.result(kernel.invoke(webPasskeyRecover, { host, origin, credential }))
      const results = yield* Effect.all([attempt, attempt, attempt], { concurrency: 'unbounded' })
      assert.strictEqual(results.filter(result => result._tag === 'Success').length, 1)
      assert.strictEqual(records.filter(entry => entry.record.reason === 'challenge').length, 2, 'the others found the challenge used')
    }),
  )

  scenario('an expired device keeps its passkey; revoking the session it recovered revokes the passkey and the old cookie', (kernel, credentials) =>
    Effect.gen(function* () {
      const phone = yield* makePhone()
      const paired = yield* pair(kernel)
      yield* save(kernel, phone, paired.token)
      yield* outlive
      const back = yield* recover(kernel, phone)
      yield* kernel.invoke(webRevoke, { id: back.sessionId, confirm: true }).pipe(withInvocation(owner))
      assert.isTrue(Option.isNone(yield* credentials(back.token)))
      assert.isTrue(Option.isNone(yield* credentials(paired.token)), 'the old session’s cookie is refused')
      const listed = (yield* kernel.invoke(webSessions, { includeRevoked: true }).pipe(withInvocation(owner))).sessions.find(
        session => session.id === paired.sessionId,
      )
      assert.isNotNull(listed?.revokedAt, 'revoked, not just expired')
      const refused = yield* Effect.flip(recover(kernel, phone))
      assert.strictEqual(refused.message, refusal, 'revoking the recovered session revokes the device, passkey included')
      assert.strictEqual(records.at(-1)?.record.reason, 'unknown-or-revoked')
    }),
  )

  scenario('revoking the device while a challenge is open: neither saving nor recovering goes through', kernel =>
    Effect.gen(function* () {
      const phone = yield* makePhone()
      const paired = yield* pair(kernel)
      const saving = yield* kernel.invoke(webPasskeyChallenge, { token: paired.token, host })
      yield* kernel.invoke(webRevoke, { id: paired.sessionId, confirm: true }).pipe(withInvocation(owner))
      const credential = yield* phone.create({ challenge: saving.challenge, userId: saving.userId })
      const notSaved = yield* Effect.flip(kernel.invoke(webPasskeySave, { token: paired.token, host, origin, credential }))
      assert.match(notSaved.message, /revoked or expired/u)

      const other = yield* makePhone()
      const again = yield* pair(kernel)
      yield* save(kernel, other, again.token)
      const asked = yield* kernel.invoke(webPasskeyRecoverChallenge, { host })
      yield* kernel.invoke(webRevoke, { id: again.sessionId, confirm: true }).pipe(withInvocation(owner))
      const answer = yield* other.get({ challenge: asked.challenge })
      const refused = yield* Effect.flip(kernel.invoke(webPasskeyRecover, { host, origin, credential: answer }))
      assert.strictEqual(refused.message, refusal)
    }),
  )

  scenario('an unknown passkey, another person’s and a revoked one get the same answer; the record says which', kernel =>
    Effect.gen(function* () {
      const stranger = yield* makePhone()
      const unknown = yield* Effect.flip(recover(kernel, stranger))

      const phone = yield* makePhone()
      const paired = yield* pair(kernel)
      yield* save(kernel, phone, paired.token)
      const otherPhone = yield* makePhone()
      const otherPaired = yield* pair(kernel)
      yield* save(kernel, otherPhone, otherPaired.token)
      const another = yield* Effect.flip(recover(kernel, phone, { userHandle: otherPhone.handle() }))

      yield* kernel.invoke(webRevoke, { id: otherPaired.sessionId, confirm: true }).pipe(withInvocation(owner))
      const revoked = yield* Effect.flip(recover(kernel, otherPhone))

      assert.deepStrictEqual([unknown.message, unknown.hint], [another.message, another.hint])
      assert.deepStrictEqual([another.message, another.hint], [revoked.message, revoked.hint])
      assert.deepStrictEqual(reasons(), ['unknown-or-revoked', 'another-person', 'unknown-or-revoked'])
      assert.isTrue(
        records.every(entry => entry.fields.join() === 'person,device,host,result,reason'),
        'the record never carries the challenge or the signature',
      )
    }),
  )

  scenario('recovery with no passkey saved on this server signs nobody in', kernel =>
    Effect.gen(function* () {
      yield* pair(kernel)
      const refused = yield* Effect.flip(recover(kernel, yield* makePhone()))
      assert.strictEqual(refused.message, refusal)
    }),
  )

  scenario('a passkey answering on another origin or for another RP ID is refused', kernel =>
    Effect.gen(function* () {
      const phone = yield* makePhone()
      const paired = yield* pair(kernel)
      yield* save(kernel, phone, paired.token)
      const signedForOther = yield* Effect.flip(recover(kernel, phone, { origin: 'https://evil.example' }))
      assert.strictEqual(signedForOther.message, refusal, 'the phone signed for another origin')
      const askedFromOther = yield* Effect.flip(recover(kernel, phone, { claimed: 'https://evil.example' }))
      assert.strictEqual(askedFromOther.message, refusal, 'the request came from another origin')
      const wrongRp = yield* Effect.flip(recover(kernel, phone, { rpId: 'evil.example' }))
      assert.strictEqual(wrongRp.message, refusal)
      assert.deepStrictEqual(reasons(), ['signature', 'origin', 'signature'])
    }),
  )

  scenario('the host name changed: the passkey saved under the old name does not sign in under the new one', kernel =>
    Effect.gen(function* () {
      const phone = yield* makePhone()
      const paired = yield* pair(kernel)
      yield* save(kernel, phone, paired.token)
      const renamed = 'mac.tail9999.ts.net'
      const refused = yield* Effect.flip(
        recover(kernel, phone, { at: { host: renamed, origin: `https://${renamed}` }, origin: `https://${renamed}`, rpId: renamed }),
      )
      assert.strictEqual(refused.message, refusal)
      assert.match(refused.hint ?? '', /Pair this phone again/u)
      assert.strictEqual(records.at(-1)?.record.reason, 'host-name')
    }),
  )

  scenario('an expired challenge, and a challenge answered twice, are refused', kernel =>
    Effect.gen(function* () {
      const phone = yield* makePhone()
      const paired = yield* pair(kernel)
      yield* save(kernel, phone, paired.token)
      const asked = yield* kernel.invoke(webPasskeyRecoverChallenge, { host })
      yield* TestClock.adjust('6 minutes')
      const late = yield* Effect.flip(kernel.invoke(webPasskeyRecover, { host, origin, credential: yield* phone.get({ challenge: asked.challenge }) }))
      assert.strictEqual(late.message, refusal)

      const fresh = yield* kernel.invoke(webPasskeyRecoverChallenge, { host })
      const answer = yield* phone.get({ challenge: fresh.challenge })
      yield* kernel.invoke(webPasskeyRecover, { host, origin, credential: answer })
      const replay = yield* Effect.flip(kernel.invoke(webPasskeyRecover, { host, origin, credential: answer }))
      assert.strictEqual(replay.message, refusal)
      assert.deepStrictEqual(reasons(), ['challenge', null, 'challenge'])
    }),
  )

  scenario('a bad signature is refused', kernel =>
    Effect.gen(function* () {
      const phone = yield* makePhone()
      const paired = yield* pair(kernel)
      yield* save(kernel, phone, paired.token)
      const asked = yield* kernel.invoke(webPasskeyRecoverChallenge, { host })
      const answer = yield* phone.get({ challenge: asked.challenge })
      const other = yield* phone.get({ challenge: asked.challenge, counter: 9 })
      // The signature over other bytes: valid DER from this very key, but not over this authenticator data.
      const forged = { ...answer, response: { ...answer.response, signature: other.response.signature } }
      const refused = yield* Effect.flip(kernel.invoke(webPasskeyRecover, { host, origin, credential: forged }))
      assert.strictEqual(refused.message, refusal)
      assert.strictEqual(records.at(-1)?.record.reason, 'signature')
    }),
  )

  scenario('a counter that goes backwards is refused; a passkey that always reports 0 is not', kernel =>
    Effect.gen(function* () {
      const counting = yield* makePhone()
      const paired = yield* pair(kernel)
      yield* save(kernel, counting, paired.token, { counter: 5 })
      yield* recover(kernel, counting, { counter: 7 })
      const backwards = yield* Effect.flip(recover(kernel, counting, { counter: 6 }))
      assert.strictEqual(backwards.message, refusal)
      assert.strictEqual(records.at(-1)?.record.reason, 'counter')

      const synced = yield* makePhone({ synced: true })
      const second = yield* pair(kernel)
      yield* save(kernel, synced, second.token)
      yield* recover(kernel, synced)
      yield* recover(kernel, synced)
    }),
  )

  scenario('user verification missing: the passkey is neither saved nor accepted', kernel =>
    Effect.gen(function* () {
      const phone = yield* makePhone()
      const paired = yield* pair(kernel)
      const notSaved = yield* Effect.flip(save(kernel, phone, paired.token, { verified: false }))
      assert.match(notSaved.message, /did not verify/u)
      yield* save(kernel, phone, paired.token)
      const refused = yield* Effect.flip(recover(kernel, phone, { verified: false }))
      assert.strictEqual(refused.message, refusal)
    }),
  )

  scenario('only a signed-in paired phone saves a passkey, on its own origin and its own challenge', kernel =>
    Effect.gen(function* () {
      const phone = yield* makePhone()
      const browser = yield* kernel.invoke(webSignIn, { origin }).pipe(withInvocation(owner))
      const signedIn = yield* kernel.invoke(webRedeem, { code: codeOf(browser.link), host })
      const notPaired = yield* Effect.flip(kernel.invoke(webPasskeyChallenge, { token: signedIn.token, host }))
      assert.match(notPaired.message, /only a paired phone/u)

      const paired = yield* pair(kernel)
      const wrongOrigin = yield* Effect.flip(save(kernel, phone, paired.token, { origin: 'https://evil.example' }))
      assert.match(wrongOrigin.message, /another origin/u)

      const other = yield* pair(kernel)
      const theirs = yield* kernel.invoke(webPasskeyChallenge, { token: other.token, host })
      const credential = yield* phone.create({ challenge: theirs.challenge, userId: theirs.userId })
      const stolen = yield* Effect.flip(kernel.invoke(webPasskeySave, { token: paired.token, host, origin, credential }))
      assert.match(stolen.message, /another device/u, 'a challenge minted for another device saves nothing here')
    }),
  )
})
