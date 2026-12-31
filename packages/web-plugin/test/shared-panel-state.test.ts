import { assert, describe, it } from '@effect/vitest'
import { type SharedPanelEntry, SharedPanelRefused, type SharedPanelsWatchElement } from '@notrecode/runtime-contracts/shared-panel-feed'
import { Disconnected } from '@notrecode/transport/client'
import { Schema } from 'effect'
import {
  answered,
  ballotOf,
  type Call,
  changed,
  changedTogether,
  connection,
  dismissGaveWay,
  emptyPanel,
  inherited,
  keptOf,
  labelled,
  type Merge,
  noticeOf,
  type PanelState,
  received,
  refused,
  rights,
  restored,
  shownValues,
  sinceOf,
  take,
  useMine,
  wireChanges,
} from '../src/shared-panel-state.ts'

const late = new SharedPanelRefused({
  reason: 'late',
  message: 'A later call of the same client was stored before this one, so nothing of this call was saved.',
  hint: 'Reload the page.',
})
const change = (value: number) => ({ value, base: 0, held: false })
const changes: ReadonlyArray<[string, ReturnType<typeof change>]> = [
  ['a', change(1)],
  ['b', change(2)],
]

describe('a call refused as late', () => {
  it('keeps every change of the call here with its word, and sends none again', () => {
    const sending: Call = { count: 2, changes: new Map(changes), single: false, lost: false, together: false, fulls: 0 }
    const state: PanelState = { ...emptyPanel, sending }
    const next = refused(state, sending, late)
    assert.isUndefined(next.sending)
    assert.lengthOf(next.singles, 0)
    assert.deepStrictEqual(
      next.local,
      new Map([
        ['a', { ...change(1), refused: late.message }],
        ['b', { ...change(2), refused: late.message }],
      ]),
    )
  })

  it('leaves out a key that has a newer change waiting', () => {
    const sending: Call = { count: 2, changes: new Map(changes), single: false, lost: false, together: false, fulls: 0 }
    const waiting = new Map([['b', { value: 3, base: 0, held: true }]])
    const state: PanelState = { ...emptyPanel, sending, waiting }
    const next = refused(state, sending, late)
    assert.isUndefined(next.sending)
    assert.lengthOf(next.singles, 0)
    assert.deepStrictEqual([...next.local], [['a', { ...change(1), refused: late.message }]])
    assert.deepStrictEqual(next.waiting, waiting)
  })
})

describe('the line on how votes are seen (^pgbaxt3k)', () => {
  const values = (personal: 'shared' | 'secret' | null) => ({
    _tag: 'Values' as const,
    panel: 'one',
    closed: null,
    all: false,
    entries: [],
    you: null,
    upTo: 0,
    personal,
  })

  it('says that everybody who can read the thread sees each vote, only where the kind shows every vote', () => {
    assert.strictEqual(ballotOf(received(emptyPanel, values('shared'))), 'Everybody who can read this thread sees each vote.')
    assert.isNull(ballotOf(received(emptyPanel, values('secret'))))
    assert.isNull(ballotOf(received(emptyPanel, values(null))))
  })
})

describe('a panel whose id stands for another one now', () => {
  it('drops a message that was still being sent again and tells the person why its changes stayed here', () => {
    const sending: Call = { count: 2, changes: new Map([['a', change(1)]]), single: false, lost: false, together: false, fulls: 0 }
    const state: PanelState = { ...emptyPanel, panel: 'one', sending, failed: { message: 'x' } }
    const next = received(state, { _tag: 'Values', panel: 'two', closed: null, all: false, entries: [], you: null, upTo: 0, personal: null })
    assert.isUndefined(next.failed)
    assert.deepStrictEqual(noticeOf(next), {
      kind: 'failed',
      text: 'This change is not saved: it was made for what was open here before. Make it again to save it here.',
    })
  })
})

