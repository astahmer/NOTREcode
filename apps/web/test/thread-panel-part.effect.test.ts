// @vitest-environment happy-dom
import { Command, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import type { ApprovalView } from '@notrecode/runtime-contracts/ui'
import { pageApprovalViews } from '@notrecode/web-plugin/approval-views'
import { Effect, Layer, Schema, Stream } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { KernelClient } from '../src/web/kernel-client.ts'
import { showThread, ThreadPanelMessage, ThreadPanelModel, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { RunControlMessage } from '@notrecode/runs/web/run-control-part'
import { messagesWatch, ThreadNotFound } from '@notrecode/threads/contracts'
import { openThread, ThreadViewMessage, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import type { SceneFixtureEntry, SceneReply } from '@notrecode/web-testing/scenes/contracts'
import { Drafts } from '@notrecode/threads/web/draft-store'
import { StripFold } from '@notrecode/web-plugin/strip-fold'
import { threadHeaderChannels } from '@notrecode/web-plugin/thread-header-channels'
import { ThreadRegions } from '@notrecode/threads/web/thread-regions'
import { appeared } from '@notrecode/web-testing/appeared'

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
const hostWith = (name: string, seed: (model: ThreadPanelModel) => ThreadPanelModel, phone = false) =>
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
            h.button
              .attr('id', 'discard-pages')
              .attr('data-limit', String(model.threadView.recentThreads))
              .on(
                'click',
                HostMessage.Panel({
                  message: ThreadPanelMessage.GotThreadViewMessage({
                    message: ThreadViewPart.preferencesOf({ recentThreads: 0, toolCalls: undefined, busyEnter: undefined, fontSize: undefined }),
                  }),
                }),
              )
              .children('Discard previous pages'),
            // What `page.thread.status` and its key send.
            h.button
              .attr('id', 'toggle-status')
              .on('click', HostMessage.Panel({ message: ThreadPanelMessage.ToggledStatus({ opener: '' }) }))
              .children('Status'),
            h.button
              .attr('id', 'chose-gamma')
              .on(
                'click',
                HostMessage.Panel({ message: ThreadPanelMessage.GotThreadViewMessage({ message: ThreadViewMessage.ChoseFolder({ project: '/srv/gamma' }) }) }),
              )
              .children('Choose gamma'),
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
        // `threadControls` draws the folder and auto-retry in one place: this host keeps them in the row, so its meter line is empty.
        region: (name, core) =>
          h.div
            .attr('data-ui-region', name)
            .children(
              Object.entries(name === ThreadRegions.composerMeter ? {} : core).map(([id, draw]) => h.div.key(id).attr('data-ui-item', id).children(draw())),
            ),
        panel,
        // The shell hands the bar the listed title and whether this page is a phone's; these tests draw neither door.
        phone,
        title: model.threadView.title,
        wrap: message => HostMessage.Panel({ message }),
      }),
  })

const Host = hostWith('ThreadPanelHost', model => model)

type Settings = Readonly<Record<string, boolean | string>>

const newPageSettings = (heading: boolean, tint: boolean) => ({ 'threads.newPageHeading': heading, 'threads.newPageTint': tint })

/** `config.values` as the server answers it: every setting this page's views draw, by key and value only. */
const answerSettings =
  (settings: Settings) =>
  (operation: string): SceneReply | undefined =>
    operation === 'config.values' ? { ok: true, output: { values: { ...settings } } } : undefined

const alphaPicture = 'data:image/png;base64,iVBORw0KGgo='

/** `projects.list` naming alpha with its picture; gamma is a folder it does not name. */
const projectPictures: ReadonlyArray<SceneFixtureEntry> = [
  {
    operation: 'projects.list',
    reply: {
      ok: true,
      output: {
        projects: [
          {
            path: '/srv/alpha',
            name: 'alpha',
            addedAt: null,
            lastUsedAt: 1,
            threads: 1,
            position: null,
            image: alphaPicture,
            imageSource: 'set',
            pinnedAt: null,
            archivedAt: null,
          },
        ],
      },
    },
  },
]

