import { type HostShape, ParsedCommand } from '@notrecode/host'
import { type InvokeError } from '@notrecode/kernel/errors'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ChildProcessSpawner } from 'effect/process'
import { Clock, Effect, FileSystem, Option, Path, Stream } from 'effect'
import { type Leftover, leftoverFailure, type LeftoverOwner, type Outcome, type OwnedRecord, type OwnerState } from './contracts.ts'
import { isReleasedThroughOwner, leftoversOwnerGone, leftoversRelease, leftoversReleaseCheck, releasedByOwnerKinds } from './contracts.ts'
import type { Owners } from './owners.ts'
import { Pictures } from './pictures.ts'

/**
 * The `owned` kind: what a starter recorded in the ledger, listed once the thread, run, test or person that owns it is
 * gone. Removal is the only place this package ends a process or deletes a folder itself, so each record carries the proof
 * it takes: a pid is signalled only while the live command line still equals the one recorded at start, and a folder is
 * deleted only while it holds the marker file the starter wrote inside it. Every doubt is a refusal naming the record, and
 * never a guess (executor rule 10).
 *
 * The services come from the plugin's setup rather than from each call: an operation implementation may only reach
 * `Kernel`, so a missing `Host`, spawner or filesystem is a refusal with a recovery path, not a defect at call time.
 */

const dayMillis = 86_400_000
const stopGraceMs = 2_000

type Criteria = { readonly olderThanDays: number; readonly project: string | null; readonly thread?: string | null | undefined }

/** What the ledger needs to list and remove an owned record, resolved once when the plugin loads. */
export interface OwnedDeps {
  readonly owners: Owners
  readonly home: string
  readonly host: Option.Option<HostShape>
  readonly spawner: Option.Option<Effect.Success<typeof ChildProcessSpawner.ChildProcessSpawner>>
  readonly fs: Option.Option<FileSystem.FileSystem>
  readonly path: Option.Option<Path.Path>
}

const missing = (what: string) => ({
  removed: false,
  message: `this installation cannot ${what}: provide Host, ChildProcessSpawner, FileSystem and Path (NodeServices.layer) to the kernel, then retry.`,
})

/** How the preview names an owner: the thread it serves, else the pid that started it, else the participant. */
const ownerLabel = (owner: LeftoverOwner): string => {
  if (owner.thread !== null) return `thread ${owner.thread}`
  if (owner.pid !== null) return `pid ${owner.pid}${owner.test ? ' (a test run)' : ''}`
  if (owner.by === null) return 'an unknown owner'
  return `${owner.by.kind} ${owner.by.id}`
}

/** One record's owner: `unknown` whenever no plugin answers, so a doubt keeps the row out of the preview and removal. */
const ownerStateOf = (owner: LeftoverOwner): Effect.Effect<OwnerState, InvokeError, Kernel> =>
  Kernel.pipe(
    Effect.flatMap(kernel => kernel.invoke(leftoversOwnerGone, owner)),
    Effect.catchTag('ResolutionError', (error): Effect.Effect<OwnerState> =>
      Effect.succeed({ state: 'unknown', reason: `no plugin can tell whether ${ownerLabel(owner)} is gone: ${error.message}`, since: null }),
    ),
    Effect.catch((error): Effect.Effect<OwnerState> => Effect.succeed({ state: 'unknown', reason: leftoverFailure(error).message, since: null })),
  )

/** Where the thing runs, when the record names a worker or an epoch: a move's leftovers are on the machine that moved. */
const whereOf = (record: OwnedRecord): string =>
  record.worker === null && record.epoch === null ? '' : ` on worker ${record.worker ?? 'unnamed'}, epoch ${record.epoch ?? 'unnamed'}`

/** Why the preview calls a record blocked: nothing removal could prove it started. */
const unprovedBlocker = 'This record has neither a pid nor a marked folder: it cannot prove what to remove. Delete the leftover yourself.'

const releasedByOwner: ReadonlySet<string> = new Set(releasedByOwnerKinds)

/** A rank whose failure stops every later one: a trigger, a failed step or a process still running could recreate or use what follows. */
const stopsLaterRanks = 2