describe('keys changed from their revision', () => {
  type Shape = { readonly x: number; readonly color: string }
  const shape = (x: number, color = 'black'): Shape => ({ x, color })
  const shapeOf = Schema.decodeUnknownSync(Schema.Struct({ x: Schema.Number, color: Schema.String }))
  const entry = (key: string, value: Shape, revision: number) => ({ key, value, revision })
  const board: PanelState = {
    ...emptyPanel,
    startsFrom: 'shape:',
    panel: 'board',
    server: new Map([
      ['shape:a', entry('shape:a', shape(0), 1)],
      ['shape:b', entry('shape:b', shape(0), 2)],
    ]),
  }
  // Only what this person changed goes on top: place or colour, never both at once.
  const merge: Merge = ({ mine, was, kept }) => {
    const [own, before, other] = [shapeOf(mine), shapeOf(was), shapeOf(kept)]
    const movedHere = own.x !== before.x
    const coloredHere = own.color !== before.color
    if ((movedHere && other.x !== before.x) || (coloredHere && other.color !== before.color)) return undefined
    return { x: movedHere ? own.x : other.x, color: coloredHere ? own.color : other.color }
  }
  const send = (state: PanelState) => {
    const [call, next] = take({ ...state, mayWrite: true, fresh: true })
    assert.isDefined(call)
    return [call!, next] as const
  }

  it('names the revision each change was made on, and a group goes as one call', () => {
    const made = changedTogether(
      board,
      [
        ['shape:a', { value: shape(5), held: false }],
        ['view:grid', { value: true, held: true }],
      ],
      true,
      true,
    )
    const [call] = send(made)
    assert.isTrue(call.together)
    assert.deepStrictEqual(wireChanges(call, 'shape:'), [
      { key: 'shape:a', value: shape(5), from: 1 },
      { key: 'view:grid', value: true, held: 0 },
    ])
  })

  it('a change nobody pressed for goes out as such, so the server records it as the page’s', () => {
    const made = changedTogether(board, [['view:grid', { value: true, held: true }]], false, false)
    const [call] = send(made)
    assert.deepStrictEqual(wireChanges(call, 'shape:'), [{ key: 'view:grid', value: true, held: 0, pressed: false }])
  })

  it('a change that gave way goes on top of the kept value, from its revision; one held back by its group goes again as it is', () => {
    const made = changedTogether(
      board,
      [
        ['shape:a', { value: shape(5), held: false }],
        ['shape:b', { value: shape(7), held: false }],
      ],
      true,
      true,
    )
    const [call, sending] = send(made)
    const next = answered(
      sending,
      call,
      {
        panel: 'board',
        changes: [
          { saved: false, entry: entry('shape:a', shape(0, 'red'), 3) },
          { saved: false, entry: entry('shape:b', shape(0), 2) },
        ],
      },
      merge,
    )
    assert.strictEqual(next.gaveWay.size, 0)
    assert.deepStrictEqual(
      [...next.waiting].map(([key, change]) => [key, change.value, change.base, change.tries]),
      [
        ['shape:a', shape(5, 'red'), 3, 1],
        ['shape:b', shape(7), 2, 1],
      ],
    )
    const [again] = send(next)
    assert.isTrue(again.together)
    assert.deepStrictEqual(
      wireChanges(again, 'shape:').map(change => ('from' in change ? change.from : undefined)),
      [3, 2],
    )
  })

  it('keeps the values that gave way until the person uses or dismisses them; Use mine saves all of them in one call', () => {
    const made = changedTogether(
      board,
      [
        ['shape:a', { value: shape(5), held: false }],
        ['shape:b', { value: shape(7), held: false }],
      ],
      true,
      true,
    )
    const [call, sending] = send(made)
    const gave = answered(
      sending,
      call,
      {
        panel: 'board',
        changes: [
          { saved: false, entry: entry('shape:a', shape(9), 3) },
          { saved: false, entry: entry('shape:b', shape(0), 2) },
        ],
      },
      merge,
    )
    assert.deepStrictEqual(
      [...gave.gaveWay],
      [
        ['shape:a', shape(5)],
        ['shape:b', shape(7)],
      ],
    )
    assert.strictEqual(noticeOf(gave)?.kind, 'gave-way')
    assert.include(noticeOf(gave)?.text ?? '', 'Your values: shape:a changed, shape:b changed.')

    const mine = useMine(gave, true)
    assert.strictEqual(mine.gaveWay.size, 0)
    assert.isNull(noticeOf(mine))
    const [again] = send(mine)
    assert.isTrue(again.together)
    assert.strictEqual(again.changes.size, 2)
    assert.deepStrictEqual(wireChanges(again, 'shape:'), [
      { key: 'shape:a', value: shape(5), from: 3 },
      { key: 'shape:b', value: shape(7), from: 2 },
    ])
  })

  it('reads a switch as on or off, a text in quotes, a number as it is, anything else as changed', () => {
    const given = new Map<string, Schema.Json | undefined>([
      ['towels', false],
      ['torch', true],
      ['name', 'lake'],
      ['count', 3],
      ['shape', { x: 1 }],
    ])
    assert.strictEqual(
      noticeOf({ ...emptyPanel, gaveWay: given })?.text,
      'Not saved: towels, torch, name, count, shape were changed elsewhere meanwhile, and the newer value is shown. Your values: towels off, torch on, name "lake", count 3, shape changed.',
    )
  })

  it('names a key by its label in a notice when the panel gives one, and as itself when it does not', () => {
    const given = new Map<string, Schema.Json | undefined>([
      ['towels', false],
      ['torch', false],
    ])
    const labels = { towels: 'Towels', torch: 'Torch' }
    assert.strictEqual(
      noticeOf(labelled({ ...emptyPanel, gaveWay: given }, labels))?.text,
      'Not saved: Towels, Torch were changed elsewhere meanwhile, and the newer value is shown. Your values: Towels off, Torch off.',
    )
    assert.strictEqual(
      noticeOf(labelled({ ...emptyPanel, gaveWay: new Map([['towels', false]]) }, { torch: 'Torch' }))?.text,
      'Not saved: towels was changed elsewhere meanwhile, and the newer value is shown. Your value: towels off.',
    )
    assert.strictEqual(
      noticeOf({ ...emptyPanel, gaveWay: given })?.text,
      'Not saved: towels, torch were changed elsewhere meanwhile, and the newer value is shown. Your values: towels off, torch off.',
    )
  })

  it('dismissing the notice saves nothing and keeps nothing', () => {
    const made = changedTogether(board, [['shape:a', { value: shape(5), held: false }]], true, false)
    const [call, sending] = send(made)
    const gave = answered(sending, call, { panel: 'board', changes: [{ saved: false, entry: entry('shape:a', shape(9), 3) }] }, () => undefined)
    const dismissed = dismissGaveWay(gave)
    assert.strictEqual(dismissed.gaveWay.size, 0)
    assert.lengthOf(dismissed.waiting, 0)
    assert.isUndefined(dismissed.sending)
    assert.isNull(noticeOf(dismissed))
  })

  it('when both changed the same part the kept value stays for the whole group, and the person is told', () => {
    const made = changedTogether(
      board,
      [
        ['shape:a', { value: shape(5), held: false }],
        ['shape:b', { value: shape(7), held: false }],
      ],
      true,
      true,
    )
    const [call, sending] = send(made)
    const next = answered(
      sending,
      call,
      {
        panel: 'board',
        changes: [
          { saved: false, entry: entry('shape:a', shape(9), 3) },
          { saved: false, entry: entry('shape:b', shape(0), 2) },
        ],
      },
      merge,
    )
    assert.lengthOf(next.waiting, 0)
    assert.strictEqual(next.gaveWay.size, 2)
    assert.deepStrictEqual(noticeOf(next)?.kind, 'gave-way')
  })

  it('stops after three merges', () => {
    let state = changedTogether(board, [['shape:a', { value: shape(5), held: false }]], true, false)
    for (let round = 0; round < 4; round += 1) {
      const [call, sending] = send(state)
      state = answered(sending, call, { panel: 'board', changes: [{ saved: false, entry: entry('shape:a', shape(0, `c${round}`), 10 + round) }] }, merge)
    }
    assert.lengthOf(state.waiting, 0)
    assert.strictEqual(state.gaveWay.size, 1)
  })

  it('a refused group is never taken apart into single changes', () => {
    const made = changedTogether(
      board,
      [
        ['shape:a', { value: shape(5), held: false }],
        ['shape:b', { value: shape(7), held: false }],
      ],
      true,
      true,
    )
    const [call, sending] = send(made)
    const bad = new SharedPanelRefused({ reason: 'bad-value', message: 'The board does not take this shape.', hint: 'Draw it again.' })
    const next = refused(sending, call, bad)
    assert.lengthOf(next.singles, 0)
    assert.deepStrictEqual(noticeOf(next), { kind: 'failed', text: 'This change is not saved: The board does not take this shape.' })
  })

  it('a call is cut between groups, not inside one', () => {
    let state = board
    for (let index = 0; index < 499; index += 1) state = changedTogether(state, [[`shape:n${index}`, { value: shape(index), held: false }]], true, false)
    state = changedTogether(
      state,
      [
        ['shape:p', { value: shape(1), held: false }],
        ['shape:q', { value: shape(2), held: false }],
      ],
      true,
      true,
    )
    const [first, rest] = send(state)
    assert.strictEqual(first.changes.size, 499)
    assert.isFalse(first.together)
    assert.deepStrictEqual([...rest.waiting.keys()], ['shape:p', 'shape:q'])
  })
})

