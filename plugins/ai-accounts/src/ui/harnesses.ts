import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button, Collapsible } from '@effect/ui-kit'
import {
  type FleetMachine,
  type FleetReport,
  harnessFleetPlan,
  harnessFleetUpdate,
  type HarnessUpdatePlan,
  type HarnessUpdateReport,
  type HarnessUpdateTarget,
  harnessUpdate,
  harnessUpdatePlan,
  providerLabels,
  VersionProvider,
} from '../harness.ts'
import type { IslandModule } from '@notrecode/web-plugin'
import { Context, Effect, Layer, Schema } from 'effect'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { classes, inlineError, settingsPanel } from '@notrecode/web-plugin/design'
import { PanelParts, panelClasses, panelIcons } from '@notrecode/web-plugin/panel'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { css } from '@notrecode/design/css'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * Settings › Harnesses as an Effect UI component: one row per harness CLI on this machine — installed, latest, who
 * installs it — with "Update all" (one plan, one confirmation) and a per-row update. It reads and writes only through
 * `harness.*`, so a Nix- or manually-installed CLI keeps its row and the step a person runs, never a button notrecode
 * cannot honour, and nothing is updated by opening the view.
 *
 * A first read the server refuses (a paired phone with no grant) is not an error the person caused: like GitHub's and
 * Tailscale's "ask an admin" states it is the panel's own empty shape — what it cannot read, why, the command its owner
 * runs as a block with Copy, and Check again — never a red line under a button that cannot work
 * (research/panels-b14-2026-12-06.md).
 */

const stateLabels = {
  ready: 'update available',
  current: 'up to date',
  manual: 'manual',
  missing: 'not installed',
} satisfies Record<HarnessUpdateTarget['state'], string>

/**
 * What the panel says above the rows. "Everything is current" is only true when every row is; a machine whose CLIs are
 * installed by something notrecode does not drive gets the counts instead, so no row's step looks like an up-to-date CLI.
 */
const summaryOf = (plan: HarnessUpdatePlan) => {
  const { ready, current, manual, missing } = plan.summary
  if (ready > 0) return `${TextKit.plural({ count: ready, one: 'CLI' })} can be updated now.`
  if (current === plan.targets.length) return 'Every CLI this installation can update is current.'
  const parts = [
    current > 0 ? `${current} up to date` : '',
    // `manual` covers both "another installer owns it" and "no release is known yet": the chip says which, the row's
    // hint names the step, so the summary repeats the chip rather than guessing at a reason.
    manual > 0 ? `${manual} manual` : '',
    missing > 0 ? `${missing} not installed` : '',
  ].filter(part => part !== '')
  return parts.length === 0 ? 'No harness CLI is installed on this machine.' : `Nothing to update: ${parts.join(', ')}.`
}

