import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/**
 * Who reaches NOTREui's operations. The check is the model's: it validates a program before the answer carries it.
 * Card state belongs to the page drawing the card, so it is a view seam, not a tool. The saved cards are the person's
 * (the panel, the palette, `notre notreui saved …`); removing one cannot be undone.
 */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'notreui.check',
    title: 'Check a NOTREui program',
    audience: 'agents',
    render: {
      _tag: 'Text',
      lines: [
        '{ok|yes:ok}{ok|no:not ready}[[ · draws {components|join}]]',
        { each: 'unknown', lines: ['not in the catalog: {.}'] },
        { each: 'diagnostics', lines: ['line {line} left out: {message}'] },
        { each: 'problems', lines: ['would draw wrong: {.}'] },
        { each: 'warnings', lines: ['warning: {.}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'notreui.suggest',
    title: 'Suggest NOTREui components for some data',
    audience: 'agents',
    render: { _tag: 'Text', lines: ['[[{components|join}]]', { status: '{note}' }] },
  },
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
  {
    _tag: 'Tool',
    operation: 'notreui.saved.list',
    title: 'List saved NOTREui cards',
    render: {
      _tag: 'Table',
      rows: 'cards',
      columns: [
        { label: 'CARD', value: '{title}' },
        { label: 'SAVED', value: '{createdAt|time}' },
        { label: 'THREAD', value: '{threadId|default:-}' },
        { label: 'ID', value: '{id}' },
      ],
      empty: 'no saved cards; pin one from its card in a thread, or save a program with `notre notreui saved save --source "…"`.',
    },
  },
  {
    _tag: 'Tool',
    operation: 'notreui.saved.save',
    title: 'Save a NOTREui card',
    render: { _tag: 'Text', lines: ['saved “{title}” as {id}'] },
  },
  {
    _tag: 'Tool',
    operation: 'notreui.saved.remove',
    title: 'Delete a saved NOTREui card',
    destructive: true,
    render: { _tag: 'Text', lines: ['deleted saved card {removed}'] },
  },
]
