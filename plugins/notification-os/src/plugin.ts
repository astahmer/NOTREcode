import { Host } from '@notrecode/host'
import { type AttentionItem, notificationsDeliver } from '@notrecode/inbox/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type NotificationEvent, notifyAct, notifyPublish, notifyResolve } from '@notrecode/runtime-contracts/notifications'
import { Clock, Effect, Fiber, Option, Ref, Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type Backend, clickedAction, invocationOf, type OsNotice } from './backends.ts'

interface OsNotificationsOptions {
  /** The person at this machine: only notifications addressed to them pop up, and a click acts as them. */
  readonly recipient: Participant
  /** The notification kinds that pop up. Default: `web.access-request`, a browser waiting for the owner. */
  readonly kinds?: ReadonlyArray<string> | undefined
  /** The programs to run, by name (looked up on PATH) or path. */
  readonly commands?: { readonly notifySend?: string; readonly terminalNotifier?: string; readonly osascript?: string } | undefined
  /** Run this argv instead of the desktop notifier, on any platform: `{title}` and `{message}` are replaced, never through a shell. */
  readonly forward?: ReadonlyArray<string> | undefined
  /** Test seam: what each delivery ended with. */
  readonly onOutcome?: ((outcome: OsNotificationOutcome) => Effect.Effect<void>) | undefined
}

export type OsNotificationOutcome =
  | { readonly _tag: 'Shown'; readonly backend: Backend['_tag'] }
  | { readonly _tag: 'Acted'; readonly action: string; readonly operation: string }
  | { readonly _tag: 'Refused'; readonly action: string; readonly operation: string; readonly message: string }
  | { readonly _tag: 'Unavailable'; readonly reason: string }

const defaultKinds: ReadonlyArray<string> = ['web.access-request']

const linuxHint =
  'notify-send (libnotify) must be installed and reach the desktop session: `notre serve` needs that session’s DBUS_SESSION_BUS_ADDRESS, which a systemd user service in a graphical login has and an ssh shell or a system service does not. Meanwhile approve from `notre web requests` or the web inbox.'
const macHint =
  'Notifications need a logged-in GUI session (not ssh or a root launchd daemon) and permission in System Settings → Notifications; install terminal-notifier 3 or later for Approve and Deny buttons. Meanwhile approve from `notre web requests` or the web inbox.'
const forwardHint =
  'The forward command (plugins.builtin.notification-os.config.forward) failed: run it by hand with a test title to see why. Meanwhile approve from `notre web requests` or the web inbox.'

const keyOf = (input: { readonly producer: string; readonly kind: string; readonly dedupeKey?: string | undefined; readonly eventId?: string | undefined }) =>
  JSON.stringify([input.producer, input.kind, input.dedupeKey ?? input.eventId ?? ''])

/** What reaches the desktop person's screen: only what is addressed to them. */
export class DesktopAudience {
  /** Only the recipient's own events of an allowed kind; an action needing a typed confirmation is never offered as a button. */
  static readonly deliverable = (event: NotificationEvent, recipient: Participant, kinds: ReadonlySet<string>): boolean =>
    kinds.has(event.kind) && (event.audience._tag === 'Owner' || (event.audience._tag === 'Participant' && event.audience.participant === recipient.id))

  /**
   * Whether an inbox row is the desktop person's own: the same id, from this installation. Rows of every member (and of
   * a namesake from a peer installation) go through the delivery hook, and this server's desktop belongs to one person,
   * so without it another member's mention or approval popped up on the owner's screen (PR #82 review follow-up).
   */
  static readonly ownRow = (item: Pick<AttentionItem, 'participant'>, recipient: Participant): boolean =>
    item.participant.kind === 'human' && item.participant.id === recipient.id && (item.participant.installation ?? null) === (recipient.installation ?? null)
}

/**
 * OS notifications for the person at this machine, with one-click actions where the platform reports the clicked
 * button: notify-send with `--action` on Linux, terminal-notifier 3+ on macOS; otherwise a plain notification whose
 * click runs nothing (osascript, or notify-send without `--action`). A configured `forward` command replaces all of
 * them on any platform, so a headless server can reach a phone or a mailbox instead of nobody. It observes the neutral
 * `notify.publish` and acts only on events the receiver accepted, so only a registered kind from its own producer
 * reaches the screen.
 *
 * A click asks the selected receiver to re-authorize that exact event as `recipient`; it never dispatches the preview's
 * operation directly. Nothing secret is shown:
 * the title and the subject label only, never the body or the payload.
 */
