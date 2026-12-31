import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import {
  type Account,
  AccountKind,
  AccountView,
  accountsAdopt,
  accountsDetect,
  accountsList,
  accountsSignIn,
  accountsQuota,
  accountsStatus,
  DetectedLogin,
  LoginInstructions,
} from '../contracts.ts'
import { accountsImportFrom, ImportResult, type ImportRow } from '../import-contracts.ts'
import { pagePart } from '@notrecode/web-plugin/page-part'
import type { IslandModule } from '@notrecode/web-plugin'
import { Clock, Context, Effect, Schema } from 'effect'
import { copyText, CopyUnavailable } from '@notrecode/web-plugin/clipboard'
import { AccountNames } from '../account-names.ts'
import { AccountParts } from './parts.ts'
import { QuotaWindowView } from './quota-window.ts'
import { accountWatch } from './account-changes.ts'

/** DSH's Add account dialog, the one the AI accounts panel opens: fetched only when Add an account is pressed. */
const AddAccountChild = pagePart('AddAccountDialog', () => import('./add-account.ts').then(module => module.AddAccountDialog))
import { inlineError, settingsPanel } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'

/**
 * Settings › Accounts as an Effect UI component: the CLI logins detected on this machine, one row per account with its
 * sign-in state and quota, the exact command that signs it in, and the forms that add an account or an API key. It reads
 * and writes through `accounts.*` only, so the browser never runs a provider CLI and never sees a token
 * (`plans/onboarding.md`, chunk I).
 */

const CliKind = Schema.Literals(['claude', 'codex', 'opencode', 'copilot', 'vibe', 'antigravity'])
type CliKind = typeof CliKind.Type

/** The env reference an API-key account resolves: the value stays in the server's environment, never here. */
const secretExport = (account: Account): string => `export NOTRECODE_SECRET_${(account.secret ?? 'secret:API_KEY').slice('secret:'.length)}=…`

/** The one line to run, in a terminal where this CLI lives; the browser never runs it. */
const loginLine = (account: Account, instructions: LoginInstructions | undefined): string =>
  account.kind === 'api' ? secretExport(account) : (instructions?.shell ?? '')

/** What is left of a money window, which is the number a cap is actually about; nothing without an amount. */
/** Why routing skips the account and what lifts it: the reset, a top-up, or another account. */
const exhaustedText = (until: number | null): string =>
  `Quota spent, so routing skips this account${until === null ? '' : ` until ${AccountParts.momentText(until)}`}. Wait for the reset, top up, or add another account.`

/**
 * DSH's AI accounts rail (`@dshfiles/ai-accounts` account-group.tsx, quick-account-setup.png): one group per provider,
 * one card per account with its tile, name, one line and a status dot; what an account needs (its sign-in line, its usage
 * bars, the last check's words) opens under its card. Found logins and DSH accounts are one checklist above them.
 */
const styles = {
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  groupName: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, margin: 0, fontSize: 'xs', fontWeight: 'medium', color: 'fg-muted' }),
  groupCount: css.class({ color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  cards: css.class({ display: 'flex', flexDirection: 'column', gap: 1, margin: 0, padding: 0, listStyle: 'none' }),
  pane: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    marginTop: -1,
    paddingBlock: 1.5,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderTopWidth: 0,
    borderStyle: 'solid',
    borderColor: 'border',
    borderBottomLeftRadius: 'lg',
    borderBottomRightRadius: 'lg',
  }),
  foundRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    minHeight: '44px',
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    cursor: 'pointer',
    _hover: { borderColor: 'border-strong' },
  }),
  check: css.class({ flex: 'none', width: '16px', height: '16px', margin: 0 }),
  foundName: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'sm', fontWeight: 'medium' }),
  staying: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, paddingBlock: 0.5 }),
  toolbar: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', justifyContent: 'flex-end' }),
  name: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, fontSize: 'md' }),
  meta: css.class({ color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  windows: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, maxWidth: '480px' }),
  shell: css.class({
    margin: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    fontFamily: 'mono',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
    whiteSpace: 'pre-wrap',
  }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', '&[data-sign-in-ends="soon"], &[data-sign-in-ends="passed"]': { color: 'warning-ink' } }),
  below: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, flex: 1 }),
  actions: css.class({ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }),
}