const styles = {
  head: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 2, flexWrap: 'wrap' }),
  actions: css.class({ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }),
  // One bordered list, rows split by a hairline: DSH's settings rows and VS Code's extension list, not a card per CLI.
  rows: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 1.5,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  rowHead: css.class({ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap', minHeight: '32px', phone: { minHeight: '44px' } }),
  name: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, flex: '1 1 auto', minWidth: 0, flexWrap: 'wrap' }),
  end: css.class({ display: 'flex', alignItems: 'center', gap: 1, marginInlineStart: 'auto', flexWrap: 'wrap', justifyContent: 'flex-end' }),
  /** The command a refusal names, as a block to copy: GitHub's and Vercel's copyable snippet. */
  command: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: 'min(56ch, 100%)',
    minWidth: 0,
    paddingInlineStart: '10px',
    paddingInlineEnd: '4px',
    paddingBlock: 0.5,
    borderRadius: 'md',
    backgroundColor: 'bg-code',
    textAlign: 'start',
  }),
  commandText: css.class({ flex: '1 1 0', minWidth: 0, fontFamily: 'mono', fontSize: 'xs', whiteSpace: 'nowrap', overflowX: 'auto' }),
  tap: css.class({ flex: 'none', phone: { minWidth: '44px', minHeight: '44px' } }),
  title: css.class({ fontSize: 'md', fontWeight: 'medium' }),
  version: css.class({ color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  owner: css.class({ paddingInline: 0.75, borderRadius: 'xs', backgroundColor: 'bg-muted', color: 'fg-muted', fontSize: 'xs' }),
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    color: 'fg-muted',
    fontSize: 'xs',
    '&::before': { content: '""', width: '6px', height: '6px', borderRadius: 'full', backgroundColor: 'fg-subtle' },
    '&[data-state="ready"]::before': { backgroundColor: 'warning' },
    '&[data-state="current"]::before': { backgroundColor: 'success' },
    '&[data-state="no-grant"]::before, &[data-state="unreachable"]::before': { backgroundColor: 'danger' },
  }),
  disclosure: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    minHeight: '28px',
    paddingInline: 0.75,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { minHeight: '44px' },
  }),
  details: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  path: css.class({ color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere' }),
  hint: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  notice: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', whiteSpace: 'pre-wrap' }),
  machines: css.class({ display: 'flex', flexDirection: 'column', gap: 2, marginBlockStart: '2' }),
}

const HarnessesModel = Schema.Struct({
  /** The current plan: what every row is, and the planId an update runs. Absent until the first read answers. */
  plan: Schema.NullOr(harnessUpdatePlan.output),
  /** Whose update waits for its confirmation: `''` none, `*` every ready row, else one provider. */
  confirming: Schema.String,
  /** The last report, one line per CLI: what an update did, so the person sees it without reopening a log. */
  done: Schema.String,
  /** Every enrolled machine: what it would update, whether its owner granted this installation, and reachability. */
  fleet: Schema.NullOr(harnessFleetPlan.output),
  /** Why the machines could not be read, when they could not: the CLI rows stay usable either way. */
  fleetError: Schema.String,
  /** Whether the fleet confirmation is open: one approval covers every ready machine it names. */
  fleetConfirming: Schema.Boolean,
  /** The last fleet report, one line per machine. */
  fleetDone: Schema.String,
  busy: Schema.Boolean,
  error: Schema.String,
  /** The rows whose details (the path, what an update does, the step a person runs) are open, by provider or peer. */
  opened: Schema.Array(Schema.String),
  /** The command just copied, so its button says Copied; `''` before any copy. */
  copied: Schema.String,
})

export const HarnessesMessage = UiSchema.TaggedEnum({
  Loaded: { plan: harnessUpdatePlan.output, fleet: Schema.NullOr(harnessFleetPlan.output), fleetError: Schema.String },
  FleetUpdated: { report: harnessFleetUpdate.output, fleet: harnessFleetPlan.output },
  /** An update finished: the report, and the plan and machines as they stand afterwards. */
  Updated: { report: harnessUpdate.output, plan: harnessUpdatePlan.output, fleet: harnessFleetPlan.output },
  ClickedCheck: {},
  ClickedUpdate: { provider: Schema.String },
  ClickedUpdateAll: {},
  ClickedFleetAll: {},
  ClickedConfirm: {},
  /** The person said yes to updating every enrolled machine in the page dialog. */
  ConfirmedFleet: {},
  ClickedCancel: {},
  /** A row's details disclosure was pressed: shown, or hidden again. */
  ToggledDetails: { row: Schema.String },
  /** A command a hint names, onto the clipboard. */
  ClickedCopy: { text: Schema.String },
  Copied: { text: Schema.String },
  Failed: { message: Schema.String },
})
type HarnessesMessage = typeof HarnessesMessage.Type

/** A write finished: the first-run checklist and the inbox read the same operations, so they re-check on it. */
export const HarnessesEvents = UiSchema.TaggedEnum({ Changed: {} })

const failed = (error: unknown) => Effect.succeed(HarnessesMessage.Failed({ message: describeError(error) }))

type Kernel = Context.Service.Shape<typeof KernelClient>

/** Every row's state and the planId to approve: one read, no install. */
const readPanel = (client: Kernel, options: { readonly refresh: boolean }) =>
  Effect.all(
    [
      client.invoke(harnessUpdatePlan, options.refresh ? { refresh: true } : {}),
      // The machines block is a second read: a fleet that cannot be read (no grant, no channel, an older server) must
      // not blank the CLI rows this machine can still show, so its failure is carried as text in the block.
      client.invoke(harnessFleetPlan, options.refresh ? { refresh: true } : {}).pipe(
        Effect.map(fleet => ({ fleet, fleetError: '' })),
        Effect.catch(error => Effect.succeed({ fleet: null, fleetError: describeError(error) })),
      ),
    ],
    { concurrency: 'unbounded' },
  ).pipe(
    Effect.map(([plan, machines]) => HarnessesMessage.Loaded({ plan, fleet: machines.fleet, fleetError: machines.fleetError })),
    Effect.catch(error => failed(error)),
  )

/** Who installs a CLI, in the person's words: the owner the plan read from the resolved path, never a guess. */
const ownerLabels = {
  npm: 'npm',
  brew: 'Homebrew',
  nix: 'Nix',
  binary: 'its standalone installer',
  manual: 'a manual step',
} satisfies Record<HarnessUpdateTarget['installOwner'], string>

/** Who installs a CLI as a row's chip: one word. */
const ownerChips = {
  npm: 'npm',
  brew: 'Homebrew',
  nix: 'Nix',
  binary: 'Standalone',
  manual: 'Manual',
} satisfies Record<HarnessUpdateTarget['installOwner'], string>

/** The move one row would make: what it reports now, and what its installer would leave behind. */
const versionMove = (target: HarnessUpdateTarget) => `${target.fromVersion ?? 'an unread version'} → ${target.targetVersion ?? 'the target version'}`

const outcomeLine = (report: HarnessUpdateReport) =>
  report.outcomes
    .map(outcome => {
      const versions = `${outcome.fromVersion ?? 'an unread version'} → ${outcome.verifiedVersion ?? outcome.targetVersion ?? 'the target version'}`
      return `${providerLabels[outcome.provider]}: ${outcome.state === 'updated' ? `updated ${versions}` : `${outcome.state} (${outcome.message})`}`
    })
    .join('\n')

/** The fleet state labels: what one machine is, in the person's words. */
const fleetStateLabels = {
  ready: 'update available',
  'nothing-to-do': 'up to date',
  'no-grant': 'no grant',
  unreachable: 'unreachable',
  unsupported: 'not updatable from here',
} satisfies Record<FleetMachine['state'], string>

/** One line per machine: what its own installer did, or why it was not asked. */
const fleetOutcomeLine = (report: FleetReport) =>
  report.outcomes.map(outcome => `${outcome.peerId} (${outcome.machineId}): ${outcome.state} — ${outcome.message}`).join('\n')

/** Every enrolled machine's row and the one confirmation that dispatches to all of them. */
const machinesBlock = (h: H, model: typeof HarnessesModel.Type, scope: string) => {
  const fleet = model.fleet
  const id = (name: string) => `${scope}-${name}`
  const ready = fleet?.machines.filter(machine => machine.state === 'ready') ?? []
  const row = (machine: FleetMachine) =>
    h.li
      .attr('data-peer', machine.peerId)
      .attr('data-state', machine.state)
      .class(styles.row)
      .children(
        h.div.class(styles.rowHead).children(
          h.div.class(styles.name).children(
            h.span.class(styles.title).children(machine.peerId),
            h.span.class(styles.version).children(`${machine.kind} · ${machine.machineId}`),
            h.span
              .attr('id', id(`machine-grant-${machine.peerId}`))
              .class(styles.owner)
              .children(`grant ${machine.grant}`),
          ),
          h.span
            .attr('id', id(`machine-state-${machine.peerId}`))
            .attr('data-state', machine.state)
            .class(styles.chip)
            .children(fleetStateLabels[machine.state]),
        ),
        !(machine.state === 'ready' || machine.state === 'nothing-to-do') &&
          h.p
            .attr('id', id(`machine-hint-${machine.peerId}`))
            .class(styles.hint)
            .children(machine.hint),
      )
  return h.div
    .attr('id', id('machines'))
    .class(styles.machines)
    .children(
      h.div.class(styles.head).children(
        h.p
          .attr('id', id('fleet-summary'))
          .class(styles.hint)
          .children(
            ...codeSpans(
              h,
              fleet === null
                ? 'Reading the enrolled machines…'
                : fleet.machines.length === 0
                  ? 'No machine is enrolled: `notre harness peer-enroll --url ws://HOST:PORT --token-ref secret:ALIAS` names one this installation may ask to update itself.'
                  : `${TextKit.plural({ count: fleet.machines.length, one: 'machine' })} enrolled, ${fleet.summary.ready} can update now.`,
            ),
          ),
        ready.length !== 0 &&
          Button(h, { props: { type: 'button', disabled: model.busy }, onPress: HarnessesMessage.ClickedFleetAll() })
            .attr('id', id('update-all-machines'))
            .class(buttonClasses.primarySm)
            .children('Update all machines'),
      ),
      !(fleet === null || fleet.machines.length === 0) &&
        h.ul
          .attr('id', id('machine-rows'))
          .class(styles.rows)
          .children(...fleet.machines.map(row)),
      model.fleetDone !== '' && h.pre.attr('id', id('fleet-done')).class(styles.notice).children(model.fleetDone),
    )
}

/** An update runs installers, so a person is asked first, in the page dialog: a yes runs the plan they read. */
export class AskHarnesses extends Command.Service<AskHarnesses>()('harnesses/AskHarnesses', {
  args: { kind: Schema.Literals(['cli', 'fleet']), title: Schema.String, body: Schema.String, confirmLabel: Schema.String },
  success: HarnessesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return (input: { readonly kind: 'cli' | 'fleet'; readonly title: string; readonly body: string; readonly confirmLabel: string }) =>
        askPerson<HarnessesMessage>(dialogs, {
          plugin: 'harnesses',
          title: input.title,
          body: input.body,
          confirmLabel: input.confirmLabel,
          tone: 'primary',
          yes: input.kind === 'cli' ? HarnessesMessage.ClickedConfirm() : HarnessesMessage.ConfirmedFleet(),
          no: HarnessesMessage.ClickedCancel(),
          busy: message => HarnessesMessage.Failed({ message }),
        })
    }),
  )
}