/** A new-thread page (`threadId: ''`) on the chosen folder. */
const newPageHost = (name: string, project: string, phone = false) =>
  hostWith(name, model => ({ ...model, threadView: { ...model.threadView, threadId: '', title: '', project } }), phone)

/** What `workspaces.startOptions` answers for alpha: a jj folder that starts in the folder or a new workspace. */
const startOptions = (mode: 'folder' | 'workspace', base: string): SceneFixtureEntry => ({
  operation: 'workspaces.startOptions',
  input: { project: '/srv/alpha' },
  reply: {
    ok: true,
    output: {
      project: '/srv/alpha',
      vcs: 'jj',
      bases: [{ base: 'main', name: 'main', remote: null, date: null, author: '', description: '' }],
      workspaces: [],
      base,
      checkout: 'main',
      mode,
    },
  },
})

const styleProperty = (node: Element | null, name: string): string => (node instanceof HTMLElement ? node.style.getPropertyValue(name) : '')

const NewPageOffHost = newPageHost('ThreadPanelNewPageOffHost', '/srv/alpha')
const NewPageOnHost = newPageHost('ThreadPanelNewPageOnHost', '/srv/alpha')
const NewPageHeadingOnlyHost = newPageHost('ThreadPanelNewPageHeadingOnlyHost', '/srv/alpha')
const NewPageNoProjectHost = newPageHost('ThreadPanelNewPageNoProjectHost', '')
const NewPagePhoneHost = newPageHost('ThreadPanelNewPagePhoneHost', '/srv/alpha', true)

/** An open thread of project alpha, for the header's `project / title` crumb a stripless layout shows. */
const crumbHost = (name: string, phone: boolean) =>
  hostWith(name, model => ({ ...model, phoneProject: { thread: model.threadView.threadId, project: '/srv/alpha', image: null } }), phone)
const CrumbHost = crumbHost('ThreadPanelCrumbHost', false)
const CrumbPhoneHost = crumbHost('ThreadPanelCrumbPhoneHost', true)

/** `threads.phoneHeader: 'project'` answered for an open thread's phone panel. */
const phoneHeaderProject = { 'threads.phoneHeader': 'project' }
const OpenPhoneHost = hostWith('ThreadPanelOpenPhoneHost', model => ({ ...model, phoneHeader: 'project' }), true)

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

const mountWith = (host: typeof FailedHost, scene: string, fixtures: ReadonlyArray<SceneFixtureEntry> = [], settings: Settings = {}) =>
  Effect.gen(function* () {
    const kernel = Layer.succeed(KernelClient, KernelClient.of((yield* SceneKernel.make({ scene, fixtures, call: answerSettings(settings) })).client))
    const element = document.createElement('div')
    document.body.append(element)
    yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
    yield* BrowserHost.mountEffect(host, {}, element, { head: false }).pipe(Effect.provide(Layer.provideMerge(ThreadPanelPart.layer, kernel)))

    return element
  })

