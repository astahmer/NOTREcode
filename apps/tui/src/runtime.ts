import type { Connection } from '@notrecode/sdk/client'
import type { TuiLook } from '@notrecode/runtime-contracts/cli-settings'
import type { TuiFeatureActionOutcome as ActionOutcome } from '@notrecode/cli-plugin/tui'
import { TerminalTitle, type StatusLineSetting, type TerminalTitleSetting } from '@notrecode/runtime-contracts/status-line'
import type { UiController } from '@notrecode/ui-control'
import { Deferred, Effect, Fiber, Queue, type Schema, Stream } from 'effect'
import * as Terminal from 'effect/Terminal'
import type * as Commands from './app/commands.ts'
import { FeatureRegistry } from './app/features/index.ts'
import { Layout } from './app/layout.ts'
import { step } from './app/loop.ts'
import { type Command, type Model, type Msg, type TuiKeymapBinding, TuiModel } from './app/model.ts'
import { MODEL_VERSION } from './app/model-version.ts'
import { type Copy, Selection } from './app/selection.ts'
import { type TuiAction, TuiActions } from './app/actions.ts'
import { TuiStatusLine } from './app/status-line.ts'
import { monoTheme, themeFor, type Theme, withPalette } from './app/theme.ts'
import { TuiControl } from './app/ui-control.ts'
import type { Next } from './app/update.ts'
import type { EditorOutcome } from './editor.ts'
import { type Frame, type Hit, view } from './app/view.ts'
import { Canvas } from './render/screen.ts'
import { attemptSwap, type HotCandidate, type Running, reasonOf } from './hot/swap.ts'
import { makeInputDecoder } from './input/keys.ts'
import { makeRawDecoder } from './input/raw.ts'
import { type Cursor, Paint } from './render/paint.ts'
import type { Screen } from './render/screen.ts'
import type { ColorDepth } from './render/style.ts'

export interface TuiOptions {
  /** Where every call goes: `connectLocal(...).effect`, `connect(url, { token })` then `.effect`, or `kernelConnection`. */
  readonly connection: Connection
  /**
   * What the status line calls the server; defaults to the connection's channel. `notre tui` attached to this
   * installation's own daemon passes `local`: the transport is remote, the server is not.
   */
  readonly place?: 'local' | 'remote'
  /** Color depth of the terminal. `none` also switches to the monochrome theme. */
  readonly color: ColorDepth
  /**
   * SGR mouse reporting (1000 + 1006): the wheel scrolls, clicks focus, select and press. On by default (`tui.mouse`); the
   * terminal's own selection then needs a modifier (shift+drag in most terminals). Turned off again on exit.
   */
  readonly mouse?: boolean
  /** `tui.statusItems`: the status items offered hidden that this status line draws anyway (the sharing chip). */
  readonly statusItems?: ReadonlyArray<string>
  /** `tui.statusLine`: the ordered items and optional command; unset keeps the default items. */
  readonly statusLine?: StatusLineSetting | null
  /** `tui.terminalTitle`: the ordered terminal title items; unset or empty writes no title. */
  readonly terminalTitle?: TerminalTitleSetting | null
  /** `tui.look`: the frame, marks, tool rows, approval and footer it draws; unset is the panes look. */
  readonly look?: TuiLook
  /** The resolved `tui` keymap a pack or person set; unset binds only the terminal's own keys. */
  readonly keymap?: ReadonlyArray<TuiKeymapBinding>
  /** The project folder the terminal acts on, when the entry knows it. */
  readonly project?: string | null
  /** The person's home folder: the welcome block writes a project under it as `~/…`. */
  readonly home?: string | null
  /** The `notre` build running this terminal, which the welcome block names. */
  readonly version?: string
  /** `tui.composer.vim`: start with modal Vim editing in the composer; `/vim` toggles it live. */
  readonly vim?: boolean
  /** `cli.defaultInterface`: the next-launch preference `/tui` reads and rewrites (`repl` or `tui`); null before it is known. */
  readonly interfaceMode?: 'repl' | 'tui' | null
  /**
   * Raw stdin chunks, read by `notre tui`'s entry points (`processInput`). Tests and embedders leave it out and feed the
   * `Terminal` service instead; the raw path is what parses kitty, modifyOtherKeys and legacy key sequences.
   */
  readonly input?: Stream.Stream<string>
  readonly theme?: Theme
  /**
   * Code candidates: a newer module set for the screens, offered while the running one keeps serving. Each is validated
   * by drawing one frame off-screen before it swaps, so a module that throws never replaces what works.
   */
  readonly hot?: Stream.Stream<HotCandidate>
  /**
   * How many messages a swapped module set serves before it becomes permanent: a defect in that window reverts to the
   * replaced code and replays them through it. Default 8, counted in messages so a test needs no clock to reach it.
   */
  readonly hotProbation?: number
  /** Every frame drawn, with the model it shows and the bytes written (tests, recordings, startup measurement). */
  readonly onFrame?: (frame: Frame, model: Model, bytes: string) => Effect.Effect<void>
  /**
   * Every message the loop queues, with where it came from: `input` for what the user did (keys, pastes, clicks, a
   * resize, the input closing), `generated` for what an operation or a subscription answered. A recording writes the
   * two as different records (`ui-input` against `witness`), so a replay injects the first and checks the second
   * instead of dispatching an answer twice (`@notrecode/replay`).
   */
  readonly onMessage?: (msg: Msg, origin: 'input' | 'generated') => Effect.Effect<void>
  /** Called after the OSC 52 bytes for a copied selection were written (tests, recordings). */
  readonly onCopy?: (text: string) => Effect.Effect<void>
  /**
   * The terminal as a controller, once the loop publishes it: what `tui.tools` and `tui.call` are answered by, so a test
   * or a recording reads the same commands, frame and log a paired agent reaches.
   */
  readonly onControl?: (control: UiController) => Effect.Effect<void>
  /**
   * `ctrl+g`: the person's own editor, opened on the draft (`processEditor` binds it to this process's terminal). Left
   * out, the key says the session has no editor; a test or an embedder passes its own.
   */
  readonly editor?: (text: string) => Effect.Effect<EditorOutcome>
}