const AccountsModel = Schema.Struct({
  logins: Schema.Array(DetectedLogin),
  accounts: Schema.Array(AccountView),
  /** The sign-in instructions last read per account id: the shell line the person copies, or an API key's env reference. */
  instructions: Schema.Record(Schema.String, LoginInstructions),
  /** The add panel shows the CLI kinds and the API-key form. */
  adding: Schema.Boolean,
  /** The account whose login line was copied last, so its row can say so. */
  copied: Schema.String,
  busy: Schema.Boolean,
  error: Schema.String,
  /** The accounts whose sign-in details are open: presentation state, read as data like every other. */
  opened: Schema.Array(Schema.String),
  /** What DSH already signed in, as the last preview read it; null when there is no DSH store or the caller may not read it. */
  dsh: Schema.NullOr(ImportResult),
  /** The found rows (`login:<kind>`, `dsh:<source id>`) the person unticked: every other one is added. */
  unticked: Schema.Array(Schema.String),
  /** When the accounts were read: the clock their windows' resets count down from. */
  now: Schema.Number,
  /** How often the person's own write (Add an account, Add found) asked for a read at once. */
  asked: Schema.Int,
  /** The first read answered: before that, no account here means not read yet, never that there is none. */
  loaded: Schema.Boolean,
})

export const AccountsMessage = UiSchema.TaggedEnum({
  Loaded: {
    logins: Schema.Array(DetectedLogin),
    accounts: Schema.Array(AccountView),
    instructions: Schema.Array(LoginInstructions),
    dsh: Schema.optionalKey(Schema.NullOr(ImportResult)),
    now: Schema.Number,
  },
  Failed: { message: Schema.String },
  ClickedAddPanel: {},
  /** The DSH Add account dialog closed; `added` names the account it created, or is empty. */
  ClosedAddAccount: { added: Schema.String },
  ClickedCheck: { account: Schema.String },
  ClickedCopy: { account: Schema.String, shell: Schema.String },
  Copied: { account: Schema.String },
  /** An account's Details disclosure was pressed: its sign-in prose shown, or hidden again. */
  ToggledDetails: { account: Schema.String },
  /** Open AI accounts: the panel holding each account's usage, models and settings, instead of a copy of it here. */
  ClickedOpenPanel: {},
  /** A found login or DSH row was ticked or unticked. */
  ToggledFound: { key: Schema.String },
  ClickedAddFound: {},
  /** The ticked logins and DSH rows became accounts: the rows reload. */
  Imported: {},
})
type AccountsMessage = typeof AccountsMessage.Type

/**
 * What a write tells its host: an account was adopted, added or checked, so a first-run step that reads it can re-check.
 * The Settings section ignores it (its own rows are the DOM); the first-run card reloads its checklist on it.
 */
export const AccountsEvents = UiSchema.TaggedEnum({
  Changed: {},
  /** The page's own `IslandEvents.OpenPanel`: Settings opens the AI accounts panel on it. */
  OpenPanel: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.Json) },
})

const failed = (error: unknown) => Effect.succeed(AccountsMessage.Failed({ message: describeError(error) }))

type Kernel = Context.Service.Shape<typeof KernelClient>

/** Whether a signed-in account's sign-in is near its end, or past it: its card then offers the sign-in, as a signed-out one's does. */
const endsNear = (view: AccountView, now: number): boolean => {
  const when = AccountParts.signInEnd({ view, now })?.when
  return when === 'soon' || when === 'passed'
}

/** The logins on this machine, the stored accounts, and the sign-in line of every account that is not signed in or soon will not be. */
const readAccounts = Effect.fn('accounts read')(function* (client: Kernel) {
  // The DSH preview reads one bounded metadata file and is refused to anyone but the owner: no store, no banner.
  const [detection, accounts, dsh] = yield* Effect.all([
    client.invoke(accountsDetect, {}),
    client.invoke(accountsList, {}),
    client.invoke(accountsImportFrom, { source: 'dsh' }).pipe(Effect.orElseSucceed(() => null)),
  ])
  const now = yield* Clock.currentTimeMillis
  const instructions = yield* Effect.forEach(
    accounts.filter(view => (view.auth?.state !== 'authenticated' && view.auth?.state !== 'unverified') || endsNear(view, now)),
    view => client.invoke(accountsSignIn, { account: view.account.id }),
    { concurrency: 'unbounded' },
  )

  return AccountsMessage.Loaded({ logins: detection.logins, accounts, instructions, dsh, now })
})

/** Every account written anywhere, unsettled (`LiveRead` paces it), and a connection that is back after a drop. */
const accountsChanged = changeEvents({ watch: [accountWatch(change => change !== 'working')], reloads: true })

