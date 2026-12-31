import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import {
  type FleetMachine,
  type FleetPlan,
  type HarnessUpdatePlan,
  type HarnessUpdateTarget,
  harnessFleetPlan,
  harnessFleetUpdate,
  harnessUpdatePlan,
  providerLabels,
  VersionProvider,
} from '../harness.ts'

/**
 * The harness CLIs of this machine and of every machine it may coordinate (`/harnesses`): versions, the installer that
 * owns each one, and whether an enrolled machine's owner granted this installation. Enter shows one CLI's plan — the exact
 * argv, what it changes and how to undo it — and `u` runs the fleet update, twice, so the approval is the person's. It
 * reads and writes only through `harness.*`, so a Nix- or manually-installed CLI keeps its row and the step a person runs,
 * and opening the screen installs nothing.
 */

/** What a row's keys send: the CLI it is, the machine it is, and the fleet plan an update of every machine runs. */
const RowKey = Schema.Struct({
  provider: Schema.NullOr(VersionProvider),
  peerId: Schema.NullOr(Schema.String),
  planId: Schema.NullOr(Schema.String),
})

const keyOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data)

/** A CLI's state on this machine: only `ready` is something an update acts on. */
const glyphs = { ready: '↑', current: '●', manual: '!', missing: '○' } satisfies Record<HarnessUpdateTarget['state'], string>

const stateLabels = {
  ready: 'can update now',
  current: 'up to date',
  manual: 'nothing notrecode runs',
  missing: 'not installed',
} satisfies Record<HarnessUpdateTarget['state'], string>

/** Who owns the install, in a person's words: the row says which step an update of it takes. */
const ownerLabels = {
  npm: 'managed by npm',
  brew: 'managed by brew',
  nix: 'a nix store path',
  binary: 'a standalone install',
  manual: 'manual install',
} satisfies Record<HarnessUpdateTarget['installOwner'], string>

/** A machine's state: reachability and consent decide whether its own installer is asked at all. */
const machineGlyphs = { ready: '↑', 'nothing-to-do': '●', 'no-grant': '!', unreachable: '○', unsupported: '!' } satisfies Record<FleetMachine['state'], string>

const machineLabels = {
  ready: 'can update now',
  'nothing-to-do': 'up to date',
  'no-grant': 'no grant',
  unreachable: 'unreachable',
  unsupported: 'not updatable from here',
} satisfies Record<FleetMachine['state'], string>

/**
 * One row per CLI this machine has, and a row for each it does not: a missing CLI is the row where a person learns it,
 * and the version is what the CLI reports now, never a path notrecode read it from.
 */
const cliRows = (plan: HarnessUpdatePlan, planId: string | null): ReadonlyArray<ScreenRow> =>
  plan.targets.map(target => ({
    key: `cli:${target.provider}`,
    label: `${glyphs[target.state]} ${providerLabels[target.provider]} ${target.fromVersion ?? 'not installed'}${
      target.targetVersion === null ? '' : ` → ${target.targetVersion}`
    }`,
    detail: `${stateLabels[target.state]} · ${ownerLabels[target.installOwner]}`,
    section: 'this machine',
    data: { provider: target.provider, peerId: null, planId },
  }))

/** What one machine reports per CLI: its own versions, or that it could not be asked. */
const versionsOf = (machine: FleetMachine) =>
  machine.targets.length === 0 ? 'no version was read' : machine.targets.map(target => `${target.provider} ${target.fromVersion ?? 'not installed'}`).join(', ')

/** One row per enrolled machine, or the one command that enrolls one: a fleet of nothing is a step, not an empty screen. */
const machineRows = (fleet: FleetPlan | null): ReadonlyArray<ScreenRow> => {
  const planId = fleet?.planId ?? null
  if (fleet === null || fleet.machines.length === 0)
    return [
      {
        key: 'machine:none',
        label: '○ no machine enrolled',
        detail: 'notre harness peer-enroll --url ws://HOST:PORT --token-ref secret:ALIAS names one this installation may ask',
        section: 'machines',
        data: { provider: null, peerId: null, planId },
      },
    ]
  return fleet.machines.map(machine => ({
    key: `machine:${machine.peerId}`,
    label: `${machineGlyphs[machine.state]} ${machine.peerId} · ${machine.machineId}`,
    // A machine whose own installer may not run shows the step that unblocks it; one that can shows its own versions.
    detail:
      machine.state === 'ready' || machine.state === 'nothing-to-do'
        ? `${machineLabels[machine.state]} · grant ${machine.grant} · ${versionsOf(machine)}`
        : `${machineLabels[machine.state]} · grant ${machine.grant} · ${machine.hint}`,
    section: 'machines',
    data: { provider: null, peerId: machine.peerId, planId },
  }))
}

