import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { accountsList } from '@maocode/ai-accounts/contracts'
import { configGet, configSet, configUnset } from '@maocode/config/contracts'
import { Effect, Option, Schema, Stream } from 'effect'
import { classes, inlineError, truncate } from '../design/common.ts'
import { buttonClasses } from '../ui/button-classes.ts'
import { css } from '../design/css.ts'
import { iconMasks } from '@maocode/web-plugin/icons'
import { KernelClient } from '../kernel-client.ts'
import { adoptDrawn } from './echoes.ts'
import { overlayStyles } from './overlay-styles.ts'
import { Picker, type PickerRow } from './picker.ts'
import { type DefaultWrite, PickerDefault, PickerDefaults, pickerDefaultsInitial } from './picker-default.ts'
import { PickerFacts, pickerChannel } from './picker-facts.ts'
import { SettingsFix, SettingsFixTarget } from './settings-fix.ts'
import { providerIcon } from '@maocode/web-plugin/provider-icon'
import { closeGlyph } from '@maocode/web-plugin/dialog-chrome'

/**
 * The model picker as an Effect UI component (`plans/30-effect-ui.md`, 3b.5), opening above the composer card
 * from its model chip: DSH's two panes (owner round 3, r3-img11). The left one searches models and accounts and lists each
 * model with its maker's mark, the account that runs it and what is left of that account's tightest window; the right one
 * shows the model under the keys or the pointer: its accounts, the reasoning effort as a segmented control, and its
 * fallbacks (`models.fallbacks`, for a model the models plugin calls). The shell keeps the picker's state, because the
 * chip, the page's `picker.*` commands and the ui-control snapshot read it, and publishes it on the page's picker channel
 * (`picker-facts.ts`); the panel reads the accounts and the fallback chains itself, since only it draws them.
 */

/** An account as a row's badge and the details pane draw it. */
const PickerAccount = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: Schema.String,
  /** An API key's provider, which the group of its models is titled with; null for a CLI login. */
  provider: Schema.NullOr(Schema.String),
  /** What is left of its tightest plan window, in percent; `null` before any reading. */
  left: Schema.NullOr(Schema.Number),
  /** That window's name: \"Weekly\", \"5-hour\". */
  window: Schema.String,
})
type PickerAccount = typeof PickerAccount.Type

/** `models.fallbacks`: each chain starts with the model asked for. */
const Chains = Schema.Array(Schema.Array(Schema.String))
type Chains = typeof Chains.Type

export const PickerMessage = UiSchema.TaggedEnum({
  Received: { facts: PickerFacts },
  Typed: { value: Schema.String },
  PressedKey: { key: Schema.String },
  Picked: { key: Schema.String },
  Hovered: { key: Schema.String },
  PickedEffort: { effort: Schema.String },
  Dismissed: {},
  Focused: {},
  LoadedDetails: { accounts: Schema.Array(PickerAccount), chains: Chains, defaults: PickerDefaults },
  /** Default: the row in the details becomes what new threads start on (`agent-loop.defaultAgent` and its model). */
  PressedDefault: {},
  SavedDefault: { defaults: PickerDefaults, error: Schema.String },
  /** Add fallback: the next row picked joins this model's chain instead of becoming the thread's model. */
  ToggledAddFallback: { on: Schema.Boolean },
  RemovedFallback: { model: Schema.String },
  SavedChains: { error: Schema.String },
  /** The empty list's button: open the Settings section a plugin declares fixes a picker with nothing to run. */
  PressedFix: { section: Schema.String },
  FixChanged: { fix: Schema.NullOr(SettingsFixTarget) },
})

/** What the panel asks the shell to do: the same messages its Foldkit panel sent. */
export const PickerEvents = UiSchema.TaggedEnum({
  Typed: { value: Schema.String },
  Moved: { key: Schema.String },
  Ran: { key: Schema.String },
  Effort: { effort: Schema.String },
  Closed: {},
})

const PickerModel = Schema.Struct({
  facts: PickerFacts,
  query: Schema.String,
  queryEchoes: Schema.Array(Schema.String),
  accounts: Schema.Array(PickerAccount),
  chains: Chains,
  /** The model whose fallback the next pick adds, `''` when a pick chooses the thread's model. */
  addingFallbackTo: Schema.String,
  /** What new threads start on, as the installation settings say it; Default writes them. */
  defaults: PickerDefaults,
  /** True while Default writes, so a second press does not race the first. */
  savingDefault: Schema.Boolean,
  error: Schema.String,
  /** The Settings section a plugin declares fixes a picker with nothing to run (`settings-fix.ts`), while one does. */
  fix: Schema.NullOr(SettingsFixTarget),
})
type PickerModel = typeof PickerModel.Type

