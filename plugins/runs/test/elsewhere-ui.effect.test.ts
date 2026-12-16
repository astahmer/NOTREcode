import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Scene } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Config, Effect, FileSystem, Option, Path } from 'effect'
import { elsewherePanel } from '../src/ui-metadata.ts'
import elsewhereIsland, {
  Elsewhere,
  type ElsewhereAnswer,
  ElsewhereEvents,
  ElsewhereMessage,
  ElsewhereNoDeps,
  type ElsewhereRow,
  elsewhereUrl,
  LoadElsewhere,
  answerOf,
  unmet,
} from '../src/ui/elsewhere.ts'

/**
 * The "Running elsewhere" panel (batch T): what runs on the servers, peers, workers and threads this installation
 * holds an answer for, with `runs.elsewhere`'s own probe behind one button — never a timer, because asking costs a
 * round trip per peer. A row that names a thread opens it in the thread panel.
 */

/** One row as `runs.elsewhere` answers it: the fixtures only vary what the panel draws. */
const row = (id: string, over: Partial<ElsewhereRow> = {}): ElsewhereRow => ({
  id,
  title: id,
  kind: 'server',
  state: 'idle',
  thread: null,
  runs: 0,
  hint: null,
  cached: false,
  ...over,
})

const loaded = (rows: ReadonlyArray<ElsewhereRow>, probed = false) => ElsewhereMessage.Loaded({ answer: { rows: [...rows], probed } satisfies ElsewhereAnswer })

/** The panel as it draws once its read came back: what a person sees for that answer. */
const scene = (rows: ReadonlyArray<ElsewhereRow>, probed = false) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ElsewhereNoDeps, {})

    s.resolve(elsewhereUrl.reading, elsewhereUrl.defaults).resolve(LoadElsewhere, loaded(rows, probed))
    return s
  })

/** Recorded output (golden rule 9): the panel's rendered text per answer, only with `NOTRECODE_SCREENSHOTS=1`. */
const record = (text: string) =>
  Effect.gen(function* () {
    const enabled = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')).pipe(Effect.orElseSucceed(() => Option.none())))
    if (enabled !== '1') return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.resolve(import.meta.dirname, '..', 'artifacts', 'elsewhere-ui-scenes.txt'), text)
  })

/**
 * What a scene draws, as an outline: each element with the `data-elsewhere*` marks that identify it, then its text, so
 * the recording reads as the panel does rather than as one run-together line.
 */
const drawn = (s: { get: (locator: Locator.Locator) => Locator.Node }): string => {
  const outline = (node: Locator.Node, depth: number): string => {
    const pad = '  '.repeat(depth)
    if (node.tag === undefined) return node.text === undefined ? '' : `${pad}${node.text.trim()}`
    const marks = Object.entries(node.attrs ?? {})
      .filter(([name]) => name.startsWith('data-elsewhere'))
      .map(([name, value]) => (value === undefined || value === '' ? name : `${name}=${value}`))
    const own = node.text === undefined ? '' : `${'  '.repeat(depth + 1)}${node.text.trim()}`
    const lines = [
      `${pad}<${node.tag}${marks.length === 0 ? '' : ` ${marks.join(' ')}`}>`,
      own,
      ...(node.children ?? []).map(child => outline(child, depth + 1)),
    ]
    return lines.filter(line => line !== '').join('\n')
  }
  return outline(s.get(Locator.attr('data-elsewhere-panel')), 0)
}

