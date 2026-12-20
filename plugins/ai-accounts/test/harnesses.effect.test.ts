// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Collapsible, CollapsibleEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import {
  type FleetMachine,
  type FleetPlan,
  type FleetReport,
  type HarnessUpdatePlan,
  type HarnessUpdateTarget,
  type HarnessUpdateReport,
} from '@notrecode/ai-accounts/harness'
import { Effect } from 'effect'
import {
  AskHarnesses,
  CopyCommand,
  HarnessesEvents,
  HarnessesMessage,
  HarnessesNoDeps,
  LoadHarnesses,
  RunFleetUpdate,
  RunUpdate,
  updateQuestion,
} from '../src/ui/harnesses.ts'

/**
 * Settings › Harnesses as scenes: one row per CLI, a button only where notrecode can drive the installer, and two presses
 * between wanting an update and running it — the first names what will run, the second approves exactly that plan.
 */

const target = (patch: Partial<HarnessUpdateTarget> & Pick<HarnessUpdateTarget, 'provider'>): HarnessUpdateTarget => ({
  executable: patch.provider,
  resolvedPath: `/usr/local/bin/${patch.provider}`,
  realPath: `/usr/local/lib/node_modules/${patch.provider}`,
  installOwner: 'npm',
  state: 'ready',
  fromVersion: '2.1.314',
  targetVersion: '2.1.400',
  channel: 'registry latest',
  manager: 'npm',
  argv: ['/usr/local/bin/npm', 'install', '--global', '--ignore-scripts', `${patch.provider}@2.1.400`],
  effects: `Replaces the ${patch.provider} package inside /usr/local with 2.1.400 through npm; lifecycle scripts do not run.`,
  rollback: `npm install --global --ignore-scripts ${patch.provider}@2.1.314`,
  lockKey: '/usr/local',
  fingerprint: `fp-${patch.provider}`,
  hint: `Runs \`npm install\`, then re-reads ${patch.provider} to prove the version changed.`,
  ...patch,
})

const planOf = (targets: ReadonlyArray<HarnessUpdateTarget>): HarnessUpdatePlan => ({
  planId: 'plan-1',
  createdAt: 0,
  expiresAt: 600_000,
  targets,
  summary: {
    ready: targets.filter(each => each.state === 'ready').length,
    current: targets.filter(each => each.state === 'current').length,
    manual: targets.filter(each => each.state === 'manual').length,
    missing: targets.filter(each => each.state === 'missing').length,
  },
})

const claude = target({ provider: 'claude' })
const codex = target({
  provider: 'codex',
  executable: 'codex',
  fromVersion: '0.159.2',
  targetVersion: '0.160.0',
  fingerprint: 'fp-codex',
  argv: ['/usr/local/bin/npm', 'install', '--global', '--ignore-scripts', '@openai/codex@0.160.0'],
})
// A Nix store path: notrecode never writes it, so the row explains the step a person runs instead.
const nix = target({
  provider: 'opencode',
  installOwner: 'nix',
  state: 'manual',
  targetVersion: null,
  argv: [],
  lockKey: null,
  hint: 'The executable resolves inside the Nix store, which notrecode never modifies: change the flake input or package pin that installs it, run nixapply, then re-read.',
  fingerprint: 'fp-opencode',
})
const current = target({ provider: 'vibe', state: 'current', fromVersion: '1.2.3', targetVersion: '1.2.3', argv: [], fingerprint: 'fp-vibe' })
// A CLI this machine does not have at all: a row, no installer, and nothing to claim about its version.
const missing = target({
  provider: 'gemini',
  executable: 'gemini',
  state: 'missing',
  installOwner: 'manual',
  resolvedPath: null,
  realPath: null,
  channel: null,
  manager: null,
  fromVersion: null,
  targetVersion: null,
  argv: [],
  lockKey: null,
  fingerprint: 'fp-gemini',
})

const updatedReport = (report: Partial<HarnessUpdateReport> = {}): HarnessUpdateReport => ({
  planId: 'plan-1',
  startedAt: 0,
  finishedAt: 1,
  outcomes: [
    {
      provider: 'claude',
      executable: 'claude',
      state: 'updated',
      fromVersion: '2.1.314',
      targetVersion: '2.1.400',
      verifiedVersion: '2.1.400',
      exitCode: 0,
      message: 'claude now reports 2.1.400.',
      hint: 'Nothing to do.',
    },
  ],
  ...report,
})

