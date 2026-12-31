import { Kernel } from '@notrecode/kernel/kernel-service'
import { Cause, Clock, Effect, Option } from 'effect'
import { BoardRules } from './board.ts'
import {
  backlogStart,
  backlogTrackerFetch,
  backlogTrackerPush,
  type Comment,
  type ExternalRef,
  type Item,
  type Principal,
  type ReconcileFlag,
  type SyncReport,
  type TrackerChange,
  type TrackerIssue,
  type TrackerSource,
} from './contracts.ts'
import { ItemRefs } from './refs.ts'
import type { Backlog } from './service.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const tagPattern = /^[\p{L}\p{N}][\p{L}\p{N}._/-]{0,39}$/u

/** The report a sync fills while it runs; `syncSource` adds the source id and the error to make the contract's `SyncReport`. */
type SyncDraft = {
  imported: Array<string>
  updated: Array<string>
  pushed: Array<{ id: string; change: string }>
  flagged: Array<ReconcileFlag>
  started: Array<{ id: string; runId: string }>
  deferred: Array<ReconcileFlag>
}

const tagsOf = (labels: ReadonlyArray<string>) =>
  labels
    .map(label => label.trim().replace(/\s+/gu, '-'))
    .filter(label => tagPattern.test(label))
    .slice(0, 20)

/** The state the tracker lacks and the board has, so the sync pushes it; `null` when the two agree. */
const disagreedState = (closedHere: boolean, trackerState: ExternalRef['state']): 'closed' | 'open' | null => {
  if (closedHere && trackerState === 'open') return 'closed'
  if (!closedHere && trackerState === 'closed') return 'open'
  return null
}

/**
 * Two-way sync with one tracker (Symphony SY2/SY3, dshfiles' sync engine reduced to what a board needs). The tracker is
 * the authority for its issue's text; the board is the authority for its own status. A disagreement on status (closed,
 * reopened or deleted there) becomes an attention flag a person resolves; the sync never moves an item to done.
 */
