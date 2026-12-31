import { assert, describe, it } from '@effect/vitest'
import { TextKit } from '@notrecode/runtime-contracts/text'
import type { Thread } from '../src/contracts.ts'
import type { HoveredRow } from '@notrecode/web-plugin/hovered-row'
import type { ThreadFacts } from '../src/facts-contracts.ts'
import { rowCardLines, type RowUsage } from '../src/ui/thread-row-card.ts'

const now = 1_000_000

const thread = (project: string | null = '/home/me/notrecode'): Thread => ({
  id: 'a',
  title: 'Alpha',
  project,
  createdBy: { id: 'web-dev', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const fact = (overrides: Partial<ThreadFacts> = {}): ThreadFacts => ({
  thread: 'a',
  unread: false,
  state: 'idle',
  activity: '',
  notified: 0,
  jobs: 0,
  backgroundJobs: 0,
  waitReason: '',
  subagents: 0,
  pinned: false,
  done: false,
  snoozedUntil: null,
  settled: false,
  parent: null,
  empty: false,
  host: '',
  waitingOn: '',
  inLine: false,
  wake: null,
  resumesAt: null,
  startedAt: null,
  endedAt: null,
  model: '',
  account: '',
  ...overrides,
})

const usage = (overrides: Partial<RowUsage> = {}): RowUsage => ({
  turns: 2,
  steps: 5,
  tokens: 12_345,
  cacheHit: 81.4,
  costMicros: 420_000,
  ...overrides,
})

const parts = (lines: ReadonlyArray<{ readonly part: string; readonly value: string }>) => Object.fromEntries(lines.map(line => [line.part, line.value]))

describe('the thread row hover card lines', () => {
  it('says a thread is not checked yet while its facts are not read, never that it is idle', () => {
    const lines = rowCardLines({ thread: thread(), facts: undefined, machine: '', offline: false, usage: undefined, workingBelow: 0, remote: false, now })
    assert.strictEqual(parts(lines)['state'], 'Not checked yet')
  })

  it('names whom a subagent drawn away from its parent works for', () => {
    const lines = rowCardLines({
      thread: thread(),
      facts: fact({ parent: 'lead' }),
      machine: '',
      offline: false,
      usage: undefined,
      workingBelow: 0,
      parents: 'Lead plan › Mid step',
      remote: false,
      now,
    })
    assert.strictEqual(parts(lines)['parents'], 'Under Lead plan › Mid step')
  })

  it('keeps the command a wait watches out of the line and gives it on hover', () => {
    const wake = { on: '“The dialog is on main”', at: null, detail: 'poll landq.sh status every 60s' }
    const [state] = rowCardLines({
      thread: thread(),
      facts: fact({ state: 'waiting', wake }),
      machine: '',
      offline: false,
      usage: undefined,
      workingBelow: 0,
      remote: false,
      now,
    })
    assert.isTrue(state?.value.startsWith('Waiting for: “The dialog is on main”'), state?.value)
    assert.notInclude(state?.value, 'landq.sh')
    assert.isTrue(state?.tip?.endsWith('\npoll landq.sh status every 60s'), 'under the time its turn ended')
  })

  it('leads with the running turn in its tone, then what runs under it, the model and account, where, and one usage footer', () => {
    const lines = rowCardLines({
      thread: thread(),
      facts: fact({
        state: 'working',
        activity: 'Using fs.read',
        startedAt: now - 5_000,
        subagents: 2,
        jobs: 1,
        model: 'opencode-go/deepseek-v4.1-flash',
        account: 'opencode-go-maxwell',
      }),
      machine: '',
      offline: false,
      usage: usage(),
      workingBelow: 0,
      remote: false,
      now,
    })
    assert.deepStrictEqual(parts(lines), {
      state: 'Running · Using fs.read · 5s',
      children: '2 subagents · 1 job running',
      model: 'deepseek-v4.1-flash · opencode-go-maxwell',
      where: 'notrecode',
      usage: '2 turns · 5 steps · ≈$0.42 · 12K tok · 81% cached',
    })
    assert.deepStrictEqual(
      lines.map(line => line.glyph),
      ['activity', 'bot', 'maker', 'folder', 'chart'],
    )
    assert.strictEqual(lines[0]?.tone, 'running')
    assert.strictEqual(lines.find(line => line.part === 'model')?.tip, 'opencode-go/deepseek-v4.1-flash')
    assert.strictEqual(lines.find(line => line.part === 'where')?.tip, '/home/me/notrecode')
  })

  it('reads a thread whose latest run waits on its background jobs as Waiting, with the jobs and the time since its turn ended', () => {
    const read = (facts: Partial<ThreadFacts>) =>
      rowCardLines({
        thread: thread(),
        facts: fact({ state: 'waiting', backgroundJobs: 2, startedAt: now - 3_600_000, endedAt: now - 4_000, ...facts }),
        machine: '',
        offline: false,
        usage: undefined,
        workingBelow: 0,
        remote: false,
        now,
      })
    assert.strictEqual(parts(read({})).state, 'Waiting · 2 background commands · 4s')
    assert.strictEqual(read({})[0]?.tone, 'waiting')
    const waitReason = 'Run the unit tests and 1 more background job'
    assert.strictEqual(parts(read({ waitReason })).state, `Waiting · ${waitReason} · 4s`)
  })

  it('puts a paired row’s machine beside its project and says its usage is read on that machine', () => {
    const lines = rowCardLines({
      thread: thread('/srv/app'),
      facts: fact({ host: 'mini' }),
      machine: 'mini',
      offline: true,
      usage: undefined,
      workingBelow: 0,
      remote: true,
      now,
    })
    assert.deepStrictEqual(parts(lines), {
      state: 'Idle · 16m ago',
      where: 'app · mini (offline)',
      usage: 'Usage on mini',
    })
  })

  it('says reading while the usage read is out, unknown when it failed, and leaves out a zero cost and an unused thread’s usage', () => {
    const base = { thread: thread(), facts: fact(), machine: '', offline: false, workingBelow: 0, remote: false, now }
    assert.strictEqual(parts(rowCardLines({ ...base, usage: undefined })).usage, 'Reading usage…')
    assert.strictEqual(parts(rowCardLines({ ...base, usage: null })).usage, 'Usage unknown')
    const free = parts(rowCardLines({ ...base, usage: usage({ costMicros: 0 }) }))
    assert.strictEqual(free.usage, '2 turns · 5 steps · 12K tok · 81% cached')
    assert.deepStrictEqual(Object.keys(parts(rowCardLines({ ...base, usage: usage({ turns: 0, steps: 0, tokens: 0, cacheHit: null, costMicros: 0 }) }))), [
      'state',
      'where',
    ])
  })

  it('leaves out a missing model and account, and children when nothing runs under it', () => {
    const lines = rowCardLines({
      thread: thread(),
      facts: fact({ model: '', account: '' }),
      machine: '',
      offline: false,
      usage: usage(),
      workingBelow: 0,
      remote: false,
      now,
    })
    assert.deepStrictEqual(
      lines.map(line => line.part),
      ['state', 'where', 'usage'],
    )
  })

  it('writes a finished turn with its duration and age, and a waiting one with what it waits on, each in its tone', () => {
    const base = { thread: thread(), machine: '', offline: false, usage: usage(), workingBelow: 0, remote: false, now }
    const state = (facts: ThreadFacts) => rowCardLines({ ...base, facts })[0]
    const done = state(fact({ startedAt: now - 6 * 60_000, endedAt: now - 5 * 60_000 }))
    assert.deepStrictEqual([done?.value, done?.tone], ['Done · 1m 00s · 5m ago', 'done'])
    const failed = state(fact({ state: 'failed', startedAt: now - 3_000, endedAt: now - 1_000 }))
    assert.deepStrictEqual([failed?.value, failed?.tone], ['Failed · 2s · just now', 'failed'])
    const waiting = state(fact({ state: 'waiting', waitingOn: 'question', startedAt: now - 2_000 }))
    assert.deepStrictEqual([waiting?.value, waiting?.tone], ['Waiting for you · question · 2s', 'waiting'])
    const review = state(fact({ state: 'waiting', waitingOn: 'review', startedAt: now - 2_000 }))
    assert.deepStrictEqual([review?.value, review?.tone], ['Ready for your review · 2s', 'waiting'])
    // A turn every account refused for quota names the block and when it runs again (#41), never a tool it waits on.
    const resumesAt = now + 3_600_000
    const inLine = state(fact({ state: 'waiting', inLine: true, activity: 'Waiting to start, 5 ahead', startedAt: now - 2_000 }))
    assert.deepStrictEqual([inLine?.value, inLine?.tone], ['Waiting to start, 5 ahead · 2s', 'waiting'])
    const quota = state(fact({ state: 'waiting', waitingOn: 'quota', resumesAt, startedAt: now - 2_000 }))
    assert.deepStrictEqual([quota?.value, quota?.tone], [`Quota spent · resumes ${TextKit.clock({ at: resumesAt, now })} · 2s`, 'waiting'])
    // One nothing will wake is no error: a message starts it, and the card says which wait came to nothing.
    const lost = { on: 'a message', at: null, dead: 'its timer was due and did not wake it' }
    assert.strictEqual(
      state(fact({ state: 'waiting', wake: lost, startedAt: now - 2_000, endedAt: now - 1_000 }))?.value,
      'Waiting · a message · its timer was due and did not wake it',
    )
    // A subagent parked on its wake says what starts it again, never that it is done.
    const parked = state(fact({ state: 'waiting', wake: { on: '2 runs to finish', at: null }, startedAt: now - 2_000, endedAt: now - 1_000 }))
    assert.deepStrictEqual([parked?.value.startsWith('Waiting · 2 runs to finish'), parked?.tone], [true, 'waiting'])
    assert.strictEqual(state(fact())?.tone, 'idle')
  })

  it('says a thread whose own turn ended is at work through its subagents, never Done nor Running', () => {
    const base = { thread: thread(), machine: '', offline: false, usage: usage(), workingBelow: 2, remote: false, now }
    const state = (facts: ThreadFacts) => rowCardLines({ ...base, facts })[0]
    const resting = state(fact({ subagents: 9, startedAt: now - 6 * 60_000, endedAt: now - 5 * 60_000 }))
    assert.deepStrictEqual([resting?.value, resting?.tone], ['2 subagents running · turn ended 5m ago', 'running'])
    // Its own turn runs, or its failure is not put away yet: that comes first.
    assert.strictEqual(state(fact({ state: 'working', startedAt: now - 2_000 }))?.value, 'Running · 2s')
    assert.strictEqual(state(fact({ state: 'failed', endedAt: now - 1_000 }))?.tone, 'failed')
  })

  it("writes what another plugin's line said of itself: its task, its step now, and nothing it cannot know", () => {
    const live: HoveredRow = {
      id: 'call-1',
      thread: null,
      title: 'Map the routes',
      task: 'List every route and its owner',
      doing: 'Read routes.ts',
      waitsFor: '',
      model: 'anthropic/haiku',
      account: 'claude-a',
      startedAt: now - 5_000,
      since: now - 5_000,
    }
    const base = { thread: undefined, facts: undefined, machine: '', offline: false, usage: undefined, workingBelow: 0, remote: false, now }
    // Work with no thread of its own has no project and no usage: neither line is drawn, not even as a read under way.
    const lines = rowCardLines({ ...base, live })
    assert.deepStrictEqual(parts(lines), {
      task: 'List every route and its owner',
      state: 'Running · Read routes.ts · 5s',
      model: 'haiku · claude-a',
    })
    // One that waits says so once, in its tone, never "Running · Waiting".
    const waiting = rowCardLines({ ...base, live: { ...live, task: '', waitsFor: '2 runs to finish' } })[0]
    assert.deepStrictEqual([waiting?.value, waiting?.tone], ['Waiting · 2 runs to finish · 5s', 'waiting'])
    // One on a later turn: the time in its present state, then how long ago it was first started.
    const later = rowCardLines({ ...base, live: { ...live, task: '', startedAt: now - 7_200_000 } })[0]
    assert.strictEqual(later?.value, 'Running · Read routes.ts · 5s · started 2h ago')
    // One whose present state has no known start: no time for it, only when it was first started.
    const unknown = rowCardLines({ ...base, live: { ...live, task: '', startedAt: now - 7_200_000, since: null } })[0]
    assert.strictEqual(unknown?.value, 'Running · Read routes.ts · started 2h ago')
    // With a thread, the line's newer step wins over the facts, and the thread still says where it lives.
    const own = parts(rowCardLines({ ...base, thread: thread(), facts: fact({ state: 'working', activity: 'Older step' }), usage: usage(), live }))
    assert.strictEqual(own['state'], 'Running · Read routes.ts · 5s')
    assert.strictEqual(own['where'], 'notrecode')
  })

  it('writes a turn that stopped moving as stalled, in the failed tone', () => {
    const base = { thread: thread(), machine: '', offline: false, usage: usage(), workingBelow: 0, remote: false, now }
    const stalled = rowCardLines({ ...base, facts: fact({ state: 'working', activity: 'Using Bash', settled: true, startedAt: now - 2_000 }) })[0]
    assert.deepStrictEqual([stalled?.value, stalled?.tone], ['Stalled · Using Bash · 2s', 'failed'])
  })
})
