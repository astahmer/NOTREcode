import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { messagesList } from '@notrecode/threads/contracts'
import { threadsSeen } from '@notrecode/threads/seen'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Effect, Schema } from 'effect'
import { CatchUpUnavailable, catchUpInstallation, catchUpRecap, operations } from './contracts.ts'
import { makeInstallationCheck } from './check.ts'
import { type Counted, RecapCount, TurnRow } from './fold.ts'
import { sinceYouLeftRow } from './ui-metadata.ts'

const decodeTurns = Schema.decodeUnknownEffect(Schema.Struct({ turns: Schema.Array(TurnRow) }))
const decodeChildren = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ state: Schema.String })))

/** One `messages.list` page (its maximum). */
const pageSize = 500
/** Pages read forward from the place: past them the newest page is read instead, and the counts are a floor. */
const pageBudget = 20

/** Readers' places whose counts are kept: an open page asks again each time its thread grows. */
const keptPlaces = 64

/** What each place counted so far, the least recently asked for dropped first. Lost at a restart, then counted again. */
const makeCounts = Effect.sync(() => {
  const kept = new Map<string, Counted>()
  return {
    get: (key: string) => kept.get(key),
    keep: (key: string, counted: Counted) => {
      const before = kept.get(key)
      kept.delete(key)
      // Two pages of one reader ask at once: the one that read less must not undo the other.
      kept.set(key, before !== undefined && before.readTo > counted.readTo ? before : counted)
      for (const oldest of kept.keys()) {
        if (kept.size <= keptPlaces) break
        kept.delete(oldest)
      }
    },
  }
})

const unavailable = (error: { readonly _tag: string; readonly message?: string }) =>
  new CatchUpUnavailable({
    message: `the thread could not be read: ${error.message === undefined || error.message === '' ? error._tag : error.message}`,
    hint: 'Check the thread id with `notre threads list`, and that the threads plugin is on (`notre plugins list`).',
  })

const exposures = exposeTools({
  name: 'catch-up',
  entries: [
    {
      _tag: 'Tool',
      operation: catchUpRecap.id,
      cli: { positional: ['threadId'] },
      render: {
        _tag: 'Text',
        lines: [
          'since seq {after}: {turns} turns · {toolCalls} tool calls · {changedFiles.length} files · {status}[[ · {subagentsRunning|unless:0} subagents still running]]',
          '[[{lastAnswer}]]',
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: catchUpInstallation.id,
      render: {
        _tag: 'Text',
        lines: [
          '{state|map:first=first check since the server started,changed=changed,unchanged=nothing changed,incomplete=nothing changed in what could be read}[[ since the check {since|ago}]]',
          { each: 'changes', lines: ['{source|pad:9} {text}[[  (was: {before})]]'] },
          { each: 'unknown', lines: ['{source|pad:9} unknown: {reason}'] },
          { when: '{now|count|unless:0}', lines: ['', 'now', { each: 'now', lines: ['{source|pad:9} {text}'] }] },
        ],
      },
    },
  ],
})

/**
 * Catch-up (Discord's new-messages line, Zulip's "where you land", Slack Catch Up): a thread opens at the first message
 * after the reader's place, and a row in Status says what happened since, counted from the messages, no model. The place
 * itself is the threads plugin's (`threads.seen`); this plugin adds the recap and its row. On by default.
 */
export const catchUpPlugin = () =>
  definePlugin({
    id: 'catch-up',
    version: '0.1.0',
    operations,
    setup: Effect.map(Effect.all([makeInstallationCheck, makeCounts]), ([check, counts]) => [
      contribute(catchUpInstallation).impl({ name: 'facts', strength: 'default', run: check }),
      contribute(catchUpRecap).impl({
        name: 'messages',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const invocation = yield* CurrentInvocation
            const after = input.after ?? (yield* kernel.invoke(threadsSeen, { thread: input.threadId })).seq
            const me = invocation.participant
            // The kind too: an agent reads the messages redacted, a person does not.
            const key = JSON.stringify([input.threadId, after, me.kind, me.id])
            // A thread only grows after its newest message, so what was counted stays right and only what came since is read.
            const before = counts.get(key) ?? RecapCount.none(after)
            const { messages, next: cursor } = yield* MessagePages.upTo(page => kernel.invoke(messagesList, page), {
              query: { thread: input.threadId, order: 'asc', view: 'brief' },
              after: before.readTo,
              // At least one, so a reader past the budget still learns there is more, and a purged thread still fails.
              atMost: Math.max(1, pageBudget * pageSize - before.read),
            })
            // Past the budget that one message only told there is more: the newest page counts it, or a later recap.
            const probed = cursor !== null && before.read >= pageBudget * pageSize
            const counted = probed ? before : RecapCount.add(before, { me: me.id, messages })
            counts.keep(key, counted)
            // A thread left for weeks: the newest page still names how it ended and the last answer.
            const newest =
              cursor === null
                ? []
                : (yield* kernel.invoke(messagesList, { thread: input.threadId, order: 'desc', limit: pageSize, view: 'brief' })).messages.toReversed()
            // The agent loop is an optional peer: without it the recap still counts turns and calls, with no status or files.
            const turns = yield* kernel.invokeEncoded('turns.summary', { threadId: input.threadId, limit: 50 }).pipe(
              Effect.flatMap(decodeTurns),
              Effect.map(answer => answer.turns),
              Effect.orElseSucceed(() => []),
            )
            const recap = RecapCount.recap({
              threadId: input.threadId,
              after,
              counted: RecapCount.add(counted, { me: me.id, messages: newest }),
              turns,
              complete: cursor === null,
            })
            // A turn that ended while its subagents work is not all done: delegation is an optional peer, read by id.
            if (recap.status !== 'done' || recap.runId === null) return recap
            const subagentsRunning = yield* kernel.invokeEncoded('delegation.turnChildren', { threadId: input.threadId, runId: recap.runId }).pipe(
              Effect.flatMap(decodeChildren),
              Effect.map(children => children.filter(child => child.state === 'running').length),
              Effect.orElseSucceed(() => 0),
            )

            return { ...recap, subagentsRunning }
          }).pipe(Effect.mapError(unavailable), Effect.withSpan('catch-up recap', { attributes: { threadId: input.threadId } })),
      }),
      whenLoaded(exposures),
      contributeUi({ plugin: 'catch-up', entries: [sinceYouLeftRow] }),
    ]),
  })