/** What is left of an account's tightest plan window, as the status bar's chip says it. */
const leftOf = (
  quota: {
    readonly exhausted: boolean
    readonly windows: ReadonlyArray<{ readonly kind?: string | undefined; readonly label: string; readonly usedPercent: number }>
  } | null,
) => {
  if (quota === null) return { left: null, window: '' }
  const plan = quota.windows.filter(window => window.kind !== 'model')
  const tightest = plan.toSorted((a, b) => b.usedPercent - a.usedPercent)[0]
  if (tightest === undefined) return { left: quota.exhausted ? 0 : null, window: '' }
  return { left: quota.exhausted ? 0 : Math.max(0, Math.round(100 - tightest.usedPercent)), window: tightest.label }
}

/** One installation setting as `config.get` answers it, `null` when it is unset or cannot be read. */
const settingOf = (client: KernelClient['Service'], key: string) =>
  client.invoke(configGet, { key }).pipe(
    Effect.map(found => found.settings[0]?.value ?? null),
    Effect.orElseSucceed(() => null),
  )

const decodeCliModels = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String))
const decodeAgents = Schema.decodeUnknownOption(Schema.Array(Schema.Json))

/** The settings Default reads: the default agent, the native loop's model, each CLI's kept model and the saved agents. */
const readDefaults = (client: KernelClient['Service']) =>
  Effect.all(
    [
      settingOf(client, 'agent-loop.defaultAgent'),
      settingOf(client, 'agent-loop.defaultModel'),
      settingOf(client, 'agent-runtimes.models'),
      settingOf(client, 'agent-loop.agents'),
    ],
    { concurrency: 4 },
  ).pipe(
    Effect.map(([agent, model, cliModels, agents]): PickerDefaults => ({
      agent: typeof agent === 'string' && agent !== '' ? agent : 'default',
      model: typeof model === 'string' ? model : '',
      cliModels: Option.getOrElse(decodeCliModels(cliModels), () => ({})),
      agents: Option.getOrElse(decodeAgents(agents), () => []),
    })),
  )

/** The accounts (`accounts.list`, the last recorded quota: no tokens spent), the fallback chains and the defaults, read as it opens. */
export class LoadDetails extends Command.Service<LoadDetails>()('picker/LoadDetails', { args: {}, success: PickerMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return () =>
        Effect.all(
          [
            client.invoke(accountsList, {}).pipe(
              Effect.map(views =>
                views.map(view => ({
                  id: view.account.id,
                  name: view.account.displayName,
                  kind: view.account.kind,
                  provider: view.account.provider ?? null,
                  ...leftOf(view.quota ?? null),
                })),
              ),
              Effect.orElseSucceed((): ReadonlyArray<PickerAccount> => []),
            ),
            client.invoke(configGet, { key: 'models.fallbacks' }).pipe(
              Effect.flatMap(found => Schema.decodeUnknownEffect(Chains)(found.settings[0]?.value ?? [])),
              Effect.orElseSucceed((): Chains => []),
            ),
            readDefaults(client),
          ],
          { concurrency: 3 },
        ).pipe(Effect.map(([accounts, chains, defaults]) => PickerMessage.LoadedDetails({ accounts, chains, defaults })))
    }),
  )
}

/**
 * Writes what Default decided (installation settings, the owner's page), in order, then reads the defaults back so the
 * badge shows what the installation now says; a refused write names the command that does the same.
 */
export class SaveDefault extends Command.Service<SaveDefault>()('picker/SaveDefault', {
  args: { writes: Schema.Array(Schema.Struct({ _tag: Schema.Literals(['Set', 'Unset']), key: Schema.String, value: Schema.optionalKey(Schema.Json) })) },
  success: PickerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ writes }) =>
        Effect.forEach(writes, write =>
          write._tag === 'Unset' ? client.invoke(configUnset, { key: write.key }) : client.invoke(configSet, { key: write.key, value: write.value ?? null }),
        ).pipe(
          Effect.flatMap(() => readDefaults(client)),
          Effect.map(defaults => PickerMessage.SavedDefault({ defaults, error: '' })),
          Effect.catch(() =>
            Effect.map(readDefaults(client), defaults =>
              PickerMessage.SavedDefault({ defaults, error: 'The default could not be saved: run `mao config set agent-loop.defaultAgent <agent>` instead.' }),
            ),
          ),
        )
    }),
  )
}

/** The writes as the command carries them. */
const writesArg = (writes: ReadonlyArray<DefaultWrite>) =>
  writes.map(write => (write._tag === 'Unset' ? { _tag: 'Unset' as const, key: write.key } : { _tag: 'Set' as const, key: write.key, value: write.value }))

/** Opens the section that fixes an empty picker (`settings-fix.ts`); the shell closes the picker as the command runs. */
export const OpenSettingsFix = Command.make('picker/OpenSettingsFix', { args: { section: Schema.String } }, ({ section }) =>
  Effect.sync(() => {
    SettingsFix.open(section)
    return PickerMessage.Focused()
  }),
)