export const syncSource = (backlog: Backlog, source: TrackerSource) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const actor: Principal = { id: `tracker:${source.id}`, kind: 'service' }
    const report: SyncDraft = {
      imported: [],
      updated: [],
      pushed: [],
      flagged: [],
      started: [],
      deferred: [],
    }
    const board = backlog.board
    // Off unless a person switched it on: a linked tracker can have readers the board does not.
    const pushing = source.push === true

    const push = (item: Item, change: TrackerChange, label: string) =>
      Effect.map(kernel.invoke(backlogTrackerPush, { source, key: item.external?.key ?? '', change }), result => {
        report.pushed.push({ id: item.id, change: label })
        return result
      })

    // ── Push: what changed here since the last sync ──
    const mine = (yield* backlog.store.all()).filter(item => item.external?.source === source.id && item.external.state !== 'missing')
    if (pushing)
      yield* Effect.forEach(
        mine,
        item =>
          Effect.gen(function* () {
            const external = item.external
            if (external === null) return
            const closedHere = board.isClosed(item)
            const changedHere = item.updatedAt > external.syncedAt
            const comments = (yield* backlog.store.comments(item.id)).filter(comment => comment.externalId === null && comment.body.trim() !== '')
            yield* Effect.forEach(
              comments,
              comment =>
                Effect.flatMap(
                  push(item, { _tag: 'Comment', body: `${comment.body}\n\n— ${comment.author.id} via notrecode b:${item.id}` }, 'comment'),
                  result => backlog.store.setCommentExternal(comment.id, result.externalId ?? `pushed:${comment.id}`),
                ),
              { discard: true },
            )
            // A flagged disagreement waits for a person; once they move the item, its column is what the tracker gets.
            const wanted = item.attention === 'tracker' ? null : disagreedState(closedHere, external.state)
            if (wanted !== null)
              yield* push(
                item,
                {
                  _tag: 'SetState',
                  state: wanted,
                  comment: wanted === 'closed' ? `${item.status} in NOTREcode (b:${item.id}).` : `Reopened in NOTREcode (b:${item.id}).`,
                },
                wanted === 'closed' ? 'close' : 'reopen',
              )
            if (wanted !== null || comments.length > 0)
              yield* backlog.serialized(
                Effect.flatMap(backlog.load(item.id), latest =>
                  backlog.commit(
                    { ...latest, external: latest.external === null ? null : { ...latest.external, state: wanted ?? latest.external.state } },
                    wanted === null ? null : { actor, kind: 'synced', text: `${wanted === 'closed' ? 'closed' : 'reopened'} ${external.key} on ${source.id}` },
                    { synced: !changedHere || wanted !== null },
                  ),
                ),
              )
          }),
        { discard: true },
      )

    // ── Pull: what changed there ──
    const fetched = yield* kernel.invoke(backlogTrackerFetch, { source })
    const seen = new Set<string>()
    yield* Effect.forEach(
      fetched.issues,
      issue =>
        Effect.gen(function* () {
          seen.add(issue.key)
          const existing = yield* backlog.store.byExternal(source.id, issue.key)
          if (Option.isNone(existing)) {
            if (source.importNew === false || issue.state === 'closed') return
            const created = yield* importIssue(backlog, source, issue, actor)
            report.imported.push(created.id)
            return
          }
          const outcome = yield* pullIssue(backlog, source, existing.value, issue, actor)
          if (outcome.updated) report.updated.push(existing.value.id)
          report.flagged.push(...outcome.flags)
        }),
      { discard: true },
    )
    // ── Dependencies: a tracker's blocks relation becomes a `depends-on` link ──
    // After the pull loop, so every issue it imported already has an item to link; before `missing`, so the link is
    // written for an item this source still holds. The sync adds a link and never removes one.
    yield* Effect.forEach(
      fetched.issues.filter(issue => issue.blockedBy.length > 0),
      issue =>
        Effect.gen(function* () {
          const blocked = yield* backlog.store.byExternal(source.id, issue.key)
          if (Option.isNone(blocked)) return
          yield* Effect.forEach(
            issue.blockedBy,
            key =>
              Effect.gen(function* () {
                const found = yield* backlog.store.byExternal(source.id, key)
                // A closed issue is never imported: a blocker with no item on the board is skipped, not created.
                if (Option.isNone(found)) return
                const blocker = found.value
                yield* backlog.serialized(
                  Effect.gen(function* () {
                    const latest = yield* backlog.load(blocked.value.id)
                    const linked = latest.links.some(link => link.type === 'item' && link.target === blocker.id && link.relation === 'depends-on')
                    if (linked) return
                    const at = yield* Clock.currentTimeMillis
                    const next = BoardRules.withLink(latest, { type: 'item', target: blocker.id, relation: 'depends-on', at })
                    const all = yield* backlog.store.all()
                    const loop = BoardRules.cycle(all.map(each => (each.id === next.id ? next : each)))
                    // Storing a loop would leave every item on it waiting forever: leave it for a person instead.
                    if (loop !== undefined) {
                      report.flagged.push({ id: latest.id, reason: `${issue.key} blocked by ${key} on ${source.id} would close a dependency cycle` })
                      return
                    }
                    yield* backlog.commit(
                      next,
                      { actor, kind: 'synced', text: `depends on b:${blocker.id} (${key} blocks ${issue.key} on ${source.id})` },
                      { synced: true },
                    )
                  }),
                )
              }),
            { discard: true },
          )
        }),
      { discard: true },
    )
    // A read cut short or narrowed by a label did not see everything, so what it lacks is unknown, not gone.
    const missing = fetched.complete ? mine.filter(item => item.external !== null && !seen.has(item.external.key)) : []
    yield* Effect.forEach(
      missing,
      item =>
        backlog.serialized(
          Effect.flatMap(backlog.load(item.id), latest => {
            const reason = `${latest.external?.key ?? '?'} is no longer on ${source.id} (deleted or transferred)`
            report.flagged.push({ id: item.id, reason })
            return backlog.commit(
              { ...latest, attention: 'tracker', attentionNote: reason, external: latest.external === null ? null : { ...latest.external, state: 'missing' } },
              { actor, kind: 'attention', text: reason },
              { synced: true },
            )
          }),
        ),
      { discard: true },
    )
    // After the pull loop and outside `serialized`: each start claims its item and takes the lock itself.
    if (source.autoStart !== undefined) yield* autoStartStep(backlog, source, source.autoStart, fetched.issues, actor, report)

    return report
  }).pipe(
    Effect.flatMap(report =>
      Effect.gen(function* () {
        yield* backlog.store.recordSync(source.id, yield* Clock.currentTimeMillis, null)

        return { source: source.id, ...report, error: null } satisfies SyncReport
      }),
    ),
    Effect.catchCause(cause =>
      Effect.gen(function* () {
        const error = Cause.pretty(cause).split('\n')[0] ?? 'sync failed'
        yield* backlog.store.recordSync(source.id, yield* Clock.currentTimeMillis, error).pipe(Effect.ignore)

        return { source: source.id, imported: [], updated: [], pushed: [], flagged: [], started: [], deferred: [], error } satisfies SyncReport
      }),
    ),
    Effect.withSpan('backlog sync', { attributes: { source: source.id, kind: source.kind } }),
  )

