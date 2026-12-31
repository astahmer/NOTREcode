import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'

const AuthStatus = Schema.Struct({
  account: Schema.String,
  state: Schema.Literals(['authenticated', 'unverified', 'unauthenticated', 'unknown']),
  method: Schema.NullOr(Schema.String),
  detail: Schema.String,
  signInEndsAt: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  checkedAt: Schema.Int,
})

const QuotaWindow = Schema.Struct({
  label: Schema.String,
  kind: Schema.String,
  usedPercent: Schema.Number,
  resetsAt: Schema.NullOr(Schema.Int),
})

const Quota = Schema.Struct({
  state: Schema.Literals(['known', 'unreported', 'unknown']),
  windows: Schema.Array(QuotaWindow),
  exhausted: Schema.Boolean,
  exhaustedUntil: Schema.NullOr(Schema.Int),
  remainingPercent: Schema.NullOr(Schema.Number),
  reason: Schema.NullOr(Schema.String),
  checkedAt: Schema.Int,
})

const AccountView = Schema.Struct({
  account: Schema.Struct({
    id: Schema.String,
    kind: Schema.String,
    displayName: Schema.String,
    host: Schema.String,
    enabled: Schema.Boolean,
  }),
  auth: Schema.NullOr(AuthStatus),
  quota: Schema.NullOr(Quota),
})

const LoginInstructions = Schema.Struct({
  account: Schema.String,
  host: Schema.String,
  command: Schema.Array(Schema.String),
  shell: Schema.String,
  instructions: Schema.String,
})

const Adopted = Schema.Struct({
  adopted: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String, displayName: Schema.String })),
  skipped: Schema.Array(Schema.Struct({ profileDir: Schema.String, reason: Schema.String })),
})

const RowKey = Schema.Struct({ account: Schema.String })

const accountOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data).account

/** `2023-11-15 06:13` in UTC: when a CLI answered, the same in every terminal. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** Signed in, signed out, or not checked yet: what a status check said, in one glyph and one phrase. */
const authOf = (auth: Schema.Schema.Type<typeof AuthStatus> | null) => {
  if (auth === null) return { glyph: '?', text: 'status not checked' }
  if (auth.state === 'authenticated') return { glyph: '✓', text: 'signed in' }
  if (auth.state === 'unauthenticated') return { glyph: '✗', text: 'signed out' }
  if (auth.state === 'unverified') return { glyph: '?', text: 'key unverified' }
  return { glyph: '?', text: 'status unknown' }
}

/** Signed in, signed out, not checked yet, or disabled: the one thing an account row is read for. */
const stateOf = (view: Schema.Schema.Type<typeof AccountView>) => (view.account.enabled ? authOf(view.auth) : { glyph: '○', text: 'disabled' })

/** What the last quota read said, in one phrase: the fullest plan window's remaining share. */
const quotaWords = (quota: Schema.Schema.Type<typeof Quota>) => {
  if (quota.exhausted) return quota.exhaustedUntil === null ? 'quota spent' : `quota spent until ${moment(quota.exhaustedUntil)}`
  if (quota.state === 'unknown') return 'quota unknown'
  if (quota.state === 'unreported') return 'quota not reported by CLI'
  if (quota.remainingPercent === null) return 'remaining amount unavailable'
  if (quota.remainingPercent > 0 && quota.remainingPercent < 1) return '<1% left'
  return `${Math.round(quota.remainingPercent)}% left`
}

/** A reading can be days old (a provider's billing lags, a CLI went unread), so the phrase says when it was taken. */
const quotaText = (view: Schema.Schema.Type<typeof AccountView>) =>
  view.quota === null ? 'quota not read' : `${quotaWords(view.quota)} · as of ${moment(view.quota.checkedAt)}`

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> =>
  ScreenSpecs.decode(Schema.Array(AccountView), output).map(view => ({
    key: view.account.id,
    label: `${stateOf(view).glyph} ${view.account.displayName}`,
    detail: `${view.account.kind} · ${stateOf(view).text} · ${quotaText(view)}`,
    section: view.account.enabled ? 'enabled' : 'disabled',
    data: { account: view.account.id },
  }))

/** The command to copy: the provider's own CLI, inside this account's profile, then what to do next. */
const loginText = (output: Schema.Json): string => {
  const login = ScreenSpecs.decode(LoginInstructions, output)
  return [
    `${login.account} · ${login.host}`,
    '',
    ...(login.command.length === 0 ? ['an API-key account: its secret holds the key, so there is nothing to sign in to'] : ['paste this line:', login.shell]),
    '',
    login.instructions,
  ].join('\n')
}

/** What adopting the logins already on this machine did, and why it left the rest alone. */
const adoptText = (output: Schema.Json): string => {
  const result = ScreenSpecs.decode(Adopted, output)
  return [
    `${result.adopted.length} adopted · ${result.skipped.length} skipped`,
    ...result.adopted.map(account => `${account.id} · ${account.kind} · ${account.displayName}`),
    ...result.skipped.map(skip => `${skip.profileDir}: ${skip.reason}`),
    ...(result.adopted.length + result.skipped.length === 0 ? ['no CLI login found on this machine: sign one in with its own CLI, then adopt again'] : []),
  ].join('\n')
}

/** One account's last status check: what its CLI answered, by which method, when, and what to do when it is signed out. */
const statusText = (output: Schema.Json): string => {
  const status = ScreenSpecs.decode(AuthStatus, output)
  const state = authOf(status)
  return [
    `${status.account} · ${state.text}${status.method === null ? '' : ` · ${status.method}`}`,
    '',
    status.detail,
    ...(status.state !== 'authenticated' || status.signInEndsAt === undefined
      ? []
      : [status.signInEndsAt === null ? 'when this sign-in ends: unknown' : `sign in again before ${moment(status.signInEndsAt)}`]),
    `checked ${moment(status.checkedAt)}`,
    ...(status.state === 'authenticated' ? [] : ['l shows the command that signs it in · a adopts the logins already on this machine']),
  ].join('\n')
}

/**
 * The AI accounts with their signed-in state and plan quota: `s` asks the highlighted one's own CLI whether it is signed
 * in, `r` re-reads the quota each enabled one has left, `l` shows the command to sign one in, `a` adopts the logins
 * already here.
 */
const accountsScreen: ScreenSpec = {
  id: 'accounts',
  title: 'Accounts',
  slash: 'accounts',
  load: { operation: 'accounts.list', input: () => ({}) },
  rows,
  actions: [
    {
      key: 's',
      label: 'Status',
      operation: 'accounts.status',
      input: row => ({ account: accountOf(row) }),
      confirm: false,
      after: 'result',
      format: statusText,
    },
    {
      // `accounts.refresh` records what it reads, so reloading the rows is what shows the new quota: the reading belongs
      // to the account it was read from, not to a result view that would hide every other account.
      key: 'r',
      label: 'Refresh',
      operation: 'accounts.refresh',
      input: () => ({}),
      confirm: false,
      after: 'reload',
    },
    {
      key: 'l',
      label: 'Sign in',
      operation: 'accounts.signIn',
      input: row => ({ account: accountOf(row), mode: 'instructions' }),
      confirm: false,
      after: 'result',
      format: loginText,
    },
    {
      key: 'a',
      label: 'Adopt sign-ins',
      operation: 'accounts.adopt',
      input: () => ({}),
      confirm: true,
      after: 'result',
      format: adoptText,
    },
  ],
}

export default accountsScreen
