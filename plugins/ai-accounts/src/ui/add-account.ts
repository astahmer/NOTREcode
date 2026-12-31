import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Dialog } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { ModelProvider, modelsProviders } from '@notrecode/models/providers-contracts'
import { secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Intent, KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Redacted, Schema } from 'effect'
import { accountsAdd, accountsEnable, accountsSignIn, accountsRemove } from '../contracts.ts'
import { accountsUpdate } from '../panel-contracts.ts'
import { panelGlyphs } from './panel-styles.ts'
import { AccountParts } from './parts.ts'

/**
 * DSH's add-account flow (owner round 12, r12-img11 / r12-img13), ported from `@dshfiles/ai-accounts` 0.1.0 (MIT,
 * `account-setup-dialog.tsx`): "Add account · Choose a provider" as a grid of provider cards, then "Connect <provider> ·
 * Added only after verification" with the account's name, the subscription or API-key mode, the official CLI's sign-in
 * command, and one Verify press. Every step is an operation: the subscription path adds a disabled account with its own
 * private profile (`accounts.add`), reads its sign-in line (`accounts.signIn`) and enables it only once its CLI reports it
 * signed in (`accounts.enable { verify }`); Cancel removes it again (`accounts.remove`). The API-key path stores the
 * pasted key (`secrets.set`) and keeps only its `secret:` reference. The panel's Add account, its empty state and the
 * status bar's + all open this one dialog.
 */

const CliKind = Schema.Literals(['claude', 'codex', 'opencode', 'copilot', 'vibe', 'antigravity'])
type CliKind = typeof CliKind.Type

/** DSH's order: the subscriptions first, then the providers only an API key reaches. */
const cliKinds: ReadonlyArray<CliKind> = ['codex', 'claude', 'copilot', 'vibe', 'antigravity', 'opencode']

/** The API-key provider each subscription also offers in its second mode; Copilot has none. */
const keyProviders = new Map<CliKind, string>([
  ['claude', 'anthropic'],
  ['codex', 'openai'],
  ['vibe', 'mistral'],
  ['opencode', 'opencode-go'],
])

/** Providers the dialog never offers: the offline demo and the scripted test model need no account. */
const hiddenProviders = new Set(['offline', 'scripted'])

const cliNames = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  opencode: 'OpenCode CLI',
  copilot: 'Copilot CLI',
  vibe: 'Vibe CLI',
  antigravity: 'Antigravity CLI',
} satisfies Record<CliKind, string>

const subscriptionHints = {
  claude: 'Use your Claude subscription. No API key needed.',
  codex: 'Use your ChatGPT plan through the Codex CLI. No API key needed.',
  opencode: 'Use your OpenCode Go plan through the OpenCode CLI. No API key needed.',
  copilot: 'Use your GitHub Copilot plan through the Copilot CLI.',
  vibe: 'Use your Le Chat or Vibe plan through the Vibe CLI. No API key needed.',
  antigravity: 'Use your Google Antigravity plan through the agy CLI. No API key needed.',
} satisfies Record<CliKind, string>

/** The card picked: a subscription CLI (with its API-key twin, if any) or a provider only a key reaches. */
const Choice = Schema.Struct({ kind: Schema.NullOr(CliKind), provider: Schema.String, label: Schema.String })
type Choice = typeof Choice.Type

const Mode = Schema.Literals(['subscription', 'key'])
type Mode = typeof Mode.Type

/** The disabled account a subscription connection prepared: removed on Cancel, enabled by Verify. */
const Pending = Schema.Struct({ account: Schema.String, shell: Schema.String, profileDir: Schema.String })

const AddAccountModel = Schema.Struct({
  providers: Schema.Array(ModelProvider),
  choice: Schema.NullOr(Choice),
  mode: Mode,
  name: Schema.String,
  editingName: Schema.Boolean,
  /** More options: an existing CLI profile to adopt instead of a fresh private one. */
  profileDir: Schema.String,
  /** The pasted key, redacted so the model never prints it; it lives only until the press that stores it. */
  key: Schema.Redacted(Schema.String),
  pending: Schema.NullOr(Pending),
  /** The idempotency key of the add this dialog is making: kept across a failed try, new once an add succeeded. */
  intent: Schema.String,
  moreOpen: Schema.Boolean,
  commandOpen: Schema.Boolean,
  howOpen: Schema.Boolean,
  copied: Schema.Boolean,
  busy: Schema.Literals(['', 'preparing', 'verifying']),
  error: Schema.String,
})
type AddAccountModel = typeof AddAccountModel.Type

