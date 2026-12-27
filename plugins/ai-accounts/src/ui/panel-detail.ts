import { Efforts } from '@notrecode/runtime-contracts/reasoning-effort'
import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { tabStrip as tabStripClasses } from '@notrecode/web-plugin/tab-strip'
import { AccountNames } from '../account-names.ts'
import { type AccountView, type ExtraUsage, noLocalProfile } from '../contracts.ts'
import { MistralCredit } from '../mistral-credit.ts'
import { panelGlyphs, panelStyles as styles } from './panel-styles.ts'
import { PanelDef, PanelMessage, type PanelModel } from './panel-state.ts'
import { AccountParts } from './parts.ts'
import { QuotaWindowView } from './quota-window.ts'

/**
 * The detail pane of the AI accounts panel, DSH's `account-detail.tsx` and `detail-header.tsx`: the header (mark, name,
 * plan · identity · checked, the status, Show this account, ⋯), the Models / Settings / Usage tabs, and the Settings and
 * Usage bodies. The Models body is `panel-models.ts`.
 */

type H = Html.Tags<PanelMessage>

const backButton = (h: H) =>
  h.span
    .class(styles.back)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-panel-back', '')
        .attr('aria-label', 'Back to accounts')
        .class(buttonClasses.iconSm)
        .on('click', PanelMessage.PressedBack())
        .children(h.span.class(panelGlyphs.back).attr('aria-hidden', 'true')),
    )

/** Check again for one account: `Checking…` and disabled while its check runs. */
const checkButton = (h: H, model: PanelModel, account: string, marker: string) =>
  h.button
    .attr('type', 'button')
    .attr(marker, '')
    .attr('disabled', model.busy || model.checking !== '' ? '' : undefined)
    .attr('aria-busy', model.checking === account ? 'true' : undefined)
    .class(buttonClasses.secondarySm)
    .on('click', PanelMessage.PressedCheck({ account }))
    .children(model.checking === account ? 'Checking…' : 'Check again')

const accountHeader = (h: H, model: PanelModel, view: AccountView) => {
  const account = view.account
  const read = AccountParts.accountStatus(view)
  const status = model.checking === account.id ? AccountParts.checkingStatus(read) : read
  const checked = view.auth === null ? null : `Checked ${AccountParts.momentText(view.auth.checkedAt)}`
  const meta = [AccountNames.product(account), read.identity, checked].filter(part => part !== null).join(' · ')
  return h.header
    .class(styles.detailHead)
    .attr('data-detail-head', account.id)
    .children(
      backButton(h),
      AccountParts.providerMark(h, { kind: account.kind, provider: account.provider, size: 'tile', label: AccountNames.product(account) }),
      h.div.class(styles.detailText).children(
        model.renaming
          ? h.input
              .attr('type', 'text')
              .attr('aria-label', 'Display name')
              .attr('data-rename', account.id)
              .attr('maxlength', '120')
              .attr('autofocus', '')
              .class(styles.nameInput)
              .value(model.nameDraft)
              .on('input', ({ value }) => PanelMessage.TypedName({ value }))
              .on('keydown', ({ key }) => {
                if (key === 'Enter') return PanelMessage.SubmittedName()
                return key === 'Escape' ? PanelMessage.CancelledName() : undefined
              })
          : h.h3.class(styles.detailName).attr('data-detail-name', '').children(account.displayName),
        h.span.class(styles.detailMeta).children(meta),
      ),
      h.div.class(styles.headTools).children(
        AccountParts.statusDot(h, status, { words: 'always' }),
        // `No local profile`: the one next step is this machine's own login, through the same adopt Settings runs.
        account.kind !== 'api' &&
          view.auth?.method === noLocalProfile &&
          h.button
            .attr('type', 'button')
            .attr('data-adopt-login', account.id)
            .attr('disabled', model.busy ? '' : undefined)
            .class(buttonClasses.secondarySm)
            .on('click', PanelMessage.PressedAdopt({ kind: account.kind }))
            .children('Adopt this login'),
        h.span.class(styles.divider).attr('aria-hidden', 'true'),
        AccountParts.switchControl(h, {
          id: `show-${account.id}`,
          label: 'Use for routing',
          checked: account.enabled,
          showLabel: true,
          disabled: model.busy,
          onToggle: PanelMessage.ToggledShown({ account: account.id, enabled: !account.enabled }),
        }),
        h.button
          .attr('type', 'button')
          .attr('aria-label', 'Account actions')
          .attr('aria-haspopup', 'menu')
          .attr('data-header-menu', '')
          .class(buttonClasses.iconSm)
          .on('click', ({ x, y }) => PanelMessage.OpenedMenu({ target: 'header', x, y }))
          .children(h.span.class(panelGlyphs.more).attr('aria-hidden', 'true')),
      ),
    )
}