// The tests that read settings run on the live clock: the page waits a moment to join its views' reads into one.
describe('the thread panel part drawn by an Effect UI host', () => {
  const dot = { name: 'dot.txt', mediaType: 'text/plain', size: 1, dataUrl: 'data:text/plain;base64,Lg==' }
  const row = {
    id: 'm1',
    thread: 't1',
    seq: 1,
    parts: [{ _tag: 'Text' as const, text: 'Selected words' }],
    author: { id: 'local', kind: 'human' as const, installation: null },
    onBehalfOf: null,
    correlationId: 'c1',
    at: 0,
  }
  const returnToDraft = (id: string) => {
    const start = { ...openThread(ThreadViewPart.init().model, id, id, undefined), messages: [{ ...row, thread: id }], recentThreads: 0, pending: [dot] }
    const edited = ThreadViewPart.update(start, ThreadViewMessage.UpdatedDraft({ value: 'unsent' })).model
    const away = openThread(edited, 'away', 'away', undefined)
    assert.deepStrictEqual(away.recent, [])
    return openThread(away, id, id, undefined)
  }

  it('keeps unsent words when the page is evicted', () => {
    assert.strictEqual(returnToDraft('evicted-words').draft, 'unsent')
  })

  it('keeps attached bytes when the page is evicted', () => {
    assert.deepStrictEqual(returnToDraft('evicted-files').pending, [dot])
  })

  it.effect('keeps the active text selection while discarding previous pages', () =>
    Effect.gen(function* () {
      const host = hostWith('SelectionHost', model => ({
        ...model,
        threadView: {
          ...model.threadView,
          messages: [row],
          recent: [{ threadId: 'old', messages: [{ ...row, thread: 'old' }], earlier: null, later: null, thumbs: {} }],
        },
      }))
      const element = yield* mountWith(host, 'thread-panel-selection')
      const message = yield* appeared(element, '#messages [data-message-id]')
      const selection = document.getSelection()
      assert.isNotNull(selection)
      selection.selectAllChildren(message)
      const words = selection.toString()
      assert.include(words, 'Selected words')
      const discard = yield* appeared(element, '#discard-pages')
      assert.instanceOf(discard, HTMLElement)
      discard.click()
      yield* appeared(element, '#discard-pages[data-limit="0"]')
      assert.strictEqual(selection.toString(), words)
      selection.removeAllRanges()
    }).pipe(Effect.scoped),
  )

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

  // ^r7wdgkbn: a kept link to a purged thread drew an empty thread with a CLI hint and a composer.
  it.effect('a thread the server does not have is a page that says so, with a way on and nothing to type into', () =>
    Effect.gen(function* () {
      const scene = (yield* SceneKernel.make({ scene: 'thread-panel-missing', fixtures: [] })).client
      const refusing = KernelClient.of({
        ...scene,
        stream: (operation, input, options) =>
          operation.id === messagesWatch.id
            ? // SAFETY: this is `messages.watch` by its id, whose declared errors include ThreadNotFound; the generic signature cannot tell.
              (Stream.fail(new ThreadNotFound({ thread: 't1', hint: 'check the id' })) as never)
            : scene.stream(operation, input, options),
      })
      const element = document.createElement('div')
      document.body.append(element)
      yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
      yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(
        Effect.provide(Layer.provideMerge(ThreadPanelPart.layer, Layer.succeed(KernelClient, refusing))),
      )
      const page = yield* appeared(element, '[data-thread-missing]')
      assert.match(page.textContent ?? '', /Thread not found/u)
      assert.notMatch(element.textContent ?? '', /check the id|notre /u, 'no command-line hint')
      assert.deepStrictEqual(
        [...page.querySelectorAll('button')].map(button => button.textContent),
        ['New thread', 'Show threads'],
      )
      assert.isNull(element.querySelector('[data-part="composer-card"]'), 'nothing to type into')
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

  it.effect('a band button opens Status in its own panel and asks that panel’s strip open; the person’s later fold stays', () =>
    Effect.gen(function* () {
      const kernel = Layer.succeed(KernelClient, KernelClient.of((yield* SceneKernel.make({ scene: 'thread-panel-band-button', fixtures: [] })).client))
      const run = (step: ReturnType<typeof ThreadPanelPart.update>) =>
        Effect.gen(function* () {
          for (const command of step.commands) if (command._tag === 'Effect') yield* command.effect
        }).pipe(Effect.provide(Layer.provideMerge(ThreadPanelPart.layer, kernel)))
      StripFold.forgetPage()
      globalThis.localStorage.clear()
      const base = showThread(ThreadPanelPart.init().model, { threadId: 't1', title: 'Fix login', choice: undefined, runId: '' })
      const first = ThreadPanelPart.update(base, ThreadPanelMessage.OpenedBand({ opener: 'band-1', strip: 'subagents', panel: 'p1', thread: 't1' }))
      yield* run(first)
      assert.isTrue(first.model.status.open)
      assert.strictEqual(first.model.status.opener, 'band-1')
      assert.isTrue(StripFold.mount('subagents', [{ panel: 'p1', thread: 't1' }]))
      const second = ThreadPanelPart.update(base, ThreadPanelMessage.OpenedBand({ opener: 'band-2', strip: 'subagents', panel: 'p2', thread: 't1' }))
      yield* run(second)
      assert.isTrue(second.model.status.open, 'the other panel opens its own Status')
      assert.isTrue(StripFold.mount('subagents', [{ panel: 'p2', thread: 't1' }]), 'and its own strip is open there too')
      StripFold.press('subagents', [{ panel: 'p1', thread: 't1' }], false)
      assert.isFalse(StripFold.mount('subagents', [{ panel: 'p1', thread: 't1' }]), 'the person’s later fold wins')
    }),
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

  it.live('an open thread’s heading carries its project crumb on a desktop, and a phone heading names the thread alone', () =>
    Effect.gen(function* () {
      const element = yield* mountWith(CrumbHost, 'thread-panel-crumb')
      const title = yield* appeared(element, '#thread-title', /Fix login$/u)
      const crumb = title.querySelector('[data-part="thread-crumb"]')
      assert.instanceOf(crumb, HTMLElement, 'the heading holds the crumb a stripless layout shows')
      assert.include(crumb.textContent, 'alpha', 'the crumb names the project')
      assert.instanceOf(crumb.querySelector('[data-project-mark]'), HTMLElement, 'the crumb leads with the project mark')
      const phone = yield* mountWith(CrumbPhoneHost, 'thread-panel-crumb-phone')
      const phoneTitle = yield* appeared(phone, '#thread-title', 'Fix login')
      assert.isNull(phoneTitle.querySelector('[data-part="thread-crumb"]'), 'a phone header has its own project line')
    }).pipe(Effect.scoped),
  )

  it.live('a new page with both settings off draws as today: no heading, no mark and no project hue', () =>
    Effect.gen(function* () {
      const element = yield* mountWith(NewPageOffHost, 'thread-panel-new-off', [], newPageSettings(false, false))
      const panel = yield* appeared(element, '[data-thread-panel=""][data-thread-empty="true"]')
      yield* appeared(element, '[data-part="composer-card"]')
      assert.isNull(panel.querySelector('[data-part="new-page-heading"]'), 'no heading when the setting is off')
      assert.isNull(panel.querySelector('[data-project-mark]'), 'no project mark when the heading is off')
      assert.strictEqual(styleProperty(panel, '--project-hue'), '', 'no tint hue when the tint is off')
    }).pipe(Effect.scoped),
  )

  it.live('a new page with the heading and tint on draws the project mark, the project heading and its hue', () =>
    Effect.gen(function* () {
      const element = yield* mountWith(NewPageOnHost, 'thread-panel-new-on', [], newPageSettings(true, true))
      const heading = yield* appeared(element, '[data-part="new-page-heading"] h2', 'What should change in alpha?')
      const panel = heading.closest('[data-thread-panel]')
      assert.instanceOf(panel, HTMLElement)
      assert.include(['H1', 'H2', 'H3', 'H4', 'H5', 'H6'], heading.tagName, 'the heading is a real heading element')
      const mark = heading.parentElement?.querySelector('[data-project-mark]')
      assert.instanceOf(mark, HTMLElement, 'the project mark sits beside the heading')
      assert.strictEqual(mark.textContent, 'AL', 'the mark is the project badge (no picture was read)')
      const hue = styleProperty(mark, '--project-hue')
      assert.notStrictEqual(hue, '', 'the mark takes its hue from `hueOf`')
      assert.strictEqual(styleProperty(panel, '--project-hue'), hue, 'the tint reads the same project hue')
    }).pipe(Effect.scoped),
  )

  it.live('the heading draws the project’s picture once it is read, and the badge of a project that has none', () =>
    Effect.gen(function* () {
      const element = yield* mountWith(NewPageOnHost, 'thread-panel-new-picture', [...projectPictures], newPageSettings(true, true))
      const picture = yield* appeared(element, '[data-part="new-page-heading"] [data-project-mark="icon"] img')
      assert.strictEqual(picture.getAttribute('src'), alphaPicture)
      const chose = element.querySelector('#chose-gamma')
      assert.instanceOf(chose, HTMLElement)
      chose.click()
      yield* appeared(element, '[data-part="new-page-heading"] [data-project-mark="badge"]', 'GA')
    }).pipe(Effect.scoped),
  )

  it.live('a new page without a project says "What should change?" with no mark and no tint', () =>
    Effect.gen(function* () {
      const element = yield* mountWith(NewPageNoProjectHost, 'thread-panel-new-no-project', [], newPageSettings(true, true))
      const heading = yield* appeared(element, '[data-part="new-page-heading"] h2', 'What should change?')
      const panel = heading.closest('[data-thread-panel]')
      assert.instanceOf(panel, HTMLElement)
      assert.isNull(heading.parentElement?.querySelector('[data-project-mark]'), 'no project, no mark')
      assert.strictEqual(styleProperty(panel, '--project-hue'), '', 'no project, no tint')
    }).pipe(Effect.scoped),
  )

  it.live('only the heading on with a project draws the mark but no tint hue on the panel', () =>
    Effect.gen(function* () {
      const element = yield* mountWith(NewPageHeadingOnlyHost, 'thread-panel-new-heading-only', [], newPageSettings(true, false))
      const heading = yield* appeared(element, '[data-part="new-page-heading"] h2', 'What should change in alpha?')
      const panel = heading.closest('[data-thread-panel]')
      assert.instanceOf(panel, HTMLElement)
      assert.instanceOf(heading.parentElement?.querySelector('[data-project-mark]'), HTMLElement)
      assert.strictEqual(styleProperty(panel, '--project-hue'), '', 'the tint setting is off, so no tint hue')
    }).pipe(Effect.scoped),
  )

  it.live('changing the project updates the heading and the tint hue at once, and sending the first message leaves both with the empty state', () =>
    Effect.gen(function* () {
      const element = yield* mountWith(NewPageOnHost, 'thread-panel-new-change-project', [], newPageSettings(true, true))
      const before = yield* appeared(element, '[data-part="new-page-heading"] h2', 'What should change in alpha?')
      const panel = before.closest('[data-thread-panel]')
      assert.instanceOf(panel, HTMLElement)
      const alphaHue = styleProperty(panel, '--project-hue')
      assert.notStrictEqual(alphaHue, '')
      const chose = element.querySelector('#chose-gamma')
      assert.instanceOf(chose, HTMLElement)
      chose.click()
      const after = yield* appeared(element, '[data-part="new-page-heading"] h2', 'What should change in gamma?')
      const gammaHue = styleProperty(panel, '--project-hue')
      assert.notStrictEqual(gammaHue, '', 'the tint hue follows the project')
      assert.notStrictEqual(gammaHue, alphaHue, 'another project has its own hue')
      assert.strictEqual(after.parentElement?.querySelector('[data-project-mark]')?.textContent, 'GA')
      const other = element.querySelector('#show-other')
      assert.instanceOf(other, HTMLElement)
      other.click()
      const shown = yield* appeared(element, '[data-thread-panel="t2"][data-thread-empty="false"]')
      assert.isNull(shown.querySelector('[data-part="new-page-heading"]'), 'the heading leaves with the empty state')
      assert.strictEqual(styleProperty(shown, '--project-hue'), '', 'the tint leaves too')
    }).pipe(Effect.scoped),
  )

  it.live(
    'on a phone the new page with the heading on shows the project picture in its chooser and keeps the machine, with the default works choice out of the row',
    () =>
      Effect.gen(function* () {
        const element = yield* mountWith(
          NewPagePhoneHost,
          'thread-panel-new-phone',
          [...projectPictures, startOptions('folder', '')],
          newPageSettings(true, true),
        )
        const picture = yield* appeared(element, '[data-part="start-bar-row"] [data-project-chip] [data-project-mark="icon"] img')
        assert.strictEqual(picture.getAttribute('src'), alphaPicture)
        yield* appeared(element, '[data-part="start-bar-row"] button[data-start-host]')
        const where = yield* appeared(element, '[data-part="start-bar-row"] button[data-start-where="folder"]')
        assert.isTrue(where.hasAttribute('hidden'), 'In the folder is the default: the works chooser leaves the row')
      }).pipe(Effect.scoped),
  )

  it.live('on a phone with the heading on, a chosen workspace stays on the chooser row', () =>
    Effect.gen(function* () {
      const element = yield* mountWith(NewPagePhoneHost, 'thread-panel-new-phone-workspace', [startOptions('workspace', 'main')], newPageSettings(true, true))
      const where = yield* appeared(element, '[data-part="start-bar-row"] button[data-start-where="workspace"]')
      assert.isFalse(where.hasAttribute('hidden'), 'a workspace that is not the default stays on the row')
      assert.include(where.textContent ?? '', 'New workspace · main')
    }).pipe(Effect.scoped),
  )

  it.live('with the heading off or on a wide page the chooser row draws as today: the folder icon and the works chip in place', () =>
    Effect.gen(function* () {
      const off = yield* mountWith(
        NewPageOffHost,
        'thread-panel-new-phone-off',
        [...projectPictures, startOptions('folder', '')],
        newPageSettings(false, false),
      )
      const offWhere = yield* appeared(off, '[data-part="start-bar-row"] button[data-start-where="folder"]')
      assert.isFalse(offWhere.hasAttribute('hidden'))
      assert.isNull(off.querySelector('[data-part="start-bar-row"] [data-project-chip] [data-project-mark]'), 'no project mark without the heading')
      const wide = yield* mountWith(NewPageOnHost, 'thread-panel-new-wide', [...projectPictures, startOptions('folder', '')], newPageSettings(true, true))
      const wideWhere = yield* appeared(wide, '[data-part="start-bar-row"] button[data-start-where="folder"]')
      assert.isFalse(wideWhere.hasAttribute('hidden'), 'a wide page keeps the works chip in the row')
      assert.isNull(wide.querySelector('[data-part="start-bar-row"] [data-project-chip] [data-project-mark]'), 'only a phone shows the picture in the chooser')
    }).pipe(Effect.scoped),
  )

  it.live('a phone New page with the heading on marks its panel for the quiet controls, and only there', () =>
    Effect.gen(function* () {
      const on = yield* mountWith(NewPagePhoneHost, 'thread-panel-new-quiet-on', [], newPageSettings(true, false))
      yield* appeared(on, '[data-thread-panel=""][data-new-page-choosers]')
      const off = yield* mountWith(NewPageOffHost, 'thread-panel-new-quiet-off', [], newPageSettings(false, false))
      yield* appeared(off, '[data-thread-panel=""][data-thread-empty="true"]')
      assert.isNull(off.querySelector('[data-thread-panel][data-new-page-choosers]'), 'the quiet marker follows the heading setting')
      const wide = yield* mountWith(NewPageOnHost, 'thread-panel-new-quiet-wide', [], newPageSettings(true, true))
      yield* appeared(wide, '[data-thread-panel=""][data-thread-empty="true"]')
      assert.isNull(wide.querySelector('[data-thread-panel][data-new-page-choosers]'), 'a wide page keeps today’s composer')
    }).pipe(Effect.scoped),
  )

  it.live('the phone composer names the quiet placeholder on a New page and an idle open thread', () =>
    Effect.gen(function* () {
      const fresh = yield* mountWith(NewPagePhoneHost, 'thread-panel-new-placeholder', [], newPageSettings(true, true))
      yield* appeared(fresh, '[data-part="composer-editor"][data-quiet-placeholder="Describe it in your words"]')
      const open = yield* mountWith(OpenPhoneHost, 'thread-panel-open-placeholder', [], phoneHeaderProject)
      yield* appeared(open, '[data-part="composer-editor"][data-quiet-placeholder="Reply"]')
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
