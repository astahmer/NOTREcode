import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button, Combobox } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { operationForm } from '@notrecode/web-plugin/operation-form'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Layer, Schema } from 'effect'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { ListedRule, policiesCheck, policiesList, policiesRemove } from '../contracts.ts'

/**
 * The Policies panel (`plans/work/plugin-ui.md` §7, row `policies`; rebuilt after `plugins/policies/README.md`):
 * the deny rules in force, read with `policies.list`, drawn as Cloudflare's custom rules list draws its rules (the
 * condition in words, the action, on or off, where it comes from); a tester after Tailscale's policy preview that picks
 * the operation from every one the page can call and asks its input with the palette's own form (no id and no JSON
 * typed by hand), dry-runs it through `policies.check` and marks the rule that would decide it; and Remove, which asks a
 * second time and then runs `policies.remove` with `confirm: true`.
 *
 * Read-mostly on purpose. Saving a rule stays a command (`notre policies save …`), and so does adding an installation rule
 * (the configuration): a rule the page could write is a rule an agent could talk the page into writing, while a policy
 * only binds the agent as long as a person holds it (`contracts.ts`, `policies.save`). For the same reason a `config`
 * rule offers no Remove at all: deleting a row the panel did not create would be a silent no-op.
 *
 * An Effect UI island (`effect-ui/island.ts`): it reads and writes through the page's own connection, and the shell
 * gives it a palette row and a panel kind (`ui-metadata.ts`, loaded only when the panel is first opened).
 */

/** What `policies.check` answers, with the operation it was asked about: a decision belongs to that one question. */
const Decision = Schema.Struct({
  tool: Schema.String,
  verdict: Schema.optionalKey(Schema.Literals(['deny', 'ask', 'allow'])),
  denied: Schema.Boolean,
  rule: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
})

/** One operation the tester offers: its id, sent to `policies.check`, and what a person reads for it. */
const Operation = Schema.Struct({ operation: Schema.String, title: Schema.String })
type Operation = typeof Operation.Type

export const PoliciesMessage = UiSchema.TaggedEnum({
  Loaded: { rules: Schema.Array(ListedRule) },
  Failed: { message: Schema.String },
  OperationsLoaded: { operations: Schema.Array(Operation) },
  PickerToggled: { open: Schema.Boolean },
  PickerTyped: { value: Schema.String },
  PickedOperation: { operation: Schema.String },
  /** The operation form's input after an edit, or why one of its fields cannot be read. */
  InputChanged: { input: Schema.Json, error: Schema.String },
  ClickedCheck: {},
  Checked: { decision: Decision },
  ClickedRemove: { name: Schema.String },
  CancelledRemove: {},
  ClickedConfirmRemove: { name: Schema.String },
  Removed: { name: Schema.String },
})