/**
 * The order a thread's release runs in, lowest first: nothing re-arms (triggers), then the thread's own clean-up steps
 * run while what they need is still there, then nothing runs (processes), then the folders they ran in, then the refs, the scratch files, and the notifications last so the person still reads them.
 */
const releaseRank = {
  trigger: 0,
  step: 1,
  process: 2,
  server: 2,
  daemon: 2,
  job: 2,
  port: 2,
  route: 2,
  spool: 2,
  reservation: 2,
  wake: 2,
  workspace: 3,
  scratch: 3,
  bookmark: 4,
  'remote-branch': 5,
  tmp: 6,
  notification: 7,
} satisfies Record<OwnedRecord['kind'], number>

/** Whether a row that could not be released leaves something that may still write, so nothing after it may be deleted. */
const stopsLater = (id: string): boolean => {
  if (id.startsWith('trigger:') || id.startsWith('process:') || id.startsWith('run:')) return true
  const kind = /^owned:([^/]+)\//.exec(id)?.[1]
  return Object.entries(releaseRank).some(([each, rank]) => each === kind && rank <= stopsLaterRanks)
}

/** What the order of a thread's release means for its rows, wherever they came from. */
export class OwnedOrder {
  static readonly stopsLater = stopsLater
}

const noReleaser = (kind: OwnedRecord['kind']) =>
  `No plugin releases a ${kind} here: release it yourself (a remote branch only once its commits are on trunk, a notification by archiving it).`

type Judgement = { readonly blocker: string | null; readonly action: string; readonly brief?: string | undefined }

/** What the owner of a resource would do to release it; a kind nobody contributes, or a failed check, is blocked. */
const releaseCheckOf = (record: OwnedRecord): Effect.Effect<Judgement, never, Kernel> =>
  Kernel.pipe(
    Effect.flatMap(kernel => kernel.invoke(leftoversReleaseCheck, { record })),
    Effect.catchTag('ResolutionError', () => Effect.succeed({ blocker: noReleaser(record.kind), action: 'nothing' })),
    Effect.catch(error => Effect.succeed({ blocker: `Checking ${record.title} failed: ${leftoverFailure(error).message}`, action: 'nothing' })),
  )

const scratchKinds: ReadonlySet<string> = new Set(['scratch', 'tmp'])

/** Why a record is kept once its owner is gone, or null when its proof (or its owner) lets removal act, and what removal would do. */
const judgeOf = (record: OwnedRecord): Effect.Effect<Judgement, never, Kernel> =>
  releasedByOwner.has(record.kind)
    ? releaseCheckOf(record)
    : Effect.succeed({
        blocker: hasRemovalProof(record) ? null : unprovedBlocker,
        action: removalOf(record),
        ...(scratchKinds.has(record.kind) ? { brief: 'scratch files' } : {}),
      })

/** The pictures the folder of a record holds; a folder of copies, or a record that deletes no folder, has none to keep it for. */
const picturesOf = Effect.fn('leftovers owned pictures')(function* (record: OwnedRecord) {
  if (record.pid !== null || record.path === null || record.copies || releasedByOwner.has(record.kind)) return { count: 0, blocker: null }
  const [fs, path] = yield* Effect.all([Effect.serviceOption(FileSystem.FileSystem), Effect.serviceOption(Path.Path)])
  // Without a file system nothing can be deleted either: the removal says so itself.
  if (Option.isNone(fs) || Option.isNone(path)) return { count: 0, blocker: null }

  return yield* Pictures.inFolder({ fs: fs.value, path: path.value }, path.value.resolve(record.path))
})

/** The most entries a scratch folder is walked for: past it the row says so instead of making the list wait. */
const maxMeasured = 2_000

/**
 * What a scratch folder holds, counted now, so the person confirming its deletion reads what goes: files and bytes, or
 * null when the folder cannot be read. A link is counted as itself and never followed out of the folder.
 */