/** A hint's command onto the clipboard: the text the block shows, so what is pasted is what was read. */
export class CopyCommand extends Command.Service<CopyCommand>()('harnesses/CopyCommand', {
  args: { text: Schema.String },
  success: HarnessesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text }: { readonly text: string }) =>
      copyText(text).pipe(
        Effect.map(copied =>
          copied ? HarnessesMessage.Copied({ text }) : HarnessesMessage.Failed({ message: `Could not copy ${text}: select it and copy it by hand.` }),
        ),
      ),
    ),
  )
}

export class LoadHarnesses extends Command.Service<LoadHarnesses>()('harnesses/LoadHarnesses', {
  args: { refresh: Schema.Boolean },
  success: HarnessesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ refresh }: { readonly refresh: boolean }) => readPanel(client, { refresh })
    }),
  )
}

/** One confirmation, then one dispatch: each machine runs its own update after re-checking its owner's grant. */
export class RunFleetUpdate extends Command.Service<RunFleetUpdate>()('harnesses/RunFleetUpdate', {
  args: { planId: Schema.String },
  success: HarnessesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ planId }: { readonly planId: string }) =>
        client.invoke(harnessFleetUpdate, { planId, confirm: true as const }).pipe(
          Effect.flatMap(report => client.invoke(harnessFleetPlan, {}).pipe(Effect.map(fleet => HarnessesMessage.FleetUpdated({ report, fleet })))),
          Effect.catch(error => failed(error)),
        )
    }),
  )
}