const remoteComments = Effect.fn('remote comments')(function* (backlog: Backlog, item: Item, issue: TrackerIssue, source: TrackerSource) {
  const known = new Set((yield* backlog.store.comments(item.id)).flatMap(comment => (comment.externalId === null ? [] : [comment.externalId])))
  const fresh = issue.comments.filter(comment => !known.has(comment.id))
  yield* Effect.forEach(
    fresh,
    remote =>
      backlog.store.addComment({
        id: WallClock.randomId(),
        item: item.id,
        author: { id: `${source.kind}:${remote.author}`, kind: 'external' },
        body: remote.body,
        at: remote.at,
        externalId: remote.id,
      } satisfies Comment),
    { discard: true },
  )

  return fresh.length
})

const importIssue = (backlog: Backlog, source: TrackerSource, issue: TrackerIssue, actor: Principal) =>
  backlog.serialized(
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      const id = yield* backlog.nextId
      let item: Item = {
        id,
        title: issue.title.trim().slice(0, 200) || issue.key,
        body: issue.body.slice(0, 20_000),
        status: backlog.board.columns[0]?.id ?? 'inbox',
        priority: 'none',
        tags: tagsOf(issue.labels),
        assignee: null,
        parent: null,
        project: null,
        attention: 'none',
        attentionNote: null,
        links: [],
        claim: null,
        external: { source: source.id, key: issue.key, url: issue.url, state: issue.state, version: issue.version, syncedAt: at },
        budgetMicros: null,
        estimate: null,
        dueOn: null,
        rank: 0,
        revision: 0,
        createdBy: actor,
        createdAt: at,
        updatedAt: at,
      }
      if (issue.url !== '') item = BoardRules.withLink(item, { type: 'url', target: issue.url, relation: 'related', at })
      const written = yield* backlog.commit(item, { actor, kind: 'created', text: `imported ${issue.key} from ${source.id}` }, { synced: true })
      yield* remoteComments(backlog, written, issue, source)

      return written
    }),
  )

const pullIssue = (backlog: Backlog, source: TrackerSource, item: Item, issue: TrackerIssue, actor: Principal) =>
  backlog.serialized(
    Effect.gen(function* () {
      const latest = yield* backlog.load(item.id)
      const external = latest.external
      if (external === null) return { updated: false, flags: [] }
      const flags: Array<ReconcileFlag> = []
      const added = yield* remoteComments(backlog, latest, issue, source)
      const changedHere = latest.updatedAt > external.syncedAt
      let next: Item = latest
      const notes: Array<string> = []
      if (issue.version !== external.version && (issue.title !== latest.title || issue.body !== latest.body)) {
        if (changedHere) {
          const reason = `${issue.key} was edited on ${source.id} and here; the local text was kept`
          flags.push({ id: latest.id, reason })
          next = { ...next, attention: 'tracker', attentionNote: reason }
        } else {
          next = { ...next, title: issue.title.trim().slice(0, 200) || latest.title, body: issue.body.slice(0, 20_000) }
          notes.push('text')
        }
      }
      if (issue.state !== external.state) {
        const closedHere = backlog.board.isClosed(latest)
        const disagree = (issue.state === 'closed') !== closedHere
        if (disagree) {
          const reason =
            issue.state === 'closed'
              ? `${issue.key} was closed on ${source.id}; move b:${latest.id} to done to agree, or move it to reopen the issue`
              : `${issue.key} was reopened on ${source.id}; move b:${latest.id} back to todo, or to done to close it again`
          flags.push({ id: latest.id, reason })
          next = { ...next, attention: 'tracker', attentionNote: reason }
        }
        notes.push(`state ${issue.state}`)
      }
      const refs = ItemRefs.inText(issue.body).filter(ref => ref !== latest.id)
      const at = yield* Clock.currentTimeMillis
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a few refs per issue
      for (const ref of refs)
        if (Option.isSome(yield* backlog.store.find(ref))) next = BoardRules.withLink(next, { type: 'item', target: ref, relation: 'related', at })
      next = { ...next, external: { ...external, state: issue.state, version: issue.version, url: issue.url } }
      const unchanged = next === latest || (notes.length === 0 && flags.length === 0 && added === 0 && issue.version === external.version)
      if (unchanged) return { updated: false, flags }
      const text = [...notes, ...(added > 0 ? [`${added} comment(s)`] : []), ...flags.map(flag => flag.reason)].join('; ')
      // Keep a local edit detectable: only stamp the sync when nothing here is waiting to be pushed.
      yield* backlog.commit(next, { actor, kind: flags.length > 0 ? 'attention' : 'synced', text }, { synced: !changedHere })

      return { updated: notes.length > 0 || added > 0, flags }
    }),
  )

