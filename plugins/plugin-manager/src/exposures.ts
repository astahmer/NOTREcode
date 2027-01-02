import type { Exposure } from '@notrecode/runtime-contracts/exposure'

import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'

/**
 * The lines every channel prints for `installation.updates` and `installation.fetchUpdates`: the checkout this
 * installation runs from, then each revision it would take with its date, then the way to take them.
 */
export const installationUpdatesRender: RenderSpec = {
  _tag: 'Text',
  lines: [
    { when: '{checkout|present:x}', lines: ['{checkout.directory} ({checkout.vcs}) at {checkout.head}, following {checkout.remote}/{checkout.branch}'] },
    { when: '{unavailable|present:x}', lines: ['{unavailable}'] },
    { when: '{checkout|present:x}', lines: ['{behind} new revision(s)[[ · {files} files changed]][[ · fetched {fetchedAt|time}]]'] },
    { each: 'incoming', lines: ['  {short} {subject|brief:72} — {author} · {at|ago}'] },
    { when: '{blocked|present:x}', lines: ['{blocked}'] },
    { when: '{canApply|yes:x}', lines: ['`notre installation update --confirm` brings the checkout onto them.'] },
    { when: '{restart|unless:0}', lines: ['{restart} revision(s) in the checkout this server does not run yet: `notre serve --restart` runs them.'] },
  ],
}

/** The harness catalog’s plugin-manager rows, beside the plugin that owns them (composition wave 6c). */
export const catalogEntries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'plugins.history',
    // No `capabilities: []`: the plugin host serves it, and a one-shot command only loads the host when nothing narrows
    // the profile (the hand-written command forced `pluginLoad: 'once'`).
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          // `changed` is the files a load touched, not one owner's id, and some historical snapshots carry none.
          // A rejected entry carries the loader's own words, often an isolated child's whole fault: one short reason
          // keeps `#{id}` and the status readable, and the footer below names the command that acts on it.
          lines: ['#{id}\t{at|time}\t{status}[[ (changed files: {changed|join:, })]][[ — {reason|brief:96}]]'],
          empty: 'no plugin files have been loaded yet.',
        },
        // One copy of each recovery, after every row: repeated per rejected version the same command was printed again
        // and again, between the rows it was meant to explain.
        {
          each: '',
          where: { field: 'status', equals: 'rejected' },
          take: 1,
          lines: ['', '`notre plugins history --json` has the whole reason; `notre plugins forget` drops the versions that never served'],
        },
        {
          each: '',
          where: { field: 'status', equals: 'reverted' },
          take: 1,
          lines: ['', '`notre plugins history --json` has the whole reason; `notre plugins revert <id>` serves an earlier version again'],
        },
      ],
    },
  },

  {
    _tag: 'View',
    operation: 'plugins.installSuggested',
    reason: 'The plugin suggestion card’s Install button calls it: only a person installs a plugin from a card, and an agent caller is refused.',
  },

  {
    _tag: 'Internal',
    operation: 'plugins.outcomes',
    reason: 'subscription: the plugin history panels and triggers follow install and revert outcomes as they land; plugins.history is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'installation.watch',
    reason: 'subscription: a live subscription follows it to read installation.updates again; installation.updates is the exposed read',
  },

  { _tag: 'Tool', operation: 'plugins.forget' },

  {
    _tag: 'Internal',
    operation: 'plugins.followRevert',
    reason: 'the plugin host calls it after plugins.revert, so the lock entry follows the files; it never runs on its own request',
  },

  {
    _tag: 'Tool',
    operation: 'plugins.revert',
    render: {
      _tag: 'Text',
      lines: [
        {
          when: '{_tag|map:Reverted=yes,*=}',
          lines: ['reverted [[to version {target} ]](now version {entry}, generation {generation}): {plugins|join:, |default:nothing}'],
        },
        // A `Kept` outcome says why in its own words ("version 4 did not load: …", "version 3 is already serving").
        { when: '{_tag|map:Kept=yes,*=}', lines: [{ status: '{reason|brief:160}' }] },
      ],
    },
  },

  { _tag: 'Tool', operation: 'plugins.installRequirements' },

  {
    _tag: 'Tool',
    operation: 'plugins.storage',
    render: {
      _tag: 'Text',
      lines: [
        { each: 'entries', lines: ['{key}\t{value|json}'], empty: 'nothing is stored here.' },
        { when: '{next|present:x}', lines: ['more values follow: read the next page with `--after {next}`'] },
      ],
    },
  },
]