describe('Running elsewhere on Effect UI', () => {
  it.effect('the module the page imports for that entry is this package’s own export, and is this island', () =>
    Effect.promise(() => import('@notrecode/runs/ui/elsewhere')).pipe(
      Effect.map(module => {
        // The generated import table names `elsewherePanel.source.module` by hand, so the export and the entry must agree.
        assert.strictEqual(module.default.events, IslandEvents)
        assert.strictEqual(module.default.component !== undefined, true)
        assert.strictEqual(module.default.component, elsewhereIsland.component)
      }),
    ),
  )

  it.effect('the entry it contributes is a PanelKind whose code is its own island module', () =>
    Effect.sync(() =>
      assert.deepStrictEqual(elsewherePanel, {
        _tag: 'PanelKind',
        plugin: 'runs',
        id: 'elsewhere',
        title: 'Running elsewhere',
        category: 'work',
        description: 'Work this installation runs on other machines.',
        icon: 'monitor',
        multiple: true,
        source: { _tag: 'Island', module: '@notrecode/runs/ui/elsewhere' },
      }),
    ),
  )

  it.effect('the module the layout loads is the component with its one read provided, and its events schema', () =>
    Effect.sync(() => {
      assert.strictEqual(elsewhereIsland.component, Elsewhere)
      assert.strictEqual(elsewhereIsland.events, ElsewhereEvents)
    }),
  )

  it.effect('scene: a probed answer draws the server and the peer that did not answer, with its hint', () =>
    Effect.gen(function* () {
      const s = yield* scene(
        [
          row('server:linux', { title: 'linux' }),
          row('peer:mac-mini', {
            title: 'mac-mini',
            kind: 'peer',
            state: 'unreachable',
            hint: 'mac-mini did not answer in 2 s: check that its server is running.',
          }),
        ],
        true,
      )
      s.expect(Locator.attr('data-elsewhere'))
        .toHaveCount(2)
        .expect(Locator.attr('data-elsewhere-list'))
        .toHaveText(/Servers[\s\S]*linux[\s\S]*Peers[\s\S]*mac-mini[\s\S]*did not answer in 2 s/)
        .expect(Locator.attr('data-elsewhere-hint'))
        .toHaveText(/check that its server is running/)
        .expect(Locator.attr('data-elsewhere-empty'))
        .toBeAbsent()
        .expect(Locator.attr('data-elsewhere-notice'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a local-only answer says so, so a person knows the peers were never asked', () =>
    Effect.gen(function* () {
      const s = yield* scene([row('server:linux', { title: 'linux', state: 'running', runs: 2 })])
      s.expect(Locator.attr('data-elsewhere'))
        .toHaveText(/linux[\s\S]*running · 2 runs/)
        .expect(Locator.attr('data-elsewhere-notice'))
        .toHaveText(/From this installation’s cache: Check now asks each server and peer/)
    }),
  )

  it.effect('scene: “Check now” is the one probe, and it asks for it explicitly', () =>
    Effect.gen(function* () {
      const s = yield* scene([row('server:linux', { title: 'linux' })])
      s.click(Locator.attr('data-elsewhere-probe'))
        .expectExact(LoadElsewhere.make({ probe: true }))
        .resolve(LoadElsewhere, loaded([row('server:linux', { title: 'linux', state: 'running', runs: 1 })], true))
        .expect(Locator.attr('data-elsewhere'))
        .toHaveText(/linux[\s\S]*running · 1 run/)
        .expect(Locator.attr('data-elsewhere-notice'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a row that names a thread opens that thread, and one that names none opens nothing', () =>
    Effect.gen(function* () {
      const s = yield* scene(
        [row('thread:abc', { title: 'fix the flaky test', kind: 'thread', thread: 'thread-abc', state: 'running' }), row('server:linux', { title: 'linux' })],
        true,
      )
      s.expect(Locator.attr('data-elsewhere-open', 'server:linux'))
        .toBeAbsent()
        .click(Locator.attr('data-elsewhere-open', 'thread:abc'))
        .emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'thread-abc' } }))
    }),
  )

  it.effect('scene: places group by kind with counts, and the state segment narrows to the ones that need a look', () =>
    Effect.gen(function* () {
      const s = yield* scene(
        [
          row('server:linux', { title: 'linux', state: 'running', runs: 1 }),
          row('server:build-box', { title: 'build-box', state: 'unreachable', hint: 'build-box did not answer in 2 s.' }),
          row('peer:mac-mini', { title: 'mac-mini', kind: 'peer' }),
        ],
        true,
      )
      s.expect(Locator.attr('data-elsewhere-group', 'Servers'))
        .toHaveText(/Servers2[\s\S]*linux[\s\S]*build-box/u)
        .expect(Locator.attr('data-elsewhere-group', 'Peers'))
        .toHaveText(/Peers1[\s\S]*mac-mini/u)
        .expect(Locator.attr('data-elsewhere-state-filter', 'unreachable'))
        .toHaveText('Unreachable 1')
        .click(Locator.attr('data-elsewhere-state-filter', 'unreachable'))
        .expectExact(elsewhereUrl.save({ state: 'unreachable' }))
        .resolve(elsewhereUrl.writing, undefined)
        .expect(Locator.attr('data-elsewhere'))
        .toHaveCount(1)
        .expect(Locator.attr('data-elsewhere', 'server:build-box'))
        .toExist()
        .expect(Locator.attr('data-elsewhere-group', 'Peers'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: an empty cached answer offers the check itself, not just a sentence about it', () =>
    Effect.gen(function* () {
      const s = yield* scene([], false)
      s.click(Locator.inside(Locator.attr('data-elsewhere-empty'), Locator.tag('button'))).expectExact(LoadElsewhere.make({ probe: true }))
      s.resolve(LoadElsewhere, loaded([], true))
    }),
  )

  it.effect('scene: while the first read is out, the panel claims neither a place nor an idle', () =>
    Effect.sync(() => {
      // `Scene.start` is the panel after `init`, before its one read comes back: no end check, so the pending read stays
      // pending as it does on a slow connection.
      const s = Scene.start(ElsewhereNoDeps, {})
      assert.isUndefined(s.query(Locator.attr('data-elsewhere-empty')), 'a read in flight is not an empty answer')
      assert.isUndefined(s.query(Locator.attr('data-elsewhere-notice')), 'nothing was checked yet, so nothing is claimed')
      assert.strictEqual(s.get(Locator.attr('data-elsewhere-panel')).attrs?.['aria-busy'], 'true', 'the panel says it is loading')
      assert.isFalse(/idle|Nothing runs elsewhere/iu.test(s.get(Locator.attr('data-elsewhere-panel')).text ?? ''), 'a read in flight is not an idle answer')
    }),
  )

  it.effect('scene: a cached answer with no rows asks for the check, and a probed one reports what it found', () =>
    Effect.gen(function* () {
      // This installation knows no place yet: the answer is local, so the recovery is the one check that asks the peers.
      const cached = yield* scene([], false)
      cached
        .expect(Locator.attr('data-elsewhere-empty'))
        .toHaveText(/Nothing known here yet/u)
        .expect(Locator.attr('data-elsewhere-list'))
        .toBeAbsent()
      // A probed answer found nothing running: that is what the places checked reported, never that everywhere is idle.
      const probed = yield* scene([], true)
      probed
        .expect(Locator.attr('data-elsewhere-empty'))
        .toHaveText(/No active work reported by the places checked/u)
        .expect(Locator.attr('data-elsewhere-list'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a check that answers with no live runs says the check was unavailable, not that it was not asked', () =>
    Effect.gen(function* () {
      // The wire says `runs: null` after an explicit `{ probe: true }`: this server asks no peer yet, and the panel must
      // not read that silence as either an idle fleet or a check nobody asked for.
      const s = yield* scene([row('server:linux', { title: 'linux', state: 'running', runs: 2 })])
      s.click(Locator.attr('data-elsewhere-probe'))
        .expectExact(LoadElsewhere.make({ probe: true }))
        .resolve(LoadElsewhere, loaded([row('server:linux', { title: 'linux', state: 'running', runs: 2 })], false))
        .expect(Locator.attr('data-elsewhere-notice'))
        .toHaveText(/Live check unavailable on this connection/u)
        .expect(Locator.attr('data-elsewhere'))
        .toHaveText(/linux[\s\S]*running · 2 runs/u)
    }),
  )

  it.effect('scene: a check that fails keeps the last good read and names the failure', () =>
    Effect.gen(function* () {
      const s = yield* scene([row('worker:w1', { title: 'w1', kind: 'worker', state: 'running', runs: 2 })], true)
      s.click(Locator.attr('data-elsewhere-probe'))
        .resolve(LoadElsewhere, ElsewhereMessage.Failed({ message: 'the connection dropped; retry when the dot turns green' }))
        .expect(Locator.attr('data-elsewhere-error'))
        .toHaveText(/the connection dropped/u)
        .expect(Locator.attr('data-elsewhere', 'worker:w1'))
        .toHaveText(/w1[\s\S]*running · 2 runs/u)
        .expect(Locator.attr('data-elsewhere-empty'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: one running worker, a shared thread and one timeout, without claiming a universal idle', () =>
    Effect.gen(function* () {
      const s = yield* scene(
        [
          row('worker:w1', { title: 'w1', kind: 'worker', state: 'running', runs: 2 }),
          row('thread:shared:peer-a:t1', { title: 'ship the release', kind: 'thread', thread: 't1', state: 'running', runs: 1 }),
          row('unreachable:mac-mini', {
            title: 'mac-mini',
            kind: 'machine',
            state: 'unreachable',
            hint: 'mac-mini did not answer in 2 s: check that its server is running.',
          }),
        ],
        true,
      )
      s.expect(Locator.attr('data-elsewhere'))
        .toHaveCount(3)
        .expect(Locator.attr('data-elsewhere-list'))
        .toHaveText(
          /Threads[\s\S]*ship the release[\s\S]*running · 1 run[\s\S]*Machines[\s\S]*mac-mini[\s\S]*unreachable[\s\S]*Workers[\s\S]*w1[\s\S]*running · 2 runs/u,
        )
        .expect(Locator.attr('data-elsewhere-hint', 'unreachable:mac-mini'))
        .toHaveText(/did not answer in 2 s/u)
        .expect(Locator.attr('data-elsewhere-empty'))
        .toBeAbsent()
      assert.isFalse(/Nothing runs elsewhere|idle/u.test(s.get(Locator.attr('data-elsewhere-panel')).text ?? ''), 'a busy list is not summed up as idle')
    }),
  )

  it.effect('unmet: a refused read names access and a missing operation names the update', () =>
    Effect.sync(() => {
      // The two failures have different fixes, so they cannot share a sentence: one is a grant, the other a version.
      assert.match(unmet({ text: 'this install does not allow it — ask the owner to expose it', tag: 'OperationDenied' }), /access|grant/iu)
      assert.match(unmet({ text: 'no such operation — runs.elsewhere', tag: 'ResolutionError' }), /update/iu)
      // Anything else keeps the page's own words.
      assert.strictEqual(
        unmet({ text: 'the connection dropped; retry when the dot turns green', tag: 'Disconnected' }),
        'the connection dropped; retry when the dot turns green',
      )
    }),
  )

  it.effect('answerOf: a worker, a shared thread and one timeout keep their ids, states and hints', () =>
    Effect.sync(() => {
      const answer = answerOf({
        servers: [{ name: 'linux' }],
        machines: null,
        workers: [{ id: 'w1', slots: 2, outstanding: 1, draining: false }],
        shared: [{ owner: 'peer-a', threadId: 't1', title: 'ship the release', state: 'running', updatedAt: 1 }],
        team: null,
        runs: null,
        unreachable: [{ name: 'mac-mini', reason: 'did not answer in 2 s' }],
      })
      assert.deepStrictEqual(
        answer.rows.map(row => [row.id, row.state, row.runs, row.hint]),
        [
          ['server:linux', 'unknown', 0, null],
          ['unreachable:mac-mini', 'unreachable', 0, 'did not answer in 2 s'],
          ['worker:w1', 'running', 1, null],
          ['shared:peer-a:t1', 'running', 1, null],
        ],
      )
      assert.strictEqual(answer.probed, false, 'a report with no runs never says a peer was asked')
    }),
  )

  it.effect('a cached row stays cached after a live check', () =>
    Effect.gen(function* () {
      // What one Check now answers: a share the check asked and found idle, a team row no check ever asks (only the team
      // feed lists it), and a peer that did not answer. The share is the check's own word; the team row is still the
      // cache's, so the panel must not draw its `running` as if a check had reported it. The peer's hint stays its own.
      const answer = answerOf({
        servers: null,
        machines: null,
        workers: null,
        shared: [{ owner: 'peer-a', threadId: 't1', title: 'ship the release', state: 'running', updatedAt: 1 }],
        team: [{ owner: 'peer-b', threadId: 't2', title: 'triage the inbox', state: 'running', updatedAt: 2 }],
        runs: [],
        probes: { 'shared:peer-a:t1': { state: 'idle' } },
        unreachable: [{ name: 'mac-mini', reason: 'did not answer in 2 s' }],
      })
      assert.deepStrictEqual(
        answer.rows.map(row => [row.id, row.cached]),
        [
          ['unreachable:mac-mini', false],
          ['shared:peer-a:t1', false],
          ['team:peer-b:t2', true],
        ],
        'only the row the check never answered stays cached',
      )
      const s = yield* scene(answer.rows, answer.probed)
      s.expect(Locator.attr('data-elsewhere', 'team:peer-b:t2'))
        .toHaveText(/running[^]*cached/u)
        .expect(Locator.attr('data-elsewhere', 'shared:peer-a:t1'))
        .toHaveText(/idle/u)
        .expect(Locator.attr('data-elsewhere-hint', 'shared:peer-a:t1'))
        .toBeAbsent()
        .expect(Locator.attr('data-elsewhere-hint', 'unreachable:mac-mini'))
        .toHaveText(/did not answer in 2 s/u)
      assert.isFalse(/cached/u.test(s.get(Locator.attr('data-elsewhere', 'shared:peer-a:t1')).text ?? ''), 'a row the check answered claims no cache')
    }),
  )

  it.effect('a live row for the exact resource, and a cached read, are told apart', () =>
    Effect.sync(() => {
      const team = { owner: 'peer-b', threadId: 't2', title: 'triage the inbox', state: 'running' as const, updatedAt: 2 }
      // A live row naming the exact thread the team feed cached: the panel folds it into that row, so it is an answer.
      const answered = answerOf({ servers: null, machines: null, workers: null, shared: null, team: [team], runs: [team], unreachable: [] })
      assert.strictEqual(answered.rows.find(row => row.id === 'team:peer-b:t2')?.cached, false)
      // No check at all: `runs` is null, so both cached sources are the cache this installation keeps.
      const local = answerOf({ servers: null, machines: null, workers: null, shared: [team], team: [team], runs: null, unreachable: [] })
      assert.deepStrictEqual(
        local.rows.map(row => [row.id, row.cached]),
        [
          ['shared:peer-b:t2', true],
          ['team:peer-b:t2', true],
        ],
      )
    }),
  )

  it.effect('scene: two panels keep their own filter, so one narrows without the other moving', () =>
    Effect.gen(function* () {
      const rows = [row('server:linux', { title: 'linux' }), row('peer:mac-mini', { title: 'mac-mini', kind: 'peer' })]
      const first = yield* scene(rows, true)
      const second = yield* scene(rows, true)
      first
        .expect(Locator.attr('data-elsewhere'))
        .toHaveCount(2)
        .type(Locator.attr('data-elsewhere-filter'), 'peer')
        .expectExact(elsewhereUrl.save({ q: 'peer' }))
        .resolve(elsewhereUrl.writing, undefined)
        .expect(Locator.attr('data-elsewhere'))
        .toHaveCount(1)
        .expect(Locator.attr('data-elsewhere', 'server:linux'))
        .toBeAbsent()
      second
        .type(Locator.attr('data-elsewhere-filter'), 'linux')
        .resolve(elsewhereUrl.writing, undefined)
        .expect(Locator.attr('data-elsewhere'))
        .toHaveCount(1)
        .expect(Locator.attr('data-elsewhere', 'peer:mac-mini'))
        .toBeAbsent()
      // The first panel still holds its own filter: a second instance changes nothing of it.
      first.expect(Locator.attr('data-elsewhere')).toHaveCount(1).expect(Locator.attr('data-elsewhere', 'peer:mac-mini')).toExist()
    }),
  )

  it.effect('scene: a link opens the panel on its filter', () =>
    Effect.gen(function* () {
      const rows = [row('server:linux', { title: 'linux' }), row('peer:mac-mini', { title: 'mac-mini', kind: 'peer' })]
      const s = yield* HtmlScene.make(ElsewhereNoDeps, {})
      s.resolve(elsewhereUrl.reading, { q: 'mac', state: '' })
        .resolve(LoadElsewhere, loaded(rows, true))
        .expect(Locator.attr('data-elsewhere-filter'))
        .toHaveValue('mac')
        .expect(Locator.attr('data-elsewhere'))
        .toHaveCount(1)
    }),
  )

  it.effect('scene: the answers this panel separates, rendered', () =>
    Effect.gen(function* () {
      const probed = yield* scene(
        [
          row('worker:w1', { title: 'w1', kind: 'worker', state: 'running', runs: 2 }),
          row('thread:abc', { title: 'fix the flaky test', kind: 'thread', thread: 'thread-abc', state: 'running', runs: 1 }),
          row('unreachable:mac-mini', {
            title: 'mac-mini',
            kind: 'machine',
            state: 'unreachable',
            hint: 'mac-mini did not answer in 2 s: check that its server is running.',
          }),
        ],
        true,
      )
      const local = yield* scene([row('server:linux', { title: 'linux', state: 'unknown' })])
      const cachedEmpty = yield* scene([], false)
      const probedEmpty = yield* scene([], true)
      const unavailable = yield* scene([row('server:linux', { title: 'linux', state: 'unknown' })])
      unavailable.click(Locator.attr('data-elsewhere-probe')).resolve(LoadElsewhere, loaded([row('server:linux', { title: 'linux', state: 'unknown' })], false))
      const kept = yield* scene([row('worker:w1', { title: 'w1', kind: 'worker', state: 'running', runs: 2 })], true)
      kept
        .click(Locator.attr('data-elsewhere-probe'))
        .resolve(LoadElsewhere, ElsewhereMessage.Failed({ message: 'the connection dropped; retry when the dot turns green' }))
      // The provenance this panel keeps: a share the check answered is live, a team row no check asks stays cached, and
      // the peer that failed keeps its hint on its own row.
      const provenance = yield* scene(
        answerOf({
          servers: null,
          machines: null,
          workers: null,
          shared: [{ owner: 'peer-a', threadId: 't1', title: 'ship the release', state: 'running', updatedAt: 1 }],
          team: [{ owner: 'peer-b', threadId: 't2', title: 'triage the inbox', state: 'running', updatedAt: 2 }],
          runs: [],
          probes: { 'shared:peer-a:t1': { state: 'idle' } },
          unreachable: [{ name: 'mac-mini', reason: 'did not answer in 2 s' }],
        }).rows,
        true,
      )
      yield* record(
        [
          'loading (the mount read is out: no claim at all)',
          drawn(Scene.start(ElsewhereNoDeps, {})),
          '',
          'probed answer (Check now): a running worker, a shared thread, one timeout',
          drawn(probed),
          '',
          'local-only answer (the default read, no network)',
          drawn(local),
          '',
          'a live check: the share answered, the team row still cached, one timeout',
          drawn(provenance),
          '',
          'cached answer with no rows',
          drawn(cachedEmpty),
          '',
          'probed answer with no active work',
          drawn(probedEmpty),
          '',
          'a check that answered no live runs',
          drawn(unavailable),
          '',
          'a refresh that failed, last good read kept',
          drawn(kept),
        ].join('\n'),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