const tabLabels = { models: 'Models', settings: 'Settings', usage: 'Usage' } as const

const tabStrip = (h: H, model: PanelModel) =>
  h.div
    .class(tabStripClasses.list, styles.tabsInset)
    .attr('role', 'tablist')
    .attr('aria-label', 'Account sections')
    .children(
      ...(['models', 'settings', 'usage'] as const).map(tab =>
        h.button
          .key(tab)
          .attr('type', 'button')
          .attr('role', 'tab')
          .attr('data-tab', tab)
          .attr('aria-selected', String(model.tab === tab))
          .class(tabStripClasses.tab)
          .on('click', PanelMessage.PickedTab({ tab }))
          .children(tabLabels[tab]),
      ),
    )

/** A titled group of settings, no helper line under the title (the house style drops taglines). */
const section = (h: H, title: string, ...body: View.Children<PanelMessage>) =>
  h.section
    .class(styles.section)
    .attr('data-settings-section', title)
    .children(h.h4.class(styles.sectionTitle).children(title), ...body)

/** One of several switches in a box: its words on the left, its track on the box's right edge, its help line under both. */
const switchRow = (
  h: H,
  input: {
    readonly id: string
    readonly label: string
    readonly help: string
    readonly checked: boolean
    readonly disabled: boolean
    readonly onToggle: PanelMessage
  },
) =>
  h.div
    .attr('data-setting-row', input.id)
    .children(
      h.div.class(styles.row).children(h.label.attr('for', input.id).children(input.label), AccountParts.switchControl(h, { ...input, showLabel: false })),
      h.p.class(styles.note).children(input.help),
    )

const fact = (h: H, name: string, value: View.Children<PanelMessage>[number]) => [
  h.dt.class(styles.factName).children(name),
  h.dd.class(styles.factValue).children(value),
]

const signInWords = { authenticated: 'Signed in', unverified: 'Key unverified', unauthenticated: 'Sign-in expired', unknown: 'Unconfirmed' } as const

/** What the guard's state means for the account's turns: only `trusted` and `managed` run the hook. */
const guardWords = {
  trusted: 'Guard on',
  managed: 'Guard on · managed by this machine',
  untrusted: 'Guard off',
  changed: 'Guard off · the hook changed since it was trusted',
  notApplicable: 'Guard off · no guard hook on this server',
  unavailable: 'Guard status unknown',
} as const

/** The one action each state offers: trust the hook it would run, turn it off, or ask Codex again. */
const guardActions = {
  trusted: { action: 'revoke', label: 'Turn off', pending: 'Turning off…' },
  untrusted: { action: 'trust', label: 'Trust guard hook', pending: 'Trusting…' },
  changed: { action: 'trust', label: 'Trust guard hook', pending: 'Trusting…' },
  unavailable: { action: 'status', label: 'Check again', pending: 'Checking…' },
} as const

/**
 * A Codex account's Shell guard (the owner's opt-in, council 2026-12-19): Codex runs notrecode's guard hook only once
 * that account's home trusts it, so the section says whether it does and offers the one change, with the exact command
 * Codex will trust shown before it is trusted.
 */