describe('what a tab keeps of a panel for a reload (^pgkeept5)', () => {
  const live: PanelState = { ...emptyPanel, panel: 'p', fresh: true, mayWrite: true }

  it('keeps nothing while nothing waits, and never what is only shown here', () => {
    assert.isUndefined(keptOf(live, 'w'))
    assert.isUndefined(keptOf({ ...live, local: new Map([['a', change(1)]]) }, 'w'))
  })

  it('keeps the call that is out with its count, what waits and the last group, under its writer', () => {
    const [call, sent] = take(changedTogether(live, [['a', { value: 1, held: false }]], true, false))
    assert.isDefined(call)
    const next = changedTogether(
      sent,
      [
        ['b', { value: 2, held: false }],
        ['c', { value: 3, held: false }],
      ],
      true,
      true,
    )
    assert.deepStrictEqual(keptOf(next, 'w'), {
      writer: 'w',
      count: 1,
      groups: 1,
      sending: { count: 1, single: false, together: false, changes: [{ key: 'a', base: 0, value: 1 }] },
      singles: [],
      waiting: [
        { key: 'b', base: 0, value: 2, group: 1 },
        { key: 'c', base: 0, value: 3, group: 1 },
      ],
    })
  })

  it('brings it back held, the call that was out as a lost one with its count, below a change made since', () => {
    const [, sent] = take(changedTogether(live, [['a', { value: 1, held: false }]], true, false))
    const kept = keptOf(
      changedTogether(
        sent,
        [
          ['b', { value: 2, held: false }],
          ['c', { value: 3, held: false }],
        ],
        true,
        true,
      ),
      'w',
    )
    assert.isDefined(kept)
    if (kept === undefined) return
    const meanwhile = changedTogether(
      changedTogether(emptyPanel, [['c', { value: 9, held: false }]], true, false),
      [
        ['d', { value: 4, held: false }],
        ['e', { value: 5, held: false }],
      ],
      true,
      true,
    )
    const back = restored(meanwhile, kept)
    assert.strictEqual(back.count, 1)
    assert.strictEqual(back.sending?.lost, true)
    assert.strictEqual(back.sending?.count, 1)
    assert.strictEqual(back.sending?.changes.get('a')?.held, true)
    assert.deepStrictEqual([...back.waiting.keys()], ['b', 'c', 'd', 'e'])
    assert.deepStrictEqual(back.waiting.get('b'), { base: 0, value: 2, group: 1, held: true })
    assert.strictEqual(back.waiting.get('c')?.value, 9)
    // The group made meanwhile is numbered after the kept ones, so the two never merge.
    assert.strictEqual(back.waiting.get('d')?.group, 2)
    assert.strictEqual(back.groups, 2)
    assert.isTrue(back.kept)
  })

  it("takes another page's changes into this writer, held, after its own, with groups of their own", () => {
    const left = {
      writer: 'other',
      count: 4,
      groups: 1,
      sending: { count: 4, single: false, together: true, changes: [{ key: 'a', base: 2, value: 1 }] },
      singles: [],
      waiting: [
        { key: 'b', base: 2, value: 2, group: 1 },
        { key: 'c', base: 2, value: 3 },
      ],
    }
    const mine = changedTogether(
      changedTogether(live, [['c', { value: 9, held: false }]], true, false),
      [
        ['d', { value: 4, held: false }],
        ['e', { value: 5, held: false }],
      ],
      true,
      true,
    )
    const taken = inherited(mine, left)
    // Its count stays this writer's, and nothing goes as the other page's call.
    assert.strictEqual(taken.count, mine.count)
    assert.strictEqual(taken.sending, mine.sending)
    assert.deepStrictEqual([...taken.waiting.keys()], ['c', 'd', 'e', 'a', 'b'])
    assert.strictEqual(taken.waiting.get('c')?.value, 9, 'a change made here stays on top')
    assert.deepStrictEqual(taken.waiting.get('a'), { base: 2, value: 1, group: 3, held: true })
    assert.deepStrictEqual(taken.waiting.get('b'), { base: 2, value: 2, group: 2, held: true })
    assert.strictEqual(taken.groups, 3)
  })

  it('says the changes are kept in this tab only once a copy was written', () => {
    const offline = connection(changedTogether(live, [['a', { value: 1, held: false }]], true, false), false)
    assert.strictEqual(noticeOf(offline)?.text, 'Not connected. Keep this open: your changes are saved when the connection is back.')
    assert.strictEqual(noticeOf({ ...offline, kept: true })?.text, 'Not connected. Your changes are kept in this tab and saved when the connection is back.')
  })
})

