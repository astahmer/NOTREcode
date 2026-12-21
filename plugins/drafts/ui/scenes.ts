import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The TUI Drafts screen's scenes (`plugins/drafts/src/tui/drafts.ts`, plans/sandbox.md chunk A): no draft yet, the read
 * still in flight, a read that failed, and three shared drafts — two named, one a thread's composer draft, which the list
 * does show — ordered most recently edited first, which is the order the screen prints.
 *
 * A moment in a capture never moves: `updatedAt` and `createdAt` are fixed instants, and the rows print neither.
 */

/** Fixed provenance, one second apart so the list's order is the screen's own sort and not an accident of the clock. */
const edited = 1_764_000_000_000

/** One shared draft's metadata as `drafts.list` sends it; the body is `drafts.get`'s answer, not a row's. */
const draft = (input: {
  readonly id: string
  readonly title: string
  readonly thread: string | null
  readonly characters: number
  readonly seq: number
  readonly updatedAt: number
}) => ({
  id: input.id,
  title: input.title,
  thread: input.thread,
  message: null,
  owner: null,
  project: null,
  createdBy: 'local',
  createdAt: edited,
  updatedAt: input.updatedAt,
  characters: input.characters,
  seq: input.seq,
  compactedThrough: 0,
})

const drafts = [
  draft({
    id: '11111111-2222-4333-8444-555555555555',
    title: 'Release notes 0.9',
    thread: null,
    characters: 1_842,
    seq: 27,
    updatedAt: edited,
  }),
  draft({
    id: '66666666-7777-4888-8999-aaaaaaaaaaaa',
    title: 'Composer',
    thread: 'thr-nightly',
    characters: 214,
    seq: 5,
    updatedAt: edited - 1_000,
  }),
  draft({
    id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
    title: 'Plan: terminal scenes',
    thread: null,
    characters: 4_096,
    seq: 61,
    updatedAt: edited - 2_000,
  }),
]

/** The terminal pairs itself on connect, so every scene answers that lease too, with a fixed id. */
const lease = {
  ok: true as const,
  output: {
    _tag: 'Opened' as const,
    pairing: '33333333-4444-5555-6666-777777777777',
    expiresAt: edited + 300_000,
    participant: 'owner',
  },
}

export default defineScenes({
  plugin: 'drafts',
  scenes: [
    {
      id: 'drafts-empty',
      label: 'No draft yet: the row names the key that creates the first one',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'drafts.list', reply: { ok: true, output: { drafts: [] } } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'drafts-loading',
      label: 'Reading the drafts',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [{ operation: 'tui.pair', reply: lease }],
    },
    {
      id: 'drafts-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'drafts.list', reply: { ok: false, error: 'DraftStorageFailure: database is locked — check the SQLite file' } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'drafts-populated',
      label: 'Three drafts, most recently edited first, one of them a thread’s composer draft',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'drafts.list', reply: { ok: true, output: { drafts } } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
  ],
})