const guardSection = (h: H, model: PanelModel, account: string) => {
  const answer = model.guardHook?.account === account ? model.guardHook : null
  if (answer === null)
    return section(
      h,
      'Shell guard',
      h.p
        .class(styles.note)
        .attr('data-guard-state', 'loading')
        .children(model.guardPending === '' ? 'Not checked' : 'Checking…'),
    )
  const offer = answer.state === 'managed' || answer.state === 'notApplicable' ? null : guardActions[answer.state]
  const showCommand = answer.command !== null && (answer.state === 'untrusted' || answer.state === 'changed')
  return section(
    h,
    'Shell guard',
    h.div.class(styles.row).children(
      h.span.attr('data-guard-state', answer.state).children(guardWords[answer.state]),
      offer !== null &&
        h.button
          .attr('type', 'button')
          .attr('data-guard-action', offer.action)
          .attr('disabled', model.guardPending === '' ? undefined : '')
          .class(offer.action === 'trust' ? buttonClasses.primarySm : buttonClasses.secondarySm)
          .on('click', PanelMessage.PressedGuardHook({ account, action: offer.action }))
          .children(model.guardPending === offer.action ? offer.pending : offer.label),
    ),
    showCommand && h.code.class(styles.mono).attr('data-guard-command', '').children(answer.command),
    answer.state === 'unavailable' && h.p.class(styles.note).children([answer.message, answer.hint].filter(Boolean).join(' ')),
  )
}