describe('a page keeps one value per person (^pgmyvt3k)', () => {
  const watched = (you: string | null): PanelState =>
    received(emptyPanel, {
      _tag: 'Values',
      panel: 'vote',
      closed: null,
      all: true,
      entries: [
        { key: 'person/ab12/vote', value: 'B', revision: 1 },
        { key: 'person/cd34/vote', value: 'C', revision: 2 },
      ],
      you,
      personal: null,
      upTo: 2,
    })

  it('shows the own value of the person as me/ and everybody else’s under their person id', () => {
    assert.deepStrictEqual(shownValues(watched('person/ab12/')).values, { 'me/vote': 'B', 'person/cd34/vote': 'C' })
  })

  it('keeps what the page writes as me/ under the own person key, and shows it as me/ at once', () => {
    const next = changed(watched('person/ab12/'), 'me/vote', { value: 'A', held: false }, true)
    assert.deepStrictEqual([...next.waiting.keys()], ['person/ab12/vote'])
    assert.deepStrictEqual(shownValues(next).values, { 'me/vote': 'A', 'person/cd34/vote': 'C' })
  })

  it('leaves a key as it is when nobody watches as a person (a kind that keeps no own values)', () => {
    const next = changed(watched(null), 'me/vote', { value: 'A', held: false }, true)
    assert.deepStrictEqual(shownValues(next).values, { 'person/ab12/vote': 'B', 'person/cd34/vote': 'C', 'me/vote': 'A' })
  })
})

