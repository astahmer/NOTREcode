import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { ApprovedChanges } from '@notrecode/runtime-contracts/approved-changes'
import { Array, Effect, Option, Schema } from 'effect'
import { makeApprovalGrants, type KeptGrant } from './approval-grants.ts'
import { fingerprint } from './fingerprint.ts'
import { runsApprove } from './contracts.ts'
import { approvalsAllowed, approvalsTakeBack, RightsFailure, type StandingAnswer } from './rights-contracts.ts'

/** `threads.titles` by id: a kernel without threads, or a thread this caller cannot read, leaves the title out. */
const Titles = Schema.Struct({ threads: Schema.Array(Schema.Struct({ ref: Schema.String, title: Schema.String })) })

/** What one `threads.titles` read takes. */
const titlesAtOnce = 100

const titlesOf = (threads: ReadonlyArray<string>) =>
  Effect.forEach(Array.chunksOf(threads, titlesAtOnce), some =>
    Effect.flatMap(Effect.service(Kernel), kernel => kernel.invokeEncoded('threads.titles', { threads: some })).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Titles)),
      Effect.map(answer => answer.threads.map(thread => [thread.ref, thread.title] as const)),
      Effect.orElseSucceed(() => []),
    ),
  ).pipe(Effect.map(read => new Map(read.flat())))

interface Standing extends Omit<StandingAnswer, 'thread'> {
  readonly key: string
  readonly threadId: string
}

/**
 * A kept answer in words. The keys are the two turn loops' own: thread, operation, person; and thread, agent, tool,
 * person. The same table keeps the changes a person refused, which allow nothing and are left out.
 */
const standingOf = ({ key, by, at }: KeptGrant): ReadonlyArray<Standing> => {
  const parts = key.split('\u0000')
  const [threadId, second, third] = parts
  if (threadId === undefined || second === undefined || third === undefined || threadId === 'change refused') return []
  if (parts.length !== 3 && parts.length !== 4) return []
  const named = parts.length === 3 ? { call: second, agent: null } : { call: third, agent: second }
  return [{ id: `answer-${fingerprint(key)}`, key, threadId, approvedBy: by, at, ...named }]
}

/** The server side of the Rights and changes panel. */
export const rightsContributions = Effect.gen(function* () {
  const grants = yield* makeApprovalGrants
  // Absent in a kernel the runtime did not build (a plugin's own tests): no change can have been allowed there.
  const changes = Option.getOrUndefined(yield* Effect.serviceOption(ApprovedChanges))
  const standing = Effect.map(grants.list, rows => rows.flatMap(standingOf))

  return [
    contribute(approvalsAllowed).impl({
      name: 'rights',
      run: () =>
        Effect.gen(function* () {
          const made = changes === undefined ? [] : yield* Effect.mapError(changes.list, ({ message, hint }) => new RightsFailure({ message, hint }))
          const answers = yield* standing
          const asked = [...made.flatMap(change => (change.threadId === null ? [] : [change.threadId])), ...answers.map(answer => answer.threadId)]
          const titles = yield* titlesOf([...new Set(asked)])
          const inThread = (id: string) => ({ id, title: titles.get(id) ?? null })

          return {
            changes: made.map(record => ({
              id: record.id,
              title: record.change.title,
              rows: record.change.rows,
              askedBy: record.askedBy.id,
              approvedBy: record.approvedBy ?? '',
              at: record.usedAt ?? record.askedAt,
              takenBackAt: record.takenBackAt,
              canTakeBack: record.state === 'used' && record.undoable,
              thread: record.threadId === null ? null : inThread(record.threadId),
              onlyThread: record.onlyThread,
            })),
            standing: answers.map(({ key: _key, threadId, ...answer }) => ({ ...answer, thread: inThread(threadId) })),
          }
        }),
    }),
    contribute(approvalsTakeBack).impl({
      name: 'rights',
      run: ({ id }) =>
        Effect.gen(function* () {
          const answer = (yield* standing).find(row => row.id === id)
          if (answer !== undefined) {
            const granted = yield* CallerGrant
            if (granted !== undefined && !granted.has(runsApprove.id))
              return yield* new RightsFailure({
                message: 'this sign-in cannot answer approvals, so it cannot take one back',
                hint: 'Ask the owner of this installation to take it back.',
              })
            yield* grants.remove(answer.key)

            return { takenBack: 'answer' as const, title: answer.call }
          }
          if (changes === undefined)
            return yield* new RightsFailure({ message: `nothing allowed has the id ${id}`, hint: 'Read `approvals.allowed` for what is allowed now.' })
          const record = yield* Effect.mapError(changes.takeBack(id), ({ message, hint }) => new RightsFailure({ message, hint }))

          return { takenBack: 'change' as const, title: record.change.title }
        }),
    }),
  ]
})