const settingsTab = PanelDef.fragment((h, model: PanelModel, view: AccountView) => {
  const account = view.account
  const limits = (['session', 'weekly', 'monthly'] as const).filter(
    kind => account.maximums?.[kind] !== undefined || view.quota?.windows.some(window => window.kind === kind),
  )
  const peers = model.accounts.filter(each => each.account.kind === account.kind)
  const at = peers.findIndex(each => each.account.id === account.id)
  const settings = model.settings?.account === account.id ? model.settings : null
  return h.div
    .class(styles.settingsColumn)
    .attr('data-tab-panel', 'settings')
    .children(
      section(
        h,
        'Account details',
        h.dl.class(styles.facts).children(
          ...fact(
            h,
            'Display name',
            h.span.children(
              account.displayName,
              ' ',
              h.button
                .attr('type', 'button')
                .attr('data-settings-rename', '')
                .class(buttonClasses.ghostXs)
                .on('click', PanelMessage.PickedMenu({ value: 'rename' }))
                .children('Edit'),
            ),
          ),
          ...fact(h, 'Account ID', h.code.class(styles.mono).children(account.id)),
          ...fact(h, 'Account type', AccountNames.product(account)),
          ...(account.provider === null ? [] : fact(h, 'Provider', account.provider)),
          ...fact(
            h,
            'Authentication',
            // The sign-in alone: a spent quota is the Usage tab's and the header's, not the login's (council r1, Sol).
            view.auth === null ? 'Not verified' : `${signInWords[view.auth.state]}${view.auth.method === null ? '' : ` · ${view.auth.method}`}`,
          ),
          ...fact(h, 'Last checked', view.auth === null ? 'Never' : AccountParts.momentText(view.auth.checkedAt)),
        ),
        h.div.children(checkButton(h, model, account.id, 'data-settings-check')),
      ),
      account.kind === 'codex' && guardSection(h, model, account.id),
      section(
        h,
        'Model defaults',
        settings === null || settings.effortChoices.length === 0
          ? h.p.class(styles.note).children(settings === null ? 'Loading…' : 'This runtime takes no reasoning effort.')
          : h.div.class(styles.row).children(
              h.span.children('Default reasoning effort'),
              SelectField(h, {
                key: 'default-effort',
                props: {
                  id: 'default-effort',
                  label: 'Default reasoning effort',
                  value: settings.defaultEffort ?? 'auto',
                  options: [{ value: 'auto', label: 'Auto' }, ...settings.effortChoices.map(effort => ({ value: effort, label: Efforts.label(effort) }))],
                },
                onEmit: ({ value }) => PanelMessage.PickedDefaultEffort({ value }),
              }),
            ),
      ),
      // Whether routing uses it at all is the header's switch; here, where it stands among its provider's accounts.
      section(
        h,
        'Routing priority',
        h.div.class(styles.row).children(
          h.span.attr('data-priority', String(at + 1)).children(`${at + 1} of ${peers.length} ${AccountNames.product(account)} accounts · tried in this order`),
          h.span.class(styles.stepper).children(
            h.button
              .attr('type', 'button')
              .attr('data-move', 'earlier')
              .attr('aria-label', 'Move earlier')
              .attr('data-tip', 'Move earlier')
              .attr('disabled', at <= 0 ? '' : undefined)
              .class(buttonClasses.iconSm)
              .on('click', PanelMessage.PressedMove({ account: account.id, direction: 'earlier' }))
              .children(h.span.class(panelGlyphs.up).attr('aria-hidden', 'true')),
            h.button
              .attr('type', 'button')
              .attr('data-move', 'later')
              .attr('aria-label', 'Move later')
              .attr('data-tip', 'Move later')
              .attr('disabled', at >= peers.length - 1 ? '' : undefined)
              .class(buttonClasses.iconSm)
              .on('click', PanelMessage.PressedMove({ account: account.id, direction: 'later' }))
              .children(h.span.class(panelGlyphs.down).attr('aria-hidden', 'true')),
          ),
        ),
      ),
      MistralCredit.bills(account) &&
        section(
          h,
          'Mistral quotas',
          switchRow(h, {
            id: `credit-${account.id}`,
            label: 'Spend API credit',
            help: 'When on, a Vibe turn spends it only once the Vibe CLI subscription is used up.',
            checked: !MistralCredit.isOff(account),
            disabled: model.busy,
            onToggle: PanelMessage.ToggledSpendCredit({ account: account.id, enabled: MistralCredit.isOff(account) }),
          }),
          switchRow(h, {
            id: `vibe-${account.id}`,
            label: 'Run Vibe in threads',
            help: 'Off stops every Vibe sign-in.',
            checked: !MistralCredit.vibeIsOff(account),
            disabled: model.busy,
            onToggle: PanelMessage.ToggledRunVibe({ account: account.id, enabled: MistralCredit.vibeIsOff(account) }),
          }),
          switchRow(h, {
            id: `cards-${account.id}`,
            label: 'Show as two cards',
            help: 'It stays one account with one key.',
            checked: account.cards === 'two',
            disabled: model.busy,
            onToggle: PanelMessage.ToggledCards({ account: account.id, cards: account.cards === 'two' ? 'one' : 'two' }),
          }),
        ),
      account.kind === 'codex' &&
        AccountParts.switchControl(h, {
          id: 'reset-' + account.id,
          label: 'Use fully before an announced reset',
          checked: account.useFullyBeforeAnnouncedReset === true,
          showLabel: true,
          disabled: model.busy,
          onToggle: PanelMessage.ToggledReset({ account: account.id, enabled: !account.useFullyBeforeAnnouncedReset }),
        }),
      limits.length > 0 &&
        section(
          h,
          'Maximum',
          h.dl.class(styles.facts).children(
            ...limits.flatMap(kind => {
              const draft = model.maximumDraft?.window === kind ? model.maximumDraft.value : undefined
              const label = kind === 'weekly' ? 'Weekly' : kind === 'monthly' ? 'Monthly' : 'Session'
              return fact(
                h,
                label + ' (%)',
                h.div.class(styles.maximumEdit).children(
                  h.input
                    .class(styles.nameInput)
                    .attr('type', 'number')
                    .attr('min', '0')
                    .attr('max', '100')
                    .attr('step', 'any')
                    .attr('placeholder', 'No maximum')
                    .attr('aria-label', label + ' maximum (%)')
                    .attr('data-maximum', kind)
                    .attr('disabled', model.busy ? '' : undefined)
                    .value(draft ?? String(account.maximums?.[kind] ?? ''))
                    .on('input', ({ value }) => PanelMessage.TypedMaximum({ window: kind, value })),
                  draft !== undefined &&
                    h.button
                      .attr('type', 'button')
                      .class(buttonClasses.secondarySm)
                      .attr('data-save-maximum', kind)
                      .attr('disabled', model.busy ? '' : undefined)
                      .on('click', PanelMessage.ChangedMaximum({ account: account.id, window: kind, value: draft }))
                      .children(draft === '' ? 'Clear' : 'Save'),
                ),
              )
            }),
          ),
          h.p.class(styles.note).children('Leave blank to clear. Work already running can go slightly past the maximum.'),
        ),
      section(
        h,
        'Extra usage',
        AccountParts.switchControl(h, {
          id: `extra-${account.id}`,
          label: 'Use extra usage',
          checked: account.allowExtraUsage,
          showLabel: true,
          disabled: model.busy,
          onToggle: PanelMessage.ToggledExtraUsage({ account: account.id, enabled: !account.allowExtraUsage }),
        }),
        h.p
          .class(styles.note)
          .children(account.allowExtraUsage ? 'Spent plan windows draw paid extra usage.' : 'Spent plan windows stop this account instead of drawing overage.'),
      ),
    )
})