/** The rules `policies.list` returns: every one, in the order it listed them. */
export class LoadPolicies extends Command.Service<LoadPolicies>()('policies-island/LoadPolicies', {
  args: {},
  success: PoliciesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(policiesList, {}).pipe(
          Effect.match({
            onSuccess: answer => PoliciesMessage.Loaded({ rules: answer.rules }),
            onFailure: error => PoliciesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The operation id in words when its exposure names no title (`threads.rename` → Threads: Rename), as the palette reads it. */
const titleOf = (operation: string) =>
  operation
    .split('.')
    .map(part => {
      const words = part.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').replace(/[_-]+/gu, ' ')
      return words.charAt(0).toUpperCase() + words.slice(1)
    })
    .join(': ')

/** The registry rows the picker reads (`operations.list`): every operation, an agent tool such as `shell.run` included. */
const RegistryRows = Schema.Struct({ operations: Schema.Array(Schema.Struct({ id: Schema.String })) })

/**
 * Every operation of the installation (`operations.list`), titled the way the palette titles them (`tools.list`'s
 * exposure title where one exists), for the tester's picker: a person picks one, never types its id.
 */
export class LoadOperations extends Command.Service<LoadOperations>()('policies-island/LoadOperations', {
  args: {},
  success: PoliciesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.all({
          registry: client.invokeById('operations.list', {}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(RegistryRows))),
          titles: client.invoke(toolsList, { outputs: false }).pipe(
            Effect.map(
              answer =>
                new Map(answer.tools.flatMap((tool): ReadonlyArray<[string, string]> => (tool.title === undefined ? [] : [[tool.operation, tool.title]]))),
            ),
            Effect.orElseSucceed(() => new Map<string, string>()),
          ),
        }).pipe(
          Effect.match({
            onSuccess: ({ registry, titles }) =>
              PoliciesMessage.OperationsLoaded({
                operations: registry.operations
                  .map(row => ({ operation: row.id, title: titles.get(row.id) ?? titleOf(row.id) }))
                  .toSorted((left, right) => left.operation.localeCompare(right.operation)),
              }),
            onFailure: error => PoliciesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * `policies.check`: would a call of this operation, with this input, be denied — by which rule. A dry run, so neither a
 * policy nor an approval fires; the input is what the operation form built, never text a person typed as JSON.
 */
export class CheckPolicy extends Command.Service<CheckPolicy>()('policies-island/CheckPolicy', {
  args: { tool: Schema.String, input: Schema.Json },
  success: PoliciesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ tool, input }: { readonly tool: string; readonly input: Schema.Json }) =>
        client.invoke(policiesCheck, { tool, arguments: input }).pipe(
          Effect.match({
            onSuccess: answer => PoliciesMessage.Checked({ decision: { tool, ...answer } }),
            onFailure: error => PoliciesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Remove asks a person first, in the page dialog: the rule stops applying at once, to every call. */
export class AskRemovePolicy extends Command.Service<AskRemovePolicy>()('policies-island/AskRemovePolicy', {
  args: { name: Schema.String },
  success: PoliciesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ name }: { readonly name: string }) =>
        askPerson<typeof PoliciesMessage.Type>(dialogs, {
          plugin: 'policies',
          title: 'Remove this deny policy?',
          body: `“${name}” stops applying now, to every call.`,
          confirmLabel: 'Remove',
          tone: 'danger',
          yes: PoliciesMessage.ClickedConfirmRemove({ name }),
          no: PoliciesMessage.CancelledRemove(),
          busy: message => PoliciesMessage.Failed({ message }),
        })
    }),
  )
}

/** `policies.remove`: after a person's yes, with the `confirm: true` the operation requires. */
export class RemovePolicy extends Command.Service<RemovePolicy>()('policies-island/RemovePolicy', {
  args: { name: Schema.String },
  success: PoliciesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(policiesRemove, { name, confirm: true }).pipe(
          Effect.match({
            onSuccess: answer =>
              answer.removed
                ? PoliciesMessage.Removed({ name })
                : PoliciesMessage.Failed({
                    message: `No saved policy is called “${name}” any more: an installation deny policy is changed in Settings, not here.`,
                  }),
            onFailure: error => PoliciesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  rule: css.class({ '&[data-policy-hit="true"]': { backgroundColor: 'danger-subtle' } }),
  when: css.class({
    margin: 0,
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    gap: 0.5,
    fontSize: 'sm',
    color: 'fg-muted',
    overflowWrap: 'anywhere',
  }),
  code: css.class({
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg',
    backgroundColor: 'bg-muted',
    borderRadius: 'xs',
    paddingInline: 0.5,
    overflowWrap: 'anywhere',
  }),
  off: css.class({ opacity: 0.6 }),
  tester: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    padding: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  trigger: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { minHeight: 'tap' },
  }),
  triggerLabel: css.class({ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  placeholder: css.class({ color: 'fg-subtle' }),
  positioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none', zIndex: 30 }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    width: 'var(--anchor-width, 360px)',
    // Anchored under its field on a phone too: a bottom sheet would open under the finger that tapped the field.
    minWidth: 'min(320px, calc(100vw - 24px))',
    maxHeight: 'min(420px, var(--available-height, 420px))',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  search: css.class({
    boxSizing: 'border-box',
    flex: 'none',
    width: '100%',
    height: '32px',
    marginBottom: 0.5,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    outline: 'none',
    _focusVisible: { borderColor: 'focus' },
    phone: { height: 'tap', fontSize: 'lg' },
  }),
  options: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', minHeight: 0, overflowY: 'auto' }),
  group: css.class({ paddingInline: 1.25, paddingTop: 0.75, paddingBottom: 0.25, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium' }),
  option: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: 'tap' },
  }),
  optionTitle: css.class({ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  optionId: css.class({
    flex: 'none',
    maxWidth: '50%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-subtle',
  }),
  more: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'fg-subtle', fontSize: 'sm' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  decision: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    paddingBlock: 1,
    paddingInline: 1.25,
    borderRadius: 'md',
    backgroundColor: 'success-subtle',
    color: 'success-ink',
    '&[data-policies-denied="true"]': { backgroundColor: 'danger-subtle', color: 'danger-ink' },
  }),
  verdict: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  why: css.class({ margin: 0, fontSize: 'sm', color: 'fg', overflowWrap: 'anywhere' }),
}

const PoliciesModel = Schema.Struct({
  rules: Schema.Array(ListedRule),
  /** Every operation the tester's picker offers; empty until `tools.list` answered. */
  operations: Schema.Array(Operation),
  pickerOpen: Schema.Boolean,
  /** The picker's search, as typed. */
  query: Schema.String,
  /** The operation picked to test; `''` until a person picks one. */
  tool: Schema.String,
  /** The input the operation form stands for, and why a field of it cannot be read (`''` when it can). */
  input: Schema.Json,
  inputError: Schema.String,
  /** What `policies.check` answered for the last Check; null until one ran, or once the question changed. */
  decision: Schema.NullOr(Decision),
  notice: Schema.String,
  error: Schema.String,
  received: Schema.Boolean,
  busy: Schema.Boolean,
})

type PoliciesModel = typeof PoliciesModel.Type
type PolicyRow = typeof ListedRule.Type
type Decision = typeof Decision.Type

const PoliciesDef = Html.component({ name: 'Policies', model: PoliciesModel, message: PoliciesMessage, events: IslandEvents })

/** A picker shows this many rows; typing narrows the rest (Raycast and VS Code's quick open draw what fits, not 900). */
const pickerRows = 60

/** The operations a search keeps: every word in the id or the title. */
const matching = (operations: ReadonlyArray<Operation>, query: string) => {
  const words = query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter(word => word !== '')
  return words.length === 0
    ? operations
    : operations.filter(operation => words.every(word => operation.operation.toLowerCase().includes(word) || operation.title.toLowerCase().includes(word)))
}

/** What the picker says under its rows: still reading, nothing matches, or how many more a longer search would show. */
const pickerNote = (counts: { readonly operations: number; readonly found: number; readonly shown: number }): string => {
  if (counts.operations === 0) return 'Reading operations…'
  if (counts.found === 0) return 'No operation matches.'
  if (counts.found > counts.shown) return `${counts.found - counts.shown} more: type more of the name.`
  return ''
}

const namespaceOf = (operation: string) => operation.split('.')[0] ?? operation

const effectLabel = (effect: PolicyRow['effect']): string => {
  switch (effect) {
    case 'ask':
      return 'Ask'
    case 'allow':
      return 'Allow'
    case 'deny':
      return 'Deny'
  }
}
const sourceLabel = (source: PolicyRow['source']): string => {
  switch (source) {
    case 'config':
      return 'Installation'
    case 'saved':
      return 'Saved'
    case 'claude-user':
      return 'Claude user'
    case 'claude-project':
      return 'Claude project'
    case 'claude-local':
      return 'Claude local'
  }
}
const lockedNote = (source: PolicyRow['source']) =>
  source === 'config'
    ? 'Installation policy: change it in Settings › Plugins › Policies.'
    : `Claude Code rule (${sourceLabel(source)}): change it in the .claude/settings file it comes from.`

/**
 * One rule as Cloudflare's custom rules list draws one: its name and whether it is on, then the condition in words —
 * when this operation runs, if its input matches this pattern — the action (Deny), where it comes from, its reason, and
 * the one action a saved rule offers. The rule the last Check hit is marked, as Tailscale's preview marks the line.
 */
const rowView = PoliciesDef.fragment((h, model: PoliciesModel, rule: PolicyRow) =>
  h.li
    .key(rule.name)
    .attr('data-policy', rule.name)
    .attr('data-policy-source', rule.source)
    .attr('data-policy-effect', rule.enabled ? 'on' : 'off')
    .attr('data-policy-hit', String(model.decision?.rule === rule.name))
    .class(classes(panelClasses.row, panelClasses.rowStack, styles.rule))
    .children(
      h.div.class(panelClasses.rowHead).children(
        h.div.class(classes(panelClasses.rowMain, rule.enabled ? '' : styles.off)).children(
          h.p.class(panelClasses.rowTitle).children(rule.name),
          h.p
            .attr('data-policy-facts', rule.name)
            .class(styles.when)
            .children(
              'When',
              h.code.class(styles.code).children(rule.tool),
              ...(rule.match === '' ? ['runs · every call'] : ['runs · input matches', h.code.class(styles.code).children(`/${rule.match}/`)]),
            ),
        ),
        h.div.class(panelClasses.chips).children(
          h.span
            .attr('data-policy-action', rule.name)
            .class(rule.enabled && rule.effect === 'deny' ? panelClasses.chipDanger : panelClasses.chip)
            .children(rule.enabled ? effectLabel(rule.effect) : 'Off'),
          h.span.class(panelClasses.chip).children(sourceLabel(rule.source)),
        ),
      ),
      rule.reason === '' ? [] : h.p.attr('data-policy-reason', rule.name).class(panelClasses.note).children(rule.reason),
      // A rule from settings or a Claude Code settings file is changed there: a button here could only pretend.
      rule.source !== 'saved'
        ? h.p.attr('data-policy-locked', rule.name).class(panelClasses.note).children(lockedNote(rule.source))
        : h.div.class(styles.actions).children(
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PoliciesMessage.ClickedRemove({ name: rule.name }) })
              .attr('data-policy-remove', rule.name)
              .class(classes(buttonClasses.dangerGhost, phoneTargets))
              .children('Remove'),
          ),
    ),
)

/** What the last Check decided and why: the rule that would deny, ask or allow the call, or that nothing matched. */
const decisionView = PoliciesDef.fragment((h, decision: Decision, title: string) => {
  const verdict = decision.verdict ?? (decision.denied ? 'deny' : 'allow')
  return h.div
    .attr('data-policies-decision', '')
    .attr('data-policies-denied', String(decision.denied))
    .attr('data-policies-rule', decision.rule ?? '')
    .attr('role', 'status')
    .class(styles.decision)
    .children(
      verdict === 'allow' && decision.rule === null
        ? h.p.attr('data-policies-verdict', '').class(styles.verdict).children(`Allowed: no deny policy denies ${title}.`)
        : [
            h.p
              .attr('data-policies-verdict', '')
              .class(styles.verdict)
              .children(
                verdict === 'deny'
                  ? `Denied by “${decision.rule ?? ''}”`
                  : verdict === 'ask'
                    ? `Approval asked by “${decision.rule ?? ''}”`
                    : `Allowed by “${decision.rule ?? ''}”`,
              ),
            h.p
              .attr('data-policies-why', '')
              .class(styles.why)
              .children(decision.reason ?? ''),
          ],
    )
})

/** The operation picker: VS Code's quick open over every operation, grouped by namespace, its id beside its title. */
const pickerView = PoliciesDef.fragment((h, model: PoliciesModel) => {
  const found = matching(model.operations, model.query)
  const shown = found.slice(0, pickerRows)
  const items = shown.map(operation => ({ value: operation.operation, label: operation.title }))
  const picked = model.operations.find(operation => operation.operation === model.tool)
  const note = pickerNote({ operations: model.operations.length, found: found.length, shown: shown.length })
  return Combobox(h, {
    key: 'policies-operation',
    props: {
      open: model.pickerOpen,
      inputValue: model.query,
      items,
      filteredItems: items,
      value: model.tool === '' ? null : model.tool,
      inputInPopup: true,
      autoHighlight: true,
      id: 'policies-operation',
      side: 'bottom',
      align: 'start',
      sideOffset: 4,
    },
    onEmit: {
      RequestedOpen: () => PoliciesMessage.PickerToggled({ open: true }),
      RequestedClose: ({ reason }) => (reason === 'none' ? undefined : PoliciesMessage.PickerToggled({ open: false })),
      Picked: ({ value }) => (typeof value === 'string' ? PoliciesMessage.PickedOperation({ operation: value }) : undefined),
      RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? PoliciesMessage.PickerTyped({ value: inputValue }) : undefined),
      Highlighted: () => undefined,
      Settled: () => undefined,
    },
    view: combobox =>
      h.div.children(
        combobox
          .trigger(h.button)
          .attr('type', 'button')
          .attr('aria-label', picked === undefined ? 'Pick an operation to test' : `Operation: ${picked.title}`)
          .attr('data-policies-operation', model.tool)
          .class(styles.trigger)
          .children(
            h.span.class(iconMasks.search).attr('aria-hidden', 'true'),
            picked === undefined
              ? h.span.class(classes(styles.triggerLabel, styles.placeholder)).children('Pick an operation…')
              : h.span.class(styles.triggerLabel).children(picked.title),
            picked !== undefined && h.span.class(styles.optionId).children(picked.operation),
            h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true'),
          ),
        combobox.positioner(h.div.class(styles.positioner)).children(
          combobox
            .popup(h.div.class(styles.popup))
            .attr('id', 'policies-operation-popup')
            .children(
              combobox
                .input(h.input)
                .attr('aria-label', 'Search operations')
                .attr('placeholder', 'Search operations…')
                .attr('autocomplete', 'off')
                .attr('spellcheck', 'false')
                .class(styles.search),
              combobox
                .list(h.div.class(styles.options))
                .children(
                  ...shown.flatMap((operation, index) => [
                    ...(index === 0 || namespaceOf(shown[index - 1]?.operation ?? '') !== namespaceOf(operation.operation)
                      ? [h.div.class(styles.group).attr('aria-hidden', 'true').children(namespaceOf(operation.operation))]
                      : []),
                    combobox
                      .item({ element: h.div, value: operation.operation })
                      .attr('data-policies-operation-option', operation.operation)
                      .class(styles.option)
                      .children(h.span.class(styles.optionTitle).children(operation.title), h.span.class(styles.optionId).children(operation.operation)),
                  ]),
                ),
              note !== '' && h.p.class(styles.more).children(note),
            ),
        ),
      ),
  })
})

/** Tailscale's "Preview rules": pick what would run, fill its input the way the palette asks it, see which rule decides. */
const testerView = PoliciesDef.fragment((h, model: PoliciesModel) => {
  const picked = model.operations.find(operation => operation.operation === model.tool)
  return h.section
    .attr('data-policies-check-box', '')
    .attr('aria-label', 'Test a call')
    .class(styles.tester)
    .children(
      h.div.class(panelClasses.sectionHead).children(h.h2.class(panelClasses.sectionTitle).children('Test a call')),
      h.label.class(panelClasses.field).children('Operation', pickerView(h, model)),
      model.tool === '' ? [] : operationForm(h, { operation: model.tool, key: 'policies-input', changed: changed => PoliciesMessage.InputChanged(changed) }),
      model.inputError === '' ? [] : h.p.attr('data-policies-input-error', '').attr('role', 'alert').class(panelClasses.note).children(model.inputError),
      h.div.class(styles.actions).children(
        Button(h, {
          props: { type: 'button', disabled: model.busy || model.tool === '' || model.inputError !== '' },
          onPress: PoliciesMessage.ClickedCheck(),
        })
          .attr('data-policies-check', '')
          .class(classes(buttonClasses.secondarySm, phoneTargets))
          .children('Check'),
      ),
      model.decision === null ? [] : decisionView(h, model.decision, picked?.title ?? model.tool),
    )
})

export const PoliciesNoDeps = PoliciesDef.make({
  init: $ =>
    $.set({
      received: false,
      rules: [],
      operations: [],
      pickerOpen: false,
      query: '',
      tool: '',
      input: {},
      inputError: '',
      decision: null,
      notice: '',
      error: '',
      busy: false,
    }).run(LoadPolicies.make(), LoadOperations.make()),
  update: {
    Loaded: ($, { rules }) => $.evolve({ received: true, rules, busy: false, error: '' }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    OperationsLoaded: ($, { operations }) => $.evolve({ operations }),
    PickerToggled: ($, { open }) => $.evolve({ pickerOpen: open, query: open ? '' : $.model.query }),
    PickerTyped: ($, { value }) => $.evolve({ query: value }),
    // A new question makes the old answer stale: the decision shown is always the one for the operation and input shown.
    PickedOperation: ($, { operation }) =>
      operation === $.model.tool
        ? $.evolve({ pickerOpen: false })
        : $.evolve({ tool: operation, pickerOpen: false, query: '', input: {}, inputError: '', decision: null }),
    InputChanged: ($, { input, error }) => $.evolve({ input, inputError: error, decision: null }),
    ClickedCheck: $ => $.evolve({ busy: true, notice: '', error: '' }).run(CheckPolicy.make({ tool: $.model.tool, input: $.model.input })),
    Checked: ($, { decision }) => $.evolve({ decision, busy: false, error: '' }),
    ClickedRemove: ($, { name }) => $.evolve({ notice: '', error: '' }).run(AskRemovePolicy.make({ name })),
    CancelledRemove: $ => $.evolve({ error: '' }),
    ClickedConfirmRemove: ($, { name }) => $.evolve({ busy: true, notice: '', error: '' }).run(RemovePolicy.make({ name })),
    Removed: ($, { name }) =>
      $.evolve({
        busy: false,
        notice: `Removed “${name}”: the deny policy stops applying now, to every call.`,
        rules: $.model.rules.filter(rule => rule.name !== name),
      }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'policies-panel')
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .class(classes(panelClasses.pageLane, phoneTargets))
      .children(
        PanelParts.header(h, {
          title: 'Policies',
          count: model.error === '' ? model.rules.length : undefined,
          subtitle: 'Permission policies that deny, ask or allow a call, whatever its approval mode says.',
        }),
        model.error === '' ? h.p.attr('id', 'policies-error') : PanelParts.error(h, { message: model.error, id: 'policies-error' }),
        model.notice === ''
          ? []
          : h.p.attr('id', 'policies-notice').attr('data-policies-notice', '').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        !model.received
          ? model.error === ''
            ? PanelParts.loading(h, { label: 'Reading policies', marker: 'data-policies-loading' })
            : []
          : model.rules.length === 0
            ? // A failed read knows nothing about the list: the alert says why, and no empty state claims there is none.
              model.error === ''
              ? h.div.attr('data-policies-empty', '').children(
                  PanelParts.empty(h, {
                    icon: panelIcons.check,
                    title: 'No policy yet',
                    text: 'Nothing is denied. The command palette’s “Policies: Save” adds one; from a terminal, notre policies save does the same.',
                  }),
                )
              : []
            : h.ul
                .attr('data-policies-list', '')
                .class(panelClasses.list)
                .children(...model.rules.map(rule => rowView(h, model, rule))),
        testerView(h, model),
      ),
})

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const PoliciesEvents = IslandEvents

/** Policies on Effect UI: its reads and its one write go through the page's connection. */
export const Policies = PoliciesNoDeps.pipe(
  Component.provide([
    LoadPolicies.layer,
    LoadOperations.layer,
    CheckPolicy.layer,
    RemovePolicy.layer,
    AskRemovePolicy.layer.pipe(Layer.provide(PageDialog.layer)),
  ]),
)

export default { component: Policies, events: PoliciesEvents } satisfies IslandModule
