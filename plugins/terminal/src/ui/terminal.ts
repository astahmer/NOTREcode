import { pageCode } from '@notrecode/web-plugin/page-part'
import { Command, Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { annotationsAdd } from '@notrecode/annotations/contracts'
import { processesShutdown } from '@notrecode/processes/contracts'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandInstance, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { FocusedThread } from '@notrecode/web-plugin/focused-thread'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { Clock, Duration, Effect, Layer, Match, Option, Queue, Schema, Stream } from 'effect'
import { terminalClose, terminalFollow, terminalInput, terminalList, terminalOpen, terminalResize } from '../contracts.ts'
import { excerptLabel } from './excerpt.ts'

/**
 * The terminal panel (DSH's terminal drawer, VS Code's integrated terminal): a login shell for one thread, drawn by
 * xterm.js, which loads only once this panel mounts. The shell belongs to the processes supervisor, so a reload finds it
 * again by this panel's id and replays its screen. Selecting output offers Add to chat (⌘⇧E / Ctrl+Shift+E), which
 * quotes it into the thread's next message as an annotation, as dshfiles' sidebar terminal does.
 *
 * A panel owns one shell, as a VS Code terminal tab or an iTerm tab does: closing the panel ends it, while a reload, a
 * collapsed dock or a move only detaches from it, as tmux does (owner r33 item 14). The shell is pinned in the panel's
 * params (`key`, `thread`) the first time it opens, so a reload reaches the same one whatever thread is focused then, and
 * two browsers whose layouts reuse a panel id never share or close each other's shell.
 */

export const TerminalMessage = UiSchema.TaggedEnum({
  /**
   * `pin`: the key and thread to keep in the panel's params, `null` when they already hold them. `run`: the code the panel
   * was opened to run (Run in terminal), typed once.
   */
  Opened: {
    name: Schema.String,
    thread: Schema.String,
    pin: Schema.NullOr(Schema.Struct({ key: Schema.String, thread: Schema.String })),
    run: Schema.optionalKey(Schema.String),
  },
  Typed: {},
  /** The shell's screen went quiet after it first printed: its prompt is up, so keys typed now reach it. */
  Settled: {},
  /** `outdated`: an older build's supervisor refused to start the shell, so Restart supervisor is offered. */
  Failed: { message: Schema.String, outdated: Schema.Boolean },
  PressedRestart: {},
  Restarted: {},
  Selected: { text: Schema.String, label: Schema.String },
  RequestedSend: {},
  Sent: { label: Schema.String },
  SendFailed: { message: Schema.String },
  /** What the shell runs in the foreground now (`terminal.follow`'s `Running`): empty at its prompt. */
  Running: { commands: Schema.Array(Schema.String) },
  /** `exitCode`: the shell's own (`null` when it was stopped or its code is unknown). */
  Ended: { status: Schema.String, exitCode: Schema.NullOr(Schema.Int) },
  ClickedReopen: {},
})
type TerminalMessage = typeof TerminalMessage.Type

const TerminalModel = Schema.Struct({
  name: Schema.String,
  thread: Schema.String,
  error: Schema.String,
  ended: Schema.String,
  selection: Schema.String,
  label: Schema.String,
  notice: Schema.String,
  /** Restart supervisor: offered for an older build's supervisor, `restarting` once pressed. */
  restart: Schema.Literals(['none', 'offered', 'restarting']),
  /** Bumped by Reopen, so the mount starts again on the same shell name. */
  run: Schema.Int,
  /** The code the panel was opened to run is taken: a later open (Reopen, Restart supervisor) types nothing. */
  ran: Schema.Boolean,
  /** That code, until the shell's prompt is up (`Settled`). */
  pending: Schema.String,
})
type TerminalModel = typeof TerminalModel.Type

/** The close question for what the shell runs: `npm is still running in this terminal. Close it and end it?` */
const runningQuestion = (commands: ReadonlyArray<string>) => {
  const named = commands.length === 1 ? (commands[0] ?? '') : `${commands.slice(0, -1).join(', ')} and ${commands.at(-1) ?? ''}`
  return `${named} ${commands.length === 1 ? 'is' : 'are'} still running in this terminal. Close it and end ${commands.length === 1 ? 'it' : 'them'}?`
}

/**
 * How long a new shell's screen stays quiet before its prompt counts as up. A shell starting reads its rc files first and
 * some of them flush keys that arrive meanwhile (zsh's instant prompts, direnv), so code to run waits for the quiet.
 */
const settleAfter = Duration.millis(400)

/** The first size a shell gets before the panel measures itself; the mount resizes it right after. */
const initialSize = { cols: 80, rows: 24 }

/**
 * Opens (or finds again) this panel's shell by the key its params pin. A panel without one gets a key of its own, unless
 * the shell an earlier build keyed by the bare panel id still runs for this thread: that one is adopted, not orphaned.
 */
export class OpenTerminal extends Command.Service<OpenTerminal>()('terminal-island/OpenTerminal', {
  args: {},
  success: TerminalMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const focused = yield* FocusedThread
      const instance = yield* Effect.serviceOption(IslandInstance)

      const keyFor = (panel: string, thread: string) =>
        Effect.gen(function* () {
          const adopted = `terminal:${thread === '' ? 'here' : thread}:${panel}`
          const running = yield* client.invoke(terminalList, thread === '' ? {} : { thread }).pipe(Effect.orElseSucceed(() => []))

          if (running.some(each => each.name === adopted && each.status === 'running')) return panel
          return `${panel}-${(yield* Clock.currentTimeMillis).toString(36)}`
        })
      return () =>
        Effect.gen(function* () {
          const thread = params.thread ?? focused.current()
          const panel = Option.getOrUndefined(instance)
          const key = params.key ?? (panel === undefined ? undefined : yield* keyFor(panel.id, thread))
          const request = key === undefined ? { size: initialSize } : { size: initialSize, key }
          const opened = yield* client.invoke(terminalOpen, thread === '' ? request : { ...request, thread })

          const pinned = key === undefined || (params.key !== undefined && params.thread !== undefined)
          return TerminalMessage.Opened({ name: opened.name, thread: opened.thread ?? '', pin: pinned ? null : { key, thread }, run: params.run ?? '' })
        }).pipe(
          Effect.catch(error =>
            Effect.succeed(
              TerminalMessage.Failed({ message: describeError(error), outdated: error._tag === 'SupervisorUnavailable' && error.outdated !== undefined }),
            ),
          ),
        )
    }),
  )
}