const machineOf = (patch: Partial<FleetMachine> & Pick<FleetMachine, 'peerId'>): FleetMachine => ({
  kind: 'worker',
  principal: 'installation:coordinator',
  machineId: `${patch.peerId}-machine`,
  reachable: true,
  grant: 'valid',
  state: 'ready',
  planId: `${patch.peerId}-plan`,
  targets: [target({ provider: 'claude' })],
  summary: { ready: 1, current: 0, manual: 0, missing: 0 },
  hint: `1 CLI on ${patch.peerId} can be updated by its own installer.`,
  ...patch,
})

const fleetReportOf = (outcomes: FleetReport['outcomes']): FleetReport => ({
  planId: 'fleet-plan-1',
  batchId: 'batch-1',
  startedAt: 0,
  finishedAt: 1,
  outcomes,
})

const fleetOf = (machines: ReadonlyArray<FleetMachine> = []): FleetPlan => ({
  planId: 'fleet-plan-1',
  createdAt: 0,
  expiresAt: 600_000,
  providers: null,
  targetVersion: null,
  machines,
  summary: { machines: machines.length, ready: machines.filter(machine => machine.state === 'ready').length },
})

const byId = (id: string) => Locator.attr('id', id)

/** The question the page dialog asks for this plan and this press: what the person reads before anything runs. */
const asked = (plan: HarnessUpdatePlan, confirming: string) => {
  const question = updateQuestion(plan, confirming)
  return AskHarnesses.make({ kind: 'cli', title: question.title, body: question.body, confirmLabel: question.confirmLabel })
}
const byRole = (role: 'button', name: string) => HtmlLocator.role(role, { name })
/** The row after it was updated: the same CLI, now on the version the installer wrote. */
const afterUpdate = planOf([{ ...claude, state: 'current', fromVersion: '2.1.400', targetVersion: '2.1.400', argv: [] }, nix, current])

