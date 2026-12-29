import { assert, describe, it } from '@effect/vitest'
import { AccountOrder, type OrderAccount } from '../src/ui/account-order.ts'

const hour = 3_600_000
const now = 1_765_000_000_000

const window = (usedPercent: number, over: Partial<OrderAccount['windows'][number]> = {}) => ({
  id: 'primary',
  label: 'Session',
  kind: 'session' as const,
  usedPercent,
  resetsAt: now + hour,
  windowMinutes: 300,
  ...over,
})

const account = (id: string, over: Partial<OrderAccount> = {}): OrderAccount => ({
  id,
  enabled: true,
  exhausted: false,
  signedOut: false,
  windows: [window(50)],
  ...over,
})

const prefs = (over: Partial<{ order: ReadonlyArray<string>; pinned: ReadonlyArray<string>; sort: 'most-left' | 'mine' }> = {}) => ({
  order: [],
  pinned: [],
  ...over,
})

describe('AccountOrder.groupOf', () => {
  it('puts on, signed in accounts with room in usable, no binding window in unread, spent in spent, and signed out or off in out', () => {
    assert.strictEqual(AccountOrder.groupOf(account('usable'), now), 'usable')
    assert.strictEqual(AccountOrder.groupOf(account('unread', { windows: [] }), now), 'unread')
    assert.strictEqual(AccountOrder.groupOf(account('spent', { windows: [window(100)] }), now), 'spent')
    assert.strictEqual(AccountOrder.groupOf(account('exhausted', { exhausted: true, windows: [window(40)] }), now), 'spent')
    assert.strictEqual(AccountOrder.groupOf(account('signed-out', { signedOut: true }), now), 'out')
    assert.strictEqual(AccountOrder.groupOf(account('off', { enabled: false }), now), 'out')
  })
})

describe('AccountOrder.sorted', () => {
  it('orders usable 99 before usable 40, then spent soonest reset first, then unread, then signed out before off', () => {
    const sorted = AccountOrder.sorted({
      accounts: [
        account('usable-40', { windows: [window(60, { resetsAt: now + 2 * hour })] }),
        account('off', { enabled: false, windows: [window(10)] }),
        account('spent-late', { windows: [window(100, { resetsAt: now + 5 * hour })] }),
        account('usable-99', { windows: [window(1, { resetsAt: now + 3 * hour })] }),
        account('out', { signedOut: true }),
        account('spent-soon', { windows: [window(100, { resetsAt: now + 2 * hour })] }),
        account('unread', { windows: [] }),
        account('spent-unknown', { exhausted: true, windows: [] }),
      ],
      prefs: prefs(),
      now,
    })
    assert.deepStrictEqual(
      sorted.map(each => each.id),
      ['usable-99', 'usable-40', 'spent-soon', 'spent-late', 'spent-unknown', 'unread', 'out', 'off'],
    )
  })

  it('sorts an account that is on and signed out before any account that is off', () => {
    const sorted = AccountOrder.sorted({
      accounts: [
        account('off-signed-out', { enabled: false, signedOut: true, windows: [] }),
        account('on-signed-out', { signedOut: true, windows: [] }),
        account('off', { enabled: false, windows: [] }),
      ],
      prefs: prefs(),
      now,
    })
    assert.deepStrictEqual(
      sorted.map(each => each.id),
      ['on-signed-out', 'off', 'off-signed-out'],
    )
  })

  it('keeps spent accounts ahead of pending and signed-out accounts in either arrival order', () => {
    const accounts = [account('away', { windows: [] }), account('spent', { windows: [window(100)] }), account('b'), account('a')]
    for (const signedOut of [false, true]) {
      const reading = accounts.map(each => (each.id === 'away' ? { ...each, signedOut } : each))
      for (const arrivals of [reading, reading.toReversed()]) {
        const sorted = AccountOrder.sorted({ accounts: arrivals, prefs: prefs(), now })
        assert.deepStrictEqual(
          sorted.map(each => each.id),
          ['a', 'b', 'spent', 'away'],
        )
      }
    }
  })

  it('breaks equal usable readings by the sooner reset', () => {
    const sorted = AccountOrder.sorted({
      accounts: [
        account('late', { windows: [window(40, { resetsAt: now + 4 * hour })] }),
        account('soon', { windows: [window(40, { resetsAt: now + hour })] }),
      ],
      prefs: prefs(),
      now,
    })
    assert.deepStrictEqual(
      sorted.map(each => each.id),
      ['soon', 'late'],
    )
  })

  it('keeps a pinned spent account in front of every group, and sorts pinned accounts by the same rule', () => {
    const spent = account('spent', { windows: [window(100)] })
    const usable = account('usable', { windows: [window(10)] })
    const sorted = AccountOrder.sorted({ accounts: [usable, spent], prefs: prefs({ pinned: ['spent'] }), now })
    assert.deepStrictEqual(
      sorted.map(each => each.id),
      ['spent', 'usable'],
    )
    const both = AccountOrder.sorted({
      accounts: [account('pinned-spent', { windows: [window(100)] }), account('pinned-usable', { windows: [window(10)] }), usable],
      prefs: prefs({ pinned: ['pinned-spent', 'pinned-usable'] }),
      now,
    })
    assert.deepStrictEqual(
      both.map(each => each.id),
      ['pinned-usable', 'pinned-spent', 'usable'],
    )
  })

  it('treats an exhausted account with 60 % left as spent', () => {
    const sorted = AccountOrder.sorted({
      accounts: [account('exhausted', { exhausted: true, windows: [window(40)] }), account('usable', { windows: [window(20)] })],
      prefs: prefs(),
      now,
    })
    assert.deepStrictEqual(
      sorted.map(each => each.id),
      ['usable', 'exhausted'],
    )
  })

  it('with mine keeps usable accounts in the saved order, missing accounts after them in most-left order', () => {
    const sorted = AccountOrder.sorted({
      accounts: [account('a', { windows: [window(50)] }), account('b', { windows: [window(70)] }), account('c', { windows: [window(90)] })],
      prefs: prefs({ order: ['b', 'a'], sort: 'mine' }),
      now,
    })
    assert.deepStrictEqual(
      sorted.map(each => each.id),
      ['b', 'a', 'c'],
    )
  })

  it('with mine keeps a spent account behind, and returns it to its saved place once a new reading makes it usable', () => {
    const spent = account('spent', { windows: [window(100, { resetsAt: now + 2 * hour })] })
    const saved = prefs({ order: ['spent', 'a'], sort: 'mine' })
    const before = AccountOrder.sorted({ accounts: [account('a', { windows: [window(50)] }), spent], prefs: saved, now })
    assert.deepStrictEqual(
      before.map(each => each.id),
      ['a', 'spent'],
    )
    const later = now + 3 * hour
    const refreshed = account('spent', { windows: [window(20, { resetsAt: later + 2 * hour })] })
    const after = AccountOrder.sorted({ accounts: [account('a', { windows: [window(50, { resetsAt: later + hour })] }), refreshed], prefs: saved, now: later })
    assert.deepStrictEqual(
      after.map(each => each.id),
      ['spent', 'a'],
    )
  })
})

