import { Command, Component, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { Effect, Schema } from 'effect'

/**
 * The page a relay device reads once the installation refuses it, in place of a blank tab: the relay connection's first
 * dial is refused with no session to show, and nothing drew. Two refusals land here and read differently:
 * - `waiting`: the device paired but was not let in yet (an invitation's phone before the sharer approves it, the
 *   owner's own before `notre devices confirm`). It says so and offers Reload, the one thing that helps once let in.
 * - otherwise the access ended: revoked, its invitation revoked or expired (D122), or its own lifetime over. Nothing on
 *   the page can bring the old credentials back, so it offers no retry.
 * - `lost` (M71, D168): the device is still let in, but no longer reaches this thread (Share › Remove, or that
 *   thread's invitation expired). It says only this thread ended and opens a thread it still reaches (`reaches`), since
 *   the phone's way in still works; the app on no thread would reopen the panel it kept, on the lost thread.
 * A guest phone opens `?relay=1&thread=<id>` (the pairing page sends it there), so the thread in the address is what
 * tells it apart from the owner's own device: the guest is told who can let it in, the owner's device what to run.
 */
const Props = Schema.Struct({
  /** The thread an invitation's guest was let into; absent for the owner's own device. */
  thread: Schema.optionalKey(Schema.String),
  /** The device is still waiting to be let in, not let go. */
  waiting: Schema.optionalKey(Schema.Boolean),
  /** The device is still let in and lost only this thread. */
  lost: Schema.optionalKey(Schema.Boolean),
  /** With `lost`: the most recent thread this phone still reaches, which the page opens; absent when it reaches none. */
  reaches: Schema.optionalKey(Schema.String),
})

const styles = {
  page: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 2,
    maxWidth: '30rem',
    minHeight: '100vh',
    marginInline: 'auto',
    padding: 3,
    color: 'fg',
    backgroundColor: 'bg',
    fontFamily: 'sans',
    phone: { padding: 2 },
  }),
  title: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold' }),
  body: css.class({ margin: 0, fontSize: 'base', color: 'fg' }),
  command: css.class({ fontFamily: 'mono', fontSize: 'sm', color: 'fg' }),
  /** 44px on a phone (PRINCIPLES.md): the one control on the page is pressed with a thumb. */
  reload: css.class({ phone: { minHeight: '44px', minWidth: '44px' }, touch: { minHeight: '44px' } }),
}

export const AccessEndedMessage = UiSchema.TaggedEnum({
  PressedReload: {},
  Reloading: {},
  PressedThreads: {},
  Leaving: {},
})
type AccessEndedMessage = typeof AccessEndedMessage.Type

/** Loads the page again: once the person let this device in, the first dial is welcomed and the app opens. */
export class ReloadPage extends Command.Service<ReloadPage>()('access-ended/ReloadPage', {
  args: {},
  success: AccessEndedMessage,
}) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.sync(() => globalThis.location.reload()).pipe(Effect.as(AccessEndedMessage.Reloading()))))
}

/** Opens the app on a thread this phone still reaches: its way in still works, and the list there shows the others. */
export class OpenOtherThreads extends Command.Service<OpenOtherThreads>()('access-ended/OpenOtherThreads', {
  args: { thread: Schema.String },
  success: AccessEndedMessage,
}) {
  static readonly layer = this.toLayer((args: { readonly thread: string }) =>
    Effect.sync(() => {
      globalThis.location.assign(`${globalThis.location.pathname}?relay=1&thread=${encodeURIComponent(args.thread)}`)
      return AccessEndedMessage.Leaving()
    }),
  )
}

const AccessEndedDef = Html.component({
  name: 'AccessEnded',
  props: Props,
  model: Schema.Null,
  message: AccessEndedMessage,
  events: UiSchema.TaggedEnum({}),
})

const wording = (guest: boolean, waiting: boolean, lost: boolean): { readonly title: string; readonly state: string } =>
  waiting
    ? { title: 'Waiting to be let in', state: 'waiting' }
    : { title: guest ? 'Your access to this thread ended' : 'This device’s access ended', state: lost ? 'lost' : 'ended' }

