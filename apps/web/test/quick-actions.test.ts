// @vitest-environment happy-dom
import { assert, afterEach, describe, it } from '@effect/vitest'
import {
  anglesFor,
  boundOf,
  defaultQuickActions,
  offsetsFor,
  pickAt,
  quickActionAddPlan,
  quickActionItems,
  quickActionsKey,
  quickActionsUsedKey,
  readQuickActionUsage,
  readRememberedQuickAction,
  rememberedOf,
  repeatActionOf,
  replaceSlotOf,
  replacedQuickAction,
} from '../src/web/shell/quick-actions.ts'

/**
 * The phone corner button's quick actions geometry and stored choice: the arc comes from the bound count, a point
 * picks the nearest bubble, and the saved action only sticks while it is still bound.
 */
describe('phone quick actions', () => {
  afterEach(() => {
    globalThis.localStorage.removeItem(quickActionsKey)
    globalThis.localStorage.removeItem(quickActionsUsedKey)
  })

  it('spreads the bubbles evenly from west to north', () => {
    assert.deepEqual(anglesFor(1), [])
    assert.deepEqual(anglesFor(2), [180, 90])
    assert.deepEqual(anglesFor(3), [180, 135, 90])
    assert.deepEqual(anglesFor(4), [180, 150, 120, 90])
  })

  it('lays the bubbles on the arc radius', () => {
    const four = offsetsFor(4)
    assert.deepEqual(four[0], { x: -120, y: 0 })
    assert.deepEqual(four[1], { x: -103.92, y: -60 })
    assert.deepEqual(four[2], { x: -60, y: -103.92 })
    assert.deepEqual(four[3], { x: 0, y: -120 })
    assert.deepEqual(offsetsFor(1), [])
  })

  it('picks the nearest bubble, the dead zone or outside', () => {
    assert.strictEqual(pickAt(4, -120, -5), 0)
    assert.strictEqual(pickAt(4, -104, -60), 1)
    assert.strictEqual(pickAt(4, -60, -104), 2)
    assert.strictEqual(pickAt(4, -5, -120), 3)
    assert.strictEqual(pickAt(4, 10, 10), 'center')
    assert.strictEqual(pickAt(4, -36, 0), 'center')
    assert.strictEqual(pickAt(4, -37, 0), 0)
    assert.strictEqual(pickAt(4, -160, 0), 0)
    assert.strictEqual(pickAt(4, -161, 0), 'outside')
  })

  it('keeps known unique ids up to four, falling back to the default', () => {
    assert.deepEqual(boundOf(['search', 'search', 'nope']), ['search'])
    assert.deepEqual(boundOf(['page.thread.new', 'new-thread', 'page.palette.open']), ['new-thread', 'search'])
    assert.deepEqual(boundOf([]), defaultQuickActions)
    assert.deepEqual(boundOf(undefined), defaultQuickActions)
    assert.deepEqual(boundOf(['new-thread', 'search', 'inbox', 'threads', 'settings']), ['new-thread', 'search', 'inbox', 'threads'])
  })

  it('keeps page command ids as quick actions and drops malformed ones', () => {
    assert.deepEqual(boundOf(['page.backlog.compose', 'page.backlog.compose', 'search']), ['page.backlog.compose', 'search'])
    assert.deepEqual(boundOf(['page.', 'page.Bad', 'nope']), defaultQuickActions)
    assert.deepEqual(boundOf(['page.backlog.compose', 'new-thread', 'search', 'inbox', 'settings']), ['page.backlog.compose', 'new-thread', 'search', 'inbox'])
  })

  it('resolves a command from loaded shell actions and disables it while none answers', () => {
    const bound = ['new-thread', 'page.backlog.compose', 'page.gone.command']
    const items = quickActionItems(bound, [{ name: 'backlog.compose', title: 'New backlog item' }])
    assert.deepEqual(items[0], { id: 'new-thread', label: 'New thread', icon: 'compose', monogram: '', enabled: true })
    assert.deepEqual(items[1], { id: 'page.backlog.compose', label: 'New backlog item', icon: undefined, monogram: 'N', enabled: true })
    assert.deepEqual(items[2], { id: 'page.gone.command', label: 'page.gone.command', icon: undefined, monogram: '?', enabled: false })

    const loading = quickActionItems(bound, undefined)
    assert.isFalse(loading[1]?.enabled, 'a command waits for the actions chunk')
    assert.strictEqual(repeatActionOf(bound, 'page.backlog.compose', undefined), 'new-thread', 'a tap skips a disabled remembered action')
    assert.strictEqual(
      repeatActionOf(bound, 'page.gone.command', [{ name: 'backlog.compose', title: 'New backlog item' }]),
      'new-thread',
      'and one whose plugin is off',
    )
    assert.strictEqual(
      repeatActionOf(['page.backlog.compose', 'search'], 'page.gone.command', [{ name: 'backlog.compose', title: 'New backlog item' }]),
      'page.backlog.compose',
    )
    assert.isUndefined(repeatActionOf(['page.gone.command'], 'page.gone.command', undefined), 'no enabled action has no repeat')
  })

  it('takes the monogram from the first meaningful word, skipping a generic leading verb or article', () => {
    const commands = [
      { name: 'quickactions.open', title: 'Open the quick actions fan' },
      { name: 'agent.picker', title: 'Open the agent and model picker' },
      { name: 'message.show', title: 'Show a message in the thread' },
      { name: 'backlog.compose', title: 'New backlog item' },
      { name: 'shortcuts.open', title: 'Keyboard shortcuts' },
      { name: 'open.only', title: 'Open' },
      { name: 'empty.title', title: '—' },
    ] as const
    const monograms = quickActionItems(
      commands.map(command => `page.${command.name}`),
      commands,
    ).map(item => item.monogram)
    assert.deepEqual(monograms, ['Q', 'A', 'M', 'N', 'K', 'O', '?'])
  })

  it('remembers a bound action and otherwise takes the first bound', () => {
    assert.strictEqual(rememberedOf(['new-thread', 'search'], 'search'), 'search')
    assert.strictEqual(rememberedOf(['search'], 'inbox'), 'search')
    assert.strictEqual(rememberedOf(['new-thread', 'search'], 'nope'), 'new-thread')
  })

  it('reads the remembered action from storage', () => {
    globalThis.localStorage.setItem(quickActionsKey, 'inbox')
    assert.strictEqual(readRememberedQuickAction(), 'inbox')
    globalThis.localStorage.removeItem(quickActionsKey)
    assert.strictEqual(readRememberedQuickAction(), '')
  })

  it('plans an add: already bound changes nothing, fewer than four appends, four asks which to replace', () => {
    const two = ['new-thread', 'search'] as const
    assert.deepEqual(quickActionAddPlan(two, 'inbox'), { kind: 'added', bound: ['new-thread', 'search', 'inbox'] })
    assert.deepEqual(quickActionAddPlan(two, 'search'), { kind: 'bound', bound: ['new-thread', 'search'] })
    const four = ['new-thread', 'search', 'inbox', 'settings'] as const
    assert.deepEqual(quickActionAddPlan(four, 'threads'), { kind: 'full', bound: four })
    assert.deepEqual(quickActionAddPlan(four, 'settings'), { kind: 'bound', bound: four })
  })

  it('replaces one bound slot and leaves the list alone for an index outside it', () => {
    const four = ['new-thread', 'search', 'inbox', 'settings'] as const
    assert.deepEqual(replacedQuickAction(four, 2, 'page.backlog.compose'), ['new-thread', 'search', 'page.backlog.compose', 'settings'])
    assert.deepEqual(replacedQuickAction(four, -1, 'threads'), four)
    assert.deepEqual(replacedQuickAction(four, 4, 'threads'), four)
  })

  it('pre-selects the least recently used slot, falling back to the last one that is not the remembered action', () => {
    const four = ['new-thread', 'search', 'inbox', 'settings'] as const
    // No use recorded: the last slot that is not what this device ran last.
    assert.strictEqual(replaceSlotOf(four, 'search', {}), 3)
    assert.strictEqual(replaceSlotOf(four, 'settings', {}), 2)
    // Recorded use times: the oldest wins.
    assert.strictEqual(replaceSlotOf(four, 'settings', { 'new-thread': 30, search: 10, inbox: 20, settings: 40 }), 1)
    // Never used is older than used: among those never used, the fallback order holds.
    assert.strictEqual(replaceSlotOf(four, 'search', { 'new-thread': 30, search: 10 }), 3)
    assert.strictEqual(replaceSlotOf(four, 'settings', { 'new-thread': 30, search: 10 }), 2)
  })

  it('reads the per-device use times and ignores unreadable storage', () => {
    assert.deepEqual(readQuickActionUsage(), {})
    globalThis.localStorage.setItem(quickActionsUsedKey, JSON.stringify({ search: 12, 'page.backlog.compose': 34 }))
    assert.deepEqual(readQuickActionUsage(), { search: 12, 'page.backlog.compose': 34 })
    globalThis.localStorage.setItem(quickActionsUsedKey, 'not json')
    assert.deepEqual(readQuickActionUsage(), {})
  })
})