/** Writes `models.fallbacks` (an installation setting, the owner's page): the chains as the picker now has them. */
export class SaveChains extends Command.Service<SaveChains>()('picker/SaveChains', { args: { chains: Chains }, success: PickerMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ chains }) =>
        client.invoke(configSet, { key: 'models.fallbacks', value: chains.map(chain => [...chain]) }).pipe(
          Effect.as(PickerMessage.SavedChains({ error: '' })),
          Effect.catch(() =>
            Effect.succeed(PickerMessage.SavedChains({ error: 'The fallbacks could not be saved: run `mao config set models.fallbacks` instead.' })),
          ),
        )
    }),
  )
}

/** `model`'s chain with `fallback` added (once), or removed when `remove`: an emptied chain leaves the setting. */
const withFallback = (input: { readonly chains: Chains; readonly model: string; readonly fallback: string; readonly remove: boolean }): Chains => {
  const own = input.chains.find(chain => chain[0] === input.model) ?? [input.model]
  const rest = own.slice(1).filter(model => model !== input.fallback)
  const next = input.remove ? rest : [...rest, input.fallback]
  const others = input.chains.filter(chain => chain[0] !== input.model)
  return next.length === 0 ? others : [...others, [input.model, ...next]]
}

const styles = {
  // A phone dims the page behind the sheet, and a tap on the dimmed page closes it (the popover's outside press). A desktop
  // draws no layer to press: a press on the model chip reaches the chip and closes the picker (owner round 17, r17-img5),
  // and one anywhere else is the kit's outside press.
  layer: css.class({ position: 'fixed', inset: 0, pointerEvents: 'none', phone: { backgroundColor: 'backdrop', pointerEvents: 'auto' } }),
  positioner: css.class({ outline: 'none' }),
  // DSH's two panes side by side: the list on the left, the model under the pointer on the right. In the top layer above
  // the composer card, as tall as the room above the card allows (`--available-height`, the popover's positioning), so a
  // short pane never clips it and it never covers the composer (owner round 12, r12-img14).
  panel: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 360px) minmax(0, 1fr)',
    width: 'min(720px, calc(100vw - 32px))',
    height: 'min(520px, var(--available-height, 520px))',
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    // A phone's picker is a bottom sheet (DSH): the whole width, the list over the details, over the home bar.
    phone: {
      position: 'fixed',
      right: 0,
      left: 0,
      bottom: 0,
      width: 'auto',
      height: '85dvh',
      gridTemplateColumns: 'minmax(0, 1fr)',
      gridTemplateRows: 'minmax(0, 1fr) auto',
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      borderTopLeftRadius: 'xl',
      borderTopRightRadius: 'xl',
      $raw: { paddingBottom: 'max(12px, env(safe-area-inset-bottom))' },
    },
  }),
  left: css.class({
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    padding: 0.75,
    borderRightWidth: '1px',
    borderRightStyle: 'solid',
    borderRightColor: 'border',
    phone: { borderRightWidth: 0 },
  }),
  right: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    minHeight: 0,
    overflowY: 'auto',
    paddingInline: 2,
    paddingBlock: 1.75,
    phone: { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border', paddingBlock: 1.25, gap: 1.25 },
  }),
  searchRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingBottom: 0.75,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  searchBox: css.class({ position: 'relative', flex: 1, minWidth: 0 }),
  searchIcon: css.class({ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'fg-muted', pointerEvents: 'none' }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: '36px',
    paddingBlock: 0,
    paddingRight: 1.25,
    paddingLeft: 4,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    outline: 'none',
    _focus: { borderColor: 'accent' },
    phone: { height: '44px' },
  }),
  close: css.class({
    display: 'none',
    minWidth: '44px',
    minHeight: '44px',
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
  }),
  list: css.class({ minHeight: 0, overflowY: 'auto', paddingTop: 0.5 }),
  // DSH's and Raycast's section headings: one quiet line naming the account and how it pays.
  groupHead: css.class({ margin: 0, paddingInline: 1, paddingTop: 1, paddingBottom: 0.5, color: 'fg-muted', fontSize: 'sm', fontWeight: 'medium' }),
  banner: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    marginTop: 0.75,
    paddingInline: 1,
    paddingBlock: 0.5,
    borderRadius: 'md',
    backgroundColor: 'accent-subtle',
    color: 'accent-ink',
    fontSize: 'sm',
  }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    width: '100%',
    minHeight: '38px',
    paddingInline: 1,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    textAlign: 'left',
    cursor: 'pointer',
    '&[data-active="true"]': { backgroundColor: 'bg-active' },
    _disabled: { color: 'fg-subtle', cursor: 'default' },
    phone: { minHeight: '44px' },
  }),
  name: css.class({ flex: 1, minWidth: 0, fontWeight: 'medium' }),
  subtle: css.class({ color: 'fg-muted', fontWeight: 'normal' }),
  badge: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center', gap: 0.5, minWidth: '42px', color: 'fg-muted', fontSize: 'sm' }),
  left0: css.class({
    flex: 'none',
    minWidth: '40px',
    textAlign: 'right',
    color: 'fg-muted',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    '&[data-spent]': { color: 'danger-ink' },
  }),
  mark: css.class({ display: 'grid', flex: 'none', placeItems: 'center', width: '16px', color: 'fg' }),
  chevron: css.class({ flex: 'none', color: 'fg-subtle' }),
  // The details pane.
  head: css.class({ display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 1.25, rowGap: 0.25, alignItems: 'center' }),
  title: css.class({ margin: 0, minWidth: 0, fontSize: 'lg', fontWeight: 'semibold', color: 'fg' }),
  headLine: css.class({ gridColumn: '2', margin: 0, color: 'fg-muted', fontSize: 'md' }),
  inUse: css.class({ gridColumn: '2', display: 'inline-flex', alignItems: 'center', gap: 0.5, margin: 0, color: 'fg', fontSize: 'sm' }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75 }),
  sectionHead: css.class({
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 1,
    margin: 0,
    fontSize: 'md',
    fontWeight: 'medium',
    color: 'fg',
  }),
  sectionNote: css.class({ color: 'fg-muted', fontSize: 'sm', fontWeight: 'normal' }),
  accountRow: css.class({ display: 'flex', alignItems: 'center', gap: 1, paddingInline: 0.5, fontSize: 'md' }),
  // DSH's segmented control: one track, the chosen segment raised on it.
  segments: css.class({ display: 'grid', gridAutoFlow: 'column', gridAutoColumns: '1fr', padding: 0.5, borderRadius: 'md', backgroundColor: 'bg-hover' }),
  segment: css.class({
    minHeight: '32px',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'md',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    '&[aria-checked="true"]': { backgroundColor: 'bg-raised', color: 'fg', fontWeight: 'medium', boxShadow: 'control' },
    phone: { minHeight: '44px' },
  }),
  fix: css.class({ alignSelf: 'flex-start', marginInline: 1, marginBottom: 1.25 }),
  addFallback: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'md',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    phone: { minHeight: '44px' },
  }),
  fallbackRow: css.class({ display: 'flex', alignItems: 'center', gap: 1, fontSize: 'md' }),
  remove: css.class({
    marginLeft: 'auto',
    minWidth: '28px',
    minHeight: '28px',
    border: 0,
    borderRadius: 'full',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { minWidth: '44px', minHeight: '44px' },
  }),
  note: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'sm' }),
}