/** Why the device is out and what to do: wait and reload, the one thread it lost, or its whole way in ended. */
const explanation = (
  h: Html.H<AccessEndedMessage>,
  page: { readonly guest: boolean; readonly waiting: boolean; readonly lost: boolean; readonly reaches: string | undefined },
) => {
  const { guest, waiting, lost, reaches } = page
  if (waiting)
    return [
      h.p
        .class(styles.body)
        .children(
          guest
            ? 'This phone paired, and the person who shared the thread has not approved it yet. Read them the match code this phone showed; once they approve it, reload.'
            : 'This device paired, and the installation has not confirmed it yet. Run the confirm command it printed with the match code this device showed, then reload.',
        ),
      Button(h, { props: { type: 'button' }, onPress: AccessEndedMessage.PressedReload() })
        .attr('data-access-action', 'reload')
        .class(classes(buttonClasses.secondary, styles.reload))
        .children('Reload'),
    ]
  if (lost)
    return [
      h.p
        .class(styles.body)
        .children(
          'The person who shared it removed this phone from this thread, or its invitation expired. ',
          reaches === undefined
            ? 'This phone opens no other thread here; ask the person who shared it for a new invitation.'
            : 'The other threads this phone opens here stay open.',
        ),
      ...(reaches === undefined
        ? []
        : [
            Button(h, { props: { type: 'button' }, onPress: AccessEndedMessage.PressedThreads() })
              .attr('data-access-action', 'threads')
              .class(classes(buttonClasses.secondary, styles.reload))
              .children('Open your threads'),
          ]),
    ]
  if (guest)
    return h.p
      .class(styles.body)
      .children(
        'The person who shared it revoked this phone, or the invitation expired. Ask the person who shared it for a new invitation, then pair this phone again from it.',
      )
  return h.p
    .class(styles.body)
    .children(
      'This installation no longer lets this device in: it was revoked, or its pairing expired. To use it again, run ',
      h.code.class(styles.command).children('notre pair'),
      ' on the installation and open the new link here.',
    )
}

export const AccessEndedNoDeps = AccessEndedDef.make({
  init: $ => $.set(null),
  update: {
    PressedReload: $ => $.run(ReloadPage.make({})),
    Reloading: $ => $,
    PressedThreads: $ => ($.props.reaches === undefined ? $ : $.run(OpenOtherThreads.make({ thread: $.props.reaches }))),
    Leaving: $ => $,
  },
  view: h => {
    const guest = h.props.thread !== undefined
    const waiting = h.props.waiting === true
    const lost = !waiting && h.props.lost === true
    const { title, state } = wording(guest, waiting, lost)
    return h.main
      .attrs({ id: 'access-ended', role: 'alert', 'data-guest': String(guest), 'data-access': state })
      .class(classes(phoneTargets, styles.page))
      .children(
        h.h1.class(styles.title).children(title),
        explanation(h, { guest, waiting, lost, reaches: h.props.reaches }),
        waiting
          ? []
          : h.p
              .class(settingsNote)
              .children(
                lost
                  ? 'Nothing was deleted from the thread; only this phone lost its way into it.'
                  : 'Nothing was deleted from the thread; only this device lost its way in.',
              ),
      )
  },
})

export const AccessEnded = AccessEndedNoDeps.pipe(Component.provide([ReloadPage.layer, OpenOtherThreads.layer]))

/** Draws the page in place of the app, for as long as the tab stays open (`entry.ts`, on a refused relay connection). */
export const mountAccessEnded = (options: {
  readonly container: HTMLElement
  readonly thread: string | undefined
  readonly waiting: boolean
  readonly lost?: boolean
  readonly reaches?: string | undefined
}): Effect.Effect<never> =>
  Effect.scoped(
    Effect.gen(function* () {
      document.title = options.waiting ? 'Waiting to be let in · NOTREcode' : 'Access ended · NOTREcode'
      const props = {
        ...(options.thread === undefined ? {} : { thread: options.thread }),
        ...(options.reaches === undefined ? {} : { reaches: options.reaches }),
        waiting: options.waiting,
        lost: options.lost === true,
      }
      yield* BrowserHost.mountEffect(AccessEnded, props, options.container, { head: false })
      return yield* Effect.never
    }),
  )
