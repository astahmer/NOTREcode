import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { Watcher, WatchAnswer } from '../src/contracts/heartbeat.ts'

/**
 * The watching chip in the thread header (`plugins/presence/src/ui/watching.ts`): the viewer alone, the first heartbeat
 * in flight, a heartbeat the server refused, and two people and an agent waiting for approval, one person following the
 * viewer and one away, on a desktop and on a phone.
 */

const at = 1_796_490_000_000

const watcher = (over: Partial<Watcher> & Pick<Watcher, 'participant'>): Watcher => ({
  kind: 'human',
  via: 'web',
  session: `web-${over.participant}`,
  name: null,
  agent: null,
  runId: null,
  focus: null,
  source: 'lease',
  since: at - 600_000,
  seenAt: at - 2_000,
  ageMillis: 2_000,
  stale: false,
  activity: null,
  following: null,
  origin: null,
  presenting: false,
  ...over,
})

const answer = (watchers: ReadonlyArray<Watcher>): WatchAnswer => ({
  thread: 't1',
  state: 'attended',
  watching: new Set(watchers.map(each => each.participant)).size,
  watchers,
  heartbeatMillis: 15_000,
  ttlMillis: 45_000,
  joined: false,
  self: { participant: 'ada', session: 'web-ada', presenting: false },
})

const ada = watcher({ participant: 'ada', name: 'Ada Lovelace' })

const crowd = answer([
  ada,
  watcher({ participant: 'bea', name: 'Bea Rivers', following: 'ada', focus: { panel: 'thread', anchor: 'm-2' } }),
  watcher({ participant: 'cy', name: 'Cy Park', via: 'tui', stale: true, ageMillis: 40_000 }),
  watcher({
    participant: 'run:r1',
    kind: 'agent',
    via: 'agent',
    source: 'run',
    runId: 'r1',
    agent: { id: 'coder', name: 'coder', glyph: '', tone: 3 },
    activity: 'waiting-approval',
    origin: { machine: 'mac-1', owner: 'you' },
  }),
])

/** One person as `participants.resolve` answers it. */
const profile = (participant: string, name: string, initials: string, color: 'green' | 'ink') => ({
  participant,
  installation: null,
  kind: 'human',
  name,
  defaultName: participant,
  source: 'custom',
  nickname: null,
  color,
  avatar: null,
  initials,
  updatedAt: at - 600_000,
  handle: null,
})

const populated = [
  { operation: 'presence.watch', reply: { ok: true as const, output: crowd } },
  {
    operation: 'participants.resolve',
    reply: {
      ok: true as const,
      output: {
        profiles: [profile('bea', 'Bea Rivers', 'BR', 'green'), profile('cy', 'Cy Park', 'CP', 'ink')],
      },
    },
  },
  { operation: 'presence.visibility', reply: { ok: true as const, output: { where: true, agents: 'grouped', status: 'visible', showIdle: true } } },
]

export default defineScenes({
  plugin: 'presence',
  scenes: [
    {
      id: 'presence-empty',
      label: 'The viewer alone on the thread: no avatars',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'presence.watch', reply: { ok: true, output: answer([ada]) } }],
    },
    { id: 'presence-loading', label: 'The first heartbeat has not answered yet', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'presence-error',
      label: 'The server refused the heartbeat',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'presence.watch', reply: { ok: false, error: 'PresenceDenied: you cannot read this thread' } }],
    },
    {
      id: 'presence-populated',
      label: 'Two people and an agent waiting for approval; Bea follows the viewer, Cy is away',
      state: 'populated',
      viewport: 'desktop',
      fixtures: populated,
    },
    { id: 'presence-phone', label: 'The same stack on a phone, a 44 px hit area', state: 'phone', viewport: 'phone', fixtures: populated },
  ],
})
