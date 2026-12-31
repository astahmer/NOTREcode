import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect, type FileSystem, type Path } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { forkFetch, ForkSyncFailed, forkPreview, forkStatus, forkSync, operations } from './contracts.ts'
import { ForkSync } from './fork-sync.ts'
import { canonicalUpstream, type ForkSyncOptions } from './settings.ts'
import { forkChip, forkSettingsSection } from './ui-metadata.ts'

/** Syncing rewrites the checkout the server runs from: a person decides it, never an agent (golden rule 12). */
const peopleOnly = Effect.gen(function* () {
  const invocation = yield* CurrentInvocation
  if (Participants.actsAsPerson(invocation.participant)) return
  return yield* new ForkSyncFailed({
    message: `only a person can sync the NOTREcode fork; ${invocation.participant.id} is a ${invocation.participant.kind}`,
    hint: 'Ask the person to run `notre fork sync --yes` or press Sync in Settings › Fork.',
  })
})

const statusLines = [
  { when: '{checkout|present:x}', lines: ['{checkout.folder} ({checkout.vcs}, {kind}) at {checkout.head}, following {upstream.remote}/{upstream.branch}'] },
  { when: '{next|present:x}', lines: ['{next}'] },
  { when: '{fetched|yes:x}', lines: ['{ahead} ahead, {behind} behind[[ · since {base}]]'] },
  { each: 'releases', lines: ['  release {.}'] },
  { each: 'changes', lines: ['  {short} {kind|pad:8} {subject|brief:72}'] },
  { each: 'reasons', lines: ['sync suggested: {text}'] },
]

/**
 * Forking notrecode as a first-class path (owner round 26): what the checkout is, how far it is from upstream and what
 * upstream changed, when to sync, and a previewed sync on a person's request. Off where notrecode runs from no checkout:
 * the operations answer `kind: none` and the page draws nothing.
 */
export const forkSyncPlugin = (options: ForkSyncOptions) =>
  definePlugin({
    id: 'fork-sync',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>()
      const checkout = options.checkout ?? (yield* ForkSync.running)
      const engine = yield* ForkSync.make({
        checkout,
        upstreamRemote: options.upstreamRemote ?? 'upstream',
        upstreamUrl: options.upstreamUrl ?? canonicalUpstream,
        branch: options.branch ?? 'main',
        suggestOnRelease: options.suggestOnRelease ?? true,
        suggestOnSecurity: options.suggestOnSecurity ?? true,
        suggestAfterChanges: options.suggestAfterChanges ?? 10,
      }).pipe(Effect.provideContext(services))

      return [
        contribute(forkStatus).impl({ name: 'git', run: () => engine.status() }),
        contribute(forkFetch).impl({ name: 'git', run: () => engine.fetch() }),
        contribute(forkPreview).impl({ name: 'git', run: () => engine.preview() }),
        contribute(forkSync).impl({ name: 'git', run: () => Effect.andThen(peopleOnly, engine.sync()) }),
        ...[
          exposeTools({
            name: 'fork-sync',
            entries: [
              { _tag: 'Tool', operation: forkStatus.id, render: { _tag: 'Text', lines: statusLines } },
              { _tag: 'Tool', operation: forkFetch.id, render: { _tag: 'Text', lines: statusLines } },
              {
                _tag: 'Tool',
                operation: forkPreview.id,
                render: {
                  _tag: 'Text',
                  lines: [
                    '{method}: {ahead} ahead, {behind} behind · {files} files[[ · installs: {installs}]]',
                    { each: 'conflicts', lines: ['  conflict {.}'] },
                    { when: '{blocked|present:x}', lines: ['{blocked}'] },
                    { each: 'plan', lines: ['  $ {.}'] },
                  ],
                },
              },
              {
                _tag: 'Tool',
                operation: forkSync.id,
                destructive: true,
                render: { _tag: 'Text', lines: ['synced {from} → {to} ({method}, {count} revisions)', 'next:', { each: 'next', lines: ['  {.}'] }] },
              },
            ],
          }),
        ].map(whenLoaded),
        // No checkout: nothing to show, so no Settings row and no chip.
        ...(checkout === null ? [] : [contributeUi({ plugin: 'fork-sync', entries: [forkSettingsSection, forkChip] })]),
      ]
    }),
  })
