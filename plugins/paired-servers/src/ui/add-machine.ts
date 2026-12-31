import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { anchoredPanel } from '@notrecode/web-plugin/anchored-panel'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Effect, Schema } from 'effect'
import { AddMachineDraft, emptyMachineDraft } from '@notrecode/web-plugin/add-machine-draft'

/**
 * Add a machine…, hung from the Runs on chip: the machines already paired (`web.servers`, a live dot from
 * `servers.check`), then the ones a plugin suggests (`servers.suggest`), then an address or pairing link tested before
 * anything is spent. A `notre serve` pairs with a one-time code; a deployed Worker, which has no `notre web sign-in`, with
 * the token it was made with, typed into a masked field. Pairing (`servers.add`) is the page's: Connect hands it over
 * (`Connecting`); a redeemed token never reaches the page, and a typed one is never kept in the draft. Closing hands back what was typed (`Closed.draft`) so the next open restores it.
 */

const Checked = Schema.Struct({ url: Schema.String, code: Schema.Boolean, name: Schema.String })
const decodeChecked = Schema.decodeUnknownEffect(Checked)

const Suggestion = Schema.Struct({ name: Schema.String, url: Schema.String, source: Schema.String, online: Schema.Boolean, os: Schema.NullOr(Schema.String) })
const Suggestions = Schema.Struct({
  machines: Schema.Array(Suggestion),
  notes: Schema.Array(Schema.Struct({ source: Schema.String, message: Schema.String })),
})
const decodeSuggestions = Schema.decodeUnknownEffect(Suggestions)

const Paired = Schema.Struct({ name: Schema.String, url: Schema.String })
const decodePairedList = Schema.decodeUnknownEffect(Schema.Struct({ servers: Schema.Array(Paired) }))
const Reach = Schema.Literals(['checking', 'ok', 'down'])

/** What the other machine runs to print its one-use pairing link. */
const loginCommand = 'notre web sign-in'

/** `anchor`: the id of the element the popover hangs from (the Runs on chip); `draft`'s address is tested at once. */
const AddMachineProps = Schema.Struct({
  id: Schema.String,
  anchor: Schema.String,
  draft: AddMachineDraft,
  /** A background pairing's refusal (`servers.add`), shown under the fields instead of testing the address again. */
  error: Schema.String,
})

/**
 * What the page hears: the popover closed, with the paired machine it picked (`''` when dismissed) and what was left
 * typed; Back to the Runs on menu; or Connect, whose pairing the page runs in the background while the person types.
 */
export const AddMachineEvents = UiSchema.TaggedEnum({
  Closed: { name: Schema.String, draft: AddMachineDraft },
  WentBack: { draft: AddMachineDraft },
  /** `token`: a deployed Worker's token instead of a code (`''` with a code). It is never kept in the draft. */
  Connecting: { name: Schema.String, url: Schema.String, code: Schema.String, token: Schema.String, draft: AddMachineDraft },
})

export const AddMachineMessage = UiSchema.TaggedEnum({
  TypedAddress: { value: Schema.String },
  TypedCode: { value: Schema.String },
  TypedToken: { value: Schema.String },
  /** Code or token: a `notre serve` pairs with a one-time code, a deployed Worker with the token it was made with. */
  PressedCredential: { kind: Schema.Literals(['code', 'token']) },
  TypedName: { value: Schema.String },
  PressedTest: {},
  Tested: { result: Schema.NullOr(Checked), error: Schema.String },
  PressedPair: {},
  PressedClose: {},
  PressedBack: {},
  Suggested: { machines: Schema.Array(Suggestion), notes: Schema.Array(Schema.Struct({ source: Schema.String, message: Schema.String })) },
  PickedSuggestion: { url: Schema.String, name: Schema.String },
  /** `web.servers` answered: the machines this installation already pairs. */
  Listed: { servers: Schema.Array(Paired) },
  Probed: { reached: Schema.Array(Schema.Struct({ url: Schema.String, ok: Schema.Boolean })) },
  PickedPaired: { name: Schema.String },
  /** A paste into the address: tested at once, as t3code's Add environment reads a pasted pairing URL. */
  PastedAddress: { value: Schema.String },
  PressedCopyCommand: {},
  CopiedCommand: { ok: Schema.Boolean },
})

