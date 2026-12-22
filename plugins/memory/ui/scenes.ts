import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The TUI Memory screen's scenes (`plugins/memory/src/tui/memory.ts`, plans/sandbox.md chunk A): a first installation with
 * no note, the read still in flight, a read that failed, and the notes this installation keeps — one personal, two
 * project, one team, one of them with a credential pattern redacted. A scene answers `memory.list` with the output it
 * sends, so the terminal scene browser and the frame test both draw the same values through the real screen.
 *
 * A moment in a capture never moves: every note names its own fixed `createdAt`, a minute after the one below it, so the
 * newest-first order the screen draws comes from when each note was written and never from the order the fixture happens
 * to list them in. A tie on the millisecond is the screen's own rule (`plugins/memory/src/tui/memory.ts`: the text,
 * descending, as `memory.list` answers it), not something a capture should lean on.
 */

/** The newest instant this capture names: a fixed date, not today (`createdAt` is provenance the rows never print). */
const newest = 1_764_000_000_000

/** One minute, the gap between two notes of the capture: provenance a reader could rediscover, not a tie-break. */
const minute = 60_000

/** One note as `memory.list` sends it: what the screen reads to name the note, its scope and its redactions. */
const note = (input: {
  readonly id: string
  readonly scope: 'personal' | 'project' | 'team'
  readonly kind: 'user' | 'feedback' | 'project' | 'reference'
  readonly text: string
  readonly tags: ReadonlyArray<string>
  readonly project: string | null
  readonly at: number
  readonly redactions?: number
}) => ({
  id: input.id,
  scope: input.scope,
  kind: input.kind,
  text: input.text,
  tags: [...input.tags],
  project: input.project,
  thread: null,
  redactions: input.redactions ?? 0,
  createdAt: input.at,
})

/** Every scope at once: the three sections the screen's Tab walks, and a note that was redacted before storage. */
const notes = [
  note({
    id: 'note-personal',
    scope: 'personal',
    kind: 'user',
    text: 'Explain the fix before applying it, then apply it.',
    tags: ['style'],
    project: null,
    at: newest,
  }),
  note({
    id: 'note-project-antislop',
    scope: 'project',
    kind: 'project',
    text: 'Never reach for `as unknown as`.\nNarrow at the boundary and take the decoded type inside.',
    tags: ['antislop'],
    project: 'notrecode',
    at: newest - minute,
    redactions: 1,
  }),
  note({
    id: 'note-project-reference',
    scope: 'project',
    kind: 'reference',
    text: 'The Effect 4.1 reference checkout is ~/.references/effect-4.1.0.',
    tags: ['effect'],
    project: 'notrecode',
    at: newest - 2 * minute,
  }),
  note({
    id: 'note-team-review',
    scope: 'team',
    kind: 'feedback',
    text: 'A review names the file and the line, never just the file.',
    tags: ['review', 'team'],
    project: null,
    at: newest - 3 * minute,
  }),
]

/**
 * The terminal pairs itself on connect, so a scene that a pairing terminal opens answers that lease too, with a fixed id:
 * a capture that showed a random one could never be reproduced.
 */
const lease = {
  ok: true as const,
  output: {
    _tag: 'Opened' as const,
    pairing: '33333333-4444-5555-6666-777777777777',
    expiresAt: newest + 300_000,
    participant: 'owner',
  },
}

export default defineScenes({
  plugin: 'memory',
  scenes: [
    {
      id: 'memory-empty',
      label: 'No note yet: the row names the key that writes the first one',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'memory.list', reply: { ok: true, output: [] } },
        { operation: 'memory.proposals', reply: { ok: true, output: [] } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'memory-loading',
      label: 'Reading the notes',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [{ operation: 'tui.pair', reply: lease }],
    },
    {
      id: 'memory-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'memory.list', reply: { ok: false, error: 'MemoryStorageFailure: database is locked — check the SQLite file' } },
        { operation: 'memory.proposals', reply: { ok: true, output: [] } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'memory-populated',
      label: 'Four notes in three scopes, one of them redacted',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'memory.list', reply: { ok: true, output: notes } },
        { operation: 'memory.proposals', reply: { ok: true, output: [] } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
  ],
})
