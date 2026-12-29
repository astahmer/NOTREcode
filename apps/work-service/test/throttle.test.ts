// @vitest-environment node
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { Throttle } from '../src/worker.ts'

/**
 * The throttle in front of the object, on its own: a flood is answered by the Worker with one 429 and never reaches a
 * Durable Object, so it costs a request and no row. The address is the one Cloudflare puts in front of the Worker.
 */

/** A throttle binding that allows `allowed` requests per key and period, and remembers every key it was asked about. */
const throttleOf = (allowed: number) => {
  const asked: string[] = []
  const counts = new Map<string, number>()

  return {
    asked,
    limit: async ({ key }: { readonly key: string }) => {
      asked.push(key)
      const count = (counts.get(key) ?? 0) + 1
      counts.set(key, count)

      return { success: count <= allowed }
    },
  }
}

/** What the Worker hands the throttle when Cloudflare gave it an address, and nothing behind no proxy. */
const calledFrom = (address: string | undefined) => address ?? ''

describe('the throttle in front of the work service', () => {
  it.effect('counts the caller address and refuses what it has spent', () =>
    Effect.gen(function* () {
      const throttle = throttleOf(2)
      const ask = () => Effect.promise(() => Throttle.spent(throttle, calledFrom('203.0.113.7')))

      assert.isFalse(yield* ask())
      assert.isFalse(yield* ask())
      assert.isTrue(yield* ask(), 'the third in the minute is refused')
      assert.deepStrictEqual(throttle.asked, ['203.0.113.7', '203.0.113.7', '203.0.113.7'], 'one key per request, always the address')
    }),
  )

  it.effect('lets everything through where no throttle is bound, as in a local run', () =>
    Effect.gen(function* () {
      assert.isFalse(yield* Effect.promise(() => Throttle.spent(undefined, calledFrom('203.0.113.7'))))
    }),
  )

  it.effect('counts nothing for a caller whose address it cannot see', () =>
    Effect.gen(function* () {
      const throttle = throttleOf(0)

      assert.isFalse(yield* Effect.promise(() => Throttle.spent(throttle, calledFrom(undefined))), 'no address, no key, nothing refused')
      assert.deepStrictEqual(throttle.asked, [])
    }),
  )

  it.effect('counts an IPv6 caller once per /64, so rotating through the block buys nothing', () =>
    Effect.gen(function* () {
      const throttle = throttleOf(2)
      const ask = (address: string) => Effect.promise(() => Throttle.spent(throttle, address))

      assert.isFalse(yield* ask('2001:db8:1:2:aaaa:bbbb:cccc:dddd'))
      assert.isFalse(yield* ask('2001:db8:1:2::1'))
      assert.isTrue(yield* ask('2001:db8:1:2:ffff::9'), 'the third address of the same /64 is refused')
      assert.isFalse(yield* ask('2001:db8:1:3::1'), 'another /64 is another caller')
      assert.deepStrictEqual(throttle.asked, ['2001:db8:1:2::/64', '2001:db8:1:2::/64', '2001:db8:1:2::/64', '2001:db8:1:3::/64'])
    }),
  )

  it.effect('keys an IPv4 caller by its address and keeps a shape it cannot read as it came', () =>
    Effect.sync(() => {
      assert.strictEqual(Throttle.bucketOf('203.0.113.7'), '203.0.113.7')
      assert.strictEqual(Throttle.bucketOf('::1'), '0:0:0:0::/64')
      assert.strictEqual(Throttle.bucketOf('::ffff:203.0.113.7'), '::ffff:203.0.113.7', 'a mapped address is read as it came, never as a block')
      assert.strictEqual(Throttle.bucketOf('not-an-address'), 'not-an-address')
    }),
  )

  it.effect('reads no header but the one Cloudflare sets, so a caller cannot file itself under another address', () =>
    Effect.sync(() => {
      const headersOf = (sent: Readonly<Record<string, string>>) => ({
        headers: { get: (name: string) => sent[name] ?? null },
      })

      assert.strictEqual(Throttle.addressOf(headersOf({ 'cf-connecting-ip': '203.0.113.7' })), '203.0.113.7')
      assert.strictEqual(
        Throttle.addressOf(
          headersOf({
            'cf-connecting-ip': '203.0.113.7',
            'x-forwarded-for': '198.51.100.9',
            'x-real-ip': '198.51.100.9',
            'true-client-ip': '198.51.100.9',
            forwarded: 'for=198.51.100.9',
          }),
        ),
        '203.0.113.7',
        'the headers a caller may add move nothing',
      )
      assert.strictEqual(Throttle.addressOf(headersOf({ 'x-forwarded-for': '198.51.100.9' })), '', 'without it there is no address, and nothing is counted')
    }),
  )
})
