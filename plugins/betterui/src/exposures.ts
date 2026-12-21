import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/**
 * Who reaches BetterUI's operations. The check is the model's: it validates a program before the answer carries it.
 * Card state belongs to the page drawing the card, so it is a view seam, not a tool. The saved cards are the person's
 * (the panel, the palette, `notre betterui saved …`); removing one cannot be undone.
 */
export const entries: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: 'betterui.check', title: 'Check a BetterUI program', audience: 'agents' },
  {
    _tag: 'View',
    operation: 'betterui.state.get',
    reason: 'a card island reads its own state while drawing; an agent learns what was picked from the reply message instead',
  },
  {
    _tag: 'View',
    operation: 'betterui.state.put',
    reason: 'a card island writes what the person typed or picked; an agent writing it would change a card behind their back',
  },
  {
    _tag: 'View',
    operation: 'betterui.closed.watch',
    reason: 'a card island follows it to draw Closed once the person writes after it; an agent reads the thread’s messages instead',
  },
  { _tag: 'Tool', operation: 'betterui.saved.list', title: 'List saved BetterUI cards' },
  { _tag: 'Tool', operation: 'betterui.saved.save', title: 'Save a BetterUI card' },
  { _tag: 'Tool', operation: 'betterui.saved.remove', title: 'Delete a saved BetterUI card', destructive: true },
]