export const AddAccountMessage = UiSchema.TaggedEnum({
  LoadedProviders: { providers: Schema.Array(ModelProvider) },
  Chose: { choice: Choice },
  PressedBack: {},
  PickedMode: { mode: Mode },
  PressedEditName: {},
  TypedName: { value: Schema.String },
  FinishedName: {},
  ToggledMore: {},
  ToggledCommand: {},
  ToggledHow: {},
  TypedProfileDir: { value: Schema.String },
  AppliedProfileDir: {},
  TypedKey: { value: Schema.String },
  Prepared: { account: Schema.String, shell: Schema.String, profileDir: Schema.String },
  PressedCopy: {},
  Copied: {},
  PressedVerify: {},
  Verified: { account: Schema.String },
  /** `intent`: the key the failed add was sent with, kept so a retry adds once; absent once nothing it added is left. */
  Failed: { message: Schema.String, intent: Schema.optionalKey(Schema.String) },
  /** The prepared account is gone; `close` when Cancel asked for it, so the dialog closes only once nothing is left. */
  Discarded: { close: Schema.Boolean },
  PressedClose: {},
})
type AddAccountMessage = typeof AddAccountMessage.Type

/** What the host hears: the dialog closed, with the account it added if any. */
export const AddAccountEvents = UiSchema.TaggedEnum({ Closed: { added: Schema.String } })

const failed = (error: unknown) => Effect.succeed(AddAccountMessage.Failed({ message: describeError(error) }))

export class LoadProviders extends Command.Service<LoadProviders>()('add-account/LoadProviders', { args: {}, success: AddAccountMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      // An installation without the models plugin offers the subscriptions alone.
      return () =>
        client.invoke(modelsProviders, {}).pipe(
          Effect.orElseSucceed(() => []),
          Effect.map(providers => AddAccountMessage.LoadedProviders({ providers })),
        )
    }),
  )
}

/** A disabled account with its own profile (or the one adopted), then the line that signs it in. */
export class Prepare extends Command.Service<Prepare>()('add-account/Prepare', {
  args: { kind: CliKind, name: Schema.String, profileDir: Schema.String, replaces: Schema.String, intent: Schema.String },
  success: AddAccountMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly kind: CliKind; readonly name: string; readonly profileDir: string; readonly replaces: string; readonly intent: string }) => {
        const idempotencyKey = input.intent === '' ? Intent.fresh() : input.intent
        return Effect.gen(function* () {
          if (input.replaces !== '') yield* client.invoke(accountsRemove, { account: input.replaces, confirm: true, deleteProfile: true })
          const fields = { kind: input.kind, enabled: false, displayName: input.name, idempotencyKey }
          const account = yield* client.invoke(accountsAdd, input.profileDir === '' ? fields : { ...fields, profileDir: input.profileDir })
          const login = yield* client.invoke(accountsSignIn, { account: account.id })

          return AddAccountMessage.Prepared({ account: account.id, shell: login.shell, profileDir: input.profileDir })
          // The account it added stays (a failed sign-in line is read again), so a retry with the same key finds it.
        }).pipe(Effect.catch(error => Effect.succeed(AddAccountMessage.Failed({ message: describeError(error), intent: idempotencyKey }))))
      }
    }),
  )
}

/** Cancel: the prepared account and the private profile notrecode made for it go; an adopted profile stays. */
export class Discard extends Command.Service<Discard>()('add-account/Discard', {
  args: { account: Schema.String, close: Schema.Boolean },
  success: AddAccountMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ account, close }: { readonly account: string; readonly close: boolean }) =>
        client.invoke(accountsRemove, { account, confirm: true, deleteProfile: true }).pipe(
          Effect.as(AddAccountMessage.Discarded({ close })),
          Effect.orElseSucceed(() => AddAccountMessage.Discarded({ close })),
        )
    }),
  )
}

/** Verify: the name as typed, then `accounts.enable { verify }`, which refuses with the next step unless signed in. */
export class Verify extends Command.Service<Verify>()('add-account/Verify', {
  args: { account: Schema.String, name: Schema.String },
  success: AddAccountMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ account, name }: { readonly account: string; readonly name: string }) =>
        Effect.gen(function* () {
          yield* client.invoke(accountsUpdate, { account, displayName: name })
          yield* client.invoke(accountsEnable, { account, verify: true })

          return AddAccountMessage.Verified({ account })
        }).pipe(Effect.catch(failed))
    }),
  )
}