const AddMachineModel = Schema.Struct({
  address: Schema.String,
  code: Schema.String,
  /** A deployed Worker's token, typed into a masked field; never in the draft, so a close forgets it. */
  token: Schema.String,
  credential: Schema.Literals(['code', 'token']),
  name: Schema.String,
  /** What `servers.check` answered for the address as it is now; typing the address again tests it again. */
  checked: Schema.NullOr(Checked),
  busy: Schema.Literals(['', 'testing']),
  error: Schema.String,
  /** What `servers.suggest` offered, online machines first; the notes of the sources that could not answer. */
  suggestions: Schema.Array(Suggestion),
  notes: Schema.Array(Schema.String),
  /** The machines already paired, and what their `/health` answered. */
  paired: Schema.Array(Paired),
  reach: Schema.Record(Schema.String, Reach),
  copied: Schema.Boolean,
})

export class Suggest extends Command.Service<Suggest>()('add-machine/Suggest', { args: {}, success: AddMachineMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      // Suggestions are a convenience: a server without them (or refusing them) leaves the address field as it was.
      return () =>
        client.invokeById('servers.suggest', {}).pipe(
          Effect.flatMap(decodeSuggestions),
          Effect.map(answer => AddMachineMessage.Suggested(answer)),
          Effect.catch(() => Effect.succeed(AddMachineMessage.Suggested({ machines: [], notes: [] }))),
        )
    }),
  )
}

export class ListPaired extends Command.Service<ListPaired>()('add-machine/ListPaired', { args: {}, success: AddMachineMessage }) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => () =>
        client.invokeById('web.servers', {}).pipe(
          Effect.flatMap(decodePairedList),
          Effect.map(answer => AddMachineMessage.Listed(answer)),
          Effect.orElseSucceed(() => AddMachineMessage.Listed({ servers: [] })),
        ),
    ),
  )
}

/** Each paired machine's `/health` (`servers.check`, nothing sent): the dot beside its name. */
export class Probe extends Command.Service<Probe>()('add-machine/Probe', { args: { urls: Schema.Array(Schema.String) }, success: AddMachineMessage }) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ urls }) =>
          Effect.forEach(
            urls,
            url =>
              client.invokeById('servers.check', { url }).pipe(
                Effect.as({ url, ok: true }),
                Effect.orElseSucceed(() => ({ url, ok: false })),
              ),
            { concurrency: 4 },
          ).pipe(Effect.map(reached => AddMachineMessage.Probed({ reached }))),
    ),
  )
}

export class CopyCommand extends Command.Service<CopyCommand>()('add-machine/CopyCommand', { args: { text: Schema.String }, success: AddMachineMessage }) {
  static readonly layer = this.toLayer(Effect.succeed(({ text }) => Effect.map(copyText(text), ok => AddMachineMessage.CopiedCommand({ ok }))))
}

export class Test extends Command.Service<Test>()('add-machine/Test', { args: { url: Schema.String }, success: AddMachineMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ url }) =>
        client.invokeById('servers.check', { url }).pipe(
          Effect.flatMap(decodeChecked),
          Effect.map(result => AddMachineMessage.Tested({ result, error: '' })),
          Effect.catch(error => Effect.succeed(AddMachineMessage.Tested({ result: null, error: describeError(error) }))),
        )
    }),
  )
}

const rowBase = {
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  boxSizing: 'border-box',
  width: '100%',
  minHeight: '36px',
  paddingInline: 1,
  border: 0,
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg',
  fontFamily: 'sans',
  fontSize: 'sm',
  textAlign: 'left',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
  '&[aria-pressed="true"]': { backgroundColor: 'bg-active' },
  '&:disabled': { cursor: 'default', opacity: 0.6 },
  phone: { minHeight: 'tap' },
} as const