/** The budget rules that hold this account, one sentence each; nothing when none does (or budgets is off). */
const rulesSection = (h: H, model: PanelModel, account: string) => {
  const rules = model.rules.filter(rule => rule.account === account)
  if (rules.length === 0) return null
  return section(
    h,
    'Budget rules',
    h.ul
      .class(styles.rules)
      .attr('data-part', 'account-rules')
      .children(
        ...rules.map(rule =>
          h.li
            .key(rule.words)
            .class(rule.exhausted ? styles.ruleSpent : '')
            .attr('data-rule', rule.exhausted ? 'exhausted' : 'ok')
            .children(rule.words),
        ),
      ),
    h.div.children(
      h.button
        .attr('type', 'button')
        .attr('data-usage-budgets', '')
        .class(buttonClasses.secondarySm)
        .on('click', PanelMessage.PressedBudgets())
        .children('Budgets'),
    ),
  )
}

/** Extra usage's amount as the status bar's card writes it: `$12.34 of $50.00`, else on or off. */
const extraWords = (extra: ExtraUsage) =>
  extra.used === null || extra.monthlyLimit === null
    ? `${extra.enabled ? 'On' : 'Off'}`
    : `${extra.used.toFixed(2)} of ${extra.monthlyLimit.toFixed(2)}${extra.currency === null ? '' : ` ${extra.currency}`}`

const savedCard = PanelDef.fragment((h, model: PanelModel, account: string, maximum: number) => {
  const card = model.saved
  const disabled = model.resetPending ? '' : undefined
  const button = (name: string, label: string, message: PanelMessage, primary = false) =>
    h.button
      .attr('type', 'button')
      .attr('data-reset', name)
      .attr('disabled', disabled)
      .class(primary ? buttonClasses.primarySm : buttonClasses.secondarySm)
      .on('click', message)
      .children(label)
  if (!card)
    return model.resetPending
      ? h.p.class(styles.note).children('Checking saved resets…')
      : model.resetResult
        ? section(h, 'Saved resets', model.resetResult, button('read', 'Check again', PanelMessage.PressedReset({ action: 'read' })))
        : null
  const { next, availableCount: count, automatic, requested } = card
  const line = (...children: View.Children<PanelMessage>) => h.div.class(styles.resetLine).children(...children)
  const note = (...children: View.Children<PanelMessage>) => h.p.class(styles.note).children(...children)
  const date =
    next?.expiresAt == null
      ? 'no expiry date known'
      : (count === 1 ? 'expires ' : 'the first expires ') + new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' }).format(next.expiresAt)
  const asking = next !== null && (requested || model.resetAsked)
  const toggle = 'Use saved resets automatically'
  const reached = maximum < 100 ? `When your ${maximum}\u00a0% maximum is reached` : 'When the week is used up'
  return section(
    h,
    'Saved resets',
    card.email ? note(card.email) : null,
    asking
      ? h.div
          .class(styles.resetAsk)
          .children(
            h.p.class(styles.resetQuestion).children(requested ? 'An agent asks to use one saved reset.' : (card.caution ?? 'Use one saved reset now?')),
            requested && card.caution && note(card.caution),
            note('Once used, it cannot be given back.'),
            h.div
              .class(styles.resetActions)
              .children(
                button('cancel', 'Cancel', requested ? PanelMessage.PressedReset({ action: 'cancel' }) : PanelMessage.AskedReset({ open: false })),
                button('use', 'Use once now', PanelMessage.PressedReset({ action: 'use' }), true),
              ),
          )
      : null,
    model.resetResult && model.resetResult !== card.unconfirmed ? note(model.resetResult) : null,
    card.unconfirmed ? note(card.unconfirmed) : null,
    line(
      h.span.children(
        count === 0
          ? 'No saved resets available.'
          : next
            ? `${count} saved ${count === 1 ? 'reset' : 'resets'}, ${date}`
            : 'Check /usage in Codex for reset details.',
      ),
      next && !asking && !card.unconfirmed ? button('ask', 'Use one now', PanelMessage.AskedReset({ open: true })) : null,
    ),
    h.div.children(
      line(
        h.strong.children(toggle),
        AccountParts.switchControl(h, {
          id: 'saved-automatic-' + account,
          label: toggle,
          showLabel: false,
          checked: automatic,
          disabled: model.resetPending,
          onToggle: PanelMessage.PressedReset({ action: automatic ? 'disable' : 'enable' }),
        }),
      ),
      next && next.expiresAt === null
        ? note(`${reached}.`)
        : h.div.class(styles.resetWhen).children(
            `${reached}, or `,
            SelectField(h, {
              key: 'reset-minutes',
              props: {
                id: 'reset-minutes',
                label: 'Minutes before a reset expires',
                value: String(model.resetMinutes),
                options: ['5', '10', '15'].map(value => ({ value, label: value })),
                disabled: model.resetPending,
              },
              onEmit: ({ value }) => PanelMessage.PickedResetMinutes({ value }),
            }),
            ' minutes before a reset expires.',
          ),
    ),
  )
})

