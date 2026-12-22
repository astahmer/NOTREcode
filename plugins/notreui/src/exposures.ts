import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/**
 * Who reaches NOTREui's operations. The check is the model's: it validates a program before the answer carries it.
 * Card state belongs to the page drawing the card, so it is a view seam, not a tool. The saved cards are the person's
 * (the panel, the palette, `notre notreui saved …`); removing one cannot be undone.
 */
export const entries: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: 'notreui.check', title: 'Check a NOTREui program', audience: 'agents' },
  { _tag: 'Tool', operation: 'notreui.suggest', title: 'Suggest NOTREui components for some data', audience: 'agents' },
  {
    _tag: 'View',
    operation: 'notreui.state.get',
    reason: 'a card island reads its own state while drawing; an agent learns what was picked from the reply message instead',
  },
  {
    _tag: 'View',
    operation: 'notreui.state.put',
    reason: 'a card island writes what the person typed or picked; an agent writing it would change a card behind their back',
  },
  {
    _tag: 'View',
    operation: 'notreui.closed.watch',
    reason: 'a card island follows it to draw Closed once the person writes after it; an agent reads the thread’s messages instead',
  },
  { _tag: 'Tool', operation: 'notreui.saved.list', title: 'List saved NOTREui cards' },
  { _tag: 'Tool', operation: 'notreui.saved.save', title: 'Save a NOTREui card' },
  { _tag: 'Tool', operation: 'notreui.saved.remove', title: 'Delete a saved NOTREui card', destructive: true },
]
