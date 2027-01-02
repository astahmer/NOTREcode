import { pageCode } from '@notrecode/web-plugin/page-part'
import { Command, Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { annotationsAdd } from '@notrecode/annotations/contracts'
import { processesShutdown } from '@notrecode/processes/contracts'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandInstance, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { FocusedThread } from '@notrecode/web-plugin/focused-thread'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { Clock, Effect, Layer, Match, Option, Queue, Schema, Stream } from 'effect'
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
  /** `pin`: the key and thread to keep in the panel's params, `null` when they already hold them (`command`: no longer a command's panel). */
  Opened: {
    name: Schema.String,
    thread: Schema.String,
    pin: Schema.NullOr(Schema.Struct({ key: Schema.String, thread: Schema.optionalKey(Schema.String), command: Schema.optionalKey(Schema.Literal('shell')) })),
    /** It ran one command and took no shell over: what ended is that command. */
    command: Schema.optionalKey(Schema.Boolean),
    /** The layout panel id this island is drawn in (`IslandInstance`), `''` outside a layout. */
    instance: Schema.optionalKey(Schema.String),
  },
  /** `outdated`: an older build's supervisor refused to start the shell, so Restart supervisor is offered. */
  Failed: { message: Schema.String, outdated: Schema.Boolean },
  BackPressed: {},
  PressedRestart: {},
  Restarted: {},
  Selected: { text: Schema.String, label: Schema.String },
  RequestedSend: {},
  Sent: { label: Schema.String },
  SendFailed: { message: Schema.String },
  /** What the shell runs in the foreground now (`terminal.follow`'s `Running`): empty at its prompt. */
  Running: { commands: Schema.Array(Schema.String) },
  /** What Run in terminal waits for in this shell now (`terminal.follow`'s `Waiting`). */
  Waiting: { until: Schema.NullOr(Schema.Literals(['prompt', 'interrupt'])) },
  /** `exitCode`: the shell's own (`null` when it was stopped or its code is unknown). */
  Ended: { status: Schema.String, exitCode: Schema.NullOr(Schema.Int) },
  ClickedReopen: {},
  /** A button of the floating toolbar under `web.terminalChrome: floating`. */
  ToolbarPressed: { action: Schema.Literals(['splitRight', 'splitDown', 'new', 'close', 'hide']) },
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
  /** What Run in terminal waits for here, from `Waiting`: `prompt`, `interrupt`, or empty for nothing. */
  waiting: Schema.String,
  /** Restart supervisor: offered for an older build's supervisor, `restarting` once pressed. */
  restart: Schema.Literals(['none', 'offered', 'restarting']),
  /** The terminal runs one command (`terminal.open`'s `command`), so its end is the command's. */
  command: Schema.Boolean,
  /** Bumped by Reopen, so the mount starts again on the same shell name. */
  run: Schema.Int,
  /** The layout panel id, for the floating toolbar's layout commands; `''` outside a layout. */
  instance: Schema.String,
})
type TerminalModel = typeof TerminalModel.Type

/** The close question for what the shell runs: `npm is still running in this terminal. Close it and end it?` */
const runningQuestion = (commands: ReadonlyArray<string>) => {
  const named = commands.length === 1 ? (commands[0] ?? '') : `${commands.slice(0, -1).join(', ')} and ${commands.at(-1) ?? ''}`
  return `${named} ${commands.length === 1 ? 'is' : 'are'} still running in this terminal. Close it and end ${commands.length === 1 ? 'it' : 'them'}?`
}

/** The first size a shell gets before the panel measures itself; the mount resizes it right after. */
const initialSize = { cols: 80, rows: 24 }

/**
 * Opens (or finds again) this panel's shell by the key its params pin. A panel without one gets a key of its own, unless
 * the shell an earlier build keyed by the bare panel id still runs for this thread: that one is adopted, not orphaned.
 *
 * A panel opened on a command (`command: 'once'` in its params) shows that terminal as it is, ended or not: the command
 * may be over before the panel is there, and opening its key again would put a new shell over what it printed. A new
 * shell (`fresh`) in such a panel gets a key of its own, so the command's record stays.
 */
