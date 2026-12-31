import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { leftoverFailure, leftoversScan, leftoversReap, type Leftover } from '@notrecode/runtime-contracts/leftovers'
import { Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { expireTranscript, convertTranscript, lockProfile, managedProfile, readerPrefix, staleMarker, transcriptFiles } from './transcript-files.ts'

import { KeeperClient } from './keeper/client.ts'
import type { TranscriptSettings } from './transcript-settings.ts'

export const transcriptAction = (settings: TranscriptSettings, entry: { session: string; archive: boolean }, days: number, grace: number) => {
  const compress = settings.claudeCompressDays
  const expire = settings.claudeDeleteDays
  if (!compress || settings.claudeTranscriptPins?.includes(entry.session) || days < Math.max(grace, compress)) return
  if (!entry.archive) return 'compress'
  return expire !== undefined && expire > compress && days >= expire ? 'delete' : undefined
}

const Accounts = Schema.Array(
  Schema.Struct({ account: Schema.Struct({ id: Schema.String, kind: Schema.String, host: Schema.String, profileDir: Schema.NullOr(Schema.String) }) }),
)
const accounts = Schema.decodeUnknownEffect(Accounts)
export const transcriptLeftovers = (home: string, settings: TranscriptSettings, fs: FileSystem.FileSystem, path: Path.Path) => {
  const visit = Effect.fn('transcript leftovers')(function* (input: typeof leftoversScan.input.Type, selected?: ReadonlySet<string>) {
    if (!settings.claudeCompressDays || input.thread != null || input.project !== null) return []
    const kernel = yield* Kernel
    const profiles = yield* accounts(yield* kernel.invokeEncoded('accounts.list', { kind: 'claude', host: 'local' }))
    return yield* visitTranscripts(home, settings, profiles, input, selected).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    )
  })
  const match = { keys: ['claude-transcript'] }
  return [
    whenLoaded(contribute(leftoversScan).impl({ name: 'claude-transcript', match, run: input => visit(input).pipe(Effect.mapError(leftoverFailure)) })),
    whenLoaded(
      contribute(leftoversReap).impl({
        name: 'claude-transcript',
        match,
        run: input =>
          Effect.gen(function* () {
            const done = new Set((yield* visit(input, new Set(input.ids))).map(row => row.id))

            return input.ids.map(id => ({
              id,
              removed: done.has(id),
              message: done.has(id)
                ? id.startsWith('claude-transcript:compress:')
                  ? 'Compressed and verified.'
                  : 'Deleted archive.'
                : 'Transcript busy, changed or unavailable. Refresh Leftovers.',
            }))
          }).pipe(Effect.mapError(leftoverFailure)),
      }),
    ),
  ]
}

export const visitTranscripts = Effect.fn('transcript profiles inspect')(function* (
  home: string,
  settings: TranscriptSettings,
  profiles: typeof Accounts.Type,
  input: typeof leftoversScan.input.Type,
  selected?: ReadonlySet<string>,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const rows: Leftover[] = []
  const compress = settings.claudeCompressDays
  if (!compress || input.thread != null || input.project !== null) return rows
  const now = yield* Clock.currentTimeMillis
  const busy = Effect.fnUntraced(function* (accountId: string) {
    // Older builds never wrote reader markers. Unknown records may still represent a live CLI.
    const direct = path.join(home, 'agent-runtimes', 'processes')
    if ((yield* fs.exists(direct)) && (yield* fs.readDirectory(direct)).some(name => name.startsWith('claude-code-'))) return true
    const keepers = path.join(home, 'agent-runtimes', 'keepers')
    if (yield* fs.exists(keepers)) {
      const records = (yield* fs.readDirectory(keepers)).filter(name => name.endsWith('.json'))
      const active = yield* Effect.forEach(records, name => KeeperClient.recorded({ home, runId: name.slice(0, -5) }))
      for (const record of active) {
        if (Option.isNone(record) || !record.value.account) return true
        if (record.value.account === accountId) return true
      }
    }

    return false
  })
  yield* Effect.forEach(
    profiles,
    ({ account }) =>
      Effect.gen(function* () {
        const profile = account.profileDir
        if (
          !profile ||
          account.kind !== 'claude' ||
          account.host !== 'local' ||
          path.basename(profile) !== account.id ||
          !(yield* managedProfile(home, profile))
        )
          return
        if (selected && !Array.from(selected).some(id => id.split(':')[2] === account.id)) return
        if (selected) yield* lockProfile(profile)
        // Check after taking the same lock as launch. A keeper can replace its reader marker with a record.
        if (yield* busy(account.id)) return
        const markers = (yield* fs.readDirectory(profile)).filter(name => name.startsWith(readerPrefix) || (!selected && name === '.notre-retention-lock'))
        // A launch killed while it read leaves its marker; once its process is gone the marker protects nothing.
        const stale = yield* Effect.filter(markers, name => staleMarker(path.join(profile, name)))
        if (stale.length < markers.length) return
        if (selected) yield* Effect.forEach(stale, name => fs.remove(path.join(profile, name), { recursive: true }), { discard: true })
        const entries = yield* transcriptFiles(profile)
        const seen = new Set<string>()
        const ambiguous = new Set<string>()
        for (const entry of entries) {
          if (seen.has(entry.session)) ambiguous.add(entry.session)
          seen.add(entry.session)
        }
        yield* Effect.forEach(
          entries,
          entry =>
            Effect.gen(function* () {
              const action = transcriptAction(settings, entry, (now - entry.time) / 86400000, input.olderThanDays)
              if (!action || ambiguous.has(entry.session)) return
              const id = ['claude-transcript', action, account.id, entry.session, entry.stamp].join(':')
              if (selected) {
                if (!selected.has(id)) return
                if (entry.archive) yield* expireTranscript(entry)
                else yield* convertTranscript(entry)
              }
              rows.push({
                id,
                kind: 'claude-transcript',
                title: (entry.archive ? 'Delete archived transcript ' : 'Compress transcript ') + entry.session,
                detail: entry.archive ? 'Permanent deletion of opted-in history.' : 'Verified gzip archive. Restored before resume.',
                since: entry.time,
                removable: true,
                blocker: null,
                owner: null,
                ownerGone: false,
                sizeBytes: entry.archive ? entry.size : null,
              })
            }).pipe(Effect.ignore),
          { discard: true },
        )
      }).pipe(Effect.scoped, Effect.ignore),
    { discard: true },
  )

  return rows
})
