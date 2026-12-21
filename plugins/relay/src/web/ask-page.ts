import { Command, Component, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { Button, RadioGroup } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { choiceMark } from '@notrecode/web-plugin/choice-mark'
import { classes, inlineError, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Layer, Queue, Schema, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { askForThread, relayCryptoLayer, type ThreadLink } from '../client.ts'
import { askRefusals } from '../refusals.ts'
import { Pairing } from './pairing.ts'

/**
 * M58: the page a phone opens from a thread's relay link (`notre invites askLink <thread>`), with no invitation. The
 * person types a name and picks View or Comment, as on the served sign-in page (D91); the page runs a `request`-mode
 * handshake through the relay, shows the two words both screens read, and waits for the person who shares the thread to
 * approve or deny it from their inbox or Share. Approved, it keeps the guest phone's credentials as a paired phone does
 * (`pairing.ts`) and opens that one thread; the relay only ever forwards ciphertext, the thread included.
 */
const LinkFields = Schema.Struct({
  relay: Schema.String,
  rendezvous: Schema.String,
  installation: Schema.String,
  thread: Schema.String,
})

const AskedRole = Schema.Literals(['viewer', 'commenter'])
type AskedRole = typeof AskedRole.Type

const Phase = Schema.Literals(['ready', 'asking', 'waiting', 'approved', 'refused', 'failed'])

/** Why a request ended without getting in, read off the host's own words (`askRefusals`); `other` for any it may add. */
const Refusal = Schema.Literals(['denied', 'expired', 'closed', 'busy', 'stopped', 'already', 'other', ''])
type Refusal = typeof Refusal.Type

const Model = Schema.Struct({
  name: Schema.String,
  role: AskedRole,
  /** The trimmed name the request carried, taken once on submit. */
  submitted: Schema.String,
  phase: Phase,
  /** The two words both screens show; empty until the handshake fixed them. */
  code: Schema.String,
  refusal: Refusal,
  /** The refusal's words, or why the relay could not be reached. */
  error: Schema.String,
})

export const AskMessage = UiSchema.TaggedEnum({
  Named: { value: Schema.String },
  PickedRole: { role: AskedRole },
  Submitted: {},
  Shown: { code: Schema.String },
  Approved: { thread: Schema.String },
  Refused: { reason: Schema.String },
  Failed: { message: Schema.String },
  AskedAgain: {},
  Opened: {},
  Left: {},
})
type AskMessage = typeof AskMessage.Type

const refusalOf = (reason: string): Refusal =>
  reason === askRefusals.denied
    ? 'denied'
    : reason === askRefusals.expired
      ? 'expired'
      : reason === askRefusals.closed
        ? 'closed'
        : reason === askRefusals.busy
          ? 'busy'
          : reason === askRefusals.stopped
            ? 'stopped'
            : reason === askRefusals.already
              ? 'already'
              : 'other'

const refusalHeadings: Record<Refusal, string> = {
  denied: 'Not let in',
  expired: 'Nobody answered',
  closed: 'This link takes no requests',
  busy: 'Too many requests',
  stopped: 'Request ended',
  already: 'Already let in',
  other: 'Not let in',
  '': 'Not let in',
}

/** The installation's `Refused` answer arrives as a `refused` channel failure whose message is the host's own words. */
const refusalReason = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'ChannelError' && 'reason' in error && error.reason === 'refused'
    ? String((error as { readonly message?: unknown }).message ?? '')
    : undefined

/**
 * One request, as a stream: the two words as soon as the handshake fixed them, then how it ended. A stream because the
 * words must reach the screen while the request is still waiting, for as long as five minutes.
 */
export class AskForThread extends Command.Service<AskForThread>()('relay/AskForThread', {
  args: { link: LinkFields, role: AskedRole, name: Schema.String },
  success: AskMessage,
  mode: 'switch',
  stream: true,
}) {
  static readonly layer = this.toLayer((args: { readonly link: ThreadLink; readonly role: AskedRole; readonly name: string }) =>
    Stream.callback<AskMessage>(queue =>
      askForThread({
        link: args.link,
        role: args.role,
        name: args.name,
        // M63 (D153): a phone already let in to this installation asks with the key it holds, so the installation counts
        // it as the device it is: "already let in" for a thread it reaches, and (M71, D168) a request to add one it does
        // not, approved onto the same device. The credentials it then keeps replace these, with the same device id.
        device: Pairing.keptKey(args.link.installation),
        onCode: code => Effect.sync(() => Queue.offerUnsafe(queue, AskMessage.Shown({ code }))),
      }).pipe(
        Effect.tap(credentials => Effect.sync(() => Pairing.remember(credentials))),
        Effect.map(credentials => AskMessage.Approved({ thread: credentials.thread })),
        Effect.provide(Layer.mergeAll(Socket.layerWebSocketConstructorGlobal, relayCryptoLayer)),
        Effect.catch(error => {
          const reason = refusalReason(error)
          return Effect.succeed(reason === undefined ? AskMessage.Failed({ message: describeError(error) }) : AskMessage.Refused({ reason }))
        }),
        Effect.flatMap(last => Effect.sync(() => Queue.offerUnsafe(queue, last))),
        Effect.andThen(Queue.end(queue)),
      ),
    ),
  )
}

export class OpenThread extends Command.Service<OpenThread>()('relay/OpenThread', {
  args: { thread: Schema.String },
  success: AskMessage,
}) {
  static readonly layer = this.toLayer((args: { readonly thread: string }) =>
    Effect.sync(() => {
      Pairing.openApp(args.thread)
      return AskMessage.Left()
    }),
  )
}

const styles = {
  page: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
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
  lead: css.class({ margin: 0, fontSize: 'sm', color: 'fg-muted' }),
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  label: css.class({ fontSize: 'sm', color: 'fg-muted' }),
  field: css.class({
    boxSizing: 'border-box',
    minHeight: '44px',
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'base',
    _focus: { borderColor: 'border-strong' },
    _disabled: { color: 'fg-muted', cursor: 'not-allowed' },
  }),
  /** One role row: the kit's radio mark beside its label and what it lets the person do; 44 px tall on a phone. */
  choice: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1.5,
    width: '100%',
    minHeight: '32px',
    paddingInline: 1,
    paddingBlock: 0.75,
    textAlign: 'left',
    font: 'inherit',
    color: 'inherit',
    cursor: 'pointer',
    borderRadius: 'md',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    backgroundColor: 'transparent',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    '&[data-checked]': { borderColor: 'border' },
    phone: { minHeight: '44px' },
  }),
  mark: css.class({ marginTop: 0.25 }),
  choiceBody: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  choiceLabel: css.class({ fontSize: 'sm', color: 'fg' }),
  choiceNote: css.class({ fontSize: 'xs', color: 'fg-muted' }),
  status: css.class({ margin: 0, fontSize: 'md', color: 'fg' }),
  approved: css.class({ margin: 0, fontSize: 'md', color: 'success-ink' }),
  code: css.class({ margin: 0, fontFamily: 'mono', fontSize: 'xl', fontWeight: 'semibold', letterSpacing: 'open', color: 'fg' }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  heading: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
}

/** The two answers, least first, in the words the served sign-in page and the sharer's inbox use. */
const roleChoices: ReadonlyArray<{ readonly role: AskedRole; readonly label: string; readonly note: string }> = [
  { role: 'viewer', label: 'View', note: 'Read the thread and follow it live.' },
  { role: 'commenter', label: 'Comment', note: 'Read it and leave comments.' },
]

const askedWords = (role: AskedRole, name: string): string =>
  `You asked to ${role === 'viewer' ? 'view' : 'comment on'} this thread as ${name}. Waiting for the person who shares it…`

/** What the request carries of the link: the props hold exactly these fields, named once here. */
const linkOf = (props: ThreadLink): ThreadLink => ({
  relay: props.relay,
  rendezvous: props.rendezvous,
  installation: props.installation,
  thread: props.thread,
})

/** View is picked until the person picks more, so a request that never touches the picker asks for the least (D91). */
const rolePicker = (h: Html.H<AskMessage>, picked: AskedRole) =>
  RadioGroup(h, {
    key: 'ask-role',
    props: { value: picked, items: roleChoices.map(choice => ({ value: choice.role })) },
    onEmit: { Picked: ({ value }) => AskMessage.PickedRole({ role: value === 'commenter' ? 'commenter' : 'viewer' }) },
    view: group =>
      group.root(h.div.attr('id', 'ask-role').attr('aria-labelledby', 'ask-role-label').class(styles.group)).children(
        h.span.attr('id', 'ask-role-label').class(styles.label).children('What do you need?'),
        ...roleChoices.map(choice =>
          group
            .radio({
              element: h.button.key(choice.role).attr('type', 'button').attr('data-ask-role', choice.role).class(styles.choice),
              value: choice.role,
            })
            .children(
              group.indicator({ element: h.span.class(`${choiceMark.radio} ${styles.mark}`), value: choice.role, keepMounted: true }),
              h.span
                .class(styles.choiceBody)
                .children(h.span.class(styles.choiceLabel).children(choice.label), h.span.class(styles.choiceNote).children(choice.note)),
            ),
        ),
      ),
  })

const AskDef = Html.component({ name: 'Ask', props: LinkFields, model: Model, message: AskMessage })

export const AskNoDeps = AskDef.make({
  init: () => ({ name: '', role: 'viewer' as const, submitted: '', phase: 'ready' as const, code: '', refusal: '' as const, error: '' }),
  update: ($, message) =>
    AskMessage.match(message, {
      Named: ({ value }) => ($.model.phase === 'ready' || $.model.phase === 'failed' ? $.evolve({ name: value }) : $.evolve({})),
      PickedRole: ({ role }) => ($.model.phase === 'ready' || $.model.phase === 'failed' ? $.evolve({ role }) : $.evolve({})),
      Submitted: () => {
        const submitted = $.model.name.trim().slice(0, 40)
        return ($.model.phase !== 'ready' && $.model.phase !== 'failed') || submitted === ''
          ? $.evolve({})
          : $.evolve({ phase: 'asking' as const, submitted, code: '', refusal: '' as const, error: '' }).run(
              AskForThread.make({ link: linkOf($.props), role: $.model.role, name: submitted }),
            )
      },
      Shown: ({ code }) => $.evolve({ phase: 'waiting' as const, code }),
      // Approved means the credentials are already kept: the thread opens at once, the button is there if it did not.
      Approved: ({ thread }) => $.evolve({ phase: 'approved' as const }).run(OpenThread.make({ thread })),
      Refused: ({ reason }) => $.evolve({ phase: 'refused' as const, refusal: refusalOf(reason), error: reason }),
      Failed: ({ message: error }) => $.evolve({ phase: 'failed' as const, error }),
      AskedAgain: () => $.evolve({ phase: 'ready' as const, code: '', refusal: '' as const, error: '' }),
      Opened: () => $.run(OpenThread.make({ thread: $.props.thread })),
      Left: () => $.evolve({}),
    }),
  view: (h, model) =>
    h.main
      .attrs({ id: 'ask', 'data-phase': model.phase, 'data-refusal': model.refusal === '' ? undefined : model.refusal })
      .class(classes(phoneTargets, styles.page))
      .children(
        h.h1.class(styles.title).children('Ask to join this thread'),
        h.p
          .class(styles.lead)
          .children(
            'The person who shares this thread decides. Once they approve, this phone opens this thread for seven days at most, beside any thread it already opens here.',
          ),
        model.phase === 'waiting'
          ? h.section
              .class(styles.section)
              .children(
                h.p.attrs({ id: 'ask-status', role: 'status' }).class(styles.status).children(askedWords(model.role, model.submitted)),
                h.p.attr('id', 'ask-code').class(styles.code).children(model.code),
                h.p
                  .class(settingsNote)
                  .children('Their screen shows the same two words: tell them, so they know the request is yours. It ends by itself after five minutes.'),
              )
          : model.phase === 'approved'
            ? h.section.class(styles.section).children(
                h.p
                  .attrs({ id: 'ask-approved', role: 'status' })
                  .class(styles.approved)
                  .children(`Approved. This phone is a guest of the thread as ${model.submitted}.`),
                Button(h, { props: { type: 'button' }, onPress: AskMessage.Opened() })
                  .attr('id', 'ask-open')
                  .class(buttonClasses.primary)
                  .children('Open the thread'),
              )
            : model.phase === 'refused'
              ? h.section.class(styles.section).children(
                  h.h2.class(styles.heading).children(refusalHeadings[model.refusal]),
                  h.p.attrs({ id: 'ask-refused', role: 'alert' }).class(inlineError).children(model.error),
                  // M63: a phone already let in has nothing to ask; it opens the app with the access it holds.
                  model.refusal === 'already'
                    ? Button(h, { props: { type: 'button' }, onPress: AskMessage.Opened() })
                        .attr('id', 'ask-open')
                        .class(buttonClasses.primary)
                        .children('Open the app')
                    : model.refusal !== 'closed' &&
                        Button(h, { props: { type: 'button' }, onPress: AskMessage.AskedAgain() })
                          .attr('id', 'ask-again')
                          .class(buttonClasses.primary)
                          .children('Ask again'),
                )
              : h.form
                  .class(styles.form)
                  .on('submit', AskMessage.Submitted())
                  .children(
                    h.div.class(styles.group).children(
                      h.label.attr('for', 'ask-name').class(styles.label).children('Your name'),
                      h.input
                        .attrs({ type: 'text', id: 'ask-name', autocomplete: 'name', maxlength: '40' })
                        // Locked while the request is sent: it already carries this name.
                        .attr('disabled', model.phase === 'asking' ? '' : undefined)
                        .class(styles.field)
                        .value(model.name)
                        .on('input', ({ value }) => AskMessage.Named({ value })),
                    ),
                    rolePicker(h, model.role),
                    Button(h, { props: { type: 'submit', disabled: model.phase === 'asking' || model.name.trim() === '' } })
                      .attr('id', 'ask-submit')
                      .class(buttonClasses.primary)
                      .children(model.phase === 'asking' ? 'Asking…' : 'Ask'),
                    model.phase === 'failed' && h.p.attrs({ id: 'ask-error', role: 'alert' }).class(inlineError).children(model.error),
                  ),
        h.p.class(settingsNote).children('End-to-end encrypted: the relay forwards ciphertext only, and never learns which thread you asked for.'),
      ),
})

const Ask = AskNoDeps.pipe(Component.provide([AskForThread.layer, OpenThread.layer]))

/** Mounts the asking page for one thread link in place of the app; `pair-route.ts` runs it when the fragment holds one. */
export const mountAsk = (link: ThreadLink, container: HTMLElement): void => {
  document.title = 'Ask to join a thread'
  Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        yield* BrowserHost.mountEffect(Ask, linkOf(link), container, { head: false })
        yield* Effect.never
      }),
    ),
  )
}
