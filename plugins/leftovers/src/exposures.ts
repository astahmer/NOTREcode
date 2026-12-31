import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/**
 * What each channel gets, contributed by `plugin.ts`: `leftovers.list` is the preview every channel shows;
 * `leftovers.remove` is destructive and takes its ids from it. The two halves of the owner seam are internal: an agent
 * calls the operations that own a leftover, never the seam.
 */
export const leftoversExposureEntries = [
  {
    _tag: 'Tool',
    operation: 'leftovers.list',
    title: 'Leftovers',
    cli: { path: ['leftovers'] },
    render: {
      _tag: 'Text',
      lines: [
        // One block per leftover, its id on a line of its own: an id is a path or a run (79 cells for a workspace), and a
        // tab column either cuts it or runs past the terminal. Only what exists is listed — an `ok` kind with nothing to
        // remove is not a row — and a clean installation says so in one line instead of six zeros.
        {
          each: 'items',
          lines: [
            '{id}',
            { status: '  {title}' },
            { status: '  {detail}' },
            { status: '[[  size {sizeBytes|bytes}]]' },
            // Only a thread's list says what its clean-up does to a row (`--thread`).
            { status: '[[  {plan.label}[[: {plan.why}]]]]' },
            { status: '[[  blocked: {blocker}]]' },
          ],
          empty: '✓ nothing left over',
        },
        // `map:0=,*=1` inverts the count: a line of a `when` block prints when its template renders something, and an
        // empty list must not offer the command that removes what is not there.
        { when: '{items|count|map:0=,*=1}', lines: [{ when: '{automatic|missing:1}', lines: ['next: notre leftovers remove <id> --yes'] }] },
        {
          when: '{automatic|present:1}',
          lines: [
            'automatic clean-up: {automatic.count} would go now, {automatic.bytes|bytes} measured, {automatic.unmeasured} not measured. Nothing was removed.',
          ],
        },
        { when: '{plan.note}', lines: ['{plan.summary} · {plan.note}'] },
        // Past the budget, the lines nobody cleaned: worth a line even when nothing else is left over.
        { each: 'overBudget', lines: ['{remote}: {branches} branches, over the budget of {budget} ({gitDir})'] },
        // A kind that could not be read is the one thing worth a row when nothing was found: it hides leftovers.
        { each: 'kinds', where: { field: 'state', equals: 'unavailable' }, lines: ['{kind}: no plugin lists it — {message}'] },
        { each: 'kinds', where: { field: 'state', equals: 'failed' }, lines: ['{kind}: could not be read — {message}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'leftovers.remove',
    destructive: true,
    title: 'Remove leftovers',
    cli: { path: ['leftovers', 'remove'], positional: ['ids'] },
    render: {
      _tag: 'Text',
      lines: [{ each: 'outcomes', lines: ['{id}', { status: '  {removed|yes:removed}{removed|no:kept}: {message}' }], empty: 'nothing to remove' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'leftovers.preview',
    title: 'Preview a leftover decision',
    cli: { path: ['leftovers', 'preview'], positional: ['action', 'ids'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'items', lines: ['{id}', { status: '  {outcome}: {title}' }, { status: '  [[  {note}]]' }], empty: 'nothing selected' },
        { when: '{blocked}', lines: ['blocked: {blocked}'] },
        'next: notre leftovers <land|abandon|rescue|remove> <id> --yes',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'leftovers.inspect',
    title: 'What a leftover holds',
    cli: { path: ['leftovers', 'inspect'], positional: ['ids'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'details',
          lines: [
            '{id}',
            { status: '  {path}' },
            { each: 'commits', lines: ['  {commitId} {description}'] },
            { each: 'files', lines: ['  {path} {sizeBytes}'] },
          ],
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'leftovers.land',
    destructive: true,
    title: 'Land the work a leftover holds',
    cli: { path: ['leftovers', 'land'], positional: ['ids'] },
    render: {
      _tag: 'Text',
      lines: [{ each: 'results', lines: ['{id}', { status: '  {done|yes:landed}{done|no:kept}: {message}' }], empty: 'nothing to land' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'leftovers.abandon',
    destructive: true,
    title: 'Abandon the work a leftover holds',
    cli: { path: ['leftovers', 'abandon'], positional: ['ids'] },
    render: {
      _tag: 'Text',
      lines: [{ each: 'results', lines: ['{id}', { status: '  {done|yes:abandoned}{done|no:kept}: {message}' }], empty: 'nothing to abandon' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'leftovers.keepCopy',
    destructive: true,
    title: 'Save the ignored files a leftover holds',
    cli: { path: ['leftovers', 'keep-copy'], positional: ['ids'] },
    render: { _tag: 'Text', lines: [{ each: 'saved', lines: ['{path} → {to}'], empty: 'nothing saved' }] },
  },
  {
    _tag: 'Tool',
    operation: 'leftovers.openSaved',
    title: 'Open saved files',
    cli: { path: ['leftovers', 'open-saved'], positional: ['path'] },
    render: { _tag: 'Text', lines: ['opened {path}', { each: 'hidden', lines: ['  {.} is hidden there'] }] },
  },
  {
    _tag: 'Tool',
    operation: 'leftovers.lastCleanup',
    title: 'Last automatic clean-up',
    cli: { path: ['leftovers', 'last-cleanup'] },
    render: {
      _tag: 'Text',
      lines: [
        '{summary}',
        { each: 'last.removed', lines: ['removed {title}', { status: '[[  thread: {thread}]]' }, { status: '[[  folder: {path}]]' }] },
        { each: 'last.refused', lines: ['{id}', { status: '  kept: {message}' }] },
      ],
    },
  },
  { _tag: 'Tool', operation: 'leftovers.declare', title: 'Declare a leftover', render: { _tag: 'Text', lines: ['declared {id} ({kind})'] } },
  {
    _tag: 'Tool',
    operation: 'leftovers.undeclare',
    title: 'Withdraw a declared leftover',
    render: { _tag: 'Text', lines: ['{removed|yes:withdrawn}{removed|no:not declared}: {id}'] },
  },
  {
    _tag: 'Internal',
    operation: 'leftovers.known',
    reason: 'the Clean-up card’s read of the last look; every channel looks with leftovers.list and its thread',
  },
  { _tag: 'Internal', operation: 'leftovers.scan', reason: 'plugin seam: each owner lists the leftovers of its own kind' },
  { _tag: 'Internal', operation: 'leftovers.reap', reason: 'plugin seam: each owner removes only ids a fresh scan still lists' },
  { _tag: 'Internal', operation: 'leftovers.detail', reason: 'plugin seam: an owner lists the commits and ignored files its own rows hold' },
  { _tag: 'Internal', operation: 'leftovers.landWork', reason: 'plugin seam: an owner lands the work of its own kind through its own operations' },
  { _tag: 'Internal', operation: 'leftovers.abandonWork', reason: 'plugin seam: an owner abandons the work of its own kind through vcs.abandon' },
  { _tag: 'Internal', operation: 'leftovers.own', reason: 'plugin seam: a starter records what it leaves running, under its owner' },
  { _tag: 'Internal', operation: 'leftovers.disown', reason: 'plugin seam: a starter drops the record it wrote once it stops what it started' },
  { _tag: 'Internal', operation: 'leftovers.ownerGone', reason: 'plugin seam: threads and this plugin answer whether a recorded owner is gone' },
  {
    _tag: 'Internal',
    operation: 'leftovers.releaseCheck',
    reason: 'plugin seam: the owner of a declared resource says what releasing it would do; leftovers.preview is the exposed read',
  },
  { _tag: 'Internal', operation: 'leftovers.release', reason: 'plugin seam: the owner of a declared resource releases it after leftovers.preview checked it' },
] as const satisfies ReadonlyArray<Exposure>