const measured = Effect.fn('leftovers measure scratch')(function* (folder: string, marker: string | null) {
  const services = yield* Effect.all([Effect.serviceOption(FileSystem.FileSystem), Effect.serviceOption(Path.Path)])
  const [fs, path] = services
  if (Option.isNone(fs) || Option.isNone(path)) return null
  const waiting = [folder]
  const names: Array<string> = []
  let bytes = 0
  let seen = 0
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    for (const name of yield* fs.value.readDirectory(next)) {
      seen += 1
      if (seen > maxMeasured) return { names, bytes: null }
      const entry = path.value.join(next, name)
      // The marker proves whose folder it is; nobody misses it.
      if (marker !== null && entry === path.value.resolve(marker)) continue
      const linked = yield* fs.value.readLink(entry).pipe(Effect.option)
      if (Option.isSome(linked)) {
        names.push(path.value.relative(folder, entry))
        continue
      }
      const info = yield* fs.value.stat(entry)
      if (info.type === 'Directory') waiting.push(entry)
      else {
        names.push(path.value.relative(folder, entry))
        bytes += Number(info.size)
      }
    }
  }

  return { names, bytes }
})

/** How many files a row names before it counts the rest. */
const maxNamed = 3

/** `dialog.txt, notes.md`: the names a person recognises, then how many more. */
const filesNamed = (names: ReadonlyArray<string>) => {
  if (names.length === 0) return 'empty'
  const shown = names.toSorted().slice(0, maxNamed).join(', ')
  return names.length <= maxNamed ? shown : `${shown} +${names.length - maxNamed} more`
}

/** A scratch row's evidence; a folder over the limit or unreadable leaves its size to say "not measured". */
const scratchFacts = (record: OwnedRecord) =>
  !scratchKinds.has(record.kind) || record.path === null
    ? Effect.succeed({})
    : measured(record.path, record.marker).pipe(
        Effect.orElseSucceed(() => null),
        Effect.map(found => {
          if (found === null) return {}
          if (found.bytes === null) return { brief: `over ${maxMeasured} scratch files` }
          return { brief: filesNamed(found.names), sizeBytes: found.bytes }
        }),
      )

/**
 * The one proof test the preview, its explanation and removal share: a pid together with the command line recorded at
 * start (the pid is signalled only while the live line still equals it), or a folder together with the marker naming
 * the record. A pid without its command line proves nothing, so such a record is listed and never claimed removable.
 */
const hasRemovalProof = (record: {
  readonly pid: number | null
  readonly command: string | null
  readonly path: string | null
  readonly marker: string | null
}): boolean => (record.pid !== null && record.command !== null) || (record.pid === null && record.path !== null && record.marker !== null)

/** What removal would do, said in the item's own line so the preview explains itself without a second read. */
const removalOf = (record: OwnedRecord): string => {
  if (!hasRemovalProof(record)) return 'removing is refused: no recorded command line or marked folder proves what to remove'
  if (record.pid !== null && record.command !== null)
    return `removing stops pid ${record.pid} once its whole command line still equals the one recorded at start`
  return `removing deletes ${record.path} once its marker ${record.marker} still names this record`
}