export class OpenTerminal extends Command.Service<OpenTerminal>()('terminal-island/OpenTerminal', {
  args: { fresh: Schema.Boolean },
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
      return ({ fresh }) =>
        Effect.gen(function* () {
          const thread = params.thread ?? focused.current()
          const panel = Option.getOrUndefined(instance)
          const panelId = panel?.id ?? ''
          if (params.command === 'once' && params.key !== undefined) {
            if (fresh) {
              const key = `shell-${(yield* Clock.currentTimeMillis).toString(36)}`
              const opened = yield* client.invoke(terminalOpen, { size: initialSize, key, ...(thread === '' ? {} : { thread }) })
              return TerminalMessage.Opened({ name: opened.name, thread: opened.thread ?? '', pin: { key, command: 'shell' }, instance: panelId })
            }
            const name = `terminal:${thread === '' ? 'here' : thread}:${params.key}`
            const there = (yield* client.invoke(terminalList, {})).find(each => each.name === name)
            if (there !== undefined) return TerminalMessage.Opened({ name, thread: there.thread ?? '', pin: null, command: true, instance: panelId })
          }
          const key = params.key ?? (panel === undefined ? undefined : yield* keyFor(panel.id, thread))
          const request = key === undefined ? { size: initialSize } : { size: initialSize, key }
          const opened = yield* client.invoke(terminalOpen, thread === '' ? request : { ...request, thread })

          const pinned = key === undefined || (params.key !== undefined && params.thread !== undefined)
          return TerminalMessage.Opened({
            name: opened.name,
            thread: opened.thread ?? '',
            pin: pinned ? null : { key, thread },
            instance: panelId,
          })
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
      const params = yield* IslandParams
      if (params.command === 'once' && params.line) attached.write(`$ ${params.line.replace(/\p{Cc}/gu, ' ')}\r\n`)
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
            Output: output => Effect.sync(() => attached.write(output.text)),
            Running: running => Queue.offer(messages, TerminalMessage.Running({ commands: running.commands })),
            Waiting: waiting => Queue.offer(messages, TerminalMessage.Waiting({ until: waiting.until })),
            Ended: ended => Queue.offer(messages, TerminalMessage.Ended({ status: ended.status, exitCode: ended.exitCode })),
          }),
        ),

        Effect.catch(error => Queue.offer(messages, TerminalMessage.Failed({ message: describeError(error), outdated: false }))),
      )
      yield* Effect.forkScoped(typing)
      yield* Effect.forkScoped(sizing)
      yield* Effect.forkScoped(screen)
      yield* Queue.offer(sizes, attached.size())

      attached.focus()
      return Stream.fromQueue(messages)
    }),
  ),
)