const styles = {
  back: css.class({ marginLeft: -1 }),
  titleText: css.class({ flex: 1, minWidth: 0 }),
  /** One group of the list: its small heading, then its rows (Raycast's and Linear's section headings). */
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25 }),
  heading: css.class({ margin: 0, paddingInline: 1, paddingBottom: 0.5, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  row: css.class(rowBase),
  rowName: css.class({ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 'medium' }),
  rowMeta: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontFamily: 'mono',
  }),
  rowAction: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs' }),
  dot: css.class({ flex: 'none', width: '8px', height: '8px', borderRadius: 'full' }),
  online: css.class({ backgroundColor: 'success' }),
  offline: css.class({ backgroundColor: 'border-strong' }),
  checking: css.class({ backgroundColor: 'warning' }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, fontSize: 'sm', color: 'fg-muted' }),
  row2: css.class({ display: 'flex', gap: 1, alignItems: 'center' }),
  input: css.class({
    boxSizing: 'border-box',
    flex: '1 1 auto',
    width: '100%',
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'md',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    phone: { minHeight: 'tap', fontSize: 'lg' },
  }),
  test: css.class({ flex: 'none' }),
  /** Code or token: a quiet text button under the field it switches (GitHub's "Use a recovery code" under 2FA). */
  switch: css.class({ alignSelf: 'flex-start' }),
  /** The test's checks, one per line (JetBrains Gateway's connection steps): a mark, then what it found. */
  checks: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, margin: 0, padding: 0, listStyle: 'none', fontSize: 'sm', color: 'fg-muted' }),
  check: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, overflowWrap: 'anywhere' }),
  ok: css.class({ flex: 'none', color: 'success' }),
  pending: css.class({ flex: 'none', color: 'warning' }),
  /** The other machine's command: the words, the command in mono, its copy button. */
  hint: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', lineHeight: 'base' }),
  copy: css.class({ verticalAlign: 'middle', marginLeft: 0.25 }),
  command: css.class({
    paddingInline: 0.75,
    paddingBlock: 0.25,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'xs',
  }),
}

/** What is left typed, for the page to keep across a close, a Back or a background Connect. */
const draftOf = (model: { readonly address: string; readonly code: string; readonly name: string }): AddMachineDraft => ({
  address: model.address.trim(),
  code: model.code,
  name: model.name,
})

/** A machine already paired is listed once, under Your machines: the tailnet's rows leave it out. */
const unpaired = (machines: ReadonlyArray<typeof Suggestion.Type>, paired: ReadonlyArray<typeof Paired.Type>) =>
  machines.filter(machine => !paired.some(server => server.url === machine.url || server.name === machine.name))

const AddMachineDef = Html.component({
  name: 'AddMachineDialog',
  props: AddMachineProps,
  model: AddMachineModel,
  message: AddMachineMessage,
  events: AddMachineEvents,
})