const accountsRead = () =>
  LiveRead.follow({
    changes: accountsChanged,
    read: KernelClient.use(readAccounts),
    failed: error => AccountsMessage.Failed({ message: describeError(error) }),
  })

/**
 * The found checklist's one press: adopt the ticked logins (each checked once through its CLI), then import the ticked
 * DSH rows. The reload that follows reads every sign-in line still owed.
 */
export class AddFound extends Command.Service<AddFound>()('accounts/AddFound', {
  args: { kinds: Schema.Array(CliKind), dsh: Schema.Array(Schema.String) },
  success: AccountsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ kinds, dsh }: { readonly kinds: ReadonlyArray<CliKind>; readonly dsh: ReadonlyArray<string> }) =>
        Effect.gen(function* () {
          const adopted = kinds.length === 0 ? [] : (yield* client.invoke(accountsAdopt, { kinds })).adopted.map(account => account.id)
          const imported =
            dsh.length === 0
              ? []
              : (yield* client.invoke(accountsImportFrom, { source: 'dsh', apply: true, only: [...dsh] })).rows.flatMap(row =>
                  row.imported && row.account !== null ? [row.account] : [],
                )
          // Each new account is checked once, so its card opens on its state rather than "Not checked yet".
          yield* Effect.forEach([...adopted, ...imported], account => Effect.ignore(client.invoke(accountsStatus, { account })), { concurrency: 'unbounded' })

          return AccountsMessage.Imported()
        }).pipe(Effect.catch(error => failed(error)))
    }),
  )
}

/** "Check again": the CLI's status, then its quota, then the rows read both back. */
export class CheckAccount extends Command.Service<CheckAccount>()('accounts/CheckAccount', {
  args: { account: Schema.String },
  success: AccountsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ account }: { readonly account: string }) =>
        Effect.gen(function* () {
          yield* client.invoke(accountsStatus, { account })
          yield* client.invoke(accountsQuota, { account })
          return yield* readAccounts(client)
        }).pipe(Effect.catch(error => failed(error)))
    }),
  )
}

/** Copy the exact line: the component writes only the text it shows. */
export class CopyShell extends Command.Service<CopyShell>()('accounts/CopyShell', {
  args: { account: Schema.String, shell: Schema.String },
  success: AccountsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ account, shell }: { readonly account: string; readonly shell: string }): Effect.Effect<AccountsMessage> =>
      copyText(shell).pipe(
        Effect.flatMap(copied =>
          copied
            ? Effect.succeed<AccountsMessage>(AccountsMessage.Copied({ account }))
            : Effect.succeed<AccountsMessage>(
                AccountsMessage.Failed({
                  message: describeError(new CopyUnavailable({ message: 'could not copy the line', hint: 'Select the line and copy it by hand.' })),
                }),
              ),
        ),
      ),
    ),
  )
}

const AccountsDef = Html.component({
  name: 'Accounts',
  /**
   * The id prefix this drawing owns: `accounts` in Settings, `onboarding-accounts` inside the first-run card, so two
   * live drawings never share an element id. Optional because a Settings island mounts with no props.
   */
  props: Schema.Struct({ scope: Schema.optionalKey(Schema.String) }),
  model: AccountsModel,
  message: AccountsMessage,
  events: AccountsEvents,
})

const isPending = (login: DetectedLogin) => login.adoptable && login.account === null

type Model = typeof AccountsModel.Type

/** One row of the found checklist: a login on this machine, or an account DSH signed in, named and never pathed. */
interface Found {
  readonly key: string
  readonly kind: AccountKind
  readonly provider: string | null
  readonly name: string
  readonly meta: string
  /** The login's kind to adopt, or the DSH row to import. */
  readonly source: { readonly _tag: 'login'; readonly kind: CliKind } | { readonly _tag: 'dsh'; readonly id: string }
}

/** A DSH API-key row's provider is the kind DSH wrote it with (`mistral`, `opencode-go`, `commandcode`). */
const dshProvider = (row: ImportRow) => (row.kind === 'api' ? row.sourceKind : null)

