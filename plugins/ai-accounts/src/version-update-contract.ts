import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

export * from './harness-update-schema.ts'
import { HarnessUpdatePlan, HarnessUpdatePlanStale, HarnessUpdateReport, HarnessUpdateUnavailable, Providers } from './harness-update-schema.ts'
import { RegistryVersion } from './version-registry.ts'

const HarnessUpdateError = Schema.Union([HarnessUpdateUnavailable, HarnessUpdatePlanStale])

export const harnessUpdatePlan = defineOperation({
  id: 'harness.updatePlan',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Preview updating the local agent CLIs: one row per CLI with the installer that owns it, the exact argv notrecode would run, the version it targets and how to undo it. Changes nothing and installs nothing; a Nix- or manually-installed CLI is described, never modified. Pass the printed planId to `harness.update`. For every enrolled machine instead, run `notre harness plan fleet` (`harness.fleetPlan`).',
  input: Schema.Struct({
    providers: Schema.optionalKey(Providers).annotate({ description: 'Only these CLIs. Default: every CLI the inventory reports, missing ones included.' }),
    targetVersion: Schema.optionalKey(RegistryVersion).annotate({
      description: "The version to install, when the registry is not the answer (for example a specific prerelease). Default: the registry's latest.",
    }),
    refresh: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Allow a public registry lookup so a target version exists on the first run. Default: cached metadata only.',
    }),
  }),
  output: HarnessUpdatePlan,
  error: HarnessUpdateError,
})

/**
 * Plan and update in one call. A surface that already showed the person what an update does — the inbox card's Update
 * action, a panel's per-row button — has no planId to hand on, so this plans first and immediately runs the plan it
 * just made. The two-step `harness.updatePlan` then `harness.update` path stays the one a person reads before approving.
 */
export const harnessUpdateNow = defineOperation({
  id: 'harness.updateNow',
  kind: 'mutation',
  asksAs: 'updates command-line agents',
  exposure: ['admin'],
  description:
    'Update the selected local agent CLIs in one call: plan, then run only the rows that plan marked ready, then re-read each executable to prove its version changed. Runs only when the person asked: it needs confirm:true and is the operation the Update action of a `harness.update-available` notification runs. A Nix- or manually-installed CLI is described, never modified.',
  input: Schema.Struct({
    confirm: Schema.Literal(true).annotate({ description: 'The person asked to update these CLIs, having been shown what it changes.' }),
    providers: Schema.optionalKey(Providers).annotate({ description: 'Only these CLIs. Default: every CLI the plan it makes reports.' }),
    targetVersion: Schema.optionalKey(RegistryVersion).annotate({
      description: "The version to install, when the registry is not the answer. Default: the registry's latest.",
    }),
    refresh: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Allow a public registry lookup, so the plan has a target version on its first run. Default: cached metadata only.',
    }),
  }),
  output: HarnessUpdateReport,
  error: HarnessUpdateError,
})

export const harnessUpdate = defineOperation({
  id: 'harness.update',
  kind: 'mutation',
  asksAs: 'updates command-line agents',
  exposure: ['admin'],
  description:
    'Update the selected local agent CLIs through the installer that owns them, then re-read each executable to prove the version changed: an exit code alone is not success. Runs only when the person asked: it needs the planId `harness.updatePlan` printed and confirm:true, refuses a plan whose owner or target changed since, and never modifies a Nix store path or a manual install. For an enrolled machine (`notre harness update fleet`), each machine runs its own update after checking the grant its owner issued here.',
  input: Schema.Struct({
    planId: Schema.String.annotate({ description: 'The planId `harness.updatePlan` printed for the changes the person approved.' }),
    confirm: Schema.Literal(true).annotate({ description: 'The person approved the exact changes that plan printed.' }),
    providers: Schema.optionalKey(Providers).annotate({
      description: 'Only these CLIs, as a subset of the approved plan. Default: every target the plan marked ready.',
    }),
  }),
  output: HarnessUpdateReport,
  error: HarnessUpdateError,
})