/** The API-key path: the key to the secret store, an account holding only its reference, enabled once it resolves. */
export class AddKey extends Command.Service<AddKey>()('add-account/AddKey', {
  args: { provider: Schema.String, name: Schema.String, key: Schema.Redacted(Schema.String), intent: Schema.String },
  success: AddAccountMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly provider: string; readonly name: string; readonly key: Redacted.Redacted<string>; readonly intent: string }) => {
        const idempotencyKey = input.intent === '' ? Intent.fresh() : input.intent
        return Effect.gen(function* () {
          const stored = yield* client.invoke(secretsSet, { value: input.key, for: input.provider })
          const added = yield* Effect.result(
            client.invoke(accountsAdd, {
              kind: 'api',
              provider: input.provider,
              secret: stored.reference,
              enabled: false,
              displayName: input.name,
              idempotencyKey,
            }),
          )
          // Nothing was added, or the answer was lost: the same key again adds at most one account.
          if (added._tag === 'Failure') return AddAccountMessage.Failed({ message: describeError(added.failure), intent: idempotencyKey })
          const account = added.success
          yield* client
            .invoke(accountsEnable, { account: account.id, verify: true })
            .pipe(Effect.tapError(() => client.invoke(accountsRemove, { account: account.id, confirm: true }).pipe(Effect.ignore)))

          return AddAccountMessage.Verified({ account: account.id })
          // A key that did not verify removed its account: the next try is a new add, with a new key.
        }).pipe(Effect.catch(failed))
      }
    }),
  )
}

export class CopyCommand extends Command.Service<CopyCommand>()('add-account/CopyCommand', { args: { shell: Schema.String }, success: AddAccountMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ shell }: { readonly shell: string }) =>
      copyText(shell).pipe(
        Effect.map(copied =>
          copied ? AddAccountMessage.Copied() : AddAccountMessage.Failed({ message: 'Could not copy the command. Open Sign-in command and copy it by hand.' }),
        ),
      ),
    ),
  )
}

const styles = {
  viewport: css.class({ position: 'fixed', inset: 0, display: 'grid', placeItems: 'center', padding: 2, phone: { padding: 0, placeItems: 'stretch' } }),
  backdrop: css.class({ position: 'fixed', inset: 0, backgroundColor: 'backdrop' }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    boxSizing: 'border-box',
    width: 'min(34rem, calc(100vw - 2rem))',
    maxHeight: 'calc(100dvh - 2rem)',
    overflowY: 'auto',
    padding: 3,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'palette',
    // A phone's add-account flow is a full-height sheet: the grid and the form need the whole screen.
    phone: {
      width: '100vw',
      maxHeight: 'none',
      height: '100dvh',
      borderWidth: 0,
      borderRadius: 0,
      padding: 2,
      $raw: { paddingTop: 'max(16px, env(safe-area-inset-top))', paddingBottom: 'max(16px, env(safe-area-inset-bottom))' },
    },
  }),
  head: css.class({ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 2 }),
  headText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  title: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold', color: 'fg' }),
  description: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  grid: css.class({ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 1, phone: { gridTemplateColumns: 'minmax(0, 1fr)' } }),
  card: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    minHeight: '52px',
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'md',
    fontWeight: 'medium',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '1px' },
    '& > [data-mark]': { width: '20px', height: '20px' },
  }),
  identity: css.class({ display: 'flex', alignItems: 'center', gap: 1.5, minHeight: '36px', '& > [data-mark]': { width: '28px', height: '28px' } }),
  name: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold', color: 'fg', overflowWrap: 'anywhere' }),
  nameInput: css.class({
    flex: '1 1 auto',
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
    phone: { minHeight: 'tap' },
  }),
  fold: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    alignSelf: 'flex-start',
    minHeight: '28px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    phone: { minHeight: 'tap' },
  }),
  chevron: css.class({
    display: 'inline-block',
    width: 0,
    height: 0,
    borderTopWidth: '4px',
    borderBottomWidth: '4px',
    borderLeftWidth: '6px',
    borderStyle: 'solid',
    borderTopColor: 'transparent',
    borderBottomColor: 'transparent',
    borderLeftColor: 'fg-muted',
    borderRightWidth: 0,
    transitionProperty: 'transform',
    transitionDuration: 'fast',
    '[aria-expanded="true"] > &': { transform: 'rotate(90deg)' },
  }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  shell: css.class({
    margin: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    fontFamily: 'mono',
    fontSize: 'xs',
    overflowWrap: 'anywhere',
    whiteSpace: 'pre-wrap',
  }),
  stack: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, fontSize: 'sm', color: 'fg-muted' }),
  row: css.class({ display: 'flex', gap: 1, alignItems: 'center', phone: { flexDirection: 'column', alignItems: 'stretch' } }),
  wide: css.class({ width: '100%' }),
  footer: css.class({ display: 'flex', justifyContent: 'flex-end', gap: 1, marginTop: 'auto', phone: { '& > button': { width: '100%' } } }),
}

