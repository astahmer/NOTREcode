// @vitest-environment happy-dom
import { Command, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import type { ApprovalView } from '@notrecode/runtime-contracts/ui'
import { pageApprovalViews } from '@notrecode/web-plugin/approval-views'
import { Effect, Layer, Schema } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { KernelClient } from '../src/web/kernel-client.ts'
import { showThread, ThreadPanelMessage, ThreadPanelModel, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { RunControlMessage } from '@notrecode/runs/web/run-control-part'
import { Drafts } from '@notrecode/threads/web/draft-store'
import { threadHeaderChannels } from '@notrecode/web-plugin/thread-header-channels'
import { appeared } from './fixtures/appeared.ts'

/**
 * The thread panel part drawn inside a tiny Effect UI host, as the shell root will draw it (`plans/30-effect-ui.md`
 * §6): the header's ids, the timeline and the composer mounted as child components, and another thread shown through
 * the host's own message. The connection is a scene kernel that answers nothing, so every read fails into a message.
 */

const panel = 'p-render'

const HostMessage = UiSchema.TaggedEnum({
  Panel: { message: ThreadPanelMessage },
  Showed: { threadId: Schema.String, title: Schema.String },
})

const toHost = <C extends Command.Command<ThreadPanelMessage, unknown>>(command: C) => Command.map(command, message => HostMessage.Panel({ message }))

/** The host, its first thread shown, then `seed` applied: a run's state the scene kernel never sends. */
const hostWith = (name: string, seed: (model: ThreadPanelModel) => ThreadPanelModel) =>
  Html.component({ name, model: ThreadPanelModel, message: HostMessage }).make({
    init: $ => {
      const step = ThreadPanelPart.init()
      return $.set(seed(showThread(step.model, { threadId: 't1', title: 'Fix login', choice: undefined, runId: '' }))).run(...step.commands.map(toHost))
    },
    update: ($, message) => {
      if (message._tag === 'Showed') return $.set(showThread($.model, { threadId: message.threadId, title: message.title, choice: undefined, runId: '' }))
      const step = ThreadPanelPart.update($.model, message.message)
      return $.set(step.model).run(...step.commands.map(toHost))
    },
    subscriptions: $ => ThreadPanelPart.subscriptions($.model, message => HostMessage.Panel({ message }), panel),
    view: (h, model) =>
      ThreadPanelPart.view(h, model, {
        trail: () =>
          h.span.attr('data-trail', '').children(
            h.button
              .attr('id', 'show-other')
              .on('click', HostMessage.Showed({ threadId: 't2', title: 'Other' }))
              .children('Other'),
            // What `page.thread.status` and its key send.
            h.button
              .attr('id', 'toggle-status')
              .on('click', HostMessage.Panel({ message: ThreadPanelMessage.ToggledStatus({ opener: '' }) }))
              .children('Status'),
          ),
        launchers: () => null,
        context: part => h.span.attr('data-context-part', part),
        contextColumn: 'column',
        label: null,
        shared: () => null,
        contextWidth: 320,
        popover: () => null,
        headerSlot: () => null,
        headerLead: () => null,
        onboarding: () => null,
        landing: () => null,
        // The panel's three regions (`thread-regions.ts`), drawn as the shell draws them: each core item in its own wrapper.
        region: (name, core) =>
          h.div.attr('data-ui-region', name).children(Object.entries(core).map(([id, draw]) => h.div.key(id).attr('data-ui-item', id).children(draw()))),
        panel,
        // The shell hands the bar the listed title and whether this page is a phone's; these tests draw neither door.
        phone: false,
        title: model.threadView.title,
        wrap: message => HostMessage.Panel({ message }),
      }),
  })

const Host = hostWith('ThreadPanelHost', model => model)

/** The run parked on a question its agent asked, as the run control holds it once the question view loaded. */
const QuestionHost = hostWith('ThreadPanelQuestionHost', model => ({
  ...model,
  runControl: {
    ...model.runControl,
    runId: 'run-1',
    state: 'waitingApproval',
    pendingApproval: { key: 'approval:q-1', reason: 'codex asks: Which style?', request: { tool: 'question', agent: 'codex', cwd: null, digest: 'd-1' } },
  },
  threadView: { ...model.threadView, runId: 'run-1', busy: true, answerWait: true },
}))

/** A run that failed: its Retry card is the thread's state now. */
const failed = (model: ThreadPanelModel): ThreadPanelModel => ({
  ...model,
  runControl: { ...model.runControl, runId: 'run-1', state: 'failed', reason: 'ExternalAgentFailure: no claude account can take a strict turn' },
  threadView: { ...model.threadView, runId: 'run-1' },
})
const FailedHost = hostWith('ThreadPanelFailedHost', failed)
/** A turn that settled while its background jobs still run: the header shows the background wait instead of an idle bar. */
const BackgroundHost = hostWith('ThreadPanelBackgroundHost', model => ({
  ...model,
  runControl: { ...model.runControl, runId: 'run-1', state: 'completed' },
  threadView: { ...model.threadView, runId: 'run-1', backgroundJobs: 2, waitReason: 'Run the unit tests and 1 more background job' },
}))
const slot = { at: 3, of: 7, working: 1, limit: 1, first: false }
/** A turn that waits before it starts: for a run slot with its place in the line, or held back for a reason with no place. */
const queuedWith = (reason: string, place: typeof slot | null) => (model: Parameters<typeof failed>[0]) => {
  const queued = { ...model, threadView: { ...model.threadView, runId: 'run-1', busy: true } }
  const runControl = { ...model.runControl, runId: 'run-1', state: 'queued' }
  const read = RunControlMessage.ReadQueued({ runId: 'run-1', reason, place })
  return ThreadPanelPart.update({ ...queued, runControl }, ThreadPanelMessage.GotRunControlMessage({ message: read })).model
}
const InLineHost = hostWith('ThreadPanelInLineHost', queuedWith('Waiting to start: 2 ahead, 1 of 1 slot taken', slot))
const HeldBackHost = hostWith('ThreadPanelHeldBackHost', queuedWith('Held back until 14:00', null))
/** The same thread, replayed: the scrubber sits on an earlier point of its history. */
const replayedAt = (live: ThreadPanelModel): ThreadPanelModel => {
  return {
    ...live,
    threadView: {
      ...live.threadView,
      scrub: {
        status: 'ready',
        reason: '',
        markers: [],
        through: 0,
        at: '',
        playing: false,
        speed: 1,
        skipIdle: true,
        zoom: { from: 0, to: 1 },
        filter: { actor: '', file: '' },
        messages: [],
        follow: null,
      },
    },
  }
}
const ReplayHost = hostWith('ThreadPanelReplayHost', model => replayedAt(failed(model)))

/** A run parked on a call that needs the person's approval. */
const parked = (model: ThreadPanelModel): ThreadPanelModel => ({
  ...model,
  runControl: {
    ...model.runControl,
    runId: 'run-1',
    state: 'waitingApproval',
    pendingApproval: { key: 'approval:c-1', reason: 'codex wants to run shell — $ ls', request: { tool: 'shell', agent: 'codex', cwd: null, digest: 'd-1' } },
  },
  threadView: { ...model.threadView, runId: 'run-1', busy: true },
})
const ApprovalHost = hostWith('ThreadPanelApprovalHost', parked)
const ReplayApprovalHost = hostWith('ThreadPanelReplayApprovalHost', model => replayedAt(parked(model)))
const ReaderApprovalHost = hostWith('ThreadPanelReaderApprovalHost', model => {
  const live = parked(model)
  return { ...live, threadView: { ...live.threadView, rights: ['read'] } }
})
const BatchHost = hostWith('ThreadPanelBatchHost', model => {
  const live = parked(model)
  return {
    ...live,
    runControl: {
      ...live.runControl,
      question: { id: 'q-1', text: '3 questions', asker: 'codex', options: [], multiSelect: false, allowCustom: false, batch: { total: 3 } },
    },
  }
})

const mountWith = (host: typeof FailedHost, scene: string) =>
  Effect.gen(function* () {
    const kernel = Layer.succeed(KernelClient, KernelClient.of((yield* SceneKernel.make({ scene, fixtures: [] })).client))
    const element = document.createElement('div')
    document.body.append(element)
    yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
    yield* BrowserHost.mountEffect(host, {}, element, { head: false }).pipe(Effect.provide(Layer.provideMerge(ThreadPanelPart.layer, kernel)))

    return element
  })

describe('the thread panel part drawn by an Effect UI host', () => {
  // Owner 2026-12-11: replaying a thread still showed its live failure and Retry at every point of the history.
  it.effect("a replay draws the thread at the scrubbed point, without the run's live failure card", () =>
    Effect.gen(function* () {
      const live = yield* mountWith(FailedHost, 'thread-panel-failed')
      yield* appeared(live, '[data-ui-item="core:run-control"] [data-run-control-island]')
      assert.isNull(live.querySelector('[data-part="thread-request"]'), 'a failure waits for nobody: it stays with the messages')
      const replayed = yield* mountWith(ReplayHost, 'thread-panel-replay')
      yield* appeared(replayed, '[data-ui-item="core:timeline"]')
      assert.isNull(replayed.querySelector('[data-ui-item="core:run-control"] [data-run-control-island]'), 'no live run card in a replay')
    }).pipe(Effect.scoped),
  )

  // RM-1 (plans/work/web-thread-ux.md): what the run is parked on stays in sight wherever the reader is.
  it.effect('a request the run is parked on sits on the message box, for a person who may write and never in a replay', () =>
    Effect.gen(function* () {
      const up = '[data-ui-region="thread.composer"] [data-part="thread-request"] [data-run-control-island]'
      const atEnd = '[data-ui-item="core:run-control"] [data-run-control-island]'
      const live = yield* mountWith(ApprovalHost, 'thread-panel-approval')
      yield* appeared(live, up)
      assert.isNull(live.querySelector(atEnd), 'one card, not two')
      assert.isFalse(live.querySelector('[data-part="thread-status"]')?.hasAttribute('data-open'), 'the folded bands do not hide it')
      const reader = yield* mountWith(ReaderApprovalHost, 'thread-panel-approval-reader')
      yield* appeared(reader, atEnd)
      assert.isNull(reader.querySelector('[data-part="thread-request"]'), 'no message box to sit on')
      const batch = yield* mountWith(BatchHost, 'thread-panel-batch')
      yield* appeared(batch, atEnd)
      assert.isNull(batch.querySelector('[data-part="thread-request"]'), 'the form of a batch is on the composer already')
      const replayed = yield* mountWith(ReplayApprovalHost, 'thread-panel-approval-replay')
      yield* appeared(replayed, '[data-ui-item="core:timeline"]')
      assert.isNull(replayed.querySelector('[data-run-control-island]'))
    }).pipe(Effect.scoped),
  )

  // The conversation's own line is proven in the browser (`plugins/threads/test/run-slot-line.system.test.ts`): this scene
  // answers no read, so its thread view holds no busy turn.
  it.effect('a turn in line for a run slot says its place in the header, and nowhere that it works', () =>
    Effect.gen(function* () {
      const element = yield* mountWith(InLineHost, 'thread-panel-in-line')
      const state = yield* appeared(element, '#run-state[data-state="queued"]')
      const trigger = yield* appeared(element, '#run-state [data-slot-wait="header"]')
      assert.strictEqual(state.textContent, '2 ahead', 'the short form: the line above the composer says the rest')
      assert.strictEqual(trigger.getAttribute('aria-label'), 'Waiting to start: 2 ahead, 1 of 1 slot taken')
      assert.isNull(state.getAttribute('aria-live'), 'announced once, by the line above the composer')
      assert.isNull(element.querySelector('[data-part="working"], [data-part="working-items"]'))
    }).pipe(Effect.scoped),
  )

  it.effect('a turn held back for another reason says that reason, and offers no place to explain', () =>
    Effect.gen(function* () {
      const element = yield* mountWith(HeldBackHost, 'thread-panel-held-back')
      const state = yield* appeared(element, '#run-state[data-state="queued"]')
      assert.strictEqual(state.textContent, 'Held back until 14:00')
      assert.isNull(element.querySelector('[data-slot-wait]'))
    }).pipe(Effect.scoped),
  )

  // Owner 2026-12-21: a thread waiting on its background jobs read idle in the header.
  it.effect('draws a thread waiting on its background jobs as a distinct waiting state that names a job', () =>
    Effect.gen(function* () {
      const element = yield* mountWith(BackgroundHost, 'thread-panel-part')
      const state = yield* appeared(element, '#run-state[data-state="background"]')
      assert.strictEqual(state.getAttribute('data-waiting-on'), 'background')
      assert.strictEqual(state.textContent, 'Waiting · Run the unit tests and 1 more background job')
      element.remove()
    }).pipe(Effect.scoped),
  )

  it.effect('draws the header ids, mounts the timeline and the composer card, and resets the header facts for another thread', () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({ scene: 'thread-panel-part', fixtures: [] })
      const kernel = Layer.succeed(KernelClient, KernelClient.of(scene.client))
      const element = document.createElement('div')
      document.body.append(element)
      yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(Effect.provide(Layer.provideMerge(ThreadPanelPart.layer, kernel)))

      assert.strictEqual((yield* appeared(element, '#thread-title')).textContent, 'Fix login')
      assert.strictEqual((yield* appeared(element, '#run-state')).getAttribute('data-state'), '')
      assert.strictEqual((yield* appeared(element, '#run-state')).getAttribute('aria-live'), 'polite')
      yield* appeared(element, '[data-thread-panel="t1"][data-thread-empty="false"]')
      yield* appeared(element, '[data-timeline-island] #messages[role="log"]')
      yield* appeared(element, '[data-part="composer-card"] [data-composer-island] [data-part="composer"]')
      // DSH's control row inside the card: attach and plan at the start; the context ring and Send at the end (the model
      // seat is the models plugin's item).
      for (const control of ['[data-context-island="plus"]', '[data-context-island="plan"]', '[data-context-island="meter"]', '#send']) {
        yield* appeared(element, `[data-part="composer-bar"] ${control}`)
      }
      yield* appeared(element, '[data-part="composer-dock"]')
      yield* appeared(element, '[data-ui-item="core:context"] [data-context-part="strip"]')
      assert.isNull(element.querySelector('[data-part="context-strip-below"]'), 'with no question waiting the strip stays above the composer')
      for (const gone of ['#wake-button', '[data-branches-island]', '#open-palette']) assert.isNull(element.querySelector(gone), `${gone} left the header`)
      assert.strictEqual(threadHeaderChannels.of(panel).current().threadId, 't1')
      // The column's box is the shell's decision, drawn before any card answers: an open thread names its place up front.
      assert.strictEqual(element.querySelector('[data-part="context-host"]')?.getAttribute('data-context-slot'), 'column')

      const other = element.querySelector('#show-other')
      assert.instanceOf(other, HTMLElement)
      other.click()
      assert.strictEqual((yield* appeared(element, '#thread-title', 'Other')).textContent, 'Other')
      yield* appeared(element, '[data-thread-panel="t2"]')
      assert.strictEqual(threadHeaderChannels.of(panel).current().threadId, 't2', 'the context meter reads another thread')
      element.remove()
    }).pipe(Effect.scoped),
  )

  // Owner 2026-12-22: the bands above the composer are folded; Status shows them again, in this panel only.
  it.effect('Status shows the folded bands in its own panel, and folds them for another thread', () =>
    Effect.gen(function* () {
      const first = yield* mountWith(Host, 'thread-panel-status-1')
      const second = yield* mountWith(Host, 'thread-panel-status-2')
      const status = (element: HTMLElement) => element.querySelector('[data-part="thread-status"]')
      const button = yield* appeared(first, '[data-ui-item="core:status"] button')
      yield* appeared(second, '[data-ui-item="core:status"] button')
      assert.strictEqual(button.getAttribute('aria-expanded'), 'false')
      assert.isFalse(status(first)?.hasAttribute('data-open'))
      assert.instanceOf(button, HTMLElement)
      button.click()
      yield* appeared(first, '[data-part="thread-status"][data-open]')
      yield* appeared(first, '[data-ui-item="core:status"] button[aria-expanded="true"]')
      assert.isFalse(status(second)?.hasAttribute('data-open'), 'the other panel keeps its bands folded')

      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      yield* appeared(first, '[data-part="thread-status"]:not([data-open])')
      button.click()
      yield* appeared(first, '[data-part="thread-status"][data-open]')
      const other = first.querySelector('#show-other')
      assert.instanceOf(other, HTMLElement)
      other.click()
      yield* appeared(first, '[data-thread-panel="t2"]')
      yield* appeared(first, '[data-part="thread-status"]:not([data-open])')
    }).pipe(Effect.scoped),
  )

  // A page opens its link's thread again while it settles (the saved layout, then the link): Status pressed in between stayed shut.
  it('Status stays open when its own thread is shown again', () => {
    const shown = (model: ThreadPanelModel, threadId: string) => showThread(model, { threadId, title: 'Fix login', choice: undefined, runId: '' })
    const first = shown(ThreadPanelPart.init().model, 't1')
    const open = ThreadPanelPart.update(first, ThreadPanelMessage.ToggledStatus({ opener: 'status-button' })).model
    assert.deepStrictEqual(shown(open, 't1').status, { open: true, opener: 'status-button' })
    assert.deepStrictEqual(shown(open, 't2').status, { open: false, opener: '' }, 'another thread starts folded')
  })

  // Owner 2026-12-23: the subagents list opens and closes only by a press. The line says nothing of finished subagents, so
  // the bands folded over them a second after the last one ended while the turn waited on a person.
  it.effect('the bands opened from the line fold only once no row is left; opened from the Status button they stay', () =>
    Effect.gen(function* () {
      const box = document.createElement('div')
      box.id = 'thread-status'
      document.body.append(box)
      yield* Effect.addFinalizer(() => Effect.sync(() => box.remove()))
      const kernel = Layer.succeed(KernelClient, KernelClient.of((yield* SceneKernel.make({ scene: 'thread-panel-status-empties', fixtures: [] })).client))
      const shown = showThread(ThreadPanelPart.init().model, { threadId: 't1', title: 'Fix login', choice: undefined, runId: '' })
      const openAfter = (opener: string, rows: string) =>
        Effect.gen(function* () {
          box.innerHTML = `<div data-ui-region="thread.composer.dock"><div data-ui-item="delegation.subagents">${rows}</div></div>`
          const open = ThreadPanelPart.update(shown, ThreadPanelMessage.ToggledStatus({ opener })).model
          let step = ThreadPanelPart.update(open, ThreadPanelMessage.EmptiedStatus())
          for (const command of step.commands) {
            if (command._tag !== 'Effect') continue
            step = ThreadPanelPart.update(step.model, yield* command.effect)
          }

          return step.model.status.open
        }).pipe(Effect.provide(Layer.provideMerge(ThreadPanelPart.layer, kernel)))
      const finished = '<button aria-label="2 subagents · 2 finished"></button><span data-banner-title>Subagents</span>'

      assert.isTrue(yield* openAfter('thread-line', finished), 'finished subagents are still listed')
      assert.isTrue(yield* openAfter('status-button', finished))
      assert.isFalse(yield* openAfter('thread-line', ''), 'nothing is left to show')
      assert.isTrue(yield* openAfter('status-button', ''))
    }).pipe(Effect.scoped),
  )

  it.effect('Status opened by a key takes the focus and gives it back, but never takes it from the message field', () =>
    Effect.gen(function* () {
      const element = yield* mountWith(Host, 'thread-panel-status-key')
      yield* appeared(element, '[data-ui-item="core:status"] button')
      const draft = yield* appeared(element, '#message-draft')
      const toggle = yield* appeared(element, '#toggle-status')
      assert.instanceOf(draft, HTMLElement)
      assert.instanceOf(toggle, HTMLElement)
      const status = element.querySelector('[data-part="thread-status"]')
      draft.focus()
      toggle.click()
      yield* appeared(element, '[data-part="thread-status"][data-open]:focus')
      status?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      yield* appeared(element, '[data-part="thread-status"]:not([data-open])')
      yield* appeared(element, '#message-draft:focus')

      toggle.click()
      yield* appeared(element, '[data-part="thread-status"][data-open]:focus')
      const search = yield* appeared(element, '#show-other')
      assert.instanceOf(search, HTMLElement)
      search.focus()
      toggle.click()
      yield* appeared(element, '[data-part="thread-status"]:not([data-open])')
      assert.strictEqual(document.activeElement, search, 'closing leaves the focus where the person put it')

      toggle.click()
      const close = yield* appeared(element, '[data-part="thread-status"][data-open] [aria-label="Close Status"]')
      assert.instanceOf(close, HTMLElement)
      close.click()
      yield* appeared(element, '[data-part="thread-status"]:not([data-open])')
    }).pipe(Effect.scoped),
  )

  // Council rounds 6 and 7 (codex-ask15, ask16): the sidebar group and the tab dot say it waits; the header keeps the words
  // for screen readers and the composer steps back.
  it.effect('a question wait keeps its words for screen readers in the header and the composer steps back', () =>
    Effect.gen(function* () {
      const questionView: ApprovalView = {
        _tag: 'ApprovalView',
        plugin: 'codex',
        id: 'codex.approval.question',
        tool: 'question',
        decide: false,
        question: true,
        actions: [{ label: 'Skip', command: 'runs.approve', input: { runId: '$runId' }, quiet: true }],
      }
      pageApprovalViews.provide({ views: () => [questionView], subscribe: () => () => undefined })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageApprovalViews.provide({ views: () => [], subscribe: () => () => undefined })))
      const scene = yield* SceneKernel.make({ scene: 'thread-panel-question', fixtures: [] })
      const kernel = Layer.succeed(KernelClient, KernelClient.of(scene.client))
      const element = document.createElement('div')
      document.body.append(element)
      yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
      yield* BrowserHost.mountEffect(QuestionHost, {}, element, { head: false }).pipe(Effect.provide(Layer.provideMerge(ThreadPanelPart.layer, kernel)))

      const state = yield* appeared(element, '#run-state[data-waiting-on="answer"]')
      assert.strictEqual(state.textContent, 'Needs your answer')
      assert.strictEqual(state.children.length, 1, 'one screen-reader line, no dot and no visible words')
      assert.strictEqual(element.querySelector('[data-part="composer-card"]')?.getAttribute('data-quiet'), 'true')
      // Council round 11 (codex-ask20): the phone's context strip goes under the composer, so the card sits right on it.
      yield* appeared(element, '[data-part="context-strip-below"] [data-context-part="strip"]')
      yield* appeared(element, '[data-part="thread-request"] [data-run-control-island]')
      assert.isNull(element.querySelector('[data-ui-item="core:context"] [data-context-part="strip"]'), 'no strip between the card and the composer')
    }).pipe(Effect.scoped),
  )

  it.effect('a file dragged anywhere over the thread shows where it goes, and dropped on the conversation it joins the composer', () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({ scene: 'thread-panel-drop', fixtures: [] })
      const kernel = Layer.succeed(KernelClient, KernelClient.of(scene.client))
      const element = document.createElement('div')
      document.body.append(element)
      yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(Effect.provide(Layer.provideMerge(ThreadPanelPart.layer, kernel)))
      const conversation = yield* appeared(element, '[data-timeline-island] #messages')
      const notes = new File(['# Build log\nall green\n'], 'notes.md', { type: 'text/markdown' })
      // happy-dom's DragEvent drops its `dataTransfer` and its DataTransfer lists MIME types, not `Files`: the event carries
      // the file drag a browser reports (`attachments.system.test.ts` drives the real one in Chromium).
      const drag = (type: 'dragenter' | 'dragleave' | 'drop') => {
        const event = new DragEvent(type, { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [notes], items: [], dropEffect: 'none', getData: () => '' } })
        conversation.dispatchEvent(event)
      }

      assert.isNull(element.querySelector('[data-part="drop-overlay"]'), 'no overlay before a drag')
      drag('dragenter')
      // Claude.ai's and DSH's drop mask, scoped to this panel: two threads side by side each say where their drop goes.
      assert.match((yield* appeared(element, '[data-thread-panel="t1"] [data-part="drop-overlay"]')).textContent ?? '', /Drop to attach/)
      drag('drop')
      yield* appeared(element, '[data-part="composer-attachments"] [data-part="pending-file"]', /notes\.md/)
      assert.isNull(element.querySelector('[data-part="drop-overlay"]'), 'the overlay leaves with the drop')
      element.remove()
      // The composer kept the file as t1's draft (`draft-store.ts`); the suite shares one storage, so the next file's t1 starts empty.
      Drafts.keep('t1', { draft: '', pending: [], place: null, sent: null })
      assert.isNull(Drafts.read('t1'))
    }).pipe(Effect.scoped),
  )
})
