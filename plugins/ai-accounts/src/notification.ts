import type { Participant } from '@notrecode/kernel/invocation'
import { type NotificationAction, NotificationKinds, type ProducedNotificationKind } from '@notrecode/runtime-contracts/notifications'
import { Schema } from 'effect'
import { harnessUpdateNow } from './version-update-contract.ts'
import { providerLabels, VersionProvider } from './version-contract.ts'

export { providerLabels }

/** The producer identity an update notice is published under; the center accepts this kind from this owner only. */
export const harnessUpdateProducer: Participant = { id: 'ai-accounts', kind: 'service' }

const actions = [
  NotificationKinds.action({
    // One press opens no dialog of its own: the surface shows the confirmation this descriptor names first, and
    // `inbox.act` refuses the click without `confirm: true`.
    descriptor: {
      id: 'update',
      label: 'Update',
      fields: [],
      style: 'primary',
      confirmation: { title: 'Update this CLI?', confirm: 'Update', cancel: 'Cancel' },
    },
    target: harnessUpdateNow,
    // The plan the action makes is the plan it runs: a cached registry reading is enough, and `refresh` lets a stale
    // cache still answer with the release this notice named. The subject names the provider; an id that is not one of
    // them selects nothing, so a forged event updates no CLI instead of failing somewhere deeper.
    fixed: subject => ({
      providers: Schema.is(VersionProvider)(subject.id) ? [subject.id] : [],
      confirm: true,
      refresh: true,
    }),
  }),
]

/**
 * A registry release for one installed CLI: `ready` rows only, so the Update action always has an installer to run.
 * The payload is what a card shows beside the button — never a path, an env dump or the installer's output.
 */
export const harnessUpdateAvailableKind = NotificationKinds.define({
  id: 'harness.update-available',
  title: 'An agent CLI update is available',
  look: { icon: 'package', label: 'Update' },
  version: 1,
  producer: 'ai-accounts',
  actions,
  severity: 'info',
  payload: Schema.Struct({
    provider: Schema.String.check(Schema.isMaxLength(200)),
    from: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200))),
    to: Schema.String.check(Schema.isMaxLength(200)),
    /** Who installs this CLI: the update only runs when notrecode drives that installer (today, an npm global package). */
    owner: Schema.String.check(Schema.isMaxLength(40)),
  }),
})

export const harnessUpdateActions: ReadonlyArray<NotificationAction> = actions.map(action => action.descriptor)

/** The kind the center accepts from this producer, declared on the `ai-accounts` entry. */
export const harnessNotificationKinds: ReadonlyArray<ProducedNotificationKind> = [
  { kind: harnessUpdateAvailableKind, owner: { ...harnessUpdateProducer, installation: null } },
]

/**
 * One notice per CLI and release: the next pass that finds the same registry version changes nothing, and a newer
 * release is a new row. `eventId` matches the key so a retried pass is the same occurrence, never a second one.
 */
export const harnessUpdateDedupeKey = (provider: string, version: string): string => `harness.update-available:${provider}:${version}`.slice(0, 400)