describe('Harnesses on Effect UI', () => {
  it.effect('scene: a ready row offers Update, a current one says so, and a Nix row shows its step instead of a button', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HarnessesNoDeps, {})
      s.resolve(LoadHarnesses, HarnessesMessage.Loaded({ fleet: fleetOf(), fleetError: '', plan: planOf([claude, nix, current]) }))
        .expect(Locator.text('1 CLI can be updated now.'))
        .toExist()
        // PP4 (r14-img6): one compact row per CLI — the version move, who installs it, the state — and the prose and
        // the path behind a disclosure, as VS Code's extension rows and DSH's settings rows read.
        .expect(byId('harnesses-installed-claude'))
        .toHaveText('2.1.314')
        .expect(byId('harnesses-latest-claude'))
        .toHaveText('2.1.400')
        .expect(byId('harnesses-owner-claude'))
        .toHaveText('npm')
        .expect(byId('harnesses-details-claude'))
        .toHaveAttribute('aria-expanded', 'false')
        .expect(byId('harnesses-details-opencode'))
        .toHaveText('How to update')
        .expect(byId('harnesses-hint-opencode'))
        .toBeAbsent()
        .childEmit(Collapsible, 'details-opencode', CollapsibleEvents.Toggled({ open: true, reason: 'trigger-press' }))
        .expect(byId('harnesses-details-opencode'))
        .toHaveAttribute('aria-expanded', 'true')
        .expect(byId('harnesses-details-opencode'))
        .toHaveAttribute('aria-controls', 'harnesses-details-body-opencode')
        .expect(byId('harnesses-state-current'))
        .toBeAbsent()
        .expect(byId('harnesses-state-vibe'))
        .toHaveText('up to date')
        .expect(byId('harnesses-update-claude'))
        .toExist()
        .expect(byId('harnesses-update-opencode'))
        .toBeAbsent()
        .expect(byId('harnesses-hint-opencode'))
        .toHaveText(
          'The executable resolves inside the Nix store, which notrecode never modifies: change the flake input or package pin that installs it, run nixapply, then re-read.',
        )
        .expect(byId('harnesses-update-vibe'))
        .toBeAbsent()
        .expect(byId('harnesses-update-all'))
        .toExist()
      // Opening the view updates nothing: the read was the only work it asked for.
      s.expectNone()
    }),
  )

  it.effect('scene: one row needs two presses — the confirmation names the exact argv, then runs that plan for that CLI', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HarnessesNoDeps, {})
      const plan = planOf([claude, codex])
      s.resolve(LoadHarnesses, HarnessesMessage.Loaded({ fleet: fleetOf(), fleetError: '', plan }))
        .click(byId('harnesses-update-claude'))
        // The first press only asks, in the page dialog: the question names what would run, and nothing runs before a yes.
        .expectExact(asked(plan, 'claude'))
      const question = updateQuestion(plan, 'claude')
      assert.include(question.body, claude.argv.join(' '))
      assert.include(question.body, claude.rollback)
      assert.strictEqual(question.confirmLabel, 'Update this CLI')
      s.resolve(AskHarnesses, HarnessesMessage.ClickedConfirm())
        .expectExact(RunUpdate.make({ planId: 'plan-1', providers: ['claude'] }))
        .resolve(RunUpdate, HarnessesMessage.Updated({ report: updatedReport(), plan: afterUpdate, fleet: fleetOf() }))
        .emitted(HarnessesEvents.Changed())
        .expect(byId('harnesses-done'))
        .toHaveText('Claude Code: updated 2.1.314 → 2.1.400')
        .expect(byId('harnesses-state-claude'))
        .toHaveText('up to date')
        .expect(byId('harnesses-update-claude'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Update all is one plan and one confirmation, and runs every ready row it printed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HarnessesNoDeps, {})
      const plan = planOf([claude, codex, nix])
      s.resolve(LoadHarnesses, HarnessesMessage.Loaded({ fleet: fleetOf(), fleetError: '', plan }))
        .click(byId('harnesses-update-all'))
        .expectExact(asked(plan, '*'))
      assert.strictEqual(updateQuestion(plan, '*').confirmLabel, 'Update 2 CLIs')
      s.resolve(AskHarnesses, HarnessesMessage.ClickedConfirm())
        // No provider list: the plan's ready rows are the approved set, so a row cannot be added after the fact.
        .expectExact(RunUpdate.make({ planId: 'plan-1', providers: null }))
        .resolve(RunUpdate, HarnessesMessage.Updated({ report: updatedReport(), plan: afterUpdate, fleet: fleetOf() }))
        .emitted(HarnessesEvents.Changed())
        .expect(Locator.text('Nothing to update: 2 up to date, 1 manual.'))
        .toExist()
        .expect(byId('harnesses-update-all'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Cancel drops the confirmation, and a refused update states why with the rows still offered', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HarnessesNoDeps, {})
      s.resolve(LoadHarnesses, HarnessesMessage.Loaded({ fleet: fleetOf(), fleetError: '', plan: planOf([claude]) }))
        .click(byId('harnesses-update-claude'))
        .resolve(AskHarnesses, HarnessesMessage.ClickedCancel())
        .expectNone()
        .click(byId('harnesses-update-claude'))
        .resolve(AskHarnesses, HarnessesMessage.ClickedConfirm())
        .expectExact(RunUpdate.make({ planId: 'plan-1', providers: ['claude'] }))
        .resolve(RunUpdate, HarnessesMessage.Failed({ message: 'This machine changed since the preview: claude. Nothing was updated.' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('This machine changed since the preview: claude. Nothing was updated.')
        .expect(byId('harnesses-update-claude'))
        .toExist()
    }),
  )

  it.effect('scene: a refused first read is the panel’s empty shape: the reason, the owner’s command to copy, and Check again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HarnessesNoDeps, {})
      s.resolve(
        LoadHarnesses,
        HarnessesMessage.Failed({
          message:
            'no grant on this machine covers web-dev: it can neither read nor update the CLIs here. — Its owner grants it here: `notre harness grant --recipient web-dev --yes` on this machine, then retry.',
        }),
      )
        // Not a red alert under a button that cannot work: the person did nothing wrong by opening the panel.
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(Locator.attr('data-harnesses-refused'))
        .toExist()
        .expect(Locator.attr('data-refused-reason'))
        .toHaveText('No grant on this machine covers web-dev: it can neither read nor update the CLIs here.')
        .expect(Locator.attr('data-refused-next'))
        .toHaveText('Its owner grants it here: notre harness grant --recipient web-dev --yes on this machine, then retry.')
        .expect(Locator.text('`'))
        .toBeAbsent()
        .expect(Locator.attr('data-copy-command', 'notre harness grant --recipient web-dev --yes'))
        .toExist()
        .expect(byRole('button', 'Check for updates'))
        .toBeAbsent()
        .expect(Locator.text('Reading the CLI versions on this machine…'))
        .toBeAbsent()
        .expect(Locator.text('Reading the enrolled machines…'))
        .toBeAbsent()
        .click(byRole('button', 'Copy notre harness grant --recipient web-dev --yes'))
        .expectExact(CopyCommand.make({ text: 'notre harness grant --recipient web-dev --yes' }))
        .resolve(CopyCommand, HarnessesMessage.Copied({ text: 'notre harness grant --recipient web-dev --yes' }))
        .expect(byRole('button', 'Copy notre harness grant --recipient web-dev --yes'))
        .toHaveText('Copied')
        .click(byRole('button', 'Check again'))
        .expectExact(LoadHarnesses.make({ refresh: true }))
        .resolve(LoadHarnesses, HarnessesMessage.Loaded({ fleet: fleetOf(), fleetError: '', plan: planOf([claude]) }))
        .expect(byId('harnesses-update-claude'))
        .toExist()
    }),
  )

  it.effect('scene: Check for updates reads the plan again with a registry lookup allowed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HarnessesNoDeps, {})
      s.resolve(LoadHarnesses, HarnessesMessage.Loaded({ fleet: fleetOf(), fleetError: '', plan: planOf([current]) }))
        .expect(Locator.text('Every CLI this installation can update is current.'))
        .toExist()
        .click(byId('harnesses-check'))
        .expectExact(LoadHarnesses.make({ refresh: true }))
        .resolve(LoadHarnesses, HarnessesMessage.Loaded({ fleet: fleetOf(), fleetError: '', plan: planOf([claude]) }))
        .expect(byId('harnesses-update-claude'))
        .toExist()
    }),
  )

  it.effect('scene: the machines block lists every enrolled machine, and one confirmation dispatches to each ready one', () =>
    Effect.gen(function* () {
      const ready = machineOf({ peerId: 'peer-a' })
      // A machine whose owner granted nothing: a row, its grant state, and the step that fixes it instead of a button.
      const ungranted = machineOf({
        peerId: 'peer-b',
        state: 'no-grant',
        grant: 'missing',
        planId: null,
        targets: [],
        summary: { ready: 0, current: 0, manual: 0, missing: 0 },
        hint: 'Its owner has not granted this installation (missing): run `notre harness grant --recipient installation:coordinator --yes` on peer-b, then plan again.',
      })
      const s = yield* HtmlScene.make(HarnessesNoDeps, {})
      s.resolve(LoadHarnesses, HarnessesMessage.Loaded({ plan: planOf([current]), fleet: fleetOf([ready, ungranted]), fleetError: '' }))
        .expect(byId('harnesses-fleet-summary'))
        .toHaveText('2 machines enrolled, 1 can update now.')
        .expect(byId('harnesses-machine-state-peer-a'))
        .toHaveText('update available')
        .expect(byId('harnesses-machine-grant-peer-b'))
        .toHaveText('grant missing')
        .expect(byId('harnesses-machine-hint-peer-b'))
        .toExist()
        .expect(byRole('button', 'Update all machines'))
        .toExist()
        .click(byId('harnesses-update-all-machines'))
        // The press only asks, in the page dialog: one machine would run its own installer, and nothing runs before a yes.
        .resolve(AskHarnesses, HarnessesMessage.ConfirmedFleet())
        .expectExact(RunFleetUpdate.make({ planId: 'fleet-plan-1' }))
        .resolve(
          RunFleetUpdate,
          HarnessesMessage.FleetUpdated({
            report: fleetReportOf([
              {
                peerId: 'peer-a',
                machineId: 'peer-a-machine',
                state: 'updated',
                outcomes: [],
                receiptId: 'receipt-1',
                message: 'peer-a updated 1 CLI(s).',
                hint: 'ok',
              },
            ]),
            fleet: fleetOf([]),
          }),
        )
        .emitted(HarnessesEvents.Changed())
        .expect(byId('harnesses-fleet-done'))
        .toHaveText('peer-a (peer-a-machine): updated — peer-a updated 1 CLI(s).')
    }),
  )

  it.effect('scene: a machine nothing can be installed on says what is there, never that everything is current', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HarnessesNoDeps, {})
      s.resolve(LoadHarnesses, HarnessesMessage.Loaded({ fleet: fleetOf(), fleetError: '', plan: planOf([nix, missing]) }))
        .expect(byId('harnesses-summary'))
        .toHaveText('Nothing to update: 1 manual, 1 not installed.')
        .expect(byId('harnesses-update-all'))
        .toBeAbsent()
    }),
  )
})