/** One confirmation, then one update: the planId the panel printed, the rows the person approved, `confirm: true`. */
export class RunUpdate extends Command.Service<RunUpdate>()('harnesses/RunUpdate', {
  args: { planId: Schema.String, providers: Schema.NullOr(Schema.Array(VersionProvider)) },
  success: HarnessesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ planId, providers }: { readonly planId: string; readonly providers: ReadonlyArray<typeof VersionProvider.Type> | null }) =>
        Effect.gen(function* () {
          // `null` is every ready row the plan printed: the one confirmation of "Update all".
          const report = yield* client.invoke(
            harnessUpdate,
            providers === null ? { planId, confirm: true as const } : { planId, confirm: true as const, providers },
          )
          // An update that landed changed what the rows are: read the plan and the machines again before drawing them.
          const [plan, fleet] = yield* Effect.all([client.invoke(harnessUpdatePlan, {}), client.invoke(harnessFleetPlan, {})])
          yield* Effect.logDebug(`harness update: ${outcomeLine(report)}`)

          return HarnessesMessage.Updated({ report, plan, fleet })
        }).pipe(Effect.catch(error => failed(error)))
    }),
  )
}

const HarnessesDef = Html.component({
  name: 'Harnesses',
  props: Schema.Struct({ scope: Schema.optionalKey(Schema.String) }),
  model: HarnessesModel,
  message: HarnessesMessage,
  events: HarnessesEvents,
})