/** The records the ledger holds whose owner is gone, as leftovers of kind `owned`. */
export const ownedScan = (deps: { readonly owners: Owners }) => (criteria: Criteria) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const cutoff = now - criteria.olderThanDays * dayMillis
    const thread = criteria.thread ?? null
    const records = (yield* deps.owners.list).filter(record => thread === null || record.owner.thread === thread)
    const owned = yield* Effect.forEach(records, record => Effect.map(ownerStateOf(record.owner), state => ({ record, state })), { concurrency: 8 })
    // A thread's cleanup lists every row it owns at any age; a row whose owner is not gone is listed blocked, never removed.
    const listed = owned.filter(({ record, state }) => (thread === null ? state.state === 'gone' && record.startedAt <= cutoff : true))
    const judged = yield* Effect.forEach(
      listed,
      ({ record, state }) =>
        Effect.gen(function* () {
          const judged = yield* judgeOf(record)
          const pictures = judged.blocker === null ? yield* picturesOf(record) : { count: 0, blocker: null }
          const judgement = { ...judged, blocker: judged.blocker ?? pictures.blocker }
          // Only a thread's own few folders are walked; the whole installation's keep the Storage panel's sizes.
          const facts = thread === null ? {} : yield* scratchFacts(record)

          return { record, state, judgement, facts: { ...facts, ...((pictures.count ?? 0) === 0 ? {} : { pictures: pictures.count ?? 0 }) } }
        }),
      { concurrency: 4 },
    )

    return judged.map(({ record, state, judgement, facts }): Leftover => {
      const gone = state.state === 'gone'
      const blocker = gone
        ? judgement.blocker
        : `Thread ${thread} is not gone (${state.reason}): archive it first; nothing of an open or unreadable thread is released.`
      return {
        id: record.id,
        kind: 'owned',
        title: record.title,
        detail: !gone
          ? `${record.detail} — started by ${ownerLabel(record.owner)}${whereOf(record)}${record.kind === 'step' ? `; ${judgement.action}` : ''}`
          : `${record.detail} — started by ${ownerLabel(record.owner)}${whereOf(record)}, which is gone (${state.reason}); ${judgement.action}`,
        owner: record.owner,
        ownerGone: gone,
        since: record.startedAt,
        path: record.path,
        removable: blocker === null,
        blocker,
        action: judgement.action,
        ...(judgement.brief === undefined ? {} : { brief: judgement.brief }),
        ...facts,
        ...(gone ? {} : { keptAfter: judgement.blocker }),
      }
    })
  }).pipe(Effect.withSpan('leftovers scan owned'), Effect.mapError(leftoverFailure))

/** The command line the operating system reports for `pid`, or `None` when it no longer runs (or cannot be read). */
const liveCommand = Effect.fn('leftovers owned live command')(function* (spawner: Effect.Success<typeof ChildProcessSpawner.ChildProcessSpawner>, pid: number) {
  const output = yield* Effect.scoped(
    Effect.gen(function* () {
      // `-ww` keeps the whole argv on one line: a narrow `ps` truncates it, and a truncated line is exactly the partial
      // evidence this match refuses. The line is compared as reported, never rebuilt from arguments.
      const handle = yield* spawner.spawn(
        ParsedCommand.make('ps', ['-p', String(pid), '-ww', '-o', 'command='], { stdin: 'ignore', forceKillAfter: '2 seconds' }),
      )
      const [code, text] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })

      return { code: Number(code), text: (text ?? '').trim() }
    }),
  ).pipe(Effect.option)

  if (Option.isNone(output)) return Option.none<string>()
  if (output.value.code !== 0 || output.value.text === '') return Option.none<string>()
  return Option.some(output.value.text)
})

/**
 * Stops one pid this record started, and proves it is gone before answering `removed: true`. The proof is the whole
 * command line the record captured at start, compared to the whole live line after both lose only their leading and
 * trailing whitespace: a line the live one merely contains (a shorter witness), or that merely contains the live one (a
 * longer one), proves nothing about which process holds the pid, so it is refused. Refusals name the pid and the record,
 * never the argv they read: a command line can carry a path or a secret.
 */
const stopRecordedPid = (deps: OwnedDeps, record: { readonly id: string; readonly pid: number; readonly command: string }) => {
  if (Option.isNone(deps.host)) return Effect.succeed(missing(`stop pid ${record.pid}`))
  if (Option.isNone(deps.spawner)) return Effect.succeed(missing(`read the command line of pid ${record.pid}`))
  const host = deps.host.value
  const spawner = deps.spawner.value
  return Effect.gen(function* () {
    if (!(yield* host.isAlive(record.pid))) return { removed: true, message: `Pid ${record.pid} already exited.` }
    const live = yield* liveCommand(spawner, record.pid)
    if (Option.isNone(live))
      return {
        removed: false,
        message: `Pid ${record.pid} is alive but its command line cannot be read, so this record cannot prove it started it. Nothing was signalled.`,
      }
    if (live.value !== record.command.trim())
      return {
        removed: false,
        message: `Pid ${record.pid} no longer runs exactly the command line ${record.id} recorded at start for it: the pid was reused, so nothing was signalled. Stop it yourself if it is still yours.`,
      }
    yield* host.signalGroup({ pid: record.pid, signal: 'SIGTERM' })
    const deadline = (yield* Clock.currentTimeMillis) + stopGraceMs
    const wait = (): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (!(yield* host.isAlive(record.pid))) return true
        if ((yield* Clock.currentTimeMillis) >= deadline) return false
        yield* Effect.sleep('50 millis')
        return yield* wait()
      })
    if (!(yield* wait())) yield* host.signalGroup({ pid: record.pid, signal: 'SIGKILL' })
    yield* Effect.sleep('50 millis')
    if (yield* host.isAlive(record.pid)) return { removed: false, message: `Pid ${record.pid} ignored SIGTERM and SIGKILL; stop it yourself.` }

    return { removed: true, message: 'Stopped.' }
  }).pipe(
    Effect.catch((error): Effect.Effect<{ removed: boolean; message: string }> =>
      Effect.succeed({ removed: false, message: `Stopping pid ${record.pid} failed: ${leftoverFailure(error).message}` }),
    ),
  )
}

