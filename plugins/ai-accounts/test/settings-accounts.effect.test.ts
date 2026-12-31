// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { AddFound, CheckAccount, CopyShell, AccountsEvents, AccountsMessage, AccountsNoDeps } from '../src/ui/settings-accounts.ts'

type View = import('@notrecode/ai-accounts/contracts').AccountView
type ImportRow = import('../src/import-contracts.ts').ImportRow
const account = (id: string, kind: 'claude' | 'codex' | 'api', patch: Partial<Pick<View, 'auth' | 'quota'>> = {}) => ({
  account: {
    id,
    kind,
    displayName: `${kind} ${id}`,
    host: 'local',
    profileDir: kind === 'api' ? null : `/home/me/.${kind}`,
    secret: kind === 'api' ? 'secret:ANTHROPIC_API_KEY' : null,
    provider: kind === 'api' ? 'anthropic' : null,
    enabled: true,
    priority: 0,
    labels: [],
    allowExtraUsage: false,
    createdAt: 0,
  },
  auth: null,
  readDueAt: null,
  quota: null,
  ...patch,
})

/** When the scenes' accounts were read. */
const readAt = 1_767_225_700_000

const signedOut = account('claude-1', 'claude', {
  auth: { account: 'claude-1', state: 'unauthenticated', method: null, detail: 'Not logged in', checkedAt: 1 },
  quota: {
    account: 'claude-1',
    state: 'known',
    windows: [{ id: 'five_hour', label: 'Session', kind: 'session', usedPercent: 42, resetsAt: null, windowMinutes: 300 }],
    extraUsage: null,
    exhausted: false,
    exhaustedUntil: null,
    remainingPercent: 58,
    reason: null,
    checkedAt: 1,
  },
})

const instructions = {
  account: 'claude-1',
  host: 'local',
  command: ['claude', 'auth', 'login'],
  environment: { CLAUDE_CONFIG_DIR: '/home/me/.claude' },
  shell: 'env -u ANTHROPIC_API_KEY CLAUDE_CONFIG_DIR=/home/me/.claude claude auth login',
  instructions: 'Run this on this machine, finish the sign-in, then check with accounts.status.',
  status: null,
}

const detection = {
  logins: [
    { kind: 'codex' as const, profileDir: '/home/me/.codex', adoptable: true, account: null, hint: 'Adopt it to route Codex turns through this login.' },
  ],
  pending: 1,
  settled: false,
}

/** The accounts' live read: `asked` counts the person's own writes, each of which reads at once. */
const readKey = (asked = 0) => Subscription.keyOf('accounts', asked)

const loaded = () => AccountsMessage.Loaded({ now: readAt, logins: detection.logins, accounts: [signedOut], instructions: [instructions] })

const dshRow = (patch: Partial<ImportRow>): ImportRow => ({
  sourceId: 'x',
  sourceKind: 'claude',
  displayName: null,
  enabled: true,
  home: null,
  shadowHome: null,
  keyVariable: null,
  extraUsage: false,
  action: 'home',
  kind: 'claude',
  account: 'x',
  target: null,
  imported: false,
  reason: null,
  hint: null,
  ...patch,
})

/** What `accounts.importFrom { source: 'dsh' }` previews: two homes to attach, one row that stays behind. */
const dshPreview = {
  source: '/home/me/.dsh/plugins/ai-accounts/accounts.json',
  applied: false,
  rows: [
    dshRow({
      sourceId: 'claude_work_51c00034cc344e32b40449e27f2be4d9',
      displayName: 'Claude LM',
      account: 'claude_work_51c00034cc344e32b40449e27f2be4d9',
      target: '/home/me/.dsh/plugins/ai-accounts/homes/claude_work_51c00034cc344e32b40449e27f2be4d9',
    }),
    dshRow({
      sourceId: 'codex-second',
      sourceKind: 'codex',
      kind: 'codex',
      displayName: 'CodexEveAlan',
      account: 'codex-second',
      target: '/home/me/.codex-dshx/primary',
    }),
    dshRow({
      sourceId: 'github-copilot_work',
      sourceKind: 'github-copilot',
      displayName: 'GitHub Copilot 1',
      action: 'skipped' as const,
      kind: null,
      account: 'github-copilot_work',
      reason: 'DSH signs this Copilot account in through its own plugin OAuth',
      hint: 'notre accounts add --id github-copilot_work --kind copilot, then notre accounts sign-in github-copilot_work',
    }),
  ],
  counts: { rows: 3, home: 2, secret: 0, skipped: 1, conflict: 0, imported: 0 },
  hint: '2 DSH row(s) can be attached',
}

