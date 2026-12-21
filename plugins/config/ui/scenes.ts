import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { DiffEntry, EffectiveSetting } from '../src/contracts.ts'

/**
 * The TUI Config screen's scenes (`plugins/config/src/tui/config.ts`, plans/sandbox.md chunk A): nothing changed, the read
 * still in flight, a read that failed, and three settings this installation and this project set — two of which differ
 * from their default, and one a project file writes to its default value, which the diff lists too and the row must never
 * read as a change. A scene answers `config.diff` and `config.search` with the outputs they send, so the terminal scene
 * browser and the frame test both render the same values through the real screen.
 *
 * A moment in a capture never moves: the fixtures name one fixed layer file per scope. `config-loading` declares no
 * `config.diff` fixture on purpose — its read never settles, which is what the loading state shows.
 */

const installationFile = '~/.notrecode/config.json'
const projectFile = '<project>/.notrecode/config.json'

/** A layer at its default (inactive), then the file that sets the value: the order `config.diff` sends, weakest first. */
const layers = (key: { readonly value: string; readonly default: string; readonly source: 'installation' | 'project' }) => [
  { source: 'default' as const, active: false, value: key.default, location: null },
  {
    source: key.source,
    active: true,
    value: key.value,
    location: key.source === 'installation' ? installationFile : projectFile,
  },
]

/** One row of the diff: the value, the default it is compared with, the layer that set it, and how a write applies. */
const entry = (input: { readonly key: string; readonly value: string; readonly default: string; readonly source: 'installation' | 'project' }): DiffEntry => ({
  key: input.key,
  value: input.value,
  default: input.default,
  hasDefault: true,
  source: input.source,
  layers: layers(input),
  apply: 'live',
})

/** The same setting as `config.get` and `config.search` send it: the layer list plus what the search row shows. */
const effective = (input: ReturnType<typeof entry> & { readonly plugin: string; readonly description: string }): EffectiveSetting => ({
  key: input.key,
  plugin: input.plugin,
  value: input.value,
  source: input.source,
  default: input.default,
  hasDefault: input.hasDefault,
  // A file sets it, which is why the diff lists it: equal to the default, or not.
  modified: true,
  layers: input.layers,
  apply: input.apply,
  scopes: ['installation', 'project'],
  secret: false,
  description: input.description,
  note: null,
})

const mode = entry({ key: 'approvals.mode', value: 'auto-edit', default: 'ask', source: 'installation' })
const mouse = entry({ key: 'tui.mouse', value: 'false', default: 'true', source: 'project' })
// The one set to its default: the project file names it, nothing changes, and the screen still lists it with its layer.
const reask = entry({ key: 'trust.reaskOnChange', value: 'true', default: 'true', source: 'project' })

const changed = [
  { plugin: 'approvals', settings: [mode] },
  { plugin: 'tui', settings: [mouse] },
  { plugin: 'trust', settings: [reask] },
]

const diff = { ok: true as const, output: { groups: changed, count: 3 } }
const empty = { ok: true as const, output: { groups: [], count: 0 } }

/** `config.search` with `modified: true`: the same three rows, as one hit each, in the diff's order. */
const search = {
  ok: true as const,
  output: {
    hits: [
      { setting: effective({ ...mode, plugin: 'approvals', description: 'What the agent may change without asking' }), score: 3 },
      { setting: effective({ ...mouse, plugin: 'tui', description: 'Turn the mouse on for the terminal UI' }), score: 3 },
      { setting: effective({ ...reask, plugin: 'trust', description: 'Ask again when a project’s files change' }), score: 3 },
    ],
    total: 3,
  },
}

/**
 * The terminal pairs itself on connect, so every scene answers that lease too, with a fixed id: a capture that showed a
 * random one could never be reproduced.
 */
const lease = {
  ok: true as const,
  output: { _tag: 'Opened' as const, pairing: '33333333-4444-5555-6666-777777777777', expiresAt: 1_766_000_000_000 + 300_000, participant: 'owner' },
}

export default defineScenes({
  plugin: 'config',
  scenes: [
    {
      id: 'config-empty',
      label: 'Every setting is at its default',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'config.diff', reply: empty },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'config-loading',
      label: 'Reading what differs from the defaults',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [{ operation: 'tui.pair', reply: lease }],
    },
    {
      id: 'config-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'config.diff', reply: { ok: false, error: 'ConfigStoreFailure: database is locked — check the SQLite file' } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'config-populated',
      label: 'Two settings changed, from two layers, and one a project file sets to its default',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'config.diff', reply: diff },
        { operation: 'config.search', reply: search },
        { operation: 'tui.pair', reply: lease },
      ],
    },
  ],
})