/** One request the pairing channel wakes the loop with, answered once the loop applied it and drew the frame. */
type Ask =
  /** The Messages a paired call's command sends: the controller decided the command, the loop runs the update. */
  | { readonly _tag: 'Apply'; readonly messages: ReadonlyArray<Msg>; readonly reply: Deferred.Deferred<void> }
  /** An action the catalogue declares and no command covers yet: run exactly as the person's own key would be. */
  | {
      readonly _tag: 'Action'
      readonly action: TuiAction
      readonly input: Schema.Json
      readonly reply: Deferred.Deferred<ActionOutcome>
    }

/** What wakes the loop: a message the app answers, a code candidate to swap in, or a paired call to answer. */
type Signal =
  | { readonly _tag: 'Message'; readonly msg: Msg }
  | { readonly _tag: 'Hot'; readonly candidate: HotCandidate }
  /** A paired call a terminal answers: it wakes the loop the way a key does, because it runs the same update. */
  | { readonly _tag: 'Ask'; readonly ask: Ask }

/**
 * The full-screen TUI: an Elm-style loop over `effect/Terminal`. Input, resizes, kernel answers and subscription events
 * are messages; `Update.apply` (pure) turns each batch into a model and commands; `view` (pure) draws the model into a cell
 * grid; `Paint.frame` writes only the cells that changed since the last frame. Every read and write is a kernel operation
 * through `connection`, so the same TUI drives a local runtime or a remote server.
 */