describe('AccountOrder.canMove', () => {
  it('allows two pinned accounts or two unpinned usable accounts, and nothing else', () => {
    assert.isTrue(AccountOrder.canMove({ pinned: true, group: 'out' }, { pinned: true, group: 'usable' }))
    assert.isTrue(AccountOrder.canMove({ pinned: false, group: 'usable' }, { pinned: false, group: 'usable' }))
    assert.isFalse(AccountOrder.canMove({ pinned: true, group: 'usable' }, { pinned: false, group: 'usable' }))
    assert.isFalse(AccountOrder.canMove({ pinned: false, group: 'usable' }, { pinned: false, group: 'spent' }))
    assert.isFalse(AccountOrder.canMove({ pinned: false, group: 'unread' }, { pinned: false, group: 'unread' }))
  })
})

describe('AccountOrder.moved', () => {
  it('starts from the displayed order when sorting most-left, and switches to mine', () => {
    const accounts = [account('a', { windows: [window(50)] }), account('b', { windows: [window(90)] }), account('c', { windows: [window(40)] })]
    const moved = AccountOrder.moved({
      accounts,
      prefs: prefs({ sort: 'most-left' }),
      now,
      shown: ['b', 'a', 'c'],
      account: 'a',
      target: 'c',
      edge: 'after',
    })
    assert.deepStrictEqual(moved, { order: ['b', 'c', 'a'], pinned: [], sort: 'mine' })
  })

  it('keeps the places of hidden and spent accounts', () => {
    const accounts = [
      account('a', { windows: [window(50)] }),
      account('hidden', { windows: [window(30)] }),
      account('spent', { windows: [window(100)] }),
      account('d', { windows: [window(20)] }),
    ]
    const moved = AccountOrder.moved({
      accounts,
      prefs: prefs({ sort: 'most-left' }),
      now,
      shown: ['hidden', 'a', 'd', 'spent'],
      account: 'a',
      target: 'd',
      edge: 'after',
    })
    assert.deepStrictEqual(moved, { order: ['hidden', 'd', 'a', 'spent'], pinned: [], sort: 'mine' })
  })

  it('with mine starts from the saved order then the accounts the display leaves out', () => {
    const accounts = [account('a'), account('b'), account('c')]
    const moved = AccountOrder.moved({
      accounts,
      prefs: prefs({ order: ['c', 'a'], sort: 'mine' }),
      now,
      shown: ['a', 'b', 'c'],
      account: 'a',
      target: 'c',
      edge: 'before',
    })
    assert.deepStrictEqual(moved, { order: ['a', 'c', 'b'], pinned: [], sort: 'mine' })
  })

  it('answers prefs unchanged for a pair that cannot move', () => {
    const accounts = [account('usable'), account('spent', { windows: [window(100)] })]
    const original = prefs({ order: ['usable'], sort: 'most-left' })
    const moved = AccountOrder.moved({
      accounts,
      prefs: original,
      now,
      shown: ['usable', 'spent'],
      account: 'usable',
      target: 'spent',
      edge: 'after',
    })
    assert.strictEqual(moved, original)
  })
})