const byRole = (role: 'button', name: string) => HtmlLocator.role(role, { name })

describe('Accounts on Effect UI', () => {
  it.effect('scene: an account is a card with its state in words; the sign-in line, Copy and Check again wait behind Sign in (owner round 37)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountsNoDeps, {})
      s.subscription(readKey(), loaded())
        .expect(Locator.text('Sign-in expired'))
        .toExist()
        // The card carries the window as the panel does: its label, a bar and what is left.
        .expect(Locator.inside(Locator.attr('data-account-card', 'claude-1'), Locator.attr('data-part', 'account-quota')))
        .toHaveText(/Session.*58% left/)
        .expect(Locator.text(instructions.shell))
        .toBeAbsent()
        .expect(byRole('button', 'Copy'))
        .toBeAbsent()
        .click(byRole('button', 'Sign in'))
        .expect(Locator.text(instructions.shell))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-account-details', 'claude-1'), Locator.attr('data-account-window', 'five_hour')))
        .toHaveText(/Session.*58% left.*Reset time unavailable/)
        .expect(byRole('button', 'Copy'))
        .toExist()
        .expect(byRole('button', 'Check again'))
        .toExist()
    }),
  )

  it.effect('scene: accounts read by provider, by name: no account id and no profile path on the card', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountsNoDeps, {})
      const work = account('claude-work', 'claude')
      const named = {
        ...work,
        account: { ...work.account, displayName: "DSH account claude_work; Claude Code's own login, adopted with `notre accounts adopt`" },
      }
      s.subscription(
        readKey(),
        AccountsMessage.Loaded({ now: readAt, logins: [], accounts: [named, signedOut, account('codex-work', 'codex')], instructions: [] }),
      )
        .expect(Locator.attr('data-provider-group', 'Claude'))
        .toExist()
        .expect(Locator.attr('data-provider-group', 'Codex'))
        .toExist()
        .expect(Locator.text('Claude work'))
        .toExist()
        .expect(Locator.text('adopted with'))
        .toBeAbsent()
        .expect(Locator.text('/home/me/.claude'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: compact rows — only kinds with a login or an account, the prose behind Details, and a link to AI accounts (PP4)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountsNoDeps, {})
      s.subscription(readKey(), loaded())
        .expect(Locator.attr('data-found', 'login:codex'))
        .toExist()
        .expect(Locator.attr('data-provider-group', 'Claude'))
        .toExist()
        // A CLI with no login on this machine and no account is a choice in Add an account, not an empty card.
        .expect(Locator.attr('data-provider-group', 'Copilot'))
        .toBeAbsent()
        .expect(Locator.text(instructions.instructions))
        .toBeAbsent()
        .click(Locator.attr('id', 'accounts-details-claude-1'))
        .expect(Locator.text(instructions.instructions))
        .toExist()
        .click(byRole('button', 'Open AI accounts'))
        .emitted(AccountsEvents.OpenPanel({ kind: 'ai-accounts', params: {} }))
    }),
  )

  it.effect('scene: a sign-in that ends soon is on the closed card, with Sign in; a far one and an unknown one only in the details', () =>
    Effect.gen(function* () {
      const day = 86_400_000
      const signedIn = (id: string, kind: 'claude' | 'codex' | 'api', patch: { readonly signInEndsAt?: number | null }) =>
        account(id, kind, { auth: { account: id, state: 'authenticated', method: null, detail: 'signed in', checkedAt: 1, ...patch } })
      const s = yield* HtmlScene.make(AccountsNoDeps, {})
      s.subscription(
        readKey(),
        AccountsMessage.Loaded({
          now: readAt,
          logins: [],
          accounts: [
            signedIn('soon', 'claude', { signInEndsAt: readAt + 2 * day }),
            signedIn('week', 'claude', { signInEndsAt: readAt + 6 * day }),
            signedIn('later', 'claude', { signInEndsAt: readAt + 30 * day }),
            signedIn('undated', 'codex', { signInEndsAt: null }),
            signedIn('key', 'api', {}),
          ],
          instructions: [{ ...instructions, account: 'soon' }],
        }),
      )
        .expect(Locator.inside(Locator.attr('data-account-card', 'soon'), Locator.attr('data-sign-in-ends', 'soon')))
        .toHaveText(/^This sign-in may end any time now, at the latest /)
        .expect(Locator.inside(Locator.attr('data-account-card', 'soon'), Locator.attr('data-health', 'ending')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-account-card', 'later'), Locator.attr('data-health', 'healthy')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-account-card', 'week'), Locator.attr('data-sign-in-ends', 'soon')))
        .toHaveText(/^This sign-in may end from .+, at the latest /)
        .expect(Locator.attr('id', 'accounts-details-later'))
        .toHaveText('Details')
        .click(byRole('button', 'Sign in'))
        .expect(Locator.text(instructions.shell))
        .toExist()
        .expect(Locator.attr('data-sign-in-ends', 'later'))
        .toBeAbsent()
        .expect(Locator.attr('data-sign-in-ends', 'unknown'))
        .toBeAbsent()
        .click(Locator.attr('id', 'accounts-details-later'))
        .expect(Locator.attr('data-sign-in-ends', 'later'))
        .toHaveText(/^Sign in again before /)
        .click(Locator.attr('id', 'accounts-details-key'))
        .expect(Locator.attr('data-sign-in-ends', 'unknown'))
        .toBeAbsent()
        .click(Locator.attr('id', 'accounts-details-undated'))
        .expect(Locator.attr('data-sign-in-ends', 'unknown'))
        .toHaveText('When this sign-in ends: unknown. Its CLI names no date.')
    }),
  )

  it.effect('scene: reads both Mistral billing buckets and names any missing allowance', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountsNoDeps, {})
      const quota: NonNullable<View['quota']> = {
        account: 'mistral',
        state: 'known',
        extraUsage: null,
        exhausted: false,
        exhaustedUntil: null,
        reason: null,
        checkedAt: 1,
        remainingPercent: 19.8,
        windows: [
          {
            id: 'api-credit',
            label: 'API credit',
            kind: 'monthly',
            usedPercent: 80.2,
            resetsAt: null,
            windowMinutes: null,
            used: 20.45,
            limit: 25.5,
            currency: 'EUR',
          },
          {
            id: 'vibe-studio',
            label: 'Vibe & Studio',
            kind: 'other',
            usedPercent: 0,
            resetsAt: null,
            windowMinutes: null,
            used: 0,
            limit: 255,
            currency: 'EUR',
          },
        ],
      }
      const row = account('mistral', 'api')
      const mistral = { ...row, account: { ...row.account, provider: 'mistral', secret: 'secret:MISTRAL_KEY' } }
      s.subscription(readKey(), AccountsMessage.Loaded({ now: readAt, logins: [], accounts: [{ ...mistral, quota }], instructions: [] }))
        .click(Locator.attr('id', 'accounts-details-mistral'))
        // A window counted in money reads as money: what is left, then the spend of the limit.
        .expect(Locator.attr('data-account-window', 'api-credit'))
        .toHaveText(/API credit.*5\.05 EUR left.*20\.45 of 25\.50 EUR/)
        .expect(Locator.attr('data-account-window', 'vibe-studio'))
        .toHaveText(/Vibe & Studio.*255\.00 EUR left.*0\.00 of 255\.00 EUR/)
      const reason = 'Vibe & Studio is unavailable from this API key. Check both buckets at console.mistral.ai.'
      s.click(byRole('button', 'Check again'))
        .resolve(
          CheckAccount,
          AccountsMessage.Loaded({
            now: readAt,
            logins: [],
            accounts: [{ ...mistral, quota: { ...quota, windows: quota.windows.slice(0, 1), reason } }],
            instructions: [],
          }),
        )
        .expect(Locator.text(reason))
        .toExist()
    }),
  )

  it.effect('scene: says how much credit is left, and until when a spent account is skipped', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountsNoDeps, {})
      const until = Date.parse('2027-01-01T00:00:00Z')
      const untilLabel = new Date(until).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      const window = (used: number, usedPercent: number) => ({
        id: 'api-credit',
        label: 'API credit',
        kind: 'monthly' as const,
        usedPercent,
        resetsAt: until,
        windowMinutes: null,
        used,
        limit: 25.5,
        currency: 'EUR',
      })
      const quota: NonNullable<View['quota']> = {
        account: 'mistral',
        state: 'known',
        extraUsage: null,
        exhausted: true,
        exhaustedUntil: until,
        reason: 'plan spent: API credit',
        checkedAt: 1,
        remainingPercent: 0,
        windows: [window(25.5, 100)],
      }
      const row = account('mistral', 'api')
      const mistral = { ...row, account: { ...row.account, provider: 'mistral', secret: 'secret:MISTRAL_KEY' } }
      s.subscription(readKey(), AccountsMessage.Loaded({ now: readAt, logins: [], accounts: [{ ...mistral, quota }], instructions: [] }))
        .expect(Locator.text('Limit reached'))
        .toExist()
        .click(Locator.attr('id', 'accounts-details-mistral'))
        // Spent reads like every spent window, with the spend of the limit under it.
        .expect(Locator.attr('data-account-window', 'api-credit'))
        .toHaveText(/0% left · limit reached.*25\.50 of 25\.50 EUR/)
        .expect(Locator.text(`routing skips this account until ${untilLabel}`))
        .toExist()
        .expect(Locator.text('top up'))
        .toExist()
      // A window with credit left shows the money, and a live account carries no skip note.
      const live = yield* HtmlScene.make(AccountsNoDeps, {})
      live
        .subscription(
          readKey(),
          AccountsMessage.Loaded({
            now: readAt,
            logins: [],
            accounts: [
              {
                ...mistral,
                quota: {
                  ...quota,
                  exhausted: false,
                  exhaustedUntil: null,
                  remainingPercent: 19.8,
                  windows: [window(20.45, 80.2)],
                },
              },
            ],
            instructions: [],
          }),
        )
        .click(Locator.attr('id', 'accounts-details-mistral'))
        .expect(Locator.text('5.05 EUR left'))
        .toExist()
        .expect(Locator.text('routing skips this account'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: before the first read answers it says it is loading, never that there is no account; a failed read says why', () =>
    Effect.gen(function* () {
      const waiting = yield* HtmlScene.make(AccountsNoDeps, {})
      waiting.expect(Locator.text('Loading accounts…')).toExist().expect(Locator.text('No AI account yet')).toBeAbsent()
      waiting.subscription(readKey(), loaded()).expect(Locator.text('Loading accounts…')).toBeAbsent()

      const refused = yield* HtmlScene.make(AccountsNoDeps, {})
      refused
        .subscription(readKey(), AccountsMessage.Failed({ message: 'The server did not answer.' }))
        .expect(Locator.text('The server did not answer.'))
        .toExist()
        .expect(Locator.text('Loading accounts…'))
        .toBeAbsent()
        .expect(Locator.text('No AI account yet'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: nothing detected and nothing added offers one action, Add an account', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountsNoDeps, {})
      s.subscription(readKey(), AccountsMessage.Loaded({ now: readAt, logins: [], accounts: [], instructions: [] }))
        .expect(Locator.text('No AI account yet'))
        .toExist()
        .expect(byRole('button', 'Add an account'))
        .toExist()
        .expect(byRole('button', 'Open AI accounts'))
        .toBeAbsent()
    }),
  )

  it.effect('story: Add an account opens the AI accounts panel’s own dialog; the account it added opens on its card and the rows reload', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AccountsNoDeps, {})
      s.subscription(readKey(), AccountsMessage.Loaded({ now: readAt, logins: [], accounts: [], instructions: [] }))
      s.send(AccountsMessage.ClickedAddPanel())
      assert.isTrue(s.model.adding)
      // Cancel adds nothing: no reload, no event.
      s.send(AccountsMessage.ClosedAddAccount({ added: '' }))
      assert.isFalse(s.model.adding)
      s.send(AccountsMessage.ClickedAddPanel())
      s.send(AccountsMessage.ClosedAddAccount({ added: 'claude-1' })).emitted(AccountsEvents.Changed())
      assert.isFalse(s.model.adding)
      assert.include(s.model.opened, 'claude-1')
      s.subscription(readKey(1), loaded())
    }),
  )
  it.effect('story: the found checklist adds every ticked login and DSH row in one press, then reloads the rows', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AccountsNoDeps, {})
      s.subscription(readKey(), AccountsMessage.Loaded({ now: readAt, logins: detection.logins, accounts: [], instructions: [], dsh: dshPreview }))
      s.send(AccountsMessage.ToggledFound({ key: 'dsh:codex-second' }))
      s.send(AccountsMessage.ClickedAddFound()).expectExact(AddFound.make({ kinds: ['codex'], dsh: ['claude_work_51c00034cc344e32b40449e27f2be4d9'] }))
      assert.isTrue(s.model.busy)
      s.resolve(AddFound, AccountsMessage.Imported())
        // A host that draws this view inline (the setup page) hears that a write landed and re-checks its step.
        .emitted(AccountsEvents.Changed())
      s.subscription(readKey(1), loaded())
      assert.isFalse(s.model.busy)
    }),
  )

  it.effect('story: Check again asks for the status and the quota of that account', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AccountsNoDeps, {})
      s.subscription(readKey(), loaded())
      s.send(AccountsMessage.ClickedCheck({ account: 'claude-1' })).expectExact(CheckAccount.make({ account: 'claude-1' }))
      assert.isTrue(s.model.busy)
      s.resolve(CheckAccount, loaded())
      assert.isFalse(s.model.busy)
      assert.strictEqual(s.model.accounts.length, 1)
    }),
  )

  it.effect('scene: Copy issues the exact shell line the row shows, and the row reports it', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AccountsNoDeps, {})
      s.subscription(readKey(), loaded())
      s.send(AccountsMessage.ClickedCopy({ account: 'claude-1', shell: instructions.shell })).expectExact(
        CopyShell.make({ account: 'claude-1', shell: instructions.shell }),
      )
      s.resolve(CopyShell, AccountsMessage.Copied({ account: 'claude-1' }))
      assert.strictEqual(s.model.copied, 'claude-1')
    }),
  )
  it.effect('scene: what DSH signed in reads as a checklist of names and providers, never ids or paths (owner round 37)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountsNoDeps, {})
      s.subscription(readKey(), AccountsMessage.Loaded({ now: readAt, logins: detection.logins, accounts: [], instructions: [], dsh: dshPreview }))
        .expect(Locator.text('Claude LM'))
        .toExist()
        .expect(Locator.text('From DSH · Claude'))
        .toExist()
        .expect(Locator.text('claude_work_51c00034cc344e32b40449e27f2be4d9'))
        .toBeAbsent()
        .expect(Locator.text('/home/me/.codex-dshx/primary'))
        .toBeAbsent()
        .expect(Locator.text('1 can’t be imported'))
        .toExist()
        .expect(byRole('button', 'Add 3 accounts'))
        .toExist()
        .click(Locator.attr('data-found-toggle', 'dsh:codex-second'))
        .expect(byRole('button', 'Add 2 accounts'))
        .toExist()
    }),
  )

  it.effect('scene: no DSH store (or nothing left to import) shows no import', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountsNoDeps, {})
      s.subscription(readKey(), AccountsMessage.Loaded({ now: readAt, logins: [], accounts: [], instructions: [], dsh: null }))
        .expect(Locator.attr('id', 'accounts-found'))
        .toBeAbsent()
      const done = yield* HtmlScene.make(AccountsNoDeps, {})
      done
        .subscription(
          readKey(),
          AccountsMessage.Loaded({
            now: readAt,
            logins: [],
            accounts: [],
            instructions: [],
            dsh: { ...dshPreview, rows: dshPreview.rows.filter(row => row.action === 'skipped') },
          }),
        )
        .expect(Locator.attr('id', 'accounts-found'))
        .toBeAbsent()
    }),
  )
})
