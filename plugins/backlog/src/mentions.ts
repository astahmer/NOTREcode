import { contributeEach, type EachContribution } from '@notrecode/kernel/contribution'
import { KernelHandle } from '@notrecode/kernel/kernel-service'
import { Mentions } from '@notrecode/runtime-contracts/mention-tokens'
import { messagesList } from '@notrecode/threads/contracts'
import { Effect, Option } from 'effect'
import type { ItemDetail } from './contracts.ts'

/**
 * DSH's `@b:` in the composer: a person's message that mentions `@backlog:<id>` (or its `@b:` alias) gives the thread's
 * turns that item's title, column, priority and description, as a `mention` runtime context entry
 * (`agent.context.inject`), kept while the mention is in the thread's recent history. A mention the board does not hold
 * is left out, never a failed turn.
 */

/** The most items one thread carries in its context at once: the newest mentions win. */
const maxMentioned = 5

/** Characters of an item's description that reach the model; the rest stays one `backlog.get` away. */
const bodyLimit = 2_000

interface Mentioned {
  readonly kind: 'mention'
  readonly key: string
  readonly text: string
  readonly source: string
}

const injectionOperationId = 'agent.context.inject'

/** What the model reads about one item. */
const itemText = (detail: ItemDetail) => {
  const item = detail.item
  const body = item.body.length > bodyLimit ? `${item.body.slice(0, bodyLimit)}… (backlog.get b:${item.id} has the rest)` : item.body
  return [
    `The person mentioned backlog item b:${item.id}: ${item.title}`,
    `Column ${item.status}, priority ${item.priority}${item.tags.length === 0 ? '' : `, tags ${item.tags.join(', ')}`}.`,
    ...(body === '' ? [] : ['', body]),
  ].join('\n')
}

export const backlogMentions = Effect.fn('backlog mentions')(function* (get: (id: string) => Effect.Effect<ItemDetail, unknown>) {
  const handle = yield* KernelHandle

  const mentioned = (threadId: string) =>
    Effect.gen(function* () {
      const kernel = yield* handle.ready
      const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 200 })
      const ids = [
        ...new Set(
          page.messages.flatMap(message =>
            message.author.kind !== 'human'
              ? []
              : message.parts.flatMap(part =>
                  part._tag === 'Text'
                    ? Mentions.parse(part.text).flatMap(mention =>
                        mention.kind === 'backlog' || mention.kind === 'b' ? [mention.target.replace(/^b:/u, '')] : [],
                      )
                    : [],
                ),
          ),
        ),
      ].slice(0, maxMentioned)
      const items = yield* Effect.forEach(ids, id => Effect.option(get(id)))

      return items.flatMap((item): ReadonlyArray<Mentioned> =>
        Option.isNone(item) ? [] : [{ kind: 'mention', key: `backlog:${item.value.item.id}`, source: '@notrecode/backlog', text: itemText(item.value) }],
      )
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<Mentioned> => []))

  const contributions: ReadonlyArray<EachContribution> = [
    // Selected by id, as the skills plugin does: the item reaches the turn without the loop knowing what a backlog is.
    contributeEach({
      select: operation => operation.id === injectionOperationId,
      build: () => ({
        phase: 'finalize',
        name: 'backlog-mentions',
        map: (collected: ReadonlyArray<Mentioned>, input: { readonly threadId: string }) =>
          Effect.map(mentioned(input.threadId), found => [...collected, ...found]),
      }),
    }),
  ]
  return contributions
})