/** The layout no longer holds this panel: it was closed, not reloaded, collapsed or moved. */
const panelClosed = (instance: Option.Option<{ readonly id: string; readonly live?: ((panel: string) => boolean) | undefined }>) =>
  Option.match(instance, { onNone: () => false, onSome: panel => panel.live?.(panel.id) === false })

/**
 * Restart supervisor, as the process rows offer it: `processes.shutdown` on the older build's supervisor, which ends what
 * it runs (the person pressed it), then the panel opens its shell again on a current one.
 */
export class RestartSupervisor extends Command.Service<RestartSupervisor>()('terminal-island/RestartSupervisor', { args: {}, success: TerminalMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(processesShutdown, { confirm: true }).pipe(
          Effect.as(TerminalMessage.Restarted()),
          Effect.catch(error =>
            Effect.succeed(TerminalMessage.Failed({ message: `The supervisor could not be restarted: ${describeError(error)}`, outdated: false })),
          ),
        )
    }),
  )
}

/** Types a code block into the shell as a keyboard would, each line ended by Enter (`\r`), the last one too. */
export class TypeInTerminal extends Command.Service<TypeInTerminal>()('terminal-island/TypeInTerminal', {
  args: { name: Schema.String, text: Schema.String },
  success: TerminalMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name, text }) =>
        client.invoke(terminalInput, { name, data: `${text.replaceAll(/\r?\n/gu, '\r')}\r` }).pipe(
          Effect.as(TerminalMessage.Typed()),
          Effect.catch(error => Effect.succeed(TerminalMessage.Failed({ message: `The code could not be typed: ${describeError(error)}`, outdated: false }))),
        )
    }),
  )
}