/** The efforts `agent.run` accepts, and the provider's own default (`''` sends none), with DSH's short names. */
const efforts = [
  { value: '', label: 'Auto', name: 'Auto', title: 'The provider decides how long the model thinks' },
  { value: 'low', label: 'Low', name: 'Low', title: 'Cheapest and fastest' },
  { value: 'medium', label: 'Med', name: 'Medium', title: 'Balanced' },
  { value: 'high', label: 'High', name: 'High', title: 'Spends the most output tokens and time on reasoning' },
] as const

/** An account's dot: one colour per kind of login, its maker's, as DSH tells its providers apart. */
const dotBase = { flex: 'none', width: '7px', height: '7px', borderRadius: 'full' } as const
const dots = {
  claude: css.class(dotBase, { backgroundColor: 'maker-anthropic' }),
  codex: css.class(dotBase, { backgroundColor: 'maker-openai' }),
  vibe: css.class(dotBase, { backgroundColor: 'maker-mistral' }),
  other: css.class(dotBase, { backgroundColor: 'fg-subtle' }),
}
const dotOf = (kind: string) => Object.entries(dots).find(([key]) => key === kind)?.[1] ?? dots.other

/** `CA` for "Claude Alex", `C1` for "Claude 1": an account's short name, as DSH's badge says it. */
const initials = (name: string) =>
  name
    .split(/[\s._-]+/u)
    .filter(word => word !== '')
    .slice(0, 2)
    .map(word => (/^\d+$/u.test(word) ? word : (word[0]?.toUpperCase() ?? '')))
    .join('')

/**
 * The search field: it takes the focus as the panel appears, from whichever control opened it. A touch screen leaves it
 * alone: its keyboard would rise over the sheet's rows before the person chose to search them.
 */
const PickerSearch = Html.ref('PickerSearch', 'input')

const touchScreen = (): boolean => globalThis.matchMedia?.('(hover: none)').matches ?? false

/**
 * The rows on screen and the one the keys stand on: the highlighted row if it is still available, else the first. The
 * search also reads the names of the accounts a row runs on (DSH's \"Search models or accounts\").
 */