/**
 * Deletes one folder this record started, and only while its marker still names the record and the process group it
 * recorded as running inside (a scratch dev server) is gone.
 */
const removeRecordedPath = (
  deps: OwnedDeps,
  record: { readonly id: string; readonly path: string; readonly marker: string; readonly processGroup: number | null; readonly copies: boolean },
) => {
  if (Option.isNone(deps.fs) || Option.isNone(deps.path)) return Effect.succeed(missing(`delete ${record.path}`))
  if (record.processGroup !== null && Option.isNone(deps.host)) return Effect.succeed(missing(`check process group ${record.processGroup}`))
  const fs = deps.fs.value
  const path = deps.path.value
  return Effect.gen(function* () {
    const root = path.resolve(record.path)
    if (path.dirname(path.resolve(record.marker)) !== root)
      return { removed: false, message: `The marker ${record.marker} is not inside ${root}, so it proves nothing about that folder. Nothing was deleted.` }
    if (record.processGroup !== null && Option.isSome(deps.host) && (yield* deps.host.value.isGroupAlive(record.processGroup)))
      return {
        removed: false,
        message: `Process group ${record.processGroup} still runs inside ${root}: stop it first (a scratch instance's \`down\`). Nothing was deleted.`,
      }
    const exists = yield* fs.exists(root)
    if (!exists) return { removed: true, message: `Already gone: ${root} did not exist.` }
    const marker = yield* fs.readFileString(record.marker).pipe(
      Effect.map(Option.some),
      Effect.catch(() => Effect.succeed(Option.none<string>())),
    )
    if (Option.isNone(marker) || marker.value.trim() !== record.id)
      return {
        removed: false,
        message: `${root} does not carry the marker this record wrote (${record.marker}), so it is not proven to be this record's own folder. Nothing was deleted.`,
      }
    // Looked at again right before the delete: a picture may have been written since the list was read.
    const pictures = record.copies ? null : (yield* Pictures.inFolder({ fs, path }, root)).blocker
    if (pictures !== null) return { removed: false, message: `${pictures} Nothing was deleted.` }
    yield* fs.remove(root, { recursive: true })
    const gone = !(yield* fs.exists(root).pipe(Effect.orElseSucceed(() => true)))

    return gone ? { removed: true, message: 'Deleted.' } : { removed: false, message: `${root} still exists after the delete; check its permissions.` }
  }).pipe(
    Effect.catch((error): Effect.Effect<{ removed: boolean; message: string }> =>
      Effect.succeed({ removed: false, message: `Deleting ${record.path} failed: ${leftoverFailure(error).message}` }),
    ),
  )
}

/** Releases one record through the plugin that owns its kind; it re-checks what the preview checked. */
const releaseThroughOwner = (record: OwnedRecord): Effect.Effect<{ removed: boolean; message: string }, never, Kernel> =>
  Kernel.pipe(
    Effect.flatMap(kernel => kernel.invoke(leftoversRelease, { record })),
    Effect.map(result => ({ removed: result.released, message: result.message })),
    Effect.catchTag('ResolutionError', () => Effect.succeed({ removed: false, message: noReleaser(record.kind) })),
    Effect.catch(error => Effect.succeed({ removed: false, message: `Releasing ${record.title} failed: ${leftoverFailure(error).message}` })),
  )