/** Quotes the selection into the thread's next message: an annotation draft, the chip the composer shows. */
export class SendSelection extends Command.Service<SendSelection>()('terminal-island/SendSelection', {
  args: { thread: Schema.String, text: Schema.String, label: Schema.String },
  success: TerminalMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, text, label }) =>
        client.invoke(annotationsAdd, { threadId: thread, text, comment: '', messageId: '' }).pipe(
          Effect.as(TerminalMessage.Sent({ label })),
          Effect.catch(error => Effect.succeed(TerminalMessage.SendFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * Attaches xterm to the panel's host node for as long as it lives: keys go to `terminal.input` in order (a burst is one
 * call), sizes to `terminal.resize`, and `terminal.follow` writes the screen. What the person selects and asks to send
 * comes back as messages.
 */
export const AttachTerminal = Mount.makeStream('TerminalAttach', { args: { name: Schema.String, run: Schema.Int } }, (node: HTMLElement, { name }) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const instance = yield* Effect.serviceOption(IslandInstance)
      // Closing the panel is the person ending its shell; anything else that unmounts the screen leaves it running.
      yield* Effect.addFinalizer(() => (panelClosed(instance) ? client.invoke(terminalClose, { name }).pipe(Effect.ignore) : Effect.void))
      const messages = yield* Queue.unbounded<TerminalMessage>()
      const keys = yield* Queue.unbounded<string>()
      const sizes = yield* Queue.sliding<{ readonly cols: number; readonly rows: number }>(1)
      const printed = yield* Queue.sliding<number>(1)
      const view = yield* pageCode(() => import('./xterm-view.ts'))
      const attached = yield* Effect.acquireRelease(
        Effect.sync(() =>
          view.attach(node, {
            onData: data => Queue.offerUnsafe(keys, data),
            onResize: size => Queue.offerUnsafe(sizes, size),
            onSelection: excerpt => {
              Queue.offerUnsafe(messages, TerminalMessage.Selected({ text: excerpt?.text ?? '', label: excerpt === undefined ? '' : excerptLabel(excerpt) }))
            },
            onSendSelection: () => Queue.offerUnsafe(messages, TerminalMessage.RequestedSend()),
          }),
        ),
        terminal => Effect.sync(() => terminal.dispose()),
      )
      const typing = Effect.forever(
        Effect.gen(function* () {
          const burst = yield* Queue.takeAll(keys)
          yield* client.invoke(terminalInput, { name, data: burst.join('') }).pipe(Effect.ignore)
        }),
      )
      const sizing = Effect.forever(Effect.flatMap(Queue.take(sizes), size => client.invoke(terminalResize, { name, size }).pipe(Effect.ignore)))
      const screen = client.stream(terminalFollow, { name }).pipe(
        Stream.runForEach(event =>
          Match.valueTags(event, {
            Output: output =>
              Effect.sync(() => {
                attached.write(output.text)
                Queue.offerUnsafe(printed, output.cursor)
              }),
            Running: running => Queue.offer(messages, TerminalMessage.Running({ commands: running.commands })),
            Ended: ended => Queue.offer(messages, TerminalMessage.Ended({ status: ended.status, exitCode: ended.exitCode })),
          }),
        ),

        Effect.catch(error => Queue.offer(messages, TerminalMessage.Failed({ message: describeError(error), outdated: false }))),
      )
      yield* Effect.forkScoped(typing)
      yield* Effect.forkScoped(sizing)
      yield* Effect.forkScoped(screen)
      yield* Effect.forkScoped(
        Stream.fromQueue(printed).pipe(
          Stream.debounce(settleAfter),
          Stream.take(1),
          Stream.runForEach(() => Queue.offer(messages, TerminalMessage.Settled())),
        ),
      )
      yield* Queue.offer(sizes, attached.size())

      attached.focus()
      return Stream.fromQueue(messages)
    }),
  ),
)