const listed = (model: PickerModel) => {
  const named = (row: PickerRow) => row.accounts.map(id => model.accounts.find(account => account.id === id)?.name ?? id).join(' ')
  const terms = model.query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter(term => term !== '')
  const all = Picker.rows({ agents: model.facts.picker.agents, models: model.facts.picker.models, query: '' })
  const matching = all.filter(row => terms.every(term => `${row.label} ${row.description} ${named(row)}`.toLowerCase().includes(term)))
  // The rows by the account that runs them; the keys walk them in the order they are drawn.
  const groups = Picker.groups({ rows: matching, accounts: model.accounts })
  const rows = groups.flatMap(group => group.rows)
  const available = rows.filter(row => row.available)
  const active = available.some(row => row.key === model.facts.picker.active) ? model.facts.picker.active : (available[0]?.key ?? '')
  return { rows, active, groups }
}

/**
 * What an empty list says: still loading, nothing matching the search, or no account that can run a model yet. With
 * nothing to run, the button opens the section a plugin declares fixes it; with no such plugin on, the host command.
 */
const emptyText = (input: { readonly loading: boolean; readonly query: string; readonly fixable: boolean }) => {
  if (input.loading) return 'Loading…'
  if (input.query.trim() !== '') return 'No models or accounts match.'
  return input.fixable ? 'No model can run yet.' : 'No model can run yet: add an AI account with mao accounts add on the host.'
}

/** The tag an empty picker carries, as the turn that finds no model fails with it. */
const nothingToRun = 'AgentModelMissing'

/**
 * Whether a model row is what the thread runs. A CLI's row runs as `<agent>/<id>`; a choice saved before that names the
 * bare id it reads as (`row.label`), and is the same model.
 */
const modelSelected = (row: PickerRow, facts: PickerFacts) =>
  row.kind === 'model' &&
  (row.model === facts.selectedModel || (row.agentId !== '' && row.label === facts.selectedModel)) &&
  (row.agentId === '' || row.agentId === facts.selectedAgent)

/**
 * Whether a row is what the thread runs, one row at most: the model's own row when the list has it, else the agent's
 * \"default model\" row while the thread runs that agent on its own model.
 */
const selectedRow = (row: PickerRow, facts: PickerFacts, rows: ReadonlyArray<PickerRow>) =>
  row.kind === 'model'
    ? modelSelected(row, facts)
    : row.agentId === facts.selectedAgent &&
      (facts.selectedModel === '' || facts.selectedModel === row.model) &&
      !rows.some(other => modelSelected(other, facts))

/**
 * The thread panel's id suffix (`id-scope.ts`, `''` for the focused one): the picker opens above that panel's composer
 * card, right-aligned, and its model chip is the trigger, whose press toggles it rather than counting as one outside.
 */
const PickerProps = Schema.Struct({ scope: Schema.String })

const PickerDef = Html.component({ name: 'Picker', props: PickerProps, model: PickerModel, message: PickerMessage, events: PickerEvents })