const AddAccountDef = Html.component({
  name: 'AddAccountDialog',
  /** The id prefix this drawing owns, so the panel's and the status bar's dialogs never share an element id. */
  props: Schema.Struct({ scope: Schema.String }),
  model: AddAccountModel,
  message: AddAccountMessage,
  events: AddAccountEvents,
})

const fresh: AddAccountModel = {
  providers: [],
  choice: null,
  mode: 'subscription',
  name: '',
  editingName: false,
  profileDir: '',
  key: Redacted.make(''),
  pending: null,
  intent: '',
  moreOpen: false,
  commandOpen: false,
  howOpen: false,
  copied: false,
  busy: '',
  error: '',
}

/** The cards the grid offers: every subscription CLI, then each provider only an API key reaches. */
const choicesOf = (providers: ReadonlyArray<ModelProvider>): ReadonlyArray<Choice> => {
  const twinned = new Set(keyProviders.values())
  return [
    ...cliKinds.map(kind => ({ kind, provider: keyProviders.get(kind) ?? '', label: AccountParts.kindLabels[kind] })),
    ...providers
      .filter(provider => !twinned.has(provider.id) && !hiddenProviders.has(provider.id))
      .map(provider => ({ kind: null, provider: provider.id, label: provider.label })),
  ]
}

/** Whose key the API-key mode asks for: the provider's own name (Anthropic for the Claude card), as the catalog spells it. */
const keyLabel = (choice: Choice, providers: ReadonlyArray<ModelProvider>) => providers.find(provider => provider.id === choice.provider)?.label ?? choice.label

type Step = { readonly _tag: 'choose' } | { readonly _tag: 'connect'; readonly choice: Choice }

const stepOf = (model: AddAccountModel): Step => (model.choice === null ? { _tag: 'choose' } : { _tag: 'connect', choice: model.choice })