/**
 * §8.5: start an isolated run for an issue this source picked up by label or by an allowed author's mention, so a
 * tracker event becomes item → thread + JJ workspace → agent run → review. Off unless the source sets `autoStart`;
 * it spends tokens on outside input, so a bounded `maxActive` (default 1) limits concurrent runs. A candidate that is
 * not ready or over the cap is deferred with the reason, and a failed start never fails the sync.
 */
const autoStartStep = (
  backlog: Backlog,
  source: TrackerSource,
  options: NonNullable<TrackerSource['autoStart']>,
  issues: ReadonlyArray<TrackerIssue>,
  actor: Principal,
  report: SyncDraft,
) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const board = backlog.board
    const items = yield* backlog.store.all()
    const at = board.index(items)
    const now = yield* Clock.currentTimeMillis
    const mine = items.filter(item => item.external?.source === source.id && item.external.state === 'open')
    const issuesByKey = new Map(issues.map(issue => [issue.key, issue]))
    const label = options.label
    const mention = options.mention
    const labeled = (item: Item) => label !== undefined && (issuesByKey.get(item.external?.key ?? '')?.labels ?? []).includes(label)
    const mentioned = (comments: ReadonlyArray<Comment>) =>
      mention !== undefined &&
      comments.some(
        comment =>
          comment.externalId !== null &&
          mention.authors.some(author => comment.author.id === `${source.kind}:${author}`) &&
          comment.body.toLowerCase().includes(mention.text.toLowerCase()),
      )
    const candidates = (yield* Effect.forEach(
      mine.filter(item => !item.links.some(link => link.relation === 'attempt')),
      item => Effect.map(backlog.store.comments(item.id), comments => ({ item, wanted: labeled(item) || mentioned(comments) })),
    ))
      .filter(entry => entry.wanted)
      .map(entry => entry.item)
      .sort(BoardRules.byPriority)
    const max = options.maxActive ?? 1
    // A run already under way holds its slot: the item is doing and links its attempt's thread.
    const active = mine.filter(
      item => board.categoryOf(item.status) === 'doing' && item.links.some(link => link.type === 'thread' && link.relation === 'attempt'),
    )
    let slots = max - active.length
    yield* Effect.forEach(
      candidates,
      item =>
        Effect.gen(function* () {
          const reasons = board.readiness(item, at, now)
          if (reasons.length > 0) {
            report.deferred.push({ id: item.id, reason: `not ready: ${reasons.map(reason => reason._tag).join(', ')}` })
            return
          }
          if (options.agent === undefined && options.model === undefined) {
            // Nothing runs on a default nobody picked: the item stays ready, and its activity says why it did not start.
            const reason = `not auto-started: ${source.id}'s autoStart names no agent or model; set autoStart.model (or autoStart.agent) to start it`
            report.deferred.push({ id: item.id, reason })
            const said = (yield* backlog.store.activity(item.id)).at(-1)?.text === reason
            if (!said) yield* backlog.record(item.id, { actor, kind: 'attention', text: reason })
            return
          }
          if (slots <= 0) {
            report.deferred.push({ id: item.id, reason: `maxActive ${max} reached` })
            return
          }
          const started = yield* Effect.gen(function* () {
            if (item.budgetMicros === null && options.budgetMicros !== undefined)
              yield* backlog.serialized(
                Effect.flatMap(backlog.load(item.id), latest =>
                  backlog.commit({ ...latest, budgetMicros: options.budgetMicros ?? null }, { actor, kind: 'updated', text: 'auto-start budget' }),
                ),
              )
            const base = { id: item.id, project: options.project }
            const withAgent = options.agent === undefined ? base : { ...base, agent: options.agent }
            return yield* kernel.invoke(backlogStart, options.model === undefined ? withAgent : { ...withAgent, model: options.model })
          }).pipe(Effect.result)
          if (started._tag === 'Failure') {
            // The refusal's own message says why (a host at its slot cap names the attempts holding it), not just its tag.
            const failure: { readonly _tag: string; readonly message?: string } = started.failure
            report.deferred.push({ id: item.id, reason: `start failed: ${failure.message ?? failure._tag}` })
            return
          }
          report.started.push({ id: item.id, runId: started.success.runId })
          slots -= 1
        }),
      { discard: true },
    )
    yield* Effect.annotateCurrentSpan({ started: report.started.length, deferred: report.deferred.length })
  }).pipe(Effect.withSpan('backlog auto-start', { attributes: { source: source.id } }))