/** This machine's CLIs first, then the machines this installation may coordinate: two sections Tab moves between. */
const rows = (output: Schema.Json, also?: Schema.Json): ReadonlyArray<ScreenRow> => {
  const plan = ScreenSpecs.decode(harnessUpdatePlan.output, output)
  const fleet = also === undefined ? null : ScreenSpecs.decode(harnessFleetPlan.output, also)
  return [...cliRows(plan, fleet?.planId ?? null), ...machineRows(fleet)]
}

/** Enter's input: the CLI under the row. A machine is not one CLI, and the message says which key it is. */
const planInput = (row: ScreenRow) => {
  const key = keyOf(row)
  if (key.provider === null)
    throw new Error(
      key.peerId === null
        ? 'no CLI on this row: type /harnesses with an agent CLI installed, or run `notre harness plan`'
        : `${key.peerId} runs its own \`notre harness plan\`: press u to update every machine whose own installer may run, or run it there`,
    )
  return { providers: [key.provider] }
}

/** `u`'s input: the plan this screen printed, approved. A read that did not answer says how to print one again. */
const updateInput = (row: ScreenRow) => {
  const planId = keyOf(row).planId
  if (planId === null) throw new Error('the machines were not read, so there is no plan to approve: press esc and open /harnesses again')
  return { planId, confirm: true }
}

/** One CLI's plan as Enter reads it: the versions, the exact argv, what it changes, and the step that undoes it. */
const planText = (output: Schema.Json): string => {
  const plan = ScreenSpecs.decode(harnessUpdatePlan.output, output)
  return plan.targets
    .flatMap(target => [
      `${providerLabels[target.provider]} · ${stateLabels[target.state]}`,
      `  ${target.fromVersion ?? 'not installed'}${target.targetVersion === null ? '' : ` → ${target.targetVersion}`} · ${ownerLabels[target.installOwner]}`,
      ...(target.argv.length === 0 ? [] : [`  runs ${target.argv.join(' ')}`]),
      `  ${target.effects}`,
      `  undo: ${target.rollback}`,
      `  ${target.hint}`,
    ])
    .join('\n')
}

/** One line per machine: what its own installer did, or why it was not asked. Never a receipt id, which is minted per run. */
const reportText = (output: Schema.Json): string => {
  const report = ScreenSpecs.decode(harnessFleetUpdate.output, output)
  if (report.outcomes.length === 0) return 'No machine was asked: none is enrolled, so nothing was updated anywhere.'
  return report.outcomes
    .flatMap(outcome => [
      `${outcome.peerId} (${outcome.machineId}) · ${outcome.state}`,
      `  ${outcome.message}`,
      `  ${outcome.hint}`,
      ...outcome.outcomes.map(
        each =>
          `  ${providerLabels[each.provider]} · ${each.state} · ${each.fromVersion ?? 'an unread version'} → ${
            each.verifiedVersion ?? each.targetVersion ?? 'the target version'
          }`,
      ),
    ])
    .join('\n')
}

/** The screen module the manifest's `tui` row loads; its id, title and slash must match that row. */
const harnessesScreen: ScreenSpec = {
  id: 'harnesses',
  title: 'Agent CLIs',
  slash: 'harnesses',
  load: { operation: 'harness.updatePlan', input: () => ({}) },
  // A fleet that cannot be read (no channel, an older server) must not blank the rows this machine can still show.
  also: { operation: 'harness.fleetPlan', input: () => ({}) },
  rows,
  actions: [
    {
      key: 'return',
      label: 'Show this CLI’s plan',
      operation: 'harness.updatePlan',
      input: planInput,
      confirm: false,
      after: 'result',
      format: planText,
    },
    {
      key: 'u',
      label: 'Update every machine',
      operation: 'harness.fleetUpdate',
      input: updateInput,
      confirm: true,
      after: 'result',
      format: reportText,
    },
  ],
}

export default harnessesScreen