export const AddAccountDialogNoDeps = AddAccountDef.make({
  init: $ => $.set(fresh).run(LoadProviders.make()),
  update: {
    LoadedProviders: ($, { providers }) => $.evolve({ providers }),
    Chose: ($, { choice }) => {
      const next = $.evolve({ choice, mode: choice.kind === null ? 'key' : 'subscription', name: choice.label, error: '' })
      return choice.kind === null
        ? next
        : next.evolve({ busy: 'preparing' }).run(Prepare.make({ kind: choice.kind, name: choice.label, profileDir: '', replaces: '', intent: $.model.intent }))
    },
    PressedBack: $ => {
      const pending = $.model.pending
      const back = $.set({ ...fresh, providers: $.model.providers })
      return pending === null ? back : back.run(Discard.make({ account: pending.account, close: false }))
    },
    PickedMode: ($, { mode }) => {
      const choice = $.model.choice
      if (choice === null || mode === $.model.mode) return $.evolve({})
      const next = $.evolve({ mode, error: '', copied: false, intent: '' })
      const pending = $.model.pending
      if (mode === 'key') return pending === null ? next : next.evolve({ pending: null }).run(Discard.make({ account: pending.account, close: false }))
      if (choice.kind === null) return next
      return next.evolve({ busy: 'preparing' }).run(
        Prepare.make({
          kind: choice.kind,
          name: $.model.name.trim() || choice.label,
          profileDir: $.model.profileDir.trim(),
          replaces: '',
          intent: $.model.intent,
        }),
      )
    },
    PressedEditName: $ => $.evolve({ editingName: true }),
    TypedName: ($, { value }) => $.evolve({ name: value }),
    FinishedName: $ => $.evolve({ editingName: false, name: name => (name.trim() === '' ? ($.model.choice?.label ?? '') : name.trim()) }),
    ToggledMore: $ => $.evolve({ moreOpen: open => !open }),
    ToggledCommand: $ => $.evolve({ commandOpen: open => !open }),
    ToggledHow: $ => $.evolve({ howOpen: open => !open }),
    TypedProfileDir: ($, { value }) => $.evolve({ profileDir: value }),
    AppliedProfileDir: $ => {
      const kind = $.model.choice?.kind ?? null
      if (kind === null) return $.evolve({})
      return $.evolve({ busy: 'preparing', error: '', copied: false }).run(
        Prepare.make({
          kind,
          name: $.model.name.trim() || ($.model.choice?.label ?? ''),
          profileDir: $.model.profileDir.trim(),
          replaces: $.model.pending?.account ?? '',
          intent: $.model.intent,
        }),
      )
    },
    TypedKey: ($, { value }) => $.evolve({ key: Redacted.make(value) }),
    Prepared: ($, { account, shell, profileDir }) => $.evolve({ pending: { account, shell, profileDir }, busy: '', intent: '' }),
    PressedCopy: $ => ($.model.pending === null ? $.evolve({}) : $.run(CopyCommand.make({ shell: $.model.pending.shell }))),
    Copied: $ => $.evolve({ copied: true, error: '' }),
    PressedVerify: $ => {
      const choice = $.model.choice
      if (choice === null || $.model.busy !== '') return $.evolve({})
      const name = $.model.name.trim() === '' ? choice.label : $.model.name.trim()
      if ($.model.mode === 'key') {
        if (Redacted.value($.model.key).trim() === '') return $.evolve({ error: `Paste a ${keyLabel(choice, $.model.providers)} API key first.` })
        const key = Redacted.make(Redacted.value($.model.key).trim())
        return $.evolve({ busy: 'verifying', error: '', key: Redacted.make('') }).run(
          AddKey.make({ provider: choice.provider, name, key, intent: $.model.intent }),
        )
      }
      const pending = $.model.pending
      if (pending === null) return $.evolve({})
      return $.evolve({ busy: 'verifying', error: '' }).run(Verify.make({ account: pending.account, name }))
    },
    Verified: ($, { account }) => $.set({ ...fresh, providers: $.model.providers }).emit(AddAccountEvents.Closed({ added: account })),
    Failed: ($, { message, intent }) => $.evolve({ busy: '', error: message, intent: intent ?? '' }),
    Discarded: ($, { close }) => (close ? $.set({ ...fresh, providers: $.model.providers }).emit(AddAccountEvents.Closed({ added: '' })) : $.evolve({})),
    PressedClose: $ => {
      const pending = $.model.pending
      if (pending === null) return $.set({ ...fresh, providers: $.model.providers }).emit(AddAccountEvents.Closed({ added: '' }))
      // The host unmounts the dialog on Closed: the prepared account goes first, so Cancel never leaves one behind.
      return $.evolve({ pending: null, busy: 'preparing' }).run(Discard.make({ account: pending.account, close: true }))
    },
  },
  view: (h, model) => {
    const id = (name: string) => `${h.props.scope}-${name}`
    const step = stepOf(model)
    const fold = (input: { readonly name: string; readonly label: string; readonly open: boolean; readonly onToggle: AddAccountMessage }) =>
      h.button
        .attr('type', 'button')
        .attr('aria-expanded', String(input.open))
        .attr('aria-controls', id(input.name))
        .attr('data-add-fold', input.name)
        .class(styles.fold)
        .on('click', input.onToggle)
        .children(h.span.class(styles.chevron).attr('aria-hidden', 'true'), input.label)
    const chooser = () =>
      h.div
        .class(styles.grid)
        .attr('data-add-providers', '')
        .children(
          ...choicesOf(model.providers).map(choice =>
            h.button
              .key(`${choice.kind ?? 'api'}:${choice.provider}`)
              .attr('type', 'button')
              .attr('data-add-provider', choice.kind ?? choice.provider)
              .class(styles.card)
              .on('click', AddAccountMessage.Chose({ choice }))
              .children(
                AccountParts.providerMark(h, { kind: choice.kind ?? 'api', provider: choice.provider, size: 'glyph', label: '' }).attr('aria-hidden', 'true'),
                `${choice.label} account`,
              ),
          ),
        )
    const connect = (choice: Choice) => {
      const kind = choice.kind
      const busy = model.busy !== ''
      const identity = h.div
        .class(styles.identity)
        .attr('data-add-identity', '')
        .children(
          AccountParts.providerMark(h, { kind: kind ?? 'api', provider: choice.provider, size: 'glyph', label: choice.label }),
          model.editingName
            ? h.input
                .attr('type', 'text')
                .attr('id', id('name'))
                .attr('aria-label', 'Account name')
                .attr('maxlength', '120')
                .attr('autofocus', '')
                .attr('data-add-name-input', '')
                .class(styles.nameInput)
                .value(model.name)
                .on('input', ({ value }) => AddAccountMessage.TypedName({ value }))
                .on('blur', AddAccountMessage.FinishedName())
                .on('keydown', ({ key }) => (key === 'Enter' || key === 'Escape' ? AddAccountMessage.FinishedName() : undefined))
            : h.p.class(styles.name).attr('data-add-name', '').children(model.name),
          !model.editingName &&
            h.button
              .attr('type', 'button')
              .attr('aria-label', 'Rename account')
              .attr('data-tip', 'Rename')
              .attr('data-add-rename', '')
              .class(buttonClasses.iconSm)
              .on('click', AddAccountMessage.PressedEditName())
              .children(h.span.class(panelGlyphs.pencil).attr('aria-hidden', 'true')),
        )
      const modes =
        kind === null || !keyProviders.has(kind)
          ? null
          : PanelParts.segmented(h, {
              label: 'Add account with',
              value: model.mode,
              options: [
                { value: 'subscription', label: `${AccountParts.kindLabels[kind]} account` },
                { value: 'key', label: 'API key' },
              ],
              marker: 'data-add-mode',
              choice: true,
              onPick: mode => AddAccountMessage.PickedMode({ mode }),
            })
      const subscription = (cli: CliKind) => [
        fold({ name: 'more', label: 'More options', open: model.moreOpen, onToggle: AddAccountMessage.ToggledMore() }),
        model.moreOpen
          ? h.div
              .attr('id', id('more'))
              .class(styles.stack)
              .children(
                h.label.class(styles.field).children(
                  `Existing ${cliNames[cli]} profile`,
                  h.div.class(styles.row).children(
                    h.input
                      .attr('type', 'text')
                      .attr('placeholder', 'A private profile notrecode creates')
                      .attr('data-add-profile', '')
                      .class(styles.nameInput)
                      .value(model.profileDir)
                      .on('input', ({ value }) => AddAccountMessage.TypedProfileDir({ value })),
                    h.button
                      .attr('type', 'button')
                      .attr('disabled', busy || model.profileDir.trim() === (model.pending?.profileDir ?? '') ? '' : undefined)
                      .class(buttonClasses.secondarySm)
                      .on('click', AddAccountMessage.AppliedProfileDir())
                      .children('Use this profile'),
                  ),
                ),
              )
          : null,
        h.p.class(styles.note).children(subscriptionHints[cli]),
        fold({ name: 'command', label: 'Sign-in command', open: model.commandOpen, onToggle: AddAccountMessage.ToggledCommand() }),
        model.commandOpen
          ? h.pre
              .attr('id', id('command'))
              .attr('data-add-command', '')
              .class(styles.shell)
              .children(model.pending?.shell ?? 'Preparing a private profile…')
          : null,
        h.button
          .attr('type', 'button')
          .attr('data-add-copy', '')
          .attr('disabled', model.pending === null ? '' : undefined)
          .class(buttonClasses.secondary)
          .on('click', AddAccountMessage.PressedCopy())
          .children(model.copied ? 'Copied: run it in a terminal, then verify' : `Copy ${cliNames[cli]} sign-in command`),
        h.button
          .attr('type', 'button')
          .attr('data-add-verify', '')
          .attr('disabled', busy || model.pending === null ? '' : undefined)
          .class(buttonClasses.primary)
          .on('click', AddAccountMessage.PressedVerify())
          .children(model.busy === 'verifying' ? 'Checking sign-in…' : 'Verify subscription and add account'),
      ]
      const apiKey = [
        h.label.class(styles.field).children(
          `${keyLabel(choice, model.providers)} API key`,
          h.input
            .attr('type', 'password')
            .attr('autocomplete', 'off')
            .attr('spellcheck', 'false')
            .attr('data-webmcp-sensitive', '')
            .attr('data-add-key', '')
            .class(styles.nameInput)
            .value(Redacted.value(model.key))
            .on('input', ({ value }) => AddAccountMessage.TypedKey({ value }))
            .on('keydown', ({ key }) => (key === 'Enter' ? AddAccountMessage.PressedVerify() : undefined)),
        ),
        h.p.class(styles.note).children("Stored in this machine's secret store. notrecode keeps only its secret: reference."),
        h.button
          .attr('type', 'button')
          .attr('data-add-verify', '')
          .attr('disabled', busy ? '' : undefined)
          .class(buttonClasses.primary)
          .on('click', AddAccountMessage.PressedVerify())
          .children(model.busy === 'verifying' ? 'Verifying…' : 'Verify and add account'),
      ]
      return h.div
        .class(styles.stack)
        .attr('data-add-connect', choice.kind ?? choice.provider)
        .attr('data-add-current-mode', model.mode)
        .children(
          identity,
          modes,
          ...(model.mode === 'subscription' && kind !== null ? subscription(kind) : apiKey),
          fold({ name: 'how', label: 'How this works', open: model.howOpen, onToggle: AddAccountMessage.ToggledHow() }),
          model.howOpen &&
            h.p
              .attr('id', id('how'))
              .class(styles.note)
              .children(
                model.mode === 'subscription'
                  ? "The sign-in runs in the provider's official CLI, inside this account's own private profile, and notrecode never reads its tokens. Verify asks that CLI whether it is signed in and adds the account only then; Cancel removes the profile again."
                  : 'The key goes to the first ready secret store on this machine and is resolved on the server when a model is called. The account holds only its secret: reference and is added once that reference resolves.',
              ),
        )
    }
    return Dialog(h, {
      props: { open: true, id: id('dialog') },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => AddAccountMessage.PressedClose(),
        Settled: () => undefined,
      },
      view: dialog =>
        h.div.attr('data-add-account-dialog', h.props.scope).children(
          dialog.portal(h.dialog)?.children(
            dialog.backdrop(h.div.class(styles.backdrop)),
            dialog.viewport(h.div.class(styles.viewport)).children(
              dialog
                .popup(h.div.class(classes(styles.popup, phoneTargets)))
                .attr('data-add-step', step._tag)
                .children(
                  h.div
                    .class(styles.head)
                    .children(
                      h.div
                        .class(styles.headText)
                        .children(
                          dialog.title(h.h2.class(styles.title)).children(step._tag === 'choose' ? 'Add account' : `Connect ${step.choice.label}`),
                          dialog
                            .description(h.p.class(styles.description))
                            .children(step._tag === 'choose' ? 'Choose a provider.' : 'Added only after verification.'),
                        ),
                      h.button
                        .attr('type', 'button')
                        .attr('aria-label', 'Close')
                        .attr('data-add-close', '')
                        .class(buttonClasses.iconSm)
                        .on('click', AddAccountMessage.PressedClose())
                        .children(h.span.class(panelGlyphs.close).attr('aria-hidden', 'true')),
                    ),
                  step._tag === 'choose' ? chooser() : connect(step.choice),
                  model.busy === 'preparing' && h.p.class(styles.note).attr('role', 'status').children('Preparing a private profile…'),
                  model.error !== '' && h.p.attr('role', 'alert').attr('data-add-error', '').class(inlineError).children(model.error),
                  h.div
                    .class(styles.footer)
                    .children(
                      step._tag === 'connect' &&
                        h.button
                          .attr('type', 'button')
                          .attr('data-add-back', '')
                          .class(buttonClasses.ghost)
                          .on('click', AddAccountMessage.PressedBack())
                          .children('Back'),
                      h.button
                        .attr('type', 'button')
                        .attr('data-add-cancel', '')
                        .class(buttonClasses.ghost)
                        .on('click', AddAccountMessage.PressedClose())
                        .children('Cancel'),
                    ),
                ),
            ),
          ),
        ),
    })
  },
})

/** The dialog on Effect UI: its reads and writes go through the host island's connection. */
export const AddAccountDialog = AddAccountDialogNoDeps.pipe(
  Component.provide([LoadProviders.layer, Prepare.layer, Discard.layer, Verify.layer, AddKey.layer, CopyCommand.layer], { local: true }),
)