const styles = {
  phoneHeader: css.class({ display: 'none', phone: { display: 'block', flex: 'none', paddingInline: 3 } }),
  back: css.class({ phone: { minWidth: 'tap', minHeight: 'tap' } }),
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
  // New is 56 px wide and sits 16 px from the phone's edge. Leave another 8 px beside it.
  waiting: css.class({ phone: { '&[data-terminal-waiting]': { paddingInlineEnd: '80px' } } }),
  status: css.class({
    paddingInline: 3,
    paddingBlock: 2,
    fontSize: 'sm',
    color: 'fg-muted',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  /** `web.terminalChrome: floating` (t3code's terminal drawer): a small cluster of buttons over the screen, no tab row. */
  toolbar: css.class({
    display: 'none',
    position: 'absolute',
    right: '8px',
    top: '8px',
    zIndex: 3,
    alignItems: 'center',
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    boxShadow: 'raised',
    '[data-terminal-chrome="floating"] &': { display: 'inline-flex' },
  }),
  toolbarButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  toolbarRule: css.class({ width: '1px', height: '14px', flex: 'none', backgroundColor: 'border' }),
  toolbarIcon: css.class({ width: '14px', height: '14px' }),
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

/** The line under the screen saying what the panel waits for: the shell starting, or Run in terminal's prompter. */
const waitingLine = (model: TerminalModel): { readonly state: string; readonly text: string } | undefined => {
  if (model.ended !== '') return undefined
  if (model.name === '') {
    if (model.error !== '') return undefined
    return { state: 'starting', text: 'Starting the shell…' }
  }
  if (model.waiting === 'prompt') return { state: 'prompt', text: 'Waiting for the shell prompt. The command runs as soon as it shows.' }
  if (model.waiting === 'interrupt') return { state: 'interrupt', text: 'Waiting for the prompt to come back. The command runs as soon as it does.' }
  return undefined
}

export const TerminalNoDeps = TerminalDef.make({
  init: $ =>
    $.set({
      name: '',
      thread: '',
      error: '',
      ended: '',
      selection: '',
      label: '',
      notice: '',
      waiting: '',
      restart: 'none',
      command: false,
      run: 0,
      instance: '',
    }).run(OpenTerminal.make({ fresh: false })),
  update: {
    ToolbarPressed: ($, { action }) => {
      const panel = $.model.instance
      if (action === 'hide') return $.emit(IslandEvents.RunCommand({ command: 'layout.command', input: { command: 'toggleBottom' } }))
      if (panel === '') return $
      if (action === 'close') return $.emit(IslandEvents.RunCommand({ command: 'tab.close', input: { panel } }))
      if (action === 'new') return $.emit(IslandEvents.RunCommand({ command: 'layout.open', input: { kind: 'terminal', to: { _tag: 'Bottom', index: 1 } } }))
      return $.emit(IslandEvents.RunCommand({ command: 'tab.layout', input: { panel, action } }))
    },
    Opened: ($, { name, thread, pin, command, instance }) => {
      const opened = $.evolve({
        name,
        thread,
        command: command === true,
        error: '',
        ended: '',
        waiting: '',
        restart: 'none',
        ...(instance === undefined ? {} : { instance }),
      })
      return pin === null ? opened : opened.emit(IslandEvents.ParamsChanged({ params: pin }))
    },
    Failed: ($, { message, outdated }) => $.evolve({ error: message, restart: outdated ? 'offered' : 'none' }),
    BackPressed: $ => $.emit(IslandEvents.RunCommand({ command: 'history.back', input: {} })),
    PressedRestart: $ => ($.model.restart === 'offered' ? $.evolve({ restart: 'restarting' }).run(RestartSupervisor.make()) : $),
    Restarted: $ => $.run(OpenTerminal.make({ fresh: false })),
    Selected: ($, { text, label }) => (text === '' ? $.evolve({ selection: text, label }) : $.evolve({ selection: text, label, notice: '' })),
    RequestedSend: $ =>
      $.model.selection === '' || $.model.thread === ''
        ? $.evolve({ notice: $.model.thread === '' ? 'This terminal belongs to no thread.' : 'Select some output first.' })
        : $.run(SendSelection.make({ thread: $.model.thread, text: $.model.selection, label: $.model.label })),
    Sent: ($, { label }) => $.evolve({ notice: `${label} added to the message.` }),
    SendFailed: ($, { message }) => $.evolve({ notice: message }),
    // Closing the panel ends its shell: while the shell runs something, the layout asks first (VS Code, iTerm).
    Running: ($, { commands }) => $.emit(IslandEvents.ClosePrompt({ question: commands.length === 0 ? null : runningQuestion(commands) })),
    Waiting: ($, { until }) => $.evolve({ waiting: until ?? '' }),
    // A failing exit marks the panel while it is out of sight (the hidden bottom panel's status item flashes a dot).
    Ended: ($, { status, exitCode }) =>
      exitCode === null || exitCode === 0
        ? $.evolve({ ended: status })
        : $.evolve({ ended: status }).emit(IslandEvents.Alerted({ message: `The shell in this terminal exited with code ${exitCode}.` })),
    ClickedReopen: $ => $.evolve({ ended: '', run: $.model.run + 1 }).run(OpenTerminal.make({ fresh: true })),
  },
  view: (h, model) => {
    const waiting = waitingLine(model)
    return h.section
      .attr('data-terminal', model.name)
      .attr('aria-label', 'Terminal')
      .class(styles.root)
      .children(
        h.div
          .class(styles.toolbar)
          .attr('data-terminal-toolbar', '')
          .children(
            h.button
              .attr('type', 'button')
              .class(styles.toolbarButton)
              .attr('aria-label', 'Split terminal right')
              .attr('data-tip', 'Split right')
              .attr('data-terminal-action', 'splitRight')
              .on('click', TerminalMessage.ToolbarPressed({ action: 'splitRight' }))
              .children(h.span.class(classes(iconMasks.splitRight, styles.toolbarIcon)).attr('aria-hidden', 'true')),
            h.button
              .attr('type', 'button')
              .class(styles.toolbarButton)
              .attr('aria-label', 'Split terminal down')
              .attr('data-tip', 'Split down')
              .attr('data-terminal-action', 'splitDown')
              .on('click', TerminalMessage.ToolbarPressed({ action: 'splitDown' }))
              .children(h.span.class(classes(iconMasks.splitDown, styles.toolbarIcon)).attr('aria-hidden', 'true')),
            h.span.class(styles.toolbarRule).attr('aria-hidden', 'true'),
            h.button
              .attr('type', 'button')
              .class(styles.toolbarButton)
              .attr('aria-label', 'New terminal')
              .attr('data-tip', 'New terminal')
              .attr('data-terminal-action', 'new')
              .on('click', TerminalMessage.ToolbarPressed({ action: 'new' }))
              .children(h.span.class(classes(iconMasks.plus, styles.toolbarIcon)).attr('aria-hidden', 'true')),
            h.span.class(styles.toolbarRule).attr('aria-hidden', 'true'),
            h.button
              .attr('type', 'button')
              .class(styles.toolbarButton)
              .attr('aria-label', 'Close terminal')
              .attr('data-tip', 'Kill terminal')
              .attr('data-terminal-action', 'close')
              .on('click', TerminalMessage.ToolbarPressed({ action: 'close' }))
              .children(h.span.class(classes(iconMasks.trash, styles.toolbarIcon)).attr('aria-hidden', 'true')),
            h.button
              .attr('type', 'button')
              .class(styles.toolbarButton)
              .attr('aria-label', 'Hide terminal drawer')
              .attr('data-tip', 'Hide terminal')
              .attr('data-terminal-action', 'hide')
              .on('click', TerminalMessage.ToolbarPressed({ action: 'hide' }))
              .children(h.span.class(classes(iconMasks.close, styles.toolbarIcon)).attr('aria-hidden', 'true')),
          ),
        model.command &&
          h.div.class(styles.phoneHeader).children(
            PanelParts.header(h, {
              title: 'Terminal',
              leading: [
                h.button
                  .attr('type', 'button')
                  .attr('aria-label', 'Back')
                  .class(`${buttonClasses.icon} ${styles.back}`)
                  .on('click', TerminalMessage.BackPressed())
                  .children(h.span.class(iconMasks.arrowLeft).attr('aria-hidden', 'true')),
              ],
            }),
          ),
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
        waiting !== undefined &&
          h.p.attr('role', 'status').attr('data-terminal-waiting', waiting.state).class(`${styles.status} ${styles.waiting}`).children(waiting.text),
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
                model.command ? 'The command ended. ' : 'The shell ended. ',
                h.button
                  .attr('type', 'button')
                  .attr('data-terminal-reopen', '')
                  .class(buttonClasses.ghostSm)
                  .on('click', TerminalMessage.ClickedReopen())
                  .children('Open a new shell'),
              ),
      )
  },
})

export const TerminalPanel = TerminalNoDeps.pipe(
  Component.provide([OpenTerminal.layer.pipe(Layer.provide(FocusedThread.layer)), SendSelection.layer, RestartSupervisor.layer], {
    local: true,
  }),
)

export default { component: TerminalPanel, events: IslandEvents } satisfies IslandModule
