// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, beforeEach, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { IslandEvents } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { pageRegistry } from '@notrecode/web-plugin/page-registry'
import { stackBanner } from '@notrecode/web-plugin/stack-card'
import { StripFold } from '@notrecode/web-plugin/strip-fold'
import { mountIsland, SceneKernel } from '@notrecode/web-testing/scene'
import { Effect, Fiber, type Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { compactToolView, liveWorkItem, turnWorkItem } from '../src/ui-metadata.ts'
import liveWorkIsland, { LiveWork, LiveWorkMessage, LiveWorkNoDeps, readNamed, ReadPlace, StopTurn, workWatch } from '../src/ui/live-work.ts'

/** Resolves once `element` holds a node matching `selector` showing `text`: the island's reads answer on their own fiber. */
const appeared = (element: Element, selector: string, text: string) =>
  Effect.callback<Element>(resume => {
    const find = () => [...element.querySelectorAll(selector)].find(node => node.textContent === text) ?? null
    const found = find()
    if (found !== null) return resume(Effect.succeed(found))
    const observer = new MutationObserver(() => {
      const match = find()
      if (match === null) return
      observer.disconnect()
      resume(Effect.succeed(match))
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

/** One message of a turn as its thread stores it. */
const storedMessage = (seq: number, runId: string, parts: ReadonlyArray<Schema.Json>) => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  parts: [{ _tag: 'Extension', kind: 'agent.step', data: { runId, step: seq, promptThrough: 0 } }, ...parts],
  author: { id: 'agent:default', kind: 'agent', installation: null },
  onBehalfOf: null,
  correlationId: `c${seq}`,
  at: seq * 1_000,
})
const storedCall = (callId: string, input: Schema.Json) => ({ _tag: 'ToolCall', callId, tool: 'shell.run', input })

const placed = (runId: string, panel = 'p1') =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(LiveWorkNoDeps, {})
    s.resolve(ReadPlace, LiveWorkMessage.Placed({ threadId: 't1', runId, panel }))

    return s
  })

// The page and this browser keep a strip's fold: each test starts with neither.
beforeEach(() => {
  StripFold.forgetPage()
  globalThis.localStorage?.clear()
})

describe('the Working row', () => {
  it.effect('is declared as an island leading the running turn’s Working line, and under it as the turn live view', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(liveWorkItem.source, { _tag: 'Island', module: '@notrecode/agent-loop/ui/live-work' })
      assert.strictEqual(liveWorkItem.slot, 'thread.composer.working')
      assert.deepStrictEqual(turnWorkItem, {
        _tag: 'SlotItem',
        plugin: 'agent-loop',
        slot: 'timeline.turn.live',
        id: 'agent-loop.turn-work',
        rank: 50,
        title: 'Running work',
        source: liveWorkItem.source,
      })
      assert.strictEqual(liveWorkIsland.component, LiveWork)
      assert.strictEqual(liveWorkIsland.events, IslandEvents)
    }),
  )

  it.effect("the next turn's row keeps the steps open once the person opened them", () =>
    Effect.gen(function* () {
      const toggle = Locator.attr('data-part', 'working-toggle')
      const working = (runId: string, panel = 'p1') =>
        Effect.gen(function* () {
          const s = yield* placed(runId, panel)
          s.subscription(
            Subscription.keyOf('calls', ['t1']),
            LiveWorkMessage.Called({ runId, callId: 'c1', tool: 'fs.glob', detail: 'Fs glob', input: { pattern: '*.md' }, at: 1_500 }),
          )

          return s
        })
      const first = yield* working('r1')
      first.expect(toggle).toHaveAttribute('aria-expanded', 'false')
      yield* working('r1', 'p2')
      first.click(toggle)
      const next = yield* working('r2')
      next.expect(toggle).toHaveAttribute('aria-expanded', 'true')
      const otherTab = yield* working('r2', 'p2')
      otherTab.expect(toggle).toHaveAttribute('aria-expanded', 'false')
      const newTab = yield* working('r2', 'p3')
      newTab.expect(toggle).toHaveAttribute('aria-expanded', 'true')
    }),
  )

  it.effect('names the running call beside the turn’s own time, unfolds into the steps, opens Runs and stops the turn', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      assert.includeMembers([...s.subscriptions], [Subscription.keyOf('calls', ['t1']), Subscription.keyOf('turn', ['r1']), 'tick'])
      const turn = Subscription.keyOf('calls', ['t1'])
      // The first call can arrive before the run's start is read: the start then fills in under it.
      s.subscription(turn, LiveWorkMessage.Called({ runId: 'r1', callId: 'c0', tool: 'fs.glob', detail: 'Fs glob', input: { pattern: '*.md' }, at: 1_500 }))
      s.subscription(Subscription.keyOf('turn', ['r1']), LiveWorkMessage.TurnStarted({ runId: 'r1', startedAt: 1_000 }))
      s.subscription(turn, LiveWorkMessage.Finished({ runId: 'r1', callId: 'c0', failed: false, at: 1_800 }))
      s.subscription(turn, LiveWorkMessage.Called({ runId: 'r1', callId: 'c1', tool: 'fs.read', detail: 'Fs read', input: { path: 'README.md' }, at: 2_000 }))
      s.subscription(turn, LiveWorkMessage.Finished({ runId: 'r1', callId: 'c1', failed: false, at: 3_000 }))
      s.subscription(
        turn,
        LiveWorkMessage.Called({
          runId: 'r1',
          callId: 'c2',
          tool: 'shell.exec',
          detail: 'Shell exec',
          input: { command: 'pnpm exec vitest run' },
          command: 'pnpm exec vitest run',
          at: 4_000,
        }),
      )
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('pnpm exec vitest run')
      // The row's time is the turn's, as on the thread's line (owner 2026-12-24); a step has its own.
      s.subscription('tick', LiveWorkMessage.Ticked({ now: 6_000 }))
      s.expect(Locator.attr('data-part', 'working-duration')).toHaveText('5s')
      s.subscription('tick', LiveWorkMessage.Ticked({ now: 58_000 }))
      s.expect(Locator.attr('data-part', 'working-duration')).toHaveText('57s')
      s.click(Locator.attr('data-part', 'working-toggle'))
      s.expect(Locator.attr('data-step', 'c0')).toHaveAttribute('data-status', 'done')
      s.expect(Locator.attr('data-step', 'c1')).toHaveAttribute('data-status', 'done')
      s.expect(Locator.attr('data-step', 'c1')).toHaveText(/Fs read.*README\.md.*1s/u)
      s.expect(Locator.attr('data-step', 'c2')).toHaveAttribute('data-status', 'running')
      s.subscription(turn, LiveWorkMessage.Finished({ runId: 'r1', callId: 'c2', failed: true, at: 58_000 }))
      s.expect(Locator.attr('data-step', 'c2')).toHaveAttribute('data-status', 'failed')
      s.click(Locator.inside(Locator.attr('data-step', 'c2'), Locator.attr('data-step-action', 'runs'))).emitted(
        IslandEvents.OpenPanel({ kind: 'runs', params: {} }),
      )
      const stop = Locator.attr('data-live-action', 'stop')
      s.click(stop).expectHas(StopTurn.make({ runId: 'r1' }))
      s.expect(stop).toBeDisabled()
      s.expect(stop).toHaveText('Stopping…')
      s.resolve(StopTurn, LiveWorkMessage.StopAnswered({ runId: 'r1', ok: false }))
      s.expect(Locator.attr('data-part', 'working-stop-failed')).toHaveText('Not stopped. Press Stop again.')
      s.expect(stop).toBeDisabled(false)
    }),
  )

  /**
   * Owner 2026-12-23, over a card unfolded on nine finished mails: "what am i waiting for?". A finished call looked like a
   * running one ("2m 13s", no word), and the line's one clock was the turn's.
   */
  it.effect('says what the turn waits for beside the turn’s own time, and counts the others that run', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      const calls = Subscription.keyOf('calls', ['t1'])
      const call = (callId: string, command: string, at: number, description?: string) =>
        LiveWorkMessage.Called({
          runId: 'r1',
          callId,
          tool: 'shell.exec',
          detail: command,
          command,
          input: description === undefined ? { command } : { command, description },
          at,
        })
      s.subscription(Subscription.keyOf('turn', ['r1']), LiveWorkMessage.TurnStarted({ runId: 'r1', startedAt: 1_000 }))
      s.subscription(calls, call('mail', 'notre mail', 2_000))
      s.subscription(calls, call('test', 'cd /x; pnpm exec vitest run a.test.ts', 10_000, 'Run the queue tests'))
      s.subscription(calls, call('log', 'git log', 60_000))
      s.subscription(calls, LiveWorkMessage.Finished({ runId: 'r1', callId: 'mail', failed: false, at: 132_000 }))
      s.subscription('tick', LiveWorkMessage.Ticked({ now: 140_000 }))
      s.expect(Locator.attr('data-part', 'working-word')).toHaveText('Working')
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('Run the queue tests')
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveAttribute('data-tip', 'Run the queue tests')
      s.expect(Locator.attr('data-part', 'working-more')).toHaveText('+1 running')
      s.expect(Locator.attr('data-part', 'working-duration')).toHaveText('2m 19s')

      s.click(Locator.attr('data-part', 'working-toggle'))
      const steps = Locator.textOf(s.get(Locator.attr('data-part', 'working-steps'))) ?? ''
      assert.isBelow(steps.indexOf('Run the queue tests'), steps.indexOf('git log'))
      s.expect(Locator.attr('data-tip', 'cd /x; pnpm exec vitest run a.test.ts')).toBeAbsent()
      assert.isBelow(steps.indexOf('git log'), steps.indexOf('Finished'))
      assert.isBelow(steps.indexOf('Finished'), steps.indexOf('notre mail'))
      s.expect(Locator.attr('data-step', 'mail')).toHaveText(/took 2m 10s/u)
      assert.notInclude(Locator.textOf(s.get(Locator.attr('data-step', 'test'))) ?? '', 'took')
    }),
  )

  it.effect('between two calls the turn waits for the model, never for the call that ended', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      const calls = Subscription.keyOf('calls', ['t1'])
      s.subscription(calls, LiveWorkMessage.Called({ runId: 'r1', callId: 'c0', tool: 'shell.run', detail: 'ls -la', at: 1_500 }))
      s.subscription(calls, LiveWorkMessage.Finished({ runId: 'r1', callId: 'c0', failed: false, at: 4_000 }))
      s.subscription('tick', LiveWorkMessage.Ticked({ now: 12_000 }))
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('waiting for the model')
      s.expect(Locator.attr('data-part', 'working-duration')).toHaveText('10s')
      s.expect(Locator.attr('data-part', 'working-more')).toBeAbsent()
    }),
  )

  it.effect('a compaction is named as what the turn waits for', () =>
    Effect.gen(function* () {
      const before = pageRegistry.of()
      yield* Effect.addFinalizer(() => Effect.sync(() => pageRegistry.provide(before)))
      pageRegistry.provide({ ...before, toolView: tool => (tool === compactToolView.tool ? compactToolView : before.toolView(tool)) })
      const s = yield* placed('r1')
      s.subscription(
        Subscription.keyOf('calls', ['t1']),
        LiveWorkMessage.Called({ runId: 'r1', callId: 'context.compact:1', tool: 'context.compact', detail: compactToolView.label, at: 5_000 }),
      )
      s.subscription('tick', LiveWorkMessage.Ticked({ now: 77_000 }))
      s.expect(Locator.attr('data-part', 'working-word')).toHaveText('Working')
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('Shortening this thread')
      s.expect(Locator.attr('data-part', 'working-duration')).toHaveText('1m 12s')
    }).pipe(Effect.scoped),
  )

  it.effect('a call parked on a person is what the turn waits for, before any running one', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      const calls = Subscription.keyOf('calls', ['t1'])
      s.subscription(calls, LiveWorkMessage.Called({ runId: 'r1', callId: 'c0', tool: 'demo.read', detail: 'Demo read', at: 1_500 }))
      s.subscription(calls, LiveWorkMessage.Called({ runId: 'r1', callId: 'c1', tool: 'demo.write', detail: 'Demo write', at: 2_000 }))
      s.subscription(calls, LiveWorkMessage.Parked({ runId: 'r1', callId: 'c1' }))
      s.expect(Locator.attr('data-banner-title', '')).toHaveText('Waiting for your approval')
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('Demo write')
    }),
  )

  it.effect('draws a shell call as its command: one line with its joiners and a copy button, and its steps as rows', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      const command = 'cd plugins/agent-loop && pnpm exec vitest run | tee log'
      const calls = Subscription.keyOf('calls', ['t1'])
      s.subscription(calls, LiveWorkMessage.Called({ runId: 'r1', callId: 'c1', tool: 'shell.exec', detail: command, command, at: 1_000 }))
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('cd plugins/agent-loop&&pnpm exec vitest run|tee log')
      s.expect(Locator.attr('data-joiner', '&&')).toHaveText('&&')
      s.expect(Locator.attr('aria-label', 'Copy command')).toHaveAttribute('data-copy-command', command)
      s.click(Locator.attr('data-part', 'working-toggle'))
      const row = s.get(Locator.attr('data-step', 'c1'))
      assert.include(Locator.textOf(row) ?? '', command)
      s.expect(Locator.attr('data-part', 'command-lines')).toBeAbsent()
      s.expect(Locator.attr('data-step-action', 'runs')).toExist()
    }),
  )

  it.effect('shows a tool call by its human summary and structured rows, never raw JSON', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      const calls = Subscription.keyOf('calls', ['t1'])
      s.subscription(
        calls,
        LiveWorkMessage.Called({
          runId: 'r1',
          callId: 'c0',
          tool: 'banner.hold',
          detail: 'Banner hold query select:banner.hold · nested {"mode":"fast","limit":3} · labels ["alpha","beta"]',
          input: { query: 'select:banner.hold', nested: { mode: 'fast', limit: 3 }, labels: ['alpha', 'beta'] },
          at: 1_000,
        }),
      )
      s.subscription('tick', LiveWorkMessage.Ticked({ now: 2_000 }))
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('Banner hold select:banner.hold')
      s.click(Locator.attr('data-part', 'working-toggle'))
      s.expect(Locator.attr('data-step', 'c0')).toHaveAttribute('class', stackBanner.row)
      const text = Locator.textOf(s.get(Locator.attr('data-step', 'c0'))) ?? ''
      assert.include(text, 'Banner hold')
      assert.include(text, 'select:banner.hold')
      assert.include(text, '1s')
      assert.include(text, 'Open in Runs')
      assert.notInclude(text, 'nested')
      assert.notInclude(text, '{"')
      s.expect(Locator.attr('data-part', 'command-lines')).toBeAbsent()
      s.expect(Locator.attr('data-step-action', 'runs')).toExist()
    }),
  )

  it.effect('draws no Working row until the turn has a tool call to name', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      const calls = Subscription.keyOf('calls', ['t1'])
      const turn = Subscription.keyOf('turn', ['r1'])
      s.subscription(turn, LiveWorkMessage.TurnStarted({ runId: 'r1', startedAt: 1_000 }))
      s.expect(Locator.attr('data-part', 'working')).toBeAbsent()
      s.subscription(calls, LiveWorkMessage.Called({ runId: 'r1', callId: 'c0', tool: 'shell.run', detail: 'ls -la', at: 1_500 }))
      s.expect(Locator.attr('data-part', 'working')).toExist()
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('Shell run ls -la')
      s.click(Locator.attr('data-part', 'working-toggle'))
      s.expect(Locator.attr('data-part', 'working-steps')).toHaveText(/ls -la/u)
    }),
  )

  it.effect('a call parked on an approval marks the row, so the stack above the composer may grow for it', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      const turn = Subscription.keyOf('calls', ['t1'])
      s.subscription(turn, LiveWorkMessage.Called({ runId: 'r1', callId: 'c0', tool: 'demo.write', detail: 'Demo write', at: 1_500 }))
      s.expect(Locator.attr('data-dock-approval', '')).toBeAbsent()
      s.subscription(turn, LiveWorkMessage.Parked({ runId: 'r1', callId: 'c0' }))
      s.expect(Locator.attr('data-part', 'working')).toHaveAttribute('data-dock-approval', '')
    }),
  )

  it.effect('placed with no turn: no Working row, no turn watch, no tick', () =>
    Effect.gen(function* () {
      const s = yield* placed('')
      s.expect(Locator.attr('data-part', 'working')).toBeAbsent()
      assert.deepStrictEqual(s.subscriptions, [Subscription.keyOf('calls', ['t1'])])
    }),
  )

  it.effect('as the turn live view, names what the thread waits on with its clock, opens each, and sweeps its words', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LiveWorkNoDeps, {})
      s.resolve(ReadPlace, LiveWorkMessage.Placed({ threadId: 't1', runId: '', panel: 'p1', mode: 'live', workingSince: 1_000 }))
      const work = Subscription.keyOf('work', ['t1', '', '1000'])
      assert.includeMembers([...s.subscriptions], [work, 'tick'])
      assert.notInclude([...s.subscriptions], Subscription.keyOf('calls', ['t1']))
      assert.notInclude([...s.subscriptions], Subscription.keyOf('turn', ['']))
      s.subscription(
        work,
        LiveWorkMessage.WorkLoaded({
          now: 66_000,
          items: [
            {
              id: 'host:test:vitest',
              kind: 'test',
              name: 'vitest',
              detail: 'vitest run',
              startedAt: 1_000,
              open: { _tag: 'Panel', kind: 'host', params: {} },
            },
            {
              id: 'job:c1',
              kind: 'command',
              name: 'watch',
              detail: 'node --watch src',
              startedAt: 10_000,
              open: { _tag: 'Command', command: 'timeline.tool.reveal', input: { callId: 'c1' } },
            },
            {
              id: 'run:tests-1',
              kind: 'run',
              name: 'Tests',
              detail: 'tests.run',
              startedAt: 2_000,
              open: { _tag: 'Panel', kind: 'runs', params: { runId: 'tests-1' } },
            },
          ],
        }),
      )
      const row = Locator.attr('data-part', 'turn-work')
      s.expect(row).toHaveText(/vitest1m 05s.*watch56s.*Tests1m 04s/u)
      // The running mark is the light sweep on the name, not a spinner.
      s.expect(Locator.inside(Locator.attr('data-work-item', 'host:test:vitest'), Locator.attr('data-shimmer', ''))).toExist()
      s.expect(Locator.attr('data-work-item', 'host:test:vitest')).toHaveAttribute('data-tip', 'vitest run')
      s.click(Locator.attr('data-work-item', 'host:test:vitest')).emitted(IslandEvents.OpenPanel({ kind: 'host', params: {} }))
      s.click(Locator.attr('data-work-item', 'job:c1')).emitted(IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: 'c1' } }))
      s.click(Locator.attr('data-work-item', 'run:tests-1')).emitted(IslandEvents.OpenPanel({ kind: 'runs', params: { runId: 'tests-1' } }))
      s.subscription('tick', LiveWorkMessage.Ticked({ now: 126_000 }))
      s.expect(Locator.inside(Locator.attr('data-work-item', 'host:test:vitest'), Locator.attr('data-part', 'work-time'))).toHaveText('2m 05s')
    }),
  )

  it.effect('the turn live view draws nothing when the thread waits on nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LiveWorkNoDeps, {})
      s.resolve(ReadPlace, LiveWorkMessage.Placed({ threadId: 't1', runId: '', panel: 'p1', mode: 'live', workingSince: 1_000 }))
      s.subscription(Subscription.keyOf('work', ['t1', '', '1000']), LiveWorkMessage.WorkLoaded({ now: 66_000, items: [] }))
      s.expect(Locator.attr('data-part', 'turn-work')).toHaveAttribute('hidden', '')
    }),
  )

  /**
   * Owner 2026-12-11: a page that opened while a Claude Code turn ran a long shell command showed "Working · Thinking" for
   * minutes: the card heard tool calls only from `agent.events` after it mounted, and the call had started before. The run
   * journal (`runs.watch`) names it.
   */
  it.effect('names the call the turn started before the page opened, from its run journal', () =>
    Effect.gen(function* () {
      const element = document.createElement('div')
      document.body.append(element)
      yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
      const kernel = yield* SceneKernel.make({
        scene: 'live-work-mid-call',
        fixtures: [
          {
            operation: 'runs.watch',
            reply: {
              ok: true,
              output: { cursor: 4, runId: 'run-1', at: 1_000, event: { _tag: 'Progress', key: 'call-1', label: 'Bash', phase: 'started' } },
            },
          },
        ],
      })
      const island = mountIsland({ component: LiveWork, layers: [], kernel, params: { threadId: 't1', runId: 'run-1' } })
      yield* BrowserHost.mountEffect(island, {}, element, { head: false })
      const label = ToolViews.label(undefined, 'Bash')
      const detail = yield* appeared(element, '[data-part="working-detail"]', label)
      assert.strictEqual(detail.textContent, label)
      assert.strictEqual(element.querySelector('[data-part="working-toggle"]')?.getAttribute('aria-label'), 'Show the steps so far (1)')
    }).pipe(Effect.scoped),
  )

  /**
   * The journal names a CLI's call "Bash" and never NOTREcode's own agent loop's calls, so a phone that opened a thread
   * mid-command read no card at all: the thread's stored messages hold the whole call.
   */
  it.effect('names the command that runs when the page opens, from the thread’s stored messages', () =>
    Effect.gen(function* () {
      const element = document.createElement('div')
      document.body.append(element)
      yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
      const kernel = yield* SceneKernel.make({
        scene: 'live-work-stored-call',
        fixtures: [
          {
            operation: 'messages.list',
            reply: {
              ok: true,
              output: {
                messages: [
                  storedMessage(4, 'run-1', [storedCall('running', { command: 'pnpm install' })]),
                  storedMessage(3, 'run-1', [{ _tag: 'ToolResult', callId: 'over', output: 'ok', isError: false }]),
                  storedMessage(2, 'run-1', [storedCall('over', { command: 'git status' })]),
                  storedMessage(1, 'run-0', [storedCall('before', { command: 'sleep 900' })]),
                ],
                next: null,
              },
            },
          },
        ],
      })
      const island = mountIsland({ component: LiveWork, layers: [], kernel, params: { threadId: 't1', runId: 'run-1' } })
      yield* BrowserHost.mountEffect(island, {}, element, { head: false })
      const detail = yield* appeared(element, '[data-part="working-detail"]', 'pnpm install')
      assert.strictEqual(detail.textContent, 'pnpm install')
      assert.strictEqual(element.querySelector('[data-part="working-toggle"]')?.getAttribute('aria-label'), 'Show the steps so far (2)')
    }).pipe(Effect.scoped),
  )

  /** 2026-12-24: a phone that opened a long turn showed "Run" and "the model" in turn for 3.5 s, one per call the turn had made. */
  it.effect('a page that opens on a long turn names the call that runs, and never one that ended before', () =>
    Effect.gen(function* () {
      const element = document.createElement('div')
      document.body.append(element)
      yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
      const seen: Array<string> = []
      const observer = new MutationObserver(() => {
        const text = element.querySelector('[data-part="working-detail"]')?.textContent
        if (text !== undefined && text !== null && seen.at(-1) !== text) seen.push(text)
      })
      observer.observe(element, { subtree: true, childList: true, characterData: true })
      yield* Effect.addFinalizer(() => Effect.sync(() => observer.disconnect()))
      const stored = {
        operation: 'messages.list',
        reply: {
          ok: true as const,
          output: {
            messages: [
              storedMessage(4, 'run-1', [storedCall('running', { command: 'pnpm install' })]),
              storedMessage(3, 'run-1', [{ _tag: 'ToolResult', callId: 'over', output: 'ok', isError: false }]),
              storedMessage(2, 'run-1', [storedCall('over', { command: 'git status' })]),
            ],
            next: null,
          },
        },
      }
      const journal = yield* Effect.forEach(
        [
          { at: 1_000, key: 'long-gone', label: 'Bash', phase: 'started' },
          { at: 1_100, key: 'long-gone', label: null, phase: 'succeeded' },
          { at: 2_000, key: 'over', label: 'Bash', phase: 'started' },
          { at: 3_000, key: 'over', label: null, phase: 'succeeded' },
          { at: 4_000, key: 'running', label: 'Bash', phase: 'started' },
          { at: 5_000, key: 'running', label: null, phase: 'succeeded' },
        ],
        ({ at, ...progress }, index) =>
          SceneKernel.make({
            scene: `live-work-journal-${index}`,
            fixtures: [
              {
                operation: 'runs.watch',
                reply: { ok: true, output: { cursor: index + 1, runId: 'run-1', at, event: { _tag: 'Progress', ...progress } } },
              },
            ],
          }),
      )
      const kernel = yield* SceneKernel.make({ scene: 'live-work-long-turn', fixtures: [stored] })
      // One journal entry a frame, as a busy server sends them: each one the page draws can be seen.
      const frame = Effect.callback<void>(resume => {
        const asked = requestAnimationFrame(() => resume(Effect.void))
        return Effect.sync(() => cancelAnimationFrame(asked))
      })
      const client: typeof kernel.client = {
        ...kernel.client,
        stream: (operation, input, options) =>
          operation.id === 'runs.watch'
            ? Stream.fromIterable(journal).pipe(
                Stream.flatMap(entry =>
                  entry.client.stream(operation, input, options).pipe(
                    Stream.take(1),
                    Stream.tap(() => frame),
                  ),
                ),
              )
            : kernel.client.stream(operation, input, options),
      }
      const island = mountIsland({
        component: LiveWork,
        layers: [],
        kernel: { client, refusals: kernel.refusals, refusedCalls: () => kernel.refusedCalls() },
        params: { threadId: 't1', runId: 'run-1' },
      })
      yield* BrowserHost.mountEffect(island, {}, element, { head: false })
      yield* appeared(element, '[data-part="working-detail"]', 'waiting for the model')
      // Both observers hear one change, each in its own time.
      yield* frame
      assert.deepStrictEqual(seen, ['pnpm install', 'waiting for the model'])
    }).pipe(Effect.scoped),
  )

  /** `agent.events` tells the calls of turns the page's own server drives: another server's stayed "Run" for as long as they ran. */
  it.effect('a call the journal names by its tool only gets its description from the thread', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      s.subscription(Subscription.keyOf('turn', ['r1']), LiveWorkMessage.TurnStarted({ runId: 'r1', startedAt: 1_000 }))
      s.subscription(
        Subscription.keyOf('history', ['t1', 'r1']),
        LiveWorkMessage.Called({ runId: 'r1', callId: 'c0', tool: 'Bash', detail: 'Bash', at: 2_000 }),
      )
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('Bash')
      let reads = 0
      const command = { command: 'pnpm exec vitest run', description: 'Run the queue tests' }
      const page = (messages: ReadonlyArray<Schema.Json>) =>
        SceneKernel.make({
          scene: 'live-work-named',
          fixtures: [{ operation: 'messages.list', reply: { ok: true, output: { messages, next: null } } }],
        })
      const before = yield* page([])
      const after = yield* page([storedMessage(2, 'r1', [storedCall('c0', command)])])
      const client: typeof before.client = {
        ...before.client,
        // Not stored yet at the first look.
        invoke: (operation, input, options) => ((reads += 1) === 1 ? before : after).client.invoke(operation, input, options),
      }
      const looking = yield* Stream.runCollect(readNamed(['t1', 'r1', 'c0'])).pipe(
        Effect.provideService(KernelClient, KernelClient.of(client)),
        Effect.forkScoped,
      )
      yield* TestClock.adjust('1 minute')
      const found = yield* Fiber.join(looking)
      assert.strictEqual(reads, 2, 'it stops once the call is found')
      for (const message of found) s.subscription(Subscription.keyOf('named', ['t1', 'r1', 'c0']), message)
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('Run the queue tests')
    }).pipe(Effect.scoped),
  )

  it.effect('a call whose end arrived before the call itself is over, not waited for', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      const calls = Subscription.keyOf('calls', ['t1'])
      const stored = Subscription.keyOf('history', ['t1', 'r1'])
      s.subscription(Subscription.keyOf('turn', ['r1']), LiveWorkMessage.TurnStarted({ runId: 'r1', startedAt: 1_000 }))
      s.subscription(calls, LiveWorkMessage.Finished({ runId: 'r1', callId: 'c0', failed: false, at: 3_000 }))
      s.subscription(stored, LiveWorkMessage.Called({ runId: 'r1', callId: 'c0', tool: 'shell.run', detail: 'Shell run', input: { command: 'ls' }, at: 2_000 }))
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('waiting for the model')
    }),
  )

  it.effect('the composer’s Working card keeps to the turn’s current step: what the thread waits on is the turn live view’s', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      const calls = Subscription.keyOf('calls', ['t1'])
      const turn = Subscription.keyOf('turn', ['r1'])
      s.subscription(turn, LiveWorkMessage.TurnStarted({ runId: 'r1', startedAt: 1_000 }))
      s.subscription(calls, LiveWorkMessage.Called({ runId: 'r1', callId: 'c0', tool: 'shell.run', detail: 'ls -la', at: 1_500 }))
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('Shell run ls -la')
      assert.notInclude([...s.subscriptions], Subscription.keyOf('work', ['t1', 'r1', '1000']))
      s.expect(Locator.attr('data-part', 'turn-work')).toBeAbsent()
    }),
  )

  it.effect('draws the running work when a process says no command and the machine’s processes are refused', () =>
    Effect.gen(function* () {
      const kernel = yield* SceneKernel.make({
        scene: 'live-work-hidden-command',
        fixtures: [
          {
            operation: 'processes.list',
            reply: {
              ok: true,
              output: [
                {
                  name: 'web',
                  command: '[redacted:arguments]',
                  cwd: '',
                  thread: 't1',
                  env: {},
                  ports: {},
                  restart: { policy: 'never', maxRestarts: 3 },
                  status: 'running',
                  pid: 41,
                  exitCode: null,
                  restarts: 0,
                  startedAt: 1_000,
                  updatedAt: 1_000,
                  log: '',
                  note: null,
                  terminal: false,
                },
              ],
            },
          },
          { operation: 'runs.list', reply: { ok: true, output: [{ runId: 'tests-1', kind: 'tests.run', state: 'running', createdAt: 5_000 }] } },
        ],
      })
      const asked: Array<string> = []
      const client: typeof kernel.client = {
        ...kernel.client,
        invokeById: (operation, input, options) => {
          asked.push(operation)
          return operation === 'machine.processes'
            ? Effect.fail(new OperationDenied({ operationId: operation, by: 'members', reason: 'only an owner or admin reads it' }))
            : kernel.client.invokeById(operation, input, options)
        },
      }
      const [first] = yield* workWatch(['t1', 'run-1', '1000']).pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.provideService(KernelClient, KernelClient.of(client)),
      )
      assert.includeMembers(asked, ['processes.list', 'machine.processes'])
      assert.deepStrictEqual(first?._tag === 'WorkLoaded' ? first.items.map(item => item.id) : [], ['run:tests-1'])
    }).pipe(Effect.scoped),
  )

  /**
   * Owner 2026-12-17: the turn live view read five operations every 2 s while a turn ran (runs.list alone 570 calls a
   * minute). It now reads once, then again when a run of the thread or a tool call changes, and host processes on a slow tick.
   */
  it.effect('reads the running work again when a run changes, not on a timer', () =>
    Effect.gen(function* () {
      const kernel = yield* SceneKernel.make({
        scene: 'live-work-run-changed',
        fixtures: [
          {
            operation: 'runs.watch',
            reply: {
              ok: true,
              output: { cursor: 7, runId: 'run-2', at: 1_000, event: { _tag: 'Lifecycle', state: 'running', reason: null, pendingApproval: null } },
            },
          },
        ],
      })
      let runReads = 0
      const client: typeof kernel.client = {
        ...kernel.client,
        invokeById: (operation, input, options) => {
          if (operation === 'runs.list') runReads += 1
          return kernel.client.invokeById(operation, input, options)
        },
      }
      yield* Stream.runDrain(workWatch(['t1', 'run-1', '1000'])).pipe(Effect.provideService(KernelClient, KernelClient.of(client)), Effect.forkScoped)
      // The watch arms its debounce on its own fiber: let it run before the clock moves.
      yield* Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, { discard: true })
      yield* TestClock.adjust('1 second')
      assert.strictEqual(runReads, 2)
      yield* TestClock.adjust('10 seconds')
      assert.strictEqual(runReads, 2)
    }).pipe(Effect.scoped),
  )
})