type H = Html.Tags<HarnessesMessage>

/** The rows a confirmation names: the ready ones, or the one pressed. */
const confirmedTargets = (plan: HarnessUpdatePlan, confirming: string) =>
  plan.targets.filter(target => target.state === 'ready' && (confirming === '*' || target.provider === confirming))

/**
 * What an update asks a person, in the page dialog: every row the press would change (the move, who installs it, the
 * exact argv, what it does and how to undo it), then the rows it leaves to their own installer. Plain text: the dialog
 * body is never Markdown, and it is clamped to what the dialog takes.
 */
export const updateQuestion = (plan: HarnessUpdatePlan, confirming: string) => {
  const targets = confirmedTargets(plan, confirming)
  const staying = plan.targets.filter(target => target.state === 'manual')
  const lines = [
    targets.length === 1 ? 'This runs one installer on this machine.' : 'This runs one installer per CLI, one at a time.',
    ...targets.flatMap(target => [
      '',
      `${providerLabels[target.provider]} ${versionMove(target)} · installed by ${ownerLabels[target.installOwner]}`,
      `$ ${target.argv.join(' ')}`,
      target.effects,
      target.rollback,
    ]),
    ...(staying.length === 0
      ? []
      : [
          '',
          staying.length === 1
            ? '1 row stays manual: notrecode does not drive its installer.'
            : `${staying.length} rows stay manual: notrecode does not drive their installers.`,
          ...staying.map(target => `${providerLabels[target.provider]} · ${ownerLabels[target.installOwner]}: ${target.hint}`),
        ]),
  ]
  return {
    targets: targets.length,
    title: targets.length === 1 ? `Update ${providerLabels[targets[0]?.provider ?? 'claude']}?` : `Update ${targets.length} CLIs?`,
    body: clamp(lines.join('\n')),
    confirmLabel: targets.length === 1 ? 'Update this CLI' : `Update ${targets.length} CLIs`,
  }
}

/** The version a row reads: installed, then → latest when an update would move it; a screen reader hears both words. */
const versionLine = (h: H, target: HarnessUpdateTarget, id: (name: string) => string) => {
  const installed = h.span
    .attr('id', id(`installed-${target.provider}`))
    .attr('aria-label', `installed ${target.fromVersion ?? 'unknown'}`)
    .children(target.fromVersion ?? '—')
  const moves = target.targetVersion !== null && target.targetVersion !== target.fromVersion
  return h.span.class(styles.version).children(
    installed,
    moves
      ? [
          h.span.attr('aria-hidden', 'true').children(' → '),
          h.span
            .attr('id', id(`latest-${target.provider}`))
            .attr('aria-label', `latest ${target.targetVersion ?? ''}`)
            .children(target.targetVersion ?? ''),
        ]
      : [],
  )
}