/** The logins no account uses yet, then the DSH rows that can be attached: what one press adds. */
const foundOf = (model: Model): ReadonlyArray<Found> => [
  ...model.logins.filter(isPending).map((login): Found => ({
    key: `login:${login.kind}`,
    kind: login.kind,
    provider: null,
    name: AccountNames.provider({ kind: login.kind, provider: null }),
    meta: 'Login found on this machine',
    source: { _tag: 'login', kind: login.kind },
  })),
  ...(model.dsh?.rows ?? []).flatMap((row): ReadonlyArray<Found> => {
    if (row.kind === null || (row.action !== 'home' && row.action !== 'secret')) return []
    const named = { kind: row.kind, provider: dshProvider(row) }
    return [
      {
        key: `dsh:${row.sourceId}`,
        ...named,
        name: row.displayName ?? AccountNames.fromId({ ...named, id: row.sourceId }),
        meta: `From DSH · ${AccountNames.product(named)}${row.enabled ? '' : ' · off in DSH'}`,
        source: { _tag: 'dsh', id: row.sourceId },
      },
    ]
  }),
]

const tickedOf = (model: Model) => foundOf(model).filter(found => !model.unticked.includes(found.key))

/** What the one press adds: the ticked logins' kinds and the ticked DSH rows' ids. */
const foundSources = (model: Model) => {
  const ticked = tickedOf(model)
  return {
    kinds: ticked.flatMap(found => (found.source._tag === 'login' ? [found.source.kind] : [])),
    dsh: ticked.flatMap(found => (found.source._tag === 'dsh' ? [found.source.id] : [])),
  }
}