const usageTab = PanelDef.fragment((h, model: PanelModel, view: AccountView) => {
  const quota = view.quota
  const extra = quota?.extraUsage ?? null
  const lanes = AccountParts.laneNote({ quota, now: model.now })
  return h.div.attr('data-tab-panel', 'usage').children(
    section(
      h,
      'Subscription quota',
      ...QuotaWindowView.announcement(h, view.account.announcement, model.now),
      quota === null
        ? h.p.class(styles.note).children('Not read yet: Check again reads it.')
        : quota.windows.length === 0
          ? h.p.class(styles.note).children(quota.reason ?? 'Not reported by provider')
          : h.div
              .class(styles.windows)
              .attr('data-part', 'usage-windows')
              .children(
                ...quota.windows.map(window => QuotaWindowView.row(h, { window, maximums: view.account.maximums, now: model.now, pane: true })),
                ...(extra === null || !extra.enabled
                  ? []
                  : [QuotaWindowView.amountRow(h, { label: 'Extra usage', amount: extraWords(extra), used: extra.usedPercent, part: 'usage-extra' })]),
                h.div.class(styles.windowsFoot).children(
                  h.span
                    .class(styles.note)
                    .attr('data-part', 'usage-updated')
                    .children(QuotaWindowView.updated({ checkedAt: quota.checkedAt, now: model.now })),
                  checkButton(h, model, view.account.id, 'data-usage-check'),
                ),
              ),
      quota?.exhausted === true
        ? h.p
            .class(styles.note)
            .attr('data-exhausted', '')
            .children(
              `Quota spent, so routing skips this account${quota.exhaustedUntil === null ? '' : ` until ${AccountParts.momentText(quota.exhaustedUntil)}`}.`,
            )
        : lanes === null
          ? null
          : h.p.class(styles.note).attr('data-exhausted-lane', '').children(lanes),
      extra === null || extra.enabled ? null : h.p.class(styles.note).attr('data-extra-usage', 'false').children('Extra usage off'),
      quota === null || quota.windows.length === 0 ? h.div.children(checkButton(h, model, view.account.id, 'data-usage-check')) : null,
    ),
    view.account.kind === 'codex' && savedCard(h, model, view.account.id, view.account.maximums?.weekly ?? 100),
    rulesSection(h, model, view.account.id),
  )
})

export class AccountDetail {
  static readonly accountHeader = accountHeader
  static readonly tabStrip = tabStrip
  static readonly settingsTab = settingsTab
  static readonly usageTab = usageTab
}