/** A hint's `command` drawn as code, as the settings descriptions draw theirs: a backtick is markup, never text. */
const codeSpans = (h: H, text: string) => PanelParts.inlineCode(h, text)

/** The first command a text names in backticks, or `null`: the line a person pastes. */
const commandOf = (text: string) => {
  const named = /`([^`]+)`/u.exec(text)?.[1]?.trim() ?? ''
  return named === '' ? null : named
}

/**
 * A refused or failed first read, the panel's empty shape: what it could not read, the reason and its next step, the
 * command that step names as a block with Copy, and Check again. A `message — hint` failure splits on its dash.
 */
const refusedState = (h: H, model: typeof HarnessesModel.Type, scope: string) => {
  const [reason = model.error, ...rest] = model.error.split(' — ')
  const next = rest.join(' — ')
  const command = commandOf(model.error)
  return h.div
    .attr('id', `${scope}-refused`)
    .attr('role', 'status')
    .attr('data-harnesses-refused', '')
    .class(panelClasses.empty)
    .children(
      h.span.attr('aria-hidden', 'true').class(panelClasses.emptyIcon).children(h.span.class(panelIcons.box)),
      h.p.class(panelClasses.emptyTitle).children('Can’t read the CLIs on this machine'),
      h.p
        .attr('data-refused-reason', '')
        .class(panelClasses.emptyText)
        .children(...codeSpans(h, sentence(reason))),
      next !== '' &&
        h.p
          .attr('data-refused-next', '')
          .class(panelClasses.emptyText)
          .children(...codeSpans(h, next)),
      command !== null &&
        h.div
          .attr('data-copy-command', command)
          .class(styles.command)
          .children(
            h.code.class(styles.commandText).children(command),
            Button(h, { props: { type: 'button' }, onPress: HarnessesMessage.ClickedCopy({ text: command }) })
              .attr('aria-label', `Copy ${command}`)
              .class(classes(buttonClasses.ghostSm, styles.tap))
              .children(model.copied === command ? 'Copied' : 'Copy'),
          ),
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: HarnessesMessage.ClickedCheck() })
        .attr('id', `${scope}-check`)
        .class(classes(buttonClasses.secondarySm, styles.tap))
        .children('Check again'),
    )
}

/** `no grant on this machine…` → `No grant on this machine…`: a server clause read as a sentence. */
const sentence = (text: string) => (text === '' ? text : `${text.charAt(0).toUpperCase()}${text.slice(1)}`)

/** The dialog takes 2000 characters of body: a longer plan keeps its head and says the rest is in the panel. */
const clamp = (text: string) => (text.length <= 2000 ? text : `${text.slice(0, 1940).trimEnd()}\n… the rest of the plan is in Settings › Harnesses.`)

export const HarnessesNoDeps = HarnessesDef.make({
  init: $ =>
    $.set({
      plan: null,
      confirming: '',
      done: '',
      busy: false,
      error: '',
      fleet: null,
      fleetError: '',
      fleetConfirming: false,
      fleetDone: '',
      opened: [],
      copied: '',
    }).run(LoadHarnesses.make({ refresh: false })),
  update: {
    Loaded: ($, { plan, fleet, fleetError }) => $.evolve({ plan, fleet, fleetError, busy: false, confirming: '', error: '' }),
    Updated: ($, { report, plan, fleet }) =>
      $.evolve({ plan, fleet, busy: false, confirming: '', done: outcomeLine(report), error: '', fleetError: '' }).emit(HarnessesEvents.Changed()),
    ClickedCheck: $ => $.evolve({ busy: true, confirming: '', done: '', error: '', fleetConfirming: false }).run(LoadHarnesses.make({ refresh: true })),
    FleetUpdated: ($, { report, fleet }) =>
      $.evolve({ fleet, busy: false, fleetConfirming: false, fleetDone: fleetOutcomeLine(report), error: '' }).emit(HarnessesEvents.Changed()),
    // "Update all machines" asks first: one plan, one confirmation, every machine whose owner granted this installation.
    ClickedFleetAll: $ => {
      const fleet = $.model.fleet
      if (fleet === null) return $.evolve({})
      const ready = fleet.machines.filter(machine => machine.state === 'ready')
      return $.evolve({ fleetConfirming: true, done: '', fleetDone: '', error: '' }).run(
        AskHarnesses.make({
          kind: 'fleet',
          title: `Update ${TextKit.plural({ count: ready.length, one: 'machine' })}?`,
          body: clamp(
            [
              'Each one runs its own installer after checking the grant its owner issued here; nothing is installed from this machine.',
              ...ready.map(machine => `${machine.peerId}: ${machine.hint}`),
            ].join('\n'),
          ),
          confirmLabel: `Update ${ready.length}`,
        }),
      )
    },
    ConfirmedFleet: $ =>
      $.model.fleetConfirming && $.model.fleet !== null
        ? $.evolve({ busy: true }).run(RunFleetUpdate.make({ planId: $.model.fleet.planId }))
        : $.evolve({ fleetConfirming: false }),
    // One row's Update, or "Update all": one plan, one question in the page dialog naming every row it would change.
    ClickedUpdate: ($, { provider }) => {
      const plan = $.model.plan
      if (plan === null) return $.evolve({})
      const question = updateQuestion(plan, provider)
      return question.targets === 0
        ? $.evolve({})
        : $.evolve({ confirming: provider, done: '', error: '' }).run(
            AskHarnesses.make({ kind: 'cli', title: question.title, body: question.body, confirmLabel: question.confirmLabel }),
          )
    },
    ClickedUpdateAll: $ => {
      const plan = $.model.plan
      if (plan === null) return $.evolve({})
      const question = updateQuestion(plan, '*')
      return question.targets === 0
        ? $.evolve({})
        : $.evolve({ confirming: '*', done: '', error: '' }).run(
            AskHarnesses.make({ kind: 'cli', title: question.title, body: question.body, confirmLabel: question.confirmLabel }),
          )
    },
    // The confirmation the person just read: that row, or every ready row when the plan lists several.
    ClickedConfirm: $ => {
      const plan = $.model.plan
      if (plan === null) return $.evolve({ error: 'Preview the update first: reopen Settings › Harnesses.' })
      const targets = confirmedTargets(plan, $.model.confirming)
      if (targets.length === 0) return $.evolve({ confirming: '', error: '' })
      return $.evolve({ busy: true }).run(
        RunUpdate.make({ planId: plan.planId, providers: $.model.confirming === '*' ? null : targets.map(target => target.provider) }),
      )
    },
    ClickedCancel: $ => $.evolve({ confirming: '', fleetConfirming: false, error: '' }),
    ToggledDetails: ($, { row }) => $.evolve({ opened: open => (open.includes(row) ? open.filter(each => each !== row) : [...open, row]) }),
    ClickedCopy: ($, { text }) => $.run(CopyCommand.make({ text })),
    Copied: ($, { text }) => $.evolve({ copied: text }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) => {
    const scope = h.props.scope ?? 'harnesses'
    const id = (name: string) => `${scope}-${name}`
    const plan = model.plan
    const ready = plan?.targets.filter(target => target.state === 'ready') ?? []
    const row = (target: HarnessUpdateTarget) => {
      const open = model.opened.includes(target.provider)
      const ready = target.state === 'ready'
      // Linear's and GitHub's row disclosure: a quiet text button that shows the row's long text under it, state in the Model.
      return Collapsible(h, {
        key: `details-${target.provider}`,
        props: { open },
        onEmit: { Toggled: () => HarnessesMessage.ToggledDetails({ row: target.provider }), Settled: () => undefined },
        view: collapsible =>
          h.li
            .attr('data-provider', target.provider)
            .attr('data-state', target.state)
            .class(styles.row)
            .children(
              h.div.class(styles.rowHead).children(
                h.div
                  .class(styles.name)
                  .attr('data-tip', target.resolvedPath ?? target.executable)
                  .children(
                    h.span.class(styles.title).children(providerLabels[target.provider]),
                    // A CLI this machine does not have has no version and no installer to name.
                    target.state !== 'missing' && [
                      versionLine(h, target, id),
                      h.span
                        .attr('id', id(`owner-${target.provider}`))
                        .class(styles.owner)
                        .children(ownerChips[target.installOwner]),
                    ],
                  ),
                h.div.class(styles.end).children(
                  h.span
                    .attr('id', id(`state-${target.provider}`))
                    .attr('data-state', target.state)
                    .class(styles.chip)
                    .children(stateLabels[target.state]),
                  collapsible
                    .trigger(h.button)
                    .attr('id', id(`details-${target.provider}`))
                    .class(styles.disclosure)
                    .children(ready || target.state === 'current' ? 'Details' : target.state === 'missing' ? 'How to install' : 'How to update'),
                  // A row notrecode cannot drive explains itself behind its disclosure: never a button that cannot honour it.
                  ready &&
                    Button(h, { props: { type: 'button', disabled: model.busy }, onPress: HarnessesMessage.ClickedUpdate({ provider: target.provider }) })
                      .attr('id', id(`update-${target.provider}`))
                      .class(buttonClasses.secondarySm)
                      .children('Update'),
                ),
              ),
              collapsible.panel(
                h.div
                  .attr('id', id(`details-body-${target.provider}`))
                  .class(styles.details)
                  .children(
                    h.span.class(styles.path).children(target.resolvedPath ?? target.executable),
                    ready
                      ? h.p.class(styles.hint).children(...codeSpans(h, target.effects))
                      : h.p
                          .attr('id', id(`hint-${target.provider}`))
                          .class(styles.hint)
                          .children(...codeSpans(h, target.hint)),
                  ),
              ),
            ),
      })
    }
    const refused = plan === null && model.error !== ''
    if (refused)
      return h.section
        .attr('id', scope)
        .class(settingsPanel)
        .children(refusedState(h, model, scope))
    return h.section
      .attr('id', scope)
      .class(settingsPanel)
      .children(
        h.div.class(styles.head).children(
          h.p
            .attr('id', id('summary'))
            .class(styles.hint)
            .children(plan !== null ? summaryOf(plan) : 'Reading the CLI versions on this machine…'),
          h.div.class(styles.actions).children(
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: HarnessesMessage.ClickedCheck() })
              .attr('id', id('check'))
              .class(buttonClasses.secondarySm)
              .children('Check for updates'),
            ready.length !== 0 &&
              Button(h, { props: { type: 'button', disabled: model.busy }, onPress: HarnessesMessage.ClickedUpdateAll() })
                .attr('id', id('update-all'))
                .class(buttonClasses.primarySm)
                .children('Update all'),
          ),
        ),
        plan !== null &&
          h.ul
            .attr('id', id('rows'))
            .class(styles.rows)
            .children(...plan.targets.map(row)),
        machinesBlock(h, model, scope),
        model.done !== '' && h.pre.attr('id', id('done')).class(styles.notice).children(model.done),
        model.error === ''
          ? h.p.attr('id', id('error'))
          : h.p
              .attrs({ id: id('error'), role: 'alert' })
              .class(inlineError)
              .children(...codeSpans(h, model.error)),
      )
  },
})

/** Harnesses on Effect UI: its Commands read and write through the page's connection, provided by the island. */
export const Harnesses = HarnessesNoDeps.pipe(
  Component.provide([LoadHarnesses.layer, RunUpdate.layer, RunFleetUpdate.layer, CopyCommand.layer, AskHarnesses.layer.pipe(Layer.provide(PageDialog.layer))]),
)

/** Settings › Harnesses as the island its `SettingsSection` loads (`@notrecode/ai-accounts/ui/harnesses`). */
export default { component: Harnesses, events: HarnessesEvents } satisfies IslandModule<typeof HarnessesEvents.Type>
