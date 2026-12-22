import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { quickActionChoices } from '../src/web/shell/quick-action-choices.ts'
import { addQuickAction, maxQuickActions, moveQuickAction, removeQuickAction } from '../src/web/shell/quick-actions.ts'

/**
 * The Phone › Quick actions setting's option list and list edits: built-ins first, then only palette commands whose
 * input can run with nothing typed; add stops at four and ignores repeats, remove keeps the last action, move swaps
 * neighbours only.
 */
describe('the actions the Phone quick actions picker offers', () => {
  it('offers the built-ins then every palette command whose input has no required field', () => {
    const choices = quickActionChoices([
      { name: 'backlog.compose', title: 'New backlog item', input: Schema.Struct({}) },
      { name: 'thread.rename', title: 'Rename thread', input: Schema.Struct({ threadId: Schema.String }) },
      {
        name: 'panel.open',
        title: 'Open panel',
        input: Schema.Struct({ kind: Schema.String, params: Schema.optionalKey(Schema.String) }),
      },
      { name: 'theme.cycle', title: 'Next theme', input: Schema.Struct({ mode: Schema.optionalKey(Schema.String) }) },
      // The palette's own New thread and Settings repeat the built-ins: offered once, as the built-in.
      { name: 'thread.new', title: 'New thread', input: Schema.Struct({}) },
      { name: 'settings.open', title: 'Open settings', input: Schema.Struct({}) },
      // The fan's own commands never go in the fan.
      { name: 'quickactions.open', title: 'Open the quick actions fan', input: Schema.Struct({}) },
    ])
    assert.deepStrictEqual(
      choices.map(choice => [choice.id, choice.label]),
      [
        ['new-thread', 'New thread'],
        ['search', 'Search'],
        ['inbox', 'Inbox'],
        ['threads', 'Threads'],
        ['settings', 'Settings'],
        ['page.backlog.compose', 'New backlog item'],
        ['page.theme.cycle', 'Next theme'],
      ],
    )
    assert.deepStrictEqual(choices[5], {
      id: 'page.backlog.compose',
      label: 'New backlog item',
      icon: undefined,
      monogram: 'N',
    })
    assert.isUndefined(
      choices.find(choice => choice.id === 'page.thread.rename'),
      'a command needing input cannot be bound',
    )
    assert.isUndefined(
      choices.find(choice => choice.id === 'page.panel.open'),
      'one required field is enough to rule it out',
    )
  })
})

describe('editing the bound quick actions list', () => {
  it('adds a new action up to four, ignoring repeats and unknown ids', () => {
    assert.strictEqual(maxQuickActions, 4)
    assert.deepStrictEqual(addQuickAction(['new-thread', 'search', 'inbox'], 'settings'), ['new-thread', 'search', 'inbox', 'settings'])
    const full = ['new-thread', 'search', 'inbox', 'settings']
    assert.strictEqual(addQuickAction(full, 'threads'), full)
    const once = ['new-thread']
    assert.strictEqual(addQuickAction(once, 'new-thread'), once)
    assert.strictEqual(addQuickAction(once, 'not a command'), once)
    assert.strictEqual(addQuickAction(once, 'page.thread.new'), once, 'the palette New thread is the built-in')
  })

  it('removes an action but never the last one', () => {
    assert.deepStrictEqual(removeQuickAction(['new-thread', 'search'], 'new-thread'), ['search'])
    const one = ['search']
    assert.strictEqual(removeQuickAction(one, 'search'), one)
    const bound = ['new-thread', 'search']
    assert.strictEqual(removeQuickAction(bound, 'inbox'), bound)
  })

  it('moves an action up or down only when it has a neighbour', () => {
    const bound = ['new-thread', 'search', 'inbox']
    assert.deepStrictEqual(moveQuickAction(bound, 'search', -1), ['search', 'new-thread', 'inbox'])
    assert.deepStrictEqual(moveQuickAction(bound, 'search', 1), ['new-thread', 'inbox', 'search'])
    assert.strictEqual(moveQuickAction(bound, 'new-thread', -1), bound)
    assert.strictEqual(moveQuickAction(bound, 'inbox', 1), bound)
    assert.strictEqual(moveQuickAction(bound, 'missing', 1), bound)
    const two = ['new-thread', 'search']
    assert.deepStrictEqual(moveQuickAction(two, 'new-thread', 1), ['search', 'new-thread'])
  })
})