export const AccountsNoDeps = AccountsDef.make({
  init: $ =>
    $.set({
      logins: [],
      accounts: [],
      instructions: {},
      adding: false,
      copied: '',
      busy: false,
      error: '',
      opened: [],
      dsh: null,
      unticked: [],
      now: 0,
      asked: 0,
      loaded: false,
    }),
  update: {
    Loaded: ($, { logins, accounts, instructions, dsh, now }) =>
      $.evolve({
        logins,
        accounts,
        now,
        dsh: dsh ?? null,
        // A load is the full truth: a sign-in that succeeded drops the line it no longer needs.
        instructions: Object.fromEntries(instructions.map(instruction => [instruction.account, instruction])),
        busy: false,
        error: '',
        loaded: true,
      }),
    ClickedAddPanel: $ => $.evolve({ adding: true, error: '' }),
    // The account the dialog added opens on its card: its sign-in line, if one is owed, is the next thing to do.
    ClosedAddAccount: ($, { added }) =>
      added === ''
        ? $.evolve({ adding: false })
        : $.evolve({ adding: false, opened: open => (open.includes(added) ? open : [...open, added]), asked: $.model.asked + 1 }).emit(
            AccountsEvents.Changed(),
          ),
    ClickedCheck: ($, { account }) => $.evolve({ busy: true, copied: '' }).run(CheckAccount.make({ account })),
    ClickedCopy: ($, { account, shell }) => $.run(CopyShell.make({ account, shell })),
    Copied: ($, { account }) => $.evolve({ copied: account }),
    ToggledDetails: ($, { account }) => $.evolve({ opened: open => (open.includes(account) ? open.filter(each => each !== account) : [...open, account]) }),
    ClickedOpenPanel: $ => $.emit(AccountsEvents.OpenPanel({ kind: 'ai-accounts', params: {} })),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    ToggledFound: ($, { key }) => $.evolve({ unticked: off => (off.includes(key) ? off.filter(each => each !== key) : [...off, key]) }),
    ClickedAddFound: $ => $.evolve({ busy: true, error: '' }).run(AddFound.make(foundSources($.model))),
    Imported: $ => $.evolve({ busy: false, unticked: [], error: '', asked: $.model.asked + 1 }).emit(AccountsEvents.Changed()),
  },
  subscriptions: ({ model }) => [Subscription.make('accounts', model.asked, accountsRead)],
  view: (h, model) => {
    const scope = h.props.scope ?? 'accounts'
    const id = (name: string) => `${scope}-${name}`
    const found = foundOf(model)
    const ticked = tickedOf(model)
    const staying = (model.dsh?.rows ?? []).filter(row => row.action === 'skipped' || row.action === 'conflict')
    const empty = model.accounts.length === 0 && found.length === 0
    /** When the account has to be signed in again: always in its details, on the closed card only once it is near. */
    const signInNote = (view: AccountView) => {
      const end = AccountParts.signInEnd({ view, now: model.now })
      if (end === null) return null
      return { near: endsNear(view, model.now), line: h.p.class(styles.note).attr('data-sign-in-ends', end.when).children(end.text) }
    }
    /** What opens under a card: usage, the last check's words, the sign-in line with Copy, and Check again. */
    const detailsPane = (view: AccountView) => {
      const account = view.account
      const laneNote = (entry: AccountView) => {
        const note = AccountParts.laneNote({ quota: entry.quota, now: model.now })
        return note === null ? null : h.p.class(styles.note).attr('data-state', 'limited-lane').children(note)
      }
      const signIn = signInNote(view)
      const line = loginLine(account, model.instructions[account.id])
      const windows = view.quota?.windows ?? []
      const prose = line === '' ? '' : (model.instructions[account.id]?.instructions ?? '')
      const checked = view.auth?.detail ?? null
      return h.li
        .key(`details-${account.id}`)
        .attr('id', id(`details-body-${account.id}`))
        .attr('data-account-details', account.id)
        .class(styles.pane)
        .children(
          windows.length === 0
            ? view.quota === null
              ? null
              : h.p
                  .attr('id', id(`quota-${account.id}`))
                  .class(styles.note)
                  .children(view.quota.reason ?? 'This CLI exposes no usage window.')
            : h.div
                .attr('id', id(`quota-${account.id}`))
                .class(styles.windows)
                .children(
                  ...windows.map(window => QuotaWindowView.row(h, { window, now: model.now })),
                  view.quota?.reason != null && h.p.class(styles.note).children(view.quota.reason),
                ),
          view.quota?.exhausted === true &&
            h.p
              .attr('id', id(`exhausted-${account.id}`))
              .attr('data-state', 'exhausted')
              .class(styles.note)
              .children(exhaustedText(view.quota.exhaustedUntil)),
          view.quota?.exhausted !== true && laneNote(view),
          !(checked === null || checked === '') && h.p.class(styles.note).children(checked),
          signIn?.line,
          prose !== '' && h.p.class(styles.note).children(prose),
          line !== '' && h.pre.class(styles.shell).children(h.code.attr('id', id(`login-${account.id}`)).children(line)),
          h.div.class(styles.actions).children(
            line !== '' &&
              Button(h, { props: { type: 'button', disabled: model.busy }, onPress: AccountsMessage.ClickedCopy({ account: account.id, shell: line }) })
                .attr('id', id(`copy-${account.id}`))
                .class(buttonClasses.secondarySm)
                .children(model.copied === account.id ? 'Copied' : 'Copy'),
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: AccountsMessage.ClickedCheck({ account: account.id }) })
              .attr('id', id(`check-${account.id}`))
              .class(buttonClasses.secondarySm)
              .children('Check again'),
          ),
        )
    }
    const accountCard = (view: AccountView) => {
      const account = view.account
      const open = model.opened.includes(account.id)
      const signIn = loginLine(account, model.instructions[account.id]) !== '' && (view.auth?.state !== 'authenticated' || endsNear(view, model.now))
      const quota = QuotaWindowView.compact(h, { maximums: view.account.maximums, windows: view.quota?.windows ?? [], now: model.now })
      const signInEnds = signInNote(view)
      const near = signInEnds?.near === true ? signInEnds.line : null
      return [
        AccountParts.accountCard(h, {
          view: { ...view, account: { ...account, displayName: AccountNames.readable(account) } },
          selected: open,
          onSelect: AccountsMessage.ToggledDetails({ account: account.id }),
          detail: 'plan',
          now: model.now,
          expanded: open,
          // Open, its details carry every window in full: the card's own lines step aside so each window shows once.
          quota: open ? [] : near === null ? (quota === null ? [] : [quota]) : [h.div.class(styles.below).children(near, quota)],
          actions: [
            h.button
              .attr('type', 'button')
              .attr('id', id(`details-${account.id}`))
              .attr('aria-expanded', String(open))
              .attr('aria-controls', id(`details-body-${account.id}`))
              .class(signIn ? buttonClasses.secondarySm : AccountParts.disclosure)
              .on('click', () => AccountsMessage.ToggledDetails({ account: account.id }))
              .children(signIn ? 'Sign in' : 'Details'),
          ],
        }),
        open ? detailsPane(view) : null,
      ]
    }
    /** One provider's accounts under its name: DSH's account rail, grouped the way Settings › AI accounts lists them. */
    const groups = [...Map.groupBy(model.accounts, view => AccountNames.provider(view.account)).entries()]
    const foundRow = (row: Found) => {
      const checked = !model.unticked.includes(row.key)
      const rowId = id(`found-${row.key.replace(':', '-')}`)
      return h.li
        .key(row.key)
        .attr('data-found', row.key)
        .children(
          h.label
            .attr('for', rowId)
            .class(styles.foundRow)
            .children(
              h.input
                .attr('id', rowId)
                .attr('type', 'checkbox')
                .attr('data-found-toggle', row.key)
                .attr('checked', checked ? '' : undefined)
                .attr('disabled', model.busy ? '' : undefined)
                .class(styles.check)
                .on('change', () => AccountsMessage.ToggledFound({ key: row.key })),
              AccountParts.providerMark(h, { kind: row.kind, provider: row.provider, size: 'tile', label: AccountNames.provider(row) }),
              h.span.class(styles.name).children(h.span.class(styles.foundName).children(row.name), h.span.class(styles.meta).children(row.meta)),
            ),
        )
    }
    return h.section
      .attr('id', scope)
      .class(settingsPanel)
      .children(
        !(scope !== 'accounts' || empty) &&
          h.div.class(styles.toolbar).children(
            Button(h, { props: { type: 'button' }, onPress: AccountsMessage.ClickedOpenPanel() })
              .attr('id', id('open-panel'))
              .class(buttonClasses.secondarySm)
              .children('Open AI accounts'),
          ),
        found.length !== 0 &&
          h.div
            .attr('id', id('found'))
            .class(styles.group)
            .children(
              h.h3.class(styles.groupName).children('Found on this machine'),
              h.ul.class(styles.cards).children(...found.map(foundRow)),
              staying.length !== 0 &&
                h.details.children(
                  h.summary.class(styles.note).children(`${staying.length} can’t be imported`),
                  h.ul.class(styles.cards).children(
                    ...staying.map(row =>
                      h.li
                        .key(row.sourceId)
                        .attr('data-dsh-row', row.sourceId)
                        .class(styles.staying)
                        .children(
                          h.span
                            .class(styles.foundName)
                            .children(row.displayName ?? AccountNames.fromId({ kind: row.kind ?? 'api', id: row.sourceId, provider: row.sourceKind })),
                          h.span.class(styles.meta).children(row.reason ?? ''),
                          row.hint !== null && h.span.class(styles.meta).children(row.hint),
                        ),
                    ),
                  ),
                ),
              h.div.class(styles.actions).children(
                Button(h, { props: { type: 'button', disabled: model.busy || ticked.length === 0 }, onPress: AccountsMessage.ClickedAddFound() })
                  .attr('id', id('add-found'))
                  .class(buttonClasses.primarySm)
                  .children(model.busy ? 'Adding…' : ticked.length === 1 ? 'Add 1 account' : `Add ${ticked.length} accounts`),
              ),
            ),
        ...groups.map(([provider, views]) =>
          h.div
            .key(`group-${provider}`)
            .attr('data-provider-group', provider)
            .class(styles.group)
            .children(
              h.h3.class(styles.groupName).children(provider, h.span.class(styles.groupCount).children(String(views.length))),
              h.ul.class(styles.cards).children(...views.flatMap(accountCard)),
            ),
        ),
        !model.loaded && model.error === '' && h.p.attr('id', id('loading')).attr('role', 'status').class(styles.note).children('Loading accounts…'),
        model.loaded &&
          empty &&
          h.p.attr('id', id('empty')).class(styles.note).children('No AI account yet: add the CLI sign-in you already use, or an API key.'),
        model.adding &&
          AddAccountChild(h, {
            key: 'add-account',
            props: { scope: id('add-account') },
            onEmit: event => AccountsMessage.ClosedAddAccount({ added: event.added }),
          }),
        h.div.class(styles.actions).children(
          Button(h, { props: { type: 'button', disabled: model.busy }, onPress: AccountsMessage.ClickedAddPanel() })
            .attr('id', id('add'))
            .attr('aria-haspopup', 'dialog')
            .class(model.loaded && empty ? buttonClasses.primarySm : buttonClasses.secondarySm)
            .children('Add an account'),
        ),
        model.error === ''
          ? h.p.attr('id', id('error'))
          : h.p
              .attrs({ id: id('error'), role: 'alert' })
              .class(inlineError)
              .children(model.error),
      )
  },
})

/** Accounts on Effect UI: its Commands read and write through the page's connection, provided by the island. */
export const Accounts = AccountsNoDeps.pipe(Component.provide([AddFound.layer, CheckAccount.layer, CopyShell.layer]))

/** Settings › Accounts as the island its `SettingsSection` loads (`@notrecode/ai-accounts/ui/accounts`). */
export default { component: Accounts, events: AccountsEvents } satisfies IslandModule<typeof AccountsEvents.Type>