describe('the feed resumes from what was applied (S4a)', () => {
  const entry = (key: string, value: number, revision: number): SharedPanelEntry => ({ key, value, revision })
  const values = (fields: Partial<Omit<SharedPanelsWatchElement, '_tag'>>): SharedPanelsWatchElement => ({
    _tag: 'Values',
    panel: 'p',
    closed: null,
    all: false,
    entries: [],
    you: null,
    personal: null,
    upTo: 0,
    ...fields,
  })
  /** A panel read in full, with the person allowed to write, as a view holds it once the feed answered. */
  const live = (fields: Partial<Omit<SharedPanelsWatchElement, '_tag'>>): PanelState =>
    rights(received({ ...emptyPanel, connected: true }, values({ all: true, ...fields })), true)

  it('a watch that starts again asks from the revision it applied last, and none while no panel stands behind the id', () => {
    const first = live({ entries: [entry('a', 1, 1)], upTo: 1 })
    assert.deepStrictEqual(sinceOf(first), { panel: 'p', revision: 1 })
    // The lost connection keeps what was applied: the next watch asks from there.
    assert.deepStrictEqual(sinceOf(connection(first, false)), { panel: 'p', revision: 1 })
    const again = received(connection(connection(first, false), true), values({ entries: [entry('a', 2, 2)], upTo: 2 }))
    assert.deepStrictEqual(sinceOf(again), { panel: 'p', revision: 2 })
    assert.isUndefined(sinceOf(emptyPanel))
    assert.isUndefined(sinceOf(live({ panel: null, upTo: 0 })))
  })

  it('a partial answer after reconnect and a full answer both end equal to a fresh read', () => {
    // The panel as the server holds it: a is 2 (revision 3), b was removed (revision 4), c is 7 (revision 5).
    const applied = live({ entries: [entry('a', 1, 1), entry('b', 5, 2)], upTo: 2 })
    const reconnected = connection(connection(applied, false), true)
    const partial = received(reconnected, values({ entries: [entry('a', 2, 3), { key: 'b', revision: 4 }, entry('c', 7, 5)], upTo: 5 }))
    const full = received(reconnected, values({ all: true, entries: [entry('a', 2, 3), { key: 'b', revision: 4 }, entry('c', 7, 5)], upTo: 5 }))
    const fresh = received(emptyPanel, values({ all: true, entries: [entry('a', 2, 3), { key: 'b', revision: 4 }, entry('c', 7, 5)], upTo: 5 }))
    assert.deepStrictEqual(shownValues(partial).values, { a: 2, c: 7 })
    assert.deepStrictEqual(shownValues(partial), shownValues(fresh))
    assert.deepStrictEqual(shownValues(full), shownValues(fresh))
    assert.deepStrictEqual(sinceOf(partial), { panel: 'p', revision: 5 })
    // The entries are known as of this connection, so a change made now may be sent.
    assert.isTrue(partial.fresh)
    assert.isTrue(full.fresh)
  })

  it('two writes with a change from elsewhere between them end at a fresh read and never show the value from before the second write', () => {
    const start = live({ entries: [entry('a', 0, 1), entry('b', 0, 1)], upTo: 1 })
    const one = changed(start, 'a', { value: 1, held: false }, true)
    const [first, inFlight] = take(one)
    assert.isDefined(first)
    assert.strictEqual(shownValues(inFlight).values.a, 1)
    // Somebody else sets b while the first write is on its way.
    const remote = received(inFlight, values({ entries: [entry('b', 5, 2)], upTo: 2 }))
    const two = changed(remote, 'a', { value: 2, held: false }, true)
    assert.deepStrictEqual(shownValues(two).values, { a: 2, b: 5 })
    const settled = answered(two, first!, { panel: 'p', changes: [{ saved: true, entry: entry('a', 1, 3) }] })
    // The second write is still waiting: the view shows it, not the first one's answer.
    assert.deepStrictEqual(shownValues(settled).values, { a: 2, b: 5 })
    const [second, sent] = take(settled)
    assert.isDefined(second)
    const done = answered(sent, second!, { panel: 'p', changes: [{ saved: true, entry: entry('a', 2, 4) }] })
    assert.deepStrictEqual(
      shownValues(done).values,
      shownValues(received(emptyPanel, values({ all: true, entries: [entry('a', 2, 4), entry('b', 5, 2)], upTo: 4 }))).values,
    )
    assert.deepStrictEqual(shownValues(done).values, { a: 2, b: 5 })
  })

  it('a mark pressed twice while offline is sent once after reconnect', () => {
    const offline = connection(live({ entries: [], upTo: 0 }), false)
    const pressedOnce = changed(offline, 'mark', { value: true, held: true }, true)
    const pressedTwice = changed(pressedOnce, 'mark', { value: true, held: true }, true)
    assert.strictEqual(pressedTwice.waiting.size, 1)
    const back = received(connection(pressedTwice, true), values({ all: true, upTo: 0 }))
    const [call, sent] = take(back)
    assert.isDefined(call)
    assert.deepStrictEqual([...call!.changes.keys()], ['mark'])
    const done = answered(sent, call!, { panel: 'p', changes: [{ saved: true, entry: entry('mark', 1, 1) }] })
    // Nothing is left to send: the second press was not a second call.
    assert.isUndefined(take(done)[0])
  })

  it('a live change after the first answer is not a fresh read: a call lost after it waits for the next first answer', () => {
    const start = live({ entries: [entry('a', 0, 1)], upTo: 1 })
    const [call, sent] = take(changed(start, 'a', { value: 1, held: false }, true))
    assert.isDefined(call)
    const afterLive = received(sent, values({ entries: [entry('b', 3, 2)], upTo: 2 }))
    assert.strictEqual(afterLive.fulls, start.fulls, 'one live change does not count as a reading of every entry')
    assert.strictEqual(afterLive.upTo, 2, 'but it moves the revision a watch resumes from')
    // The call's failure can reach the state before the feed says the connection went: only a reading of every entry
    // after the call went out keeps the state fresh then.
    const lostAfter = refused(afterLive, call!, new Disconnected({ message: 'cut' }))
    assert.isFalse(lostAfter.fresh, 'a call lost after a live change waits for the next first answer')
  })
})