/** What removal does to one record its fresh scan listed: its own proof, or its owner's release. */
const removeRecord = (deps: OwnedDeps, record: OwnedRecord) => {
  if (releasedByOwner.has(record.kind)) return releaseThroughOwner(record)
  if (record.pid !== null && record.command !== null) return stopRecordedPid(deps, { id: record.id, pid: record.pid, command: record.command })
  if (record.pid === null && record.path !== null && record.marker !== null)
    return removeRecordedPath(deps, { id: record.id, path: record.path, marker: record.marker, processGroup: record.processGroup, copies: record.copies })
  return Effect.succeed({ removed: false, message: unprovedBlocker })
}

/**
 * Removes only the ids a fresh scan still lists as removable, and only once the record's own proof holds, one rank of
 * `releaseRank` after the other: every item answers its own outcome and nothing is rolled back.
 */
export const ownedReap = (deps: OwnedDeps) => (input: { readonly ids: ReadonlyArray<string> } & Criteria) =>
  Effect.gen(function* () {
    const fresh = yield* ownedScan(deps)(input)
    const listed = new Set(fresh.filter(item => item.removable).map(item => item.id))
    const blockers = new Map(fresh.flatMap(item => ((item.pictures ?? 0) === 0 || item.blocker === null ? [] : [[item.id, item.blocker] as const])))
    const ledger = new Map((yield* deps.owners.list).map(record => [record.id, record]))
    const rankOf = (id: string) => {
      const record = ledger.get(id)
      return record === undefined ? 0 : releaseRank[record.kind]
    }
    const ranks = [...new Set(input.ids.map(rankOf))].toSorted((left, right) => left - right)
    const caller = (yield* CurrentInvocation).participant
    const held: Array<string> = []

    const reapOne = (id: string) =>
      Effect.gen(function* () {
        if (held.length > 0)
          return { id, removed: false, message: `Not released: ${held.join(', ')} could not be released first, and it runs before this. Nothing was removed.` }
        if (isReleasedThroughOwner(id) && caller.kind !== 'human')
          return { id, removed: false, message: 'Only a person’s leftovers.remove releases a thread’s declared resource: nothing was removed.' }
        if (!listed.has(id))
          return {
            id,
            removed: false,
            message: blockers.get(id) ?? 'Not a current leftover: run leftovers.list again (a record whose owner is gone is listed after the grace period).',
          }
        const record = (yield* deps.owners.list).find(entry => entry.id === id)
        if (record === undefined) return { id, removed: false, message: 'The ledger no longer holds this record: nothing was removed.' }
        const state = yield* ownerStateOf(record.owner)
        if (state.state !== 'gone') return { id, removed: false, message: `The owner is ${state.state} (${state.reason}): nothing was removed.` }
        const proof = yield* removeRecord(deps, record)
        if (!proof.removed) return { id, removed: false, message: proof.message }
        yield* deps.owners.forget(id, { expected: record }).pipe(Effect.ignore)

        return { id, removed: true, message: proof.message }
      }).pipe(Effect.catch((error): Effect.Effect<Outcome> => Effect.succeed({ id, removed: false, message: leftoverFailure(error).message })))

    const outcomes = yield* Effect.forEach(ranks, rank =>
      Effect.gen(function* () {
        const done = yield* Effect.forEach(
          rank === releaseRank.step
            ? [...ledger.keys()].filter(id => input.ids.includes(id) && rankOf(id) === rank)
            : input.ids.filter(id => rankOf(id) === rank),
          reapOne,
          // Steps run one at a time, last declared first (the ledger's order): one may need what an earlier one undoes.
          { concurrency: rank === releaseRank.step ? 1 : 2 },
        )
        if (rank <= stopsLaterRanks) held.push(...done.filter(outcome => !outcome.removed).map(outcome => ledger.get(outcome.id)?.title ?? outcome.id))

        return done
      }),
    )
    const byId = new Map(outcomes.flat().map(outcome => [outcome.id, outcome]))

    return input.ids.flatMap(id => {
      const outcome = byId.get(id)
      return outcome === undefined ? [] : [outcome]
    })
  }).pipe(Effect.withSpan('leftovers reap owned'), Effect.mapError(leftoverFailure))