const PickerNoDeps = PickerDef.make({
  init: $ => {
    const facts = pickerChannel.current()
    const opened = $.set({
      facts,
      query: facts.picker.query,
      queryEchoes: [],
      accounts: [],
      chains: [],
      addingFallbackTo: '',
      defaults: pickerDefaultsInitial,
      savingDefault: false,
      error: '',
      fix: SettingsFix.for(nothingToRun),
    }).run(LoadDetails.make())
    return touchScreen() ? opened : opened.run(HtmlCommand.focus(PickerSearch, () => PickerMessage.Focused()))
  },
  subscriptions: () => [
    Subscription.make('facts', pickerChannel.changes.pipe(Stream.map(facts => PickerMessage.Received({ facts })))),
    Subscription.make('fix', SettingsFix.changes(nothingToRun).pipe(Stream.map(fix => PickerMessage.FixChanged({ fix })))),
  ],
  update: {
    Received: ($, { facts }) => {
      const query = adoptDrawn({ drawn: facts.picker.query, field: $.model.query, echoes: $.model.queryEchoes })
      return $.evolve({ facts, query: query.field, queryEchoes: query.echoes })
    },
    Typed: ($, { value }) => $.evolve({ query: value, queryEchoes: [...$.model.queryEchoes, value] }).emit(PickerEvents.Typed({ value })),
    PressedKey: ($, { key }) => {
      if (key === 'Escape') return $.model.addingFallbackTo === '' ? $.emit(PickerEvents.Closed()) : $.evolve({ addingFallbackTo: '' })
      const { rows, active } = listed($.model)
      if (key === 'Enter') return active === '' ? $ : $.emit(PickerEvents.Ran({ key: active }))
      const next = Picker.nextKey(rows, active, key === 'ArrowDown' ? 1 : -1)
      return next === '' ? $ : $.emit(PickerEvents.Moved({ key: next }))
    },
    Picked: ($, { key }) => {
      if ($.model.addingFallbackTo === '') return $.emit(PickerEvents.Ran({ key }))
      const row = Picker.rows({ agents: $.model.facts.picker.agents, models: $.model.facts.picker.models, query: '' }).find(each => each.key === key)
      if (row === undefined || row.model === '' || row.model === $.model.addingFallbackTo) return $.evolve({ addingFallbackTo: '' })
      const chains = withFallback({ chains: $.model.chains, model: $.model.addingFallbackTo, fallback: row.model, remove: false })
      return $.evolve({ chains, addingFallbackTo: '', error: '' }).run(SaveChains.make({ chains }))
    },
    Hovered: ($, { key }) => (key === $.model.facts.picker.active ? $ : $.emit(PickerEvents.Moved({ key }))),
    PickedEffort: ($, { effort }) => $.emit(PickerEvents.Effort({ effort })),
    Dismissed: $ => $.emit(PickerEvents.Closed()),
    Focused: $ => $,
    LoadedDetails: ($, { accounts, chains, defaults }) => $.evolve({ accounts, chains, defaults }),
    PressedDefault: $ => {
      const { rows, active } = listed($.model)
      const shown = rows.find(row => row.key === active) ?? rows.find(row => selectedRow(row, $.model.facts, rows))
      if (shown === undefined || $.model.savingDefault || PickerDefault.isDefault(shown, $.model.defaults)) return $
      return $.evolve({ savingDefault: true, error: '' }).run(SaveDefault.make({ writes: writesArg(PickerDefault.writes(shown, $.model.defaults)) }))
    },
    SavedDefault: ($, { defaults, error }) => $.evolve({ defaults, error, savingDefault: false }),
    ToggledAddFallback: ($, { on }) => {
      const { rows, active } = listed($.model)
      const shown = rows.find(row => row.key === active)
      return $.evolve({ addingFallbackTo: on && shown !== undefined ? shown.model : '' })
    },
    RemovedFallback: ($, { model }) => {
      const { rows, active } = listed($.model)
      const shown = rows.find(row => row.key === active)
      if (shown === undefined) return $
      const chains = withFallback({ chains: $.model.chains, model: shown.model, fallback: model, remove: true })
      return $.evolve({ chains, error: '' }).run(SaveChains.make({ chains }))
    },
    SavedChains: ($, { error }) => $.evolve({ error }),
    PressedFix: ($, { section }) => $.run(OpenSettingsFix.make({ section })),
    FixChanged: ($, { fix }) => $.evolve({ fix }),
  },
  view: (h, model) => {
    const picker = model.facts.picker
    const { rows, active, groups } = listed(model)
    const fix = rows.length === 0 && !picker.loading && model.query.trim() === '' ? model.fix : null
    const accountOf = (id: string) => model.accounts.find(account => account.id === id)
    const firstAccount = (row: PickerRow) => (row.accounts.length === 0 ? undefined : accountOf(row.accounts[0] ?? ''))
    const badge = (row: PickerRow) => {
      const account = firstAccount(row)
      if (account === undefined)
        return h.span
          .class(styles.badge)
          .attr('data-part', 'row-account')
          .children(row.provider === '' ? '' : row.provider.slice(0, 2).toUpperCase())
      return h.span
        .class(styles.badge)
        .attr('data-part', 'row-account')
        .attr('data-tip', account.name)
        .children(h.span.class(dotOf(account.kind)), initials(account.name))
    }
    const leftCell = (row: PickerRow) => {
      const account = firstAccount(row)
      const left = account?.left ?? null
      return h.span
        .class(styles.left0)
        .attr('data-part', 'row-left')
        .attr('data-spent', left === 0 ? '' : undefined)
        .children(left === null ? '' : `${left}%`)
    }
    const rowView = (row: PickerRow) => {
      const isSelected = selectedRow(row, model.facts, rows)
      return h.button
        .key(row.key)
        .attr('type', 'button')
        .class(styles.row)
        .attr('data-value', row.key)
        .attr('data-active', row.key === active ? 'true' : 'false')
        .attr('data-selected', isSelected ? 'true' : 'false')
        .attr('data-tip', row.description)
        .disabled(!row.available)
        .on('click', PickerMessage.Picked({ key: row.key }))
        .on('mouseenter', PickerMessage.Hovered({ key: row.key }))
        .children(
          h.span.class(styles.mark).children(providerIcon(h, { agent: row.agentId, provider: row.provider, model: row.model })),
          h.span.class(classes(styles.name, truncate)).children(
            // A CLI's model reads as its CLI spells it (`gpt-6-sol`); `row.model` is the id a run takes (`codex/gpt-6-sol`).
            row.kind === 'agent' ? (row.model === '' ? 'Default model' : row.label) : row.label,
            ...(row.kind === 'agent' && row.model !== '' ? [h.span.class(styles.subtle).children(' · default model')] : []),
          ),
          badge(row),
          leftCell(row),
          h.span
            .class(classes(iconMasks.check, styles.mark))
            .style({ visibility: isSelected ? 'visible' : 'hidden' })
            .attr('aria-hidden', 'true'),
          h.span.class(classes(iconMasks.chevron, styles.chevron)).attr('aria-hidden', 'true'),
        )
    }
    const shown = rows.find(row => row.key === active) ?? rows.find(row => selectedRow(row, model.facts, rows))
    const effortName = efforts.find(effort => effort.value === model.facts.selectedEffort)?.name ?? 'Auto'
    const details = () => {
      if (shown === undefined) return [h.p.class(styles.note).children(picker.loading ? 'Loading…' : 'Pick a model on the left.')]
      const accounts = shown.accounts.flatMap(id => {
        const account = accountOf(id)
        return account === undefined ? [] : [account]
      })
      const chain = model.chains.find(each => each[0] === shown.model)?.slice(1) ?? []
      // Fallbacks are the models plugin's: a CLI agent's model never goes through `models.fallbacks`.
      const native = shown.kind === 'model' && shown.provider !== ''
      return [
        h.div
          .attr('id', 'picker-details-head')
          .class(styles.head)
          .children(
            h.span.class(styles.mark).children(providerIcon(h, { agent: shown.agentId, provider: shown.provider, model: shown.model })),
            h.h2.class(classes(styles.title, truncate)).children(shown.label),
            h.p.class(styles.headLine).children(accounts[0]?.name ?? (shown.provider !== '' ? shown.provider : shown.agentId)),
            ...(selectedRow(shown, model.facts, rows)
              ? [h.p.class(styles.inUse).children(h.span.class(iconMasks.check).attr('aria-hidden', 'true'), 'In use')]
              : []),
            PickerDefault.isDefault(shown, model.defaults)
              ? h.p.attr('id', 'picker-default').class(styles.inUse).attr('data-tip', 'New threads start on it').children('Default for new threads')
              : h.button
                  .attr('type', 'button')
                  .attr('id', 'picker-default')
                  .class(styles.addFallback)
                  .attr('data-tip', 'New threads start on it')
                  .disabled(model.savingDefault || !shown.available)
                  .on('click', PickerMessage.PressedDefault())
                  .children(model.savingDefault ? 'Saving…' : 'Set as default'),
          ),
        ...(accounts.length === 0
          ? []
          : [
              h.div
                .class(styles.section)
                .attr('data-part', 'picker-accounts')
                .children(
                  h.p
                    .class(styles.sectionHead)
                    .children(
                      'Account',
                      h.span.class(styles.sectionNote).children(`${accounts[0]?.window === '' ? 'Quota' : `${accounts[0]?.window} quota`} left`),
                    ),
                  ...accounts.map(account =>
                    h.div
                      .key(account.id)
                      .class(styles.accountRow)
                      .children(
                        h.span.class(dotOf(account.kind)),
                        h.span.class(classes(styles.name, truncate)).children(account.name),
                        h.span
                          .class(styles.left0)
                          .attr('data-spent', account.left === 0 ? '' : undefined)
                          .children(account.left === null ? '—' : `${account.left}%`),
                      ),
                  ),
                ),
            ]),
        h.div.class(styles.section).children(
          h.p.class(styles.sectionHead).children(h.span.children('Reasoning effort', h.span.class(styles.sectionNote).children(` · ${effortName}`))),
          h.div
            .attr('id', 'picker-efforts')
            .class(styles.segments)
            .attr('role', 'radiogroup')
            .attr('aria-label', 'Reasoning effort')
            .children(
              ...efforts.map(effort =>
                h.button
                  .key(effort.value === '' ? 'default' : effort.value)
                  .attr('type', 'button')
                  .attr('role', 'radio')
                  .attr('data-effort', effort.value === '' ? 'default' : effort.value)
                  .attr('aria-checked', model.facts.selectedEffort === effort.value ? 'true' : 'false')
                  .attr('data-tip', effort.title)
                  .class(styles.segment)
                  .on('click', PickerMessage.PickedEffort({ effort: effort.value }))
                  .children(effort.label),
              ),
            ),
        ),
        ...(native
          ? [
              h.div
                .class(styles.section)
                .attr('data-part', 'picker-fallbacks')
                .children(
                  h.p.class(styles.sectionHead).children(
                    h.span.children('Fallbacks', h.span.class(styles.sectionNote).children(chain.length === 0 ? ' · none' : ` · ${chain.length}`)),
                    h.button
                      .attr('type', 'button')
                      .attr('id', 'picker-add-fallback')
                      .class(styles.addFallback)
                      .attr('aria-pressed', model.addingFallbackTo === '' ? 'false' : 'true')
                      .on('click', PickerMessage.ToggledAddFallback({ on: model.addingFallbackTo === '' }))
                      .children(h.span.class(iconMasks.plus).attr('aria-hidden', 'true'), 'Add fallback'),
                  ),
                  ...chain.map(fallback =>
                    h.div
                      .key(fallback)
                      .class(styles.fallbackRow)
                      .attr('data-fallback', fallback)
                      .children(
                        providerIcon(h, { agent: '', provider: '', model: fallback }),
                        h.span.class(truncate).children(fallback),
                        h.button
                          .attr('type', 'button')
                          .class(styles.remove)
                          .attr('aria-label', `Remove fallback ${fallback}`)
                          .on('click', PickerMessage.RemovedFallback({ model: fallback }))
                          .children('×'),
                      ),
                  ),
                ),
            ]
          : []),
        ...(model.error === '' ? [] : [h.p.class(inlineError).attr('role', 'alert').children(model.error)]),
      ]
    }
    const panes = () => [
      h.div.class(styles.left).children(
        h.div.class(styles.searchRow).children(
          h.span.class(styles.searchBox).children(
            h.span.class(classes(iconMasks.search, styles.searchIcon)).attr('aria-hidden', 'true'),
            h.input
              .attr('id', 'picker-search')
              .class(styles.search)
              .attr('type', 'text')
              .attr('aria-label', 'Search models or accounts')
              .attr('placeholder', 'Search models or accounts…')
              .value(model.query)
              .on('input', ({ value }) => PickerMessage.Typed({ value }))
              .on('keydown', ({ key }) => (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter' ? PickerMessage.PressedKey({ key }) : undefined), {
                preventDefault: true,
              })
              .ref(PickerSearch),
          ),
          h.button
            .attr('type', 'button')
            .attr('id', 'picker-close')
            .class(styles.close)
            .attr('aria-label', 'Close')
            .on('click', PickerMessage.Dismissed())
            .children(closeGlyph(h)),
        ),
        ...(model.addingFallbackTo === ''
          ? []
          : [
              h.div
                .attr('id', 'picker-fallback-banner')
                .class(styles.banner)
                .children(
                  h.span.class(truncate).children(`Pick a fallback for ${model.addingFallbackTo}`),
                  h.button
                    .attr('type', 'button')
                    .class(styles.addFallback)
                    .on('click', PickerMessage.ToggledAddFallback({ on: false }))
                    .children('Cancel'),
                ),
            ]),
        h.div
          .attr('id', 'picker-list')
          .class(styles.list)
          .attr('role', 'listbox')
          .attr('aria-label', 'Models')
          .children(
            ...groups.map(group =>
              h.div
                .key(group.key)
                .attr('role', 'group')
                .attr('aria-label', group.title)
                .attr('data-picker-group', group.key)
                .children(
                  h.p.class(classes(styles.groupHead, truncate)).attr('data-part', 'picker-group-title').children(group.title),
                  ...group.rows.map(rowView),
                ),
            ),
            ...(rows.length === 0
              ? [
                  h.p
                    .attr('id', 'picker-empty')
                    .class(overlayStyles.empty)
                    .children(emptyText({ loading: picker.loading, query: model.query, fixable: fix !== null })),
                ]
              : []),
          ),
        ...(fix === null
          ? []
          : [
              h.button
                .attr('type', 'button')
                .attr('id', 'picker-fix')
                .class(classes(buttonClasses.secondarySm, styles.fix))
                .on('click', PickerMessage.PressedFix({ section: fix.section }))
                .children(`Open ${fix.title}`),
            ]),
        picker.error === '' ? h.p.attr('id', 'picker-error') : h.p.attr('id', 'picker-error').class(inlineError).attr('role', 'alert').children(picker.error),
      ),
      h.div
        .attr('id', 'picker-details')
        .class(styles.right)
        .children(...details()),
    ]
    // ui-kit's Popover places it against the composer card in the top layer, so no pane clips it, and asks to close on
    // a press outside or Escape (which first cancels a fallback being picked, as the picker's own Escape always did).
    return Popover(h, {
      key: 'model-picker-popover',
      props: {
        open: true,
        id: 'model-picker-portal',
        anchor: `composer-card${h.props.scope}`,
        triggerId: `model-chip${h.props.scope}`,
        side: 'top',
        align: 'end',
        sideOffset: 8,
        collisionPadding: 8,
        collisionAvoidance: { side: 'none', align: 'shift' },
        // A touch open raises no keyboard over the rows; a desktop's lands in the search, its first stop.
        openMethod: touchScreen() ? 'touch' : 'mouse',
      },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: ({ reason }) => (reason === 'escape-key' ? PickerMessage.PressedKey({ key: 'Escape' }) : PickerMessage.Dismissed()),
        Settled: () => undefined,
      },
      view: popover =>
        h.div.attr('id', 'model-picker-layer').children(
          popover.portal(h.dialog)?.children(
            popover.backdrop(h.div.class(styles.layer)),
            popover.positioner(h.div.class(styles.positioner)).children(
              popover
                .popup(h.div)
                .attr('id', 'model-picker')
                .class(styles.panel)
                .attr('aria-label', 'Model')
                .children(...panes()),
            ),
          ),
        ),
    })
  },
})

/** The picker on Effect UI: its reads and its one write go through the page's connection. */
export const PickerPanel = PickerNoDeps.pipe(Component.provide([LoadDetails.layer, SaveChains.layer, SaveDefault.layer]))