export const osNotificationsPlugin = (options: OsNotificationsOptions) =>
  definePlugin({
    id: 'notification-os',
    version: '0.1.0',
    setup: Effect.gen(function* () {
      const host = yield* Host
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const scope = yield* Scope.Scope
      const hostEnv = yield* host.env
      const env = {
        PATH: hostEnv.PATH,
        HOME: hostEnv.HOME,
        LANG: hostEnv.LANG,
        DBUS_SESSION_BUS_ADDRESS: hostEnv.DBUS_SESSION_BUS_ADDRESS,
        DISPLAY: hostEnv.DISPLAY,
        WAYLAND_DISPLAY: hostEnv.WAYLAND_DISPLAY,
        XDG_RUNTIME_DIR: hostEnv.XDG_RUNTIME_DIR,
      }
      const kinds = new Set(options.kinds ?? defaultKinds)
      const commands = options.commands ?? {}
      const report = options.onOutcome ?? (() => Effect.void)
      const backend = yield* Ref.make(Option.none<Backend | null>())
      const warned = yield* Ref.make(false)
      const pending = new Map<string, Fiber.Fiber<void>>()

      /** One run of a notifier: its exit code and stdout. The child dies with this scope. */
      const run = (command: string, args: ReadonlyArray<string>) =>
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(ChildProcess.make(command, [...args], { env, extendEnv: false, stdin: 'ignore' }))
            const [stdout, code] = yield* Effect.all([Stream.decodeText(handle.stdout).pipe(Stream.mkString), handle.exitCode], { concurrency: 'unbounded' })

            return { code: Number(code), stdout }
          }),
        ).pipe(Effect.withSpan('os notification run', { attributes: { command } }))

      /** Which notifier this machine has, probed once: its help text says whether it can report a clicked button. */
      const probe = Effect.gen(function* () {
        const [first, ...rest] = options.forward ?? []
        // A configured forward command replaces the desktop notifier everywhere: a headless machine has no session.
        if (first !== undefined) return { _tag: 'Command' as const, argv: [first, ...rest] as const }
        const helpOf = (command: string, flag: string) =>
          run(command, [flag]).pipe(
            Effect.map(result => result.stdout),
            Effect.catchTag('PlatformError', () => Effect.succeed(undefined)),
          )
        if (host.platform === 'linux') {
          const command = commands.notifySend ?? 'notify-send'
          const help = yield* helpOf(command, '--help')
          return help === undefined ? null : { _tag: 'NotifySend' as const, command, actions: help.includes('--action') }
        }
        if (host.platform === 'darwin') {
          const command = commands.terminalNotifier ?? 'terminal-notifier'
          const help = yield* helpOf(command, '-help')
          if (help?.includes('-action') === true) return { _tag: 'TerminalNotifier' as const, command }
          return { _tag: 'Osascript' as const, command: commands.osascript ?? 'osascript' }
        }

        return null
      })

      const resolveBackend = Effect.gen(function* () {
        const known = yield* Ref.get(backend)
        if (Option.isSome(known)) return known.value
        const found = yield* probe
        yield* Ref.set(backend, Option.some(found))

        return found
      })

      const unavailable = (reason: string, hint: string) =>
        Effect.gen(function* () {
          if (!(yield* Ref.getAndSet(warned, true)))
            yield* Effect.logWarning('OS notification not shown; the request still waits in the inbox', { reason, hint })
          yield* report({ _tag: 'Unavailable', reason })
        })

      const show = (chosen: Backend, notice: OsNotice) => {
        const call = invocationOf(chosen, notice)
        return run(call.command, call.args)
      }

      /** The program a backend runs, for a message a person reads: a forward command names itself by its argv[0]. */
      const commandName = (chosen: Backend) => (chosen._tag === 'Command' ? chosen.argv[0] : chosen.command)

      /** Runs the clicked action as the recipient, then says how it went in a plain follow-up notice. */
      const act = (kernel: KernelShape, chosen: Backend, event: NotificationEvent, actionId: string) =>
        Effect.gen(function* () {
          const action = event.actions.find(candidate => candidate.id === actionId)
          if (action === undefined) return
          const outcome = yield* kernel
            .invoke(notifyAct, {
              producer: event.producer,
              kind: event.kind,
              kindVersion: event.kindVersion,
              eventId: event.eventId,
              subjectId: event.subject.id,
              action: action.id,
            })
            .pipe(
              withInvocation({ participant: options.recipient, scope: {}, correlationId: `os-notification:${event.eventId}` }),
              Effect.provideService(CallerGrant, undefined),
              Effect.as<OsNotificationOutcome>({ _tag: 'Acted', action: action.id, operation: action.operation }),
              Effect.catch(error =>
                Effect.succeed<OsNotificationOutcome>({ _tag: 'Refused', action: action.id, operation: action.operation, message: error.message }),
              ),
            )
          const message = outcome._tag === 'Refused' ? 'Not applied. Check the inbox for the current request.' : 'Done.'
          yield* show(chosen, { title: `${action.label}: ${event.title}`, message, actions: [] }).pipe(
            Effect.catchTag('PlatformError', error => Effect.logDebug('the follow-up OS notification was not shown', { error: error.message })),
          )
          yield* report(outcome)
        }).pipe(Effect.withSpan('os notification act', { attributes: { kind: event.kind, action: actionId } }))

      const deliver = (kernel: KernelShape, event: NotificationEvent) =>
        Effect.gen(function* () {
          const chosen = yield* resolveBackend
          if (chosen === null) return yield* unavailable(`no notifier for ${host.platform}`, host.platform === 'darwin' ? macHint : linuxHint)
          const now = yield* Clock.currentTimeMillis
          const timeoutMillis = event.expiresAt === undefined ? 300_000 : event.expiresAt - now
          if (timeoutMillis <= 0) return
          const actions = event.actions.filter(action => action.confirmation === undefined && action.fields.length === 0)
          const response = yield* show(chosen, { title: event.title, message: event.subject.label ?? event.title, actions, timeoutMillis }).pipe(
            Effect.catchTag('PlatformError', () => Effect.succeed({ code: -1, stdout: '' })),
            Effect.timeoutOption(timeoutMillis),
          )
          if (Option.isNone(response)) return yield* report({ _tag: 'Shown', backend: chosen._tag })
          const result = response.value
          // terminal-notifier exits 6 when its -timeout passed: the notice was shown and nobody clicked.
          if (result.code !== 0 && !(chosen._tag === 'TerminalNotifier' && result.code === 6))
            return yield* unavailable(
              `${commandName(chosen)} exited with ${String(result.code)}`,
              chosen._tag === 'Command' ? forwardHint : host.platform === 'darwin' ? macHint : linuxHint,
            )
          const clicked = clickedAction(chosen, result.stdout, actions)
          if (clicked === undefined) return yield* report({ _tag: 'Shown', backend: chosen._tag })
          // Clicked: the decision now runs to its end, even when it resolves this very notification.
          pending.delete(keyOf(event))
          yield* act(kernel, chosen, event, clicked.id)
        }).pipe(Effect.withSpan('os notification show', { attributes: { kind: event.kind } }))

      const track = (key: string, fiber: Fiber.Fiber<void>) =>
        Effect.sync(() => {
          pending.set(key, fiber)
          fiber.addObserver(() => {
            if (pending.get(key) === fiber) pending.delete(key)
          })
        })

      /**
       * One recorded inbox row, shown the way the inbox's own desktop tap showed it before this plugin took it over: its
       * title and body and the routed category's sound, never an action the row does not carry.
       */
      const showItem = (item: AttentionItem, sound: string | null) =>
        Effect.gen(function* () {
          const chosen = yield* resolveBackend
          if (chosen === null) return yield* unavailable(`no notifier for ${host.platform}`, host.platform === 'darwin' ? macHint : linuxHint)
          const result = yield* show(chosen, { title: item.title, message: item.body, actions: [], sound }).pipe(
            Effect.catchTag('PlatformError', () => Effect.succeed({ code: -1, stdout: '' })),
          )
          if (result.code !== 0)
            return yield* unavailable(
              `${commandName(chosen)} exited with ${String(result.code)}`,
              chosen._tag === 'Command' ? forwardHint : host.platform === 'darwin' ? macHint : linuxHint,
            )
          yield* report({ _tag: 'Shown', backend: chosen._tag })
        }).pipe(Effect.withSpan('os notification show item', { attributes: { kind: item.kind } }))

      return [
        contribute(notifyPublish).observe({
          name: 'os-notifications',
          tap: observed => {
            if (observed._tag !== 'Succeeded' || observed.output._tag !== 'Accepted') return Effect.void
            const event = observed.input
            if (!DesktopAudience.deliverable(event, options.recipient, kinds)) return Effect.void
            // Waiting for a click can take minutes: the wait lives in this plugin's scope, never in the publisher's call.
            return Effect.gen(function* () {
              const kernel = yield* Kernel
              const fiber = yield* deliver(kernel, event).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.forkIn(scope))
              yield* track(keyOf(event), fiber)
            })
          },
        }),
        contribute(notifyResolve).observe({
          name: 'os-notifications',
          tap: observed => {
            if (observed._tag !== 'Succeeded' || observed.output._tag !== 'Accepted') return Effect.void
            const fiber = pending.get(keyOf(observed.input))
            // Decided elsewhere: stop waiting, so a later click cannot act on a stale notice.
            return fiber === undefined ? Effect.void : Fiber.interrupt(fiber)
          },
        }),
        // The inbox records a row for its own attention (a run approval, a mention, a program's terminal notice) and
        // hands it to the delivery plugins; this is the one desktop system, so a row whose category routed it to the
        // desktop pops here. A center event never reaches this tap with `desktop` (the row keeps offline channels), so
        // the event popped once above and its row does not pop again.
        contribute(notificationsDeliver).observe({
          name: 'os-notifications',
          tap: observed => {
            if (observed._tag !== 'Succeeded') return Effect.void
            const { item, notify, route } = observed.input
            if (!notify || !DesktopAudience.ownRow(item, options.recipient) || !route.channels.includes('desktop')) return Effect.void
            // Showing is best effort and never in the recording call's path: the row is already in the inbox.
            return showItem(item, route.sound).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.catchCause(cause => Effect.logWarning('desktop notification was not shown; the row is still in the inbox', { cause: String(cause) })),
              Effect.forkIn(scope),
              Effect.asVoid,
            )
          },
        }),
      ]
    }),
  })
