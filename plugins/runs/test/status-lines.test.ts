import { assert, describe, it } from '@effect/vitest'
import type { ElsewhereReport, RunSummary } from '../src/contracts.ts'
import { StatusItems } from '@notrecode/runtime-contracts/status-items'
import { StatusLineText } from '../src/status-lines.ts'
import { runsStatusItem } from '../src/ui-metadata.ts'

const now = 1_764_000_000_000

const empty: ElsewhereReport = { servers: [], machines: [], workers: [], shared: [], team: null, runs: null, unreachable: [] }

/** The rows `notre status` prints under Activity and Elsewhere, owned by the runs plugin that reads them. */
describe('runs status lines', () => {
  it('names each thread once, by the run that needs a person first, with the rest counted', () => {
    assert.deepStrictEqual(
      StatusLineText.runLines(
        [
          { runId: 'run-1', threadId: 'thread-aaaaaaaa', state: 'running', updatedAt: now },
          { runId: 'run-2', threadId: 'thread-aaaaaaaa', state: 'waitingApproval', updatedAt: now },
          { runId: 'job-bbbbbbbb', threadId: null, state: 'queued', updatedAt: now },
        ],
        now,
      ),
      ['thread thread-a waiting for you (+1 more) · just now · notre chat thread-a --follow', 'run job-bbbb in line · just now · notre runs show job-bbbb'],
    )
  })

  // Owner 2026-12-25: the count left the bar with the setting that showed it. It needs none now.
  it('the count is on the status bar without a setting', () => {
    assert.isFalse('hiddenByDefault' in runsStatusItem)
  })

  // Owner 2026-12-19: "18 at work" while nothing ran; a thread parked on an event is not at work.
  // Orchestrator 2026-12-23: once a waiting turn says its place, a count that calls it "at work" is wrong.
  it('counts as running only the threads a run works in, those in line for a slot beside them, and the parked rest as waiting', () => {
    const run = (runId: string, threadId: string, state: RunSummary['state'], place?: RunSummary['place']) => ({
      runId,
      threadId,
      state,
      updatedAt: now,
      ...(place === undefined ? {} : { place }),
    })
    const label = (runs: ReadonlyArray<ReturnType<typeof run>>) => StatusItems.text({ item: runsStatusItem, answer: StatusLineText.statusOf(runs, now) })
    assert.strictEqual(
      label([
        run('r1', 'thread-a', 'running'),
        run('r2', 'thread-a', 'waiting'),
        run('r3', 'thread-b', 'queued', { at: 1, of: 2, working: 1, limit: 1, first: false }),
        run('r4', 'thread-c', 'waiting'),
      ]),
      '1 running · 1 in line',
    )
    assert.strictEqual(
      label([run('r1', 'thread-a', 'running'), run('r2', 'thread-a', 'queued', { at: 1, of: 1, working: 1, limit: 1, first: false })]),
      '1 running',
      'a thread running is not in line too',
    )
    assert.strictEqual(label([run('r1', 'thread-a', 'queued', { at: 1, of: 1, working: 1, limit: 1, first: false })]), '1 in line')
    assert.match(
      StatusLineText.runLines([run('r1', 'thread-a', 'queued', { at: 3, of: 7, working: 1, limit: 1, first: false })], now)[0] ?? '',
      /^thread thread-a waiting to start, 2 ahead/u,
    )
    assert.strictEqual(label([run('r1', 'thread-a', 'waiting'), run('r2', 'thread-b', 'waitingApproval')]), '2 waiting')
    assert.strictEqual(label([]), null)
  })

  it('a run held back for its project is not at work, and says whether it waits for you', () => {
    const row = (threadId: string, needsYou: boolean) =>
      ({
        runId: `run-${threadId}`,
        threadId,
        state: 'running',
        updatedAt: now,
        held: { needsYou, why: 'w', command: 'c', project: null, untrusted: false },
      }) as const
    assert.deepStrictEqual(StatusLineText.runLines([row('thread-a', true), row('thread-b', false)], now), [
      'thread thread-a waiting for you to run it in its project · just now · notre chat thread-a --follow',
      "thread thread-b waiting, its project's settings are checked again by itself · just now · notre chat thread-b --follow",
    ])
    assert.strictEqual(StatusItems.text({ item: runsStatusItem, answer: StatusLineText.statusOf([row('thread-a', true)], now) }), '1 waiting')
  })

  it('ages a running run from its last new step, not from a re-drive that touched it', () => {
    assert.deepStrictEqual(
      StatusLineText.runLines([{ runId: 'run-1', threadId: 'thread-aaaaaaaa', state: 'running', updatedAt: now, lastActivityAt: now - 3 * 3_600_000 }], now),
      ['thread thread-a running · 3h ago · notre chat thread-a --follow'],
    )
  })

  it('says what nobody checked, then what a check answered for each place', () => {
    assert.deepStrictEqual(StatusLineText.elsewhereLines(empty, false), ['not checked (notre servers list, notre harness peers)'])
    const places: ElsewhereReport = {
      ...empty,
      servers: [{ name: 'linux' }],
      machines: [{ peerId: 'peer-b', kind: 'worker', machineId: 'machine-b' }],
    }
    assert.deepStrictEqual(StatusLineText.elsewhereLines(places, false), [
      'server linux · notre servers list',
      'machine peer-b (worker) · notre harness peers',
      'not probed: cached places only · notre status --probe',
    ])
    assert.deepStrictEqual(
      StatusLineText.elsewhereLines(
        { ...places, runs: [], probes: { 'server:linux': { state: 'running' }, 'machine:peer-b': { state: 'unreachable', hint: 'timed out after 2 s' } } },
        true,
      ),
      ['server linux running · notre servers list', 'machine peer-b (worker) unreachable: timed out after 2 s · notre harness peers'],
    )
    // A probe that reached everyone and found nothing says so; one that scanned nothing says that instead.
    assert.deepStrictEqual(StatusLineText.elsewhereLines({ ...empty, runs: [] }, true), ['no active runs reported elsewhere'])
    assert.deepStrictEqual(StatusLineText.elsewhereLines(empty, true), ['probe unavailable: no live scan (notre ops describe runs.elsewhere)'])
  })
})