export const runTui = (options: TuiOptions): Effect.Effect<void, never, Terminal.Terminal> =>
  Effect.scoped(
    Effect.gen(function* () {
      const terminal = yield* Terminal.Terminal
      const connection = options.connection
      const mouse = options.mouse ?? true
      const theme =
        options.theme ??
        (options.color === 'none' ? monoTheme : withPalette(themeFor({ scheme: 'dark', depth: options.color }), options.look?.palette))
      // Bounded: a flood of deltas makes producers wait for the loop (which drains everything per frame) instead of growing memory.
      const inbox = yield* Queue.bounded<Msg>(4096)
      /** Queues one message, reporting its origin first so a recording writes it ahead of what it triggers. */
      const offer = (origin: 'input' | 'generated') => (msg: Msg) =>
        options.onMessage === undefined
          ? Effect.asVoid(Queue.offer(inbox, msg))
          : Effect.andThen(options.onMessage(msg, origin), Effect.asVoid(Queue.offer(inbox, msg)))
      const emitUser = offer('input')
      /** Every command and subscription of the app code reports through it. */
      const emit = offer('generated')

      const probation = options.hotProbation ?? 8
      /** The code serving the loop: `step` and `view` are read through it, so a swap moves both at once. */
      let serving: Running = { label: 'the built-in screens', modelVersion: MODEL_VERSION, step, view }
      /** The code and the model a swap replaced, until its probation ends: a defect in that window reverts to them. */
      let replaced: { readonly running: Running; readonly model: Model } | undefined
      let probationLeft = 0
      /** What the swapped code served, replayed through the replaced `step` on a revert so no key is lost. */
      let served: Array<Msg> = []
      const hotCandidates = options.hot === undefined ? undefined : yield* Queue.unbounded<HotCandidate>()
      if (options.hot !== undefined && hotCandidates !== undefined)
        yield* options.hot.pipe(
          Stream.runForEach(candidate => Queue.offer(hotCandidates, candidate)),
          Effect.forkScoped,
        )

      const columns = yield* terminal.columns
      const rows = yield* terminal.rows
      let model: Model = {
        ...TuiModel.initial({
          width: columns > 0 ? columns : 80,
          height: rows > 0 ? rows : 24,
          channel: connection.channel,
          place: options.place,
          vim: options.vim ?? false,
          interfaceMode: options.interfaceMode ?? null,
        }),
        statusLine: options.statusLine ?? null,
        terminalTitle: options.terminalTitle ?? null,
        look: options.look ?? {},
        keymap: options.keymap ?? [],
        panes: { intent: options.look?.startPane === 'transcript' ? 'transcript' : 'auto' },
        project: options.project ?? null,
        home: options.home ?? null,
        version: options.version ?? '',
      }

      yield* Effect.acquireRelease(terminal.display(Paint.enter({ mouse })).pipe(Effect.ignore), () =>
        terminal.display(Paint.exit({ mouse })).pipe(Effect.ignore),
      )

      if (options.input !== undefined) {
        const decodeRaw = makeRawDecoder()
        yield* options.input.pipe(
          Stream.runForEach(chunk => Effect.forEach(decodeRaw.push(chunk), event => emitUser({ _tag: 'Input', event }), { discard: true })),
          Effect.andThen(emitUser({ _tag: 'InputEnded' })),
          Effect.forkScoped,
        )
      } else {
        const decode = makeInputDecoder()
        const input = yield* terminal.readInput
        yield* Stream.fromQueue(input).pipe(
          Stream.runForEach(entry => Effect.forEach(decode(entry), event => emitUser({ _tag: 'Input', event }), { discard: true })),
          Effect.andThen(emitUser({ _tag: 'InputEnded' })),
          Effect.forkScoped,
        )
      }
      const sizes = yield* terminal.size
      yield* Stream.fromQueue(sizes).pipe(
        Stream.runForEach(size => (size.columns > 0 && size.rows > 0 ? emitUser({ _tag: 'Resized', width: size.columns, height: size.rows }) : Effect.void)),
        Effect.forkScoped,
      )

      const running = new Map<string, Fiber.Fiber<void>>()
      const reconcile = (subscriptionStream: typeof Commands.subscriptionStream) =>
        Effect.gen(function* () {
          const wanted = TuiModel.subscriptions(model)
          const keys = new Set(wanted.map(subscription => subscription.key))
          const stale = [...running].filter(([key]) => !keys.has(key))
          for (const [key] of stale) running.delete(key)
          yield* Effect.forEach(stale, ([, fiber]) => Fiber.interrupt(fiber), { concurrency: 'unbounded', discard: true })
          const fresh = wanted.filter(subscription => !running.has(subscription.key))
          const forked = yield* Effect.forEach(fresh, subscription => Effect.forkScoped(Stream.runForEach(subscriptionStream(connection, subscription), emit)))
          fresh.forEach((subscription, index) => {
            const fiber = forked[index]
            if (fiber !== undefined) running.set(subscription.key, fiber)
          })
        })

      let lastScreen: Screen | undefined
      let lastTitle: string | null = null
      let hits: ReadonlyArray<Hit> = []
      let previousCursor: Cursor = null
      let pendingCopy: Copy | undefined
      const render = () =>
        Effect.gen(function* () {
          let frame: Frame
          try {
            frame = serving.view(model, theme)
          } catch (failure) {
            // A defect in a swapped view is what probation exists for: the replaced code draws again, tail replayed.
            yield* revert(failure)
            frame = serving.view(model, theme)
          }
          const bytes = Paint.frame({ previous: lastScreen, next: frame.screen, depth: options.color, cursor: frame.cursor, previousCursor })
          if (bytes !== '') yield* terminal.display(bytes).pipe(Effect.ignore)
          const title = TerminalTitle.render({ setting: model.terminalTitle, session: TuiStatusLine.session(model) })
          if (title !== lastTitle) {
            // An unset or empty terminalTitle writes nothing; clearing a title this terminal wrote clears it once.
            if (title !== null) yield* terminal.display(TerminalTitle.sequence(title)).pipe(Effect.ignore)
            else if (lastTitle !== null) yield* terminal.display(TerminalTitle.sequence('')).pipe(Effect.ignore)
            lastTitle = title
          }

          lastScreen = frame.screen
          hits = frame.hits
          previousCursor = frame.cursor
          return { frame, bytes }
        })
      const draw = () =>
        Effect.gen(function* () {
          const drawn = yield* render()
          if (pendingCopy !== undefined) {
            const timeline = Layout.of(model).timeline
            const text = Selection.copied(drawn.frame.screen, pendingCopy, {
              x: timeline.x + 1,
              y: timeline.y + 1,
              width: timeline.width - 2,
              height: timeline.height - 2,
            })
            pendingCopy = undefined
            if (text !== '') {
              yield* terminal.display(Paint.copy(text)).pipe(Effect.ignore)
              if (options.onCopy !== undefined) yield* options.onCopy(text)
            }
          }
          if (options.onFrame !== undefined) yield* options.onFrame(drawn.frame, model, drawn.bytes)
        })

      yield* draw()
      // The kernel contracts and the transport load after the first frame: drawing never waits for them.
      const commands = yield* Effect.promise(() => import('./app/commands.ts'))
      const runCommand = commands.runCommand
      const subscriptionStream = commands.subscriptionStream

      /** Offers a candidate: it swaps only once its `view` drew a frame off-screen without throwing. */
      const swapIn = (candidate: HotCandidate) =>
        Effect.gen(function* () {
          const outcome = attemptSwap({ candidate, running: serving, model, theme })
          if (outcome._tag === 'Kept') return yield* emit({ _tag: 'Failed', message: outcome.banner })
          replaced = { running: serving, model }
          serving = outcome.running
          model = outcome.model
          probationLeft = probation
          served = []
          // One full repaint: the new code's first frame owes nothing to the one the replaced code drew.
          lastScreen = undefined
          // Another model version rebuilt the model from `TuiModel.initial`: everything it showed is re-read.
          if (outcome.carried) yield* Effect.forkScoped(runCommand(connection, { _tag: 'Connect' }, emit))
        })

      /**
       * Puts the replaced code back and replays what the swapped code served through it, so the key it failed on is
       * applied by the code that works. Once probation ended there is nothing to go back to: the defect surfaces.
       */
      // What a swapped module threw comes from user code: any value can arrive, and only its message is read.
      // oxlint-disable-next-line antislop/no-unknown-parameters
      const revert = (failure: unknown) =>
        Effect.gen(function* () {
          const label = serving.label
          probationLeft = 0
          if (replaced === undefined) {
            served = []
            return yield* Effect.die(failure)
          }
          serving = replaced.running
          model = replaced.model
          replaced = undefined
          lastScreen = undefined
          // Bounded by probation: every message the swapped code served, replayed through the code that works.
          for (const message of served) {
            const next = serving.step(model, message, hits)
            model = next.model
            if (next.copy !== undefined) pendingCopy = next.copy
            yield* runNext(next.commands)
          }
          served = []
          yield* emit({ _tag: 'Failed', message: `reverted ${label}: ${reasonOf(failure)}` })
        })

      /**
       * The draft in the person's editor, run inline: the loop leaves the alternate screen, the editor owns the terminal,
       * and the loop takes it back and repaints whole. Nothing is drawn in between, since a frame painted under vi
       * corrupts both screens.
       */
      const editDraft = (text: string) =>
        Effect.gen(function* () {
          const editor = options.editor
          if (editor === undefined) return yield* emit({ _tag: 'Notice', text: 'ctrl+g needs a terminal: this session has no editor to open' })
          yield* terminal.display(Paint.exit({ mouse })).pipe(Effect.ignore)
          const outcome = yield* editor(text)
          yield* terminal.display(Paint.enter({ mouse })).pipe(Effect.ignore)
          lastScreen = undefined
          yield* outcome._tag === 'Edited'
            ? emit({ _tag: 'DraftEdited', text: outcome.text })
            : emit({ _tag: 'Notice', text: `${outcome.message} ${outcome.hint}` })
        })

      /**
       * Runs the commands one update asked for. An editor runs inline: it owns the terminal until it exits, so no frame
       * may be painted while it is up. Everything else forks, as it always has.
       */
      const runNext = (commands: ReadonlyArray<Command>) =>
        Effect.forEach(
          commands,
          command =>
            command._tag === 'EditDraft'
              ? editDraft(command.text)
              : Effect.asVoid(Effect.forkScoped(runCommand(connection, command, emit, { statusItems: options.statusItems }))),
          { discard: true },
        )

      /** One message through the code serving the loop, then the probation it counts towards. */
      const applyMessage = (msg: Msg) =>
        Effect.gen(function* () {
          // A resize can reflow what the terminal shows: repaint everything instead of trusting the last frame.
          if (msg._tag === 'Resized') lastScreen = undefined
          const onProbation = probationLeft > 0
          if (onProbation) served.push(msg)
          let next: Next
          try {
            next = serving.step(model, msg, hits)
          } catch (failure) {
            yield* revert(failure)
            return
          }
          model = next.model
          if (next.copy !== undefined) pendingCopy = next.copy
          yield* runNext(next.commands)
          if (onProbation === false) return
          probationLeft -= 1
          // Served its probation: the swap is permanent, and nothing is left to replay it from.
          if (probationLeft === 0) {
            replaced = undefined
            served = []
          }
        })

      /** What a queue holds right now, never waiting: the loop drains a burst into one batch. */
      const ready = <A>(queue: Queue.Queue<A>): Effect.Effect<ReadonlyArray<A>> =>
        Effect.suspend((): Effect.Effect<ReadonlyArray<A>> => (Queue.sizeUnsafe(queue) === 0 ? Effect.succeed([]) : Queue.takeAll(queue)))
      const hotSignal: Effect.Effect<Signal> =
        hotCandidates === undefined ? Effect.never : Queue.take(hotCandidates).pipe(Effect.map(candidate => ({ _tag: 'Hot' as const, candidate })))

      const asks = yield* Queue.bounded<Ask>(4)
      /**
       * What a paired call leaves behind, applied exactly as the person's own key would be: the controller decided the
       * Messages, the loop's own `applyMessage` runs them, and the answer is the frame it drew afterwards.
       */
      const answerAsk = (ask: Ask) =>
        Effect.gen(function* () {
          if (ask._tag === 'Apply') {
            yield* Effect.forEach(ask.messages, applyMessage, { discard: true })
            yield* render()
            yield* Deferred.succeed(ask.reply, undefined)
            return
          }
          const action = ask.action
          if (action.kind === 'read') {
            yield* Deferred.succeed(ask.reply, { text: action.read(serving.view(model, theme)) })
            return
          }
          const messages = action.messages(ask.input, model)
          if (typeof messages === 'string') {
            yield* Deferred.succeed(ask.reply, { reason: messages })
            return
          }
          yield* Effect.forEach(messages, applyMessage, { discard: true })
          const drawn = yield* render()
          yield* Deferred.succeed(ask.reply, { text: Canvas.toPlainText(drawn.frame.screen) })
        })

      /**
       * The Messages a command sends, applied by the loop and answered once the frame is drawn: the pairing fiber owns the
       * connection and the controller, never the model, so the sequencing stays the loop's own.
       */
      const dispatch = (messages: ReadonlyArray<Msg>) =>
        Effect.gen(function* () {
          const reply = yield* Deferred.make<void>()
          yield* Queue.offer(asks, { _tag: 'Apply', messages, reply })
          return yield* Deferred.await(reply)
        })

      /**
       * Runs one action of the catalogue that no command covers yet -- the frame read and the three row tools -- and
       * answers with what the terminal shows: the same path the finished chunk left, until each of them is a command.
       */
      const invoke = (request: { readonly action: string; readonly input: Schema.Json }) =>
        Effect.gen(function* () {
          const action = TuiActions.of(request.action)
          if (action === undefined) {
            const unknown: ActionOutcome = {
              reason: `unknown action ${request.action}: this terminal offers ${TuiActions.list.map(entry => entry.name).join(', ')}`,
            }
            return unknown
          }
          const reply = yield* Deferred.make<ActionOutcome>()
          yield* Queue.offer(asks, { _tag: 'Action', action, input: request.input, reply })
          return yield* Deferred.await(reply)
        })

      /** The frame on screen as text: what a call answered through the controller leaves the person looking at. */
      const drawn = () => Effect.sync(() => (lastScreen === undefined ? '' : Canvas.toPlainText(lastScreen)))

      /** The terminal as a controller: one command vocabulary for a key, the palette and a paired agent alike. */
      const control = yield* TuiControl.make({ model: () => model, commands: TuiControl.commands, dispatch })
      if (options.onControl !== undefined) yield* options.onControl(control)

      /** One `tui.offers` follow per live lease: a new lease (a generation, a re-pair) replaces the one before it. */
      let paired: { readonly pairing: string; readonly fiber: Fiber.Fiber<void> } | undefined
      const reconcilePairing = () =>
        Effect.gen(function* () {
          const pairing = model.pairing?.id
          if (pairing === paired?.pairing) return
          if (paired !== undefined) yield* Fiber.interrupt(paired.fiber)
          paired = undefined
          const entry = FeatureRegistry.ofKind('lease')[0]
          if (pairing === undefined || entry === undefined) return
          const fiber = yield* Effect.forkScoped(
            Effect.gen(function* () {
              // A module that will not load ends the loop where it would have started: the banner already names it.
              const lease = yield* FeatureRegistry.load(entry.feature).pipe(
                Effect.map(spec => spec.lease),
                Effect.orElseSucceed(() => undefined),
              )
              if (lease === undefined) return
              yield* lease.loop({ connection, pairing, control, describe: () => TuiActions.describe(), invoke, drawn }).pipe(Effect.ignore)
            }),
          )
          paired = { pairing, fiber }
        })

      yield* Effect.forkScoped(runCommand(connection, { _tag: 'Connect' }, emit))

      while (!model.quit) {
        const signal = yield* Effect.raceFirst(
          Effect.raceFirst(Queue.take(inbox).pipe(Effect.map(msg => ({ _tag: 'Message' as const, msg }))), hotSignal),
          Queue.take(asks).pipe(Effect.map(ask => ({ _tag: 'Ask' as const, ask }))),
        )
        // A swap happens between batches only: the code serving the batch finishes it before the new code reads the
        // model, and the newest candidate is the one that runs.
        const candidates = signal._tag === 'Hot' ? [signal.candidate] : []
        if (hotCandidates !== undefined) candidates.push(...(yield* ready(hotCandidates)))
        for (const candidate of candidates) yield* swapIn(candidate)

        const batch = signal._tag === 'Message' ? [signal.msg, ...(yield* ready(inbox))] : yield* ready(inbox)
        yield* Effect.forEach(batch, applyMessage, { discard: true })
        const asked = signal._tag === 'Ask' ? [signal.ask, ...(yield* ready(asks))] : yield* ready(asks)
        for (const ask of asked) yield* answerAsk(ask)
        if (model.quit) {
          // A fork starts on the scheduler, after the loop suspends: a command a message asked for since the loop last
          // waited has not run yet, and closing the scope now would interrupt it before it made its call -- a recording
          // would then hold the message without the call a replay folds from it. One yield lets every such fork reach
          // its first call, since the scheduler runs them before this fiber resumes.
          yield* Effect.yieldNow
          break
        }
        yield* reconcile(subscriptionStream)
        yield* reconcilePairing()
        yield* draw()
      }
      // A lease dies with the terminal that opened it: revoked explicitly so the kernel forgets it now, not in five
      // minutes, and quietly, because an exit never waits on the network.
      if (model.pairing !== null) {
        const feature = FeatureRegistry.ofKind('lease')[0]?.feature
        if (feature !== undefined) yield* runCommand(connection, { _tag: 'PairClose', pairing: model.pairing.id, feature }, emit)
      }
    }),
  )