const styles = {
  root: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    height: '100%',
    minHeight: 0,
    backgroundColor: 'bg',
    color: 'fg',
  }),
  screen: css.class({ flex: '1 1 0px', minHeight: 0, minWidth: 0, paddingInline: 2, paddingTop: 1, backgroundColor: 'bg', color: 'fg' }),
  bar: css.class({
    position: 'absolute',
    right: '12px',
    top: '8px',
    zIndex: 2,
    display: 'flex',
    alignItems: 'center',
    gap: 2,
  }),
  status: css.class({
    paddingInline: 3,
    paddingBlock: 2,
    fontSize: 'sm',
    color: 'fg-muted',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
}

const TerminalDef = Html.component({ name: 'Terminal', model: TerminalModel, message: TerminalMessage, events: IslandEvents })

/**
 * A refusal as the panel's error: `describeError` joins what failed and how to recover with an em dash, so the two go on
 * their own lines, in sentence case, with the backticks of a command dropped (they were drawn raw).
 */
const refusalOf = (error: string) => {
  const [what = '', ...rest] = error.replaceAll('`', '').split(' — ')
  const recovery = rest.join(' — ')
  return { message: `${what.charAt(0).toUpperCase()}${what.slice(1)}`, recovery: recovery === '' ? undefined : recovery }
}

export const TerminalNoDeps = TerminalDef.make({
  init: $ =>
    $.set({ name: '', thread: '', error: '', ended: '', selection: '', label: '', notice: '', restart: 'none', run: 0, ran: false, pending: '' }).run(
      OpenTerminal.make(),
    ),
  update: {
    Opened: ($, { name, thread, pin, run }) => {
      const typing = !$.model.ran && run !== undefined && run !== ''
      const opened = $.evolve({ name, thread, error: '', ended: '', restart: 'none', ran: $.model.ran || typing, pending: typing ? run : $.model.pending })
      return pin === null ? opened : opened.emit(IslandEvents.ParamsChanged({ params: pin }))
    },
    Settled: $ => ($.model.pending === '' ? $ : $.evolve({ pending: '' }).run(TypeInTerminal.make({ name: $.model.name, text: $.model.pending }))),
    // The code leaves the params once typed, so a reload of this panel runs nothing again.
    Typed: $ => $.emit(IslandEvents.ParamsChanged({ params: { run: '' } })),
    Failed: ($, { message, outdated }) => $.evolve({ error: message, restart: outdated ? 'offered' : 'none' }),
    PressedRestart: $ => ($.model.restart === 'offered' ? $.evolve({ restart: 'restarting' }).run(RestartSupervisor.make()) : $),
    Restarted: $ => $.run(OpenTerminal.make()),
    Selected: ($, { text, label }) => (text === '' ? $.evolve({ selection: text, label }) : $.evolve({ selection: text, label, notice: '' })),
    RequestedSend: $ =>
      $.model.selection === '' || $.model.thread === ''
        ? $.evolve({ notice: $.model.thread === '' ? 'This terminal belongs to no thread.' : 'Select some output first.' })
        : $.run(SendSelection.make({ thread: $.model.thread, text: $.model.selection, label: $.model.label })),
    Sent: ($, { label }) => $.evolve({ notice: `${label} added to the message.` }),
    SendFailed: ($, { message }) => $.evolve({ notice: message }),
    // Closing the panel ends its shell: while the shell runs something, the layout asks first (VS Code, iTerm).
    Running: ($, { commands }) => $.emit(IslandEvents.ClosePrompt({ question: commands.length === 0 ? null : runningQuestion(commands) })),
    // A failing exit marks the panel while it is out of sight (the hidden bottom panel's status item flashes a dot).
    Ended: ($, { status, exitCode }) =>
      exitCode === null || exitCode === 0
        ? $.evolve({ ended: status })
        : $.evolve({ ended: status }).emit(IslandEvents.Alerted({ message: `The shell in this terminal exited with code ${exitCode}.` })),
    ClickedReopen: $ => $.evolve({ ended: '', run: $.model.run + 1 }).run(OpenTerminal.make()),
  },
  view: (h, model) =>
    h.section
      .attr('data-terminal', model.name)
      .attr('aria-label', 'Terminal')
      .class(styles.root)
      .children(
        model.error !== '' &&
          h.div
            .attr('data-terminal-error', '')
            .class(styles.status)
            .children(PanelParts.error(h, refusalOf(model.error))),
        model.restart !== 'none' &&
          h.div.class(styles.status).children(
            h.button
              .attr('type', 'button')
              .attr('data-terminal-action', 'restart-supervisor')
              .class(buttonClasses.secondarySm)
              .disabled(model.restart === 'restarting')
              .on('click', TerminalMessage.PressedRestart())
              .children(model.restart === 'restarting' ? 'Restarting supervisor…' : 'Restart supervisor'),
          ),
        model.name === ''
          ? // Busy while the shell opens; a refusal settles it, and the error above is the whole panel.
            model.error === ''
            ? h.div.class(styles.screen).attr('aria-busy', 'true')
            : null
          : h.div
              .key(`${model.name}#${String(model.run)}`)
              .class(styles.screen)
              .attr('data-terminal-screen', model.name)
              .onMount(AttachTerminal({ name: model.name, run: model.run }).pipe(Mount.map(message => message))),
        model.selection !== '' &&
          h.div
            .class(styles.bar)
            .children(
              h.button
                .attr('type', 'button')
                .attr('data-terminal-send', '')
                .class(buttonClasses.secondarySm)
                .attr('data-tip', 'Add to chat (⌘⇧E)')
                .on('click', TerminalMessage.RequestedSend())
                .children(`Add ${model.label} to chat`),
            ),
        model.ended === ''
          ? model.notice === ''
            ? null
            : h.p.attr('role', 'status').attr('data-terminal-notice', '').class(styles.status).children(model.notice)
          : h.p
              .attr('role', 'status')
              .attr('data-terminal-ended', model.ended)
              .class(styles.status)
              .children(
                'The shell ended. ',
                h.button
                  .attr('type', 'button')
                  .attr('data-terminal-reopen', '')
                  .class(buttonClasses.ghostSm)
                  .on('click', TerminalMessage.ClickedReopen())
                  .children('Open a new shell'),
              ),
      ),
})

export const TerminalPanel = TerminalNoDeps.pipe(
  Component.provide([OpenTerminal.layer.pipe(Layer.provide(FocusedThread.layer)), SendSelection.layer, RestartSupervisor.layer, TypeInTerminal.layer], {
    local: true,
  }),
)

export default { component: TerminalPanel, events: IslandEvents } satisfies IslandModule