export const AddMachineDialogNoDeps = AddMachineDef.make({
  init: $ => {
    const address = $.props.draft.address.trim()
    const opened = $.set({
      address,
      code: $.props.draft.code,
      token: '',
      credential: 'code',
      name: $.props.draft.name,
      checked: null,
      busy: address === '' || $.props.error !== '' ? '' : 'testing',
      error: $.props.error,
      suggestions: [],
      notes: [],
      paired: [],
      reach: {},
      copied: false,
    })
      .run(Suggest.make({}))
      .run(ListPaired.make({}))
    return address === '' || $.props.error !== '' ? opened : opened.run(Test.make({ url: address }))
  },
  update: {
    // A new address is a new machine until it is tested again.
    TypedAddress: ($, { value }) => $.evolve({ address: value, checked: null, error: '' }),
    TypedCode: ($, { value }) => $.evolve({ code: value, error: '' }),
    TypedToken: ($, { value }) => $.evolve({ token: value, error: '' }),
    PressedCredential: ($, { kind }) => $.evolve({ credential: kind, error: '' }),
    TypedName: ($, { value }) => $.evolve({ name: value, error: '' }),
    PressedTest: $ => {
      const address = $.model.address.trim()
      if (address === '') return $.evolve({ error: 'Paste the address `notre serve` printed, or the link `notre web sign-in` printed.' })
      return $.evolve({ busy: 'testing', error: '' }).run(Test.make({ url: address }))
    },
    Tested: ($, { result, error }) =>
      result === null
        ? $.evolve({ busy: '', checked: null, error })
        : $.evolve({ busy: '', checked: result, error: '', name: name => (name.trim() === '' ? result.name : name) }),
    PressedPair: $ => {
      const checked = $.model.checked
      if (checked === null || $.model.busy !== '') return $
      const byToken = !checked.code && $.model.credential === 'token'
      if (byToken && $.model.token.trim() === '') return $.evolve({ error: 'Paste the token the server was deployed with.' })
      if (!checked.code && !byToken && $.model.code.trim() === '')
        return $.evolve({ error: 'Paste the one-time code `notre web sign-in` printed on that machine.' })
      if ($.model.name.trim() === '') return $.evolve({ error: 'Name the machine.' })
      return $.emit(
        AddMachineEvents.Connecting({
          name: $.model.name.trim(),
          url: $.model.address.trim(),
          code: byToken ? '' : $.model.code.trim(),
          token: byToken ? $.model.token.trim() : '',
          draft: draftOf($.model),
        }),
      )
    },
    PressedClose: $ => $.emit(AddMachineEvents.Closed({ name: '', draft: draftOf($.model) })),
    PressedBack: $ => $.emit(AddMachineEvents.WentBack({ draft: draftOf($.model) })),
    Suggested: ($, { machines, notes }) =>
      $.evolve({
        suggestions: unpaired([...machines.filter(machine => machine.online), ...machines.filter(machine => !machine.online)], $.model.paired),
        notes: notes.map(note => note.message),
      }),
    Listed: ($, { servers }) => {
      const listed = $.evolve({
        paired: servers,
        reach: Object.fromEntries(servers.map(server => [server.url, 'checking' as const])),
        suggestions: unpaired($.model.suggestions, servers),
      })
      return servers.length === 0 ? listed : listed.run(Probe.make({ urls: servers.map(server => server.url) }))
    },
    Probed: ($, { reached }) => $.evolve({ reach: Object.fromEntries(reached.map(each => [each.url, each.ok ? ('ok' as const) : ('down' as const)])) }),
    PickedPaired: ($, { name }) => $.emit(AddMachineEvents.Closed({ name, draft: emptyMachineDraft })),
    // Into an empty field only: a paste inside a typed address is an edit, tested on Enter or Test. The input event that
    // follows writes the same text.
    PastedAddress: ($, { value }) => {
      const address = value.trim()
      if (address === '' || $.model.address.trim() !== '') return $
      return $.evolve({ address, checked: null, busy: 'testing', error: '' }).run(Test.make({ url: address }))
    },
    PressedCopyCommand: $ => $.run(CopyCommand.make({ text: loginCommand })),
    CopiedCommand: ($, { ok }) => $.evolve({ copied: ok }),
    PickedSuggestion: ($, { url, name }) => {
      return $.evolve({ address: url, name, checked: null, busy: 'testing', error: '' }).run(Test.make({ url }))
    },
  },
  view: (h, model) => {
    const id = (name: string) => `${h.props.id}-${name}`
    const checked = model.checked
    const onEnter =
      (message: typeof AddMachineMessage.Type) =>
      ({ key }: { readonly key: string }) =>
        key === 'Enter' ? message : undefined
    const input = (name: string, value: string) =>
      h.input
        .attr('type', 'text')
        .attr('id', id(name))
        .attr('autocomplete', 'off')
        .attr('spellcheck', 'false')
        .attr(`data-machine-${name}`, '')
        .class(styles.input)
        .value(value)
    const dot = (state: 'ok' | 'down' | 'checking', label: string) =>
      h.span
        .class(classes(styles.dot, state === 'ok' ? styles.online : state === 'checking' ? styles.checking : styles.offline))
        .attr('aria-label', label)
        .attr('role', 'img')
    // Raycast's and Linear's section headings: a group named by its small heading.
    const group = (name: string) => h.div.attr('role', 'group').attr('aria-labelledby', id(name)).attr(`data-machine-${name}`, '').class(styles.section)
    const heading = (name: string, title: string) => h.h3.attr('id', id(name)).class(styles.heading).children(title)
    const paired = model.paired.map(server => {
      const reach = model.reach[server.url] ?? 'checking'
      return h.button
        .attr('type', 'button')
        .attr('data-machine-paired-row', server.name)
        .attr('data-reach', reach)
        .class(styles.row)
        .on('click', AddMachineMessage.PickedPaired({ name: server.name }))
        .children(
          dot(reach, reach === 'ok' ? 'reachable' : reach === 'checking' ? 'checking' : 'not answering'),
          h.span.class(styles.rowName).children(server.name),
          h.span.class(styles.rowMeta).children(server.url),
          h.span.class(styles.rowAction).children(reach === 'down' ? 'Not answering' : 'Use'),
        )
    })
    const tailnet = model.suggestions.map(machine =>
      h.button
        .attr('type', 'button')
        .attr('data-machine-suggestion', machine.url)
        .attr('data-online', machine.online ? 'true' : 'false')
        .attr('aria-pressed', model.address === machine.url ? 'true' : 'false')
        .class(styles.row)
        .on('click', AddMachineMessage.PickedSuggestion({ url: machine.url, name: machine.name }))
        .children(
          dot(machine.online ? 'ok' : 'down', machine.online ? 'online' : 'offline'),
          h.span.class(styles.rowName).children(machine.name),
          h.span.class(styles.rowMeta).children(machine.os ?? ''),
          h.span.class(styles.rowAction).children('Add'),
        ),
    )
    const checks =
      checked === null
        ? model.busy === 'testing'
          ? [h.li.class(styles.check).children(h.span.class(classes(iconMasks.clock, styles.pending)).attr('aria-hidden', 'true'), 'Testing the connection…')]
          : []
        : [
            h.li
              .class(styles.check)
              .attr('data-machine-reached', checked.url)
              .children(h.span.class(classes(iconMasks.check, styles.ok)).attr('aria-hidden', 'true'), `NOTREcode answers at ${checked.url}`),
            h.li
              .class(styles.check)
              .attr('data-machine-code-check', checked.code ? 'in-link' : 'needed')
              .children(
                h.span.class(classes(checked.code ? iconMasks.check : iconMasks.key, checked.code ? styles.ok : styles.pending)).attr('aria-hidden', 'true'),
                checked.code ? 'The link carries its one-time code' : 'It needs a one-time code, or the token it was deployed with',
              ),
          ]
    const error = model.error === '' ? null : h.p.attr('role', 'alert').attr('data-machine-error', '').class(inlineError).children(model.error)
    return Popover(h, {
      key: 'add-machine-popover',
      props: {
        open: true,
        id: id('popover'),
        anchor: h.props.anchor,
        side: 'top',
        align: 'start',
        sideOffset: 8,
        collisionPadding: 8,
        // A dropdown's rule: above or below the chip, never beside it; the body scrolls in the room that side has.
        collisionAvoidance: { side: 'flip', align: 'shift', fallbackAxisSide: 'none' },
        // Closing leaves the focus to what comes next (Runs on reopened by Back, the composer the person types in).
        finalFocus: false,
      },
      // A press outside, Escape or ✕ closes it; focus moving away does not: Runs on hands its focus back as it closes,
      // which dropped the popover the moment its row opened it.
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: ({ reason }) => (reason === 'focus-out' ? undefined : AddMachineMessage.PressedClose()),
        Settled: () => undefined,
      },
      view: popover =>
        h.div.attr('data-add-machine-dialog', '').children(
          popover.portal(h.dialog)?.children(
            popover.backdrop(h.div.class(anchoredPanel.layer)),
            popover.positioner(h.div).children(
              popover
                .popup(h.div.class(classes(anchoredPanel.popup, phoneTargets)))
                .attr('aria-labelledby', id('title'))
                .attr('data-machine-step', checked === null ? 'address' : 'name')
                .children(
                  h.div.class(anchoredPanel.header).children(
                    // Linear's in-menu sub-page: the arrow goes back to Runs on, keeping what was typed.
                    h.button
                      .attr('type', 'button')
                      .attr('data-machine-back', '')
                      .attr('aria-label', 'Back to Runs on')
                      .attr('data-tip', 'Back')
                      .class(classes(buttonClasses.iconSm, styles.back))
                      .on('click', AddMachineMessage.PressedBack())
                      .children(h.span.class(iconMasks.arrowLeft).attr('aria-hidden', 'true')),
                    h.h2.attr('id', id('title')).class(classes(anchoredPanel.title, styles.titleText)).children('Add a machine'),
                    h.button
                      .attr('type', 'button')
                      .attr('data-machine-cancel', '')
                      .attr('aria-label', 'Close')
                      .attr('data-tip', 'Close')
                      .class(buttonClasses.iconSm)
                      .on('click', AddMachineMessage.PressedClose())
                      .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
                  ),
                  h.div.class(anchoredPanel.body).children(
                    paired.length !== 0 && group('paired').children(heading('paired', 'Your machines'), ...paired),
                    tailnet.length !== 0 && group('suggestions').children(heading('suggestions', 'On your tailnet'), ...tailnet),
                    ...model.notes.map(note => h.p.attr('data-machine-note', '').class(inlineError).children(note)),
                    h.div.class(styles.section).children(
                      h.label.class(styles.field).attr('for', id('address')).children('Add by address or pairing link'),
                      h.div.class(styles.row2).children(
                        input('address', model.address)
                          .attr('placeholder', 'http://box.tail1234.ts.net:7340')
                          .attr('autofocus', '')
                          .on('input', ({ value }) => AddMachineMessage.TypedAddress({ value }))
                          .on('paste', ({ text }) => AddMachineMessage.PastedAddress({ value: text }))
                          .on('keydown', onEnter(checked === null ? AddMachineMessage.PressedTest() : AddMachineMessage.PressedPair())),
                        h.button
                          .attr('type', 'button')
                          .attr('data-machine-test', '')
                          .attr('disabled', model.busy !== '' ? '' : undefined)
                          .class(classes(buttonClasses.secondary, styles.test))
                          .on('click', AddMachineMessage.PressedTest())
                          .children(model.busy === 'testing' ? 'Testing…' : 'Test'),
                      ),
                    ),
                    // Under the field it is about: the address until it answers, then the code and the name.
                    checked === null && error,
                    checks.length !== 0 &&
                      h.ul
                        .attr('role', 'status')
                        .attr('data-machine-checks', '')
                        .class(styles.checks)
                        .children(...checks),
                    !(checked === null || checked.code) &&
                      (model.credential === 'code'
                        ? h.label.class(styles.field).children(
                            'One-time code',
                            input('code', model.code)
                              .attr('placeholder', 'notre web sign-in prints it')
                              .on('input', ({ value }) => AddMachineMessage.TypedCode({ value }))
                              .on('keydown', onEnter(AddMachineMessage.PressedPair())),
                          )
                        : h.label.class(styles.field).children(
                            'Token',
                            // Masked and never kept: the page hands it to `servers.add`, which stores it as a `secret:` reference.
                            input('token', model.token)
                              .attr('type', 'password')
                              .attr('placeholder', 'The token the server was deployed with')
                              .on('input', ({ value }) => AddMachineMessage.TypedToken({ value }))
                              .on('keydown', onEnter(AddMachineMessage.PressedPair())),
                          )),
                    !(checked === null || checked.code) &&
                      h.button
                        .attr('type', 'button')
                        .attr('data-machine-credential', model.credential === 'code' ? 'token' : 'code')
                        .class(classes(buttonClasses.ghostSm, styles.switch))
                        .on('click', AddMachineMessage.PressedCredential({ kind: model.credential === 'code' ? 'token' : 'code' }))
                        .children(model.credential === 'code' ? 'Use a token instead' : 'Use a one-time code instead'),
                    checked !== null &&
                      h.label.class(styles.field).children(
                        'Name',
                        input('name', model.name)
                          .attr('maxlength', '80')
                          .on('input', ({ value }) => AddMachineMessage.TypedName({ value }))
                          .on('keydown', onEnter(AddMachineMessage.PressedPair())),
                      ),
                    checked !== null && error,
                    h.p
                      .class(styles.hint)
                      .attr('data-machine-hint', '')
                      .children(
                        'Run ',
                        h.code.class(styles.command).children(loginCommand),
                        ' on the other machine for its pairing link',
                        h.button
                          .attr('type', 'button')
                          .attr('data-machine-copy-command', model.copied ? 'copied' : '')
                          .attr('aria-label', model.copied ? 'Copied' : `Copy ${loginCommand}`)
                          .attr('data-tip', model.copied ? 'Copied' : 'Copy')
                          .class(classes(buttonClasses.iconSm, styles.copy))
                          .on('click', AddMachineMessage.PressedCopyCommand())
                          .children(
                            h.span.class(classes(model.copied ? iconMasks.check : iconMasks.copy, model.copied ? styles.ok : '')).attr('aria-hidden', 'true'),
                          ),
                      ),
                  ),
                  h.div.class(anchoredPanel.footer).children(
                    h.button
                      .attr('type', 'button')
                      .attr('data-machine-pair', '')
                      .attr('disabled', checked === null || model.busy !== '' ? '' : undefined)
                      .class(buttonClasses.primary)
                      .on('click', AddMachineMessage.PressedPair())
                      .children('Add machine'),
                  ),
                ),
            ),
          ),
        ),
    })
  },
})

export const AddMachineDialog = AddMachineDialogNoDeps.pipe(
  Component.provide([Test.layer, Suggest.layer, ListPaired.layer, Probe.layer, CopyCommand.layer], { local: true }),
)
