import type { LocalDraft } from '@notrecode/web-plugin/draft-annotations'
import { Schema } from 'effect'
import { setup } from 'xstate/fsm'

/**
 * One draft annotation between the person and the server, as an XState v6 FSM: which of the two wins at each point.
 *
 * - `saving`: a write is on its way or about to be. An edit only changes the words to reach; whoever sends (`local-drafts.ts`)
 *   sends one write at a time and goes on until the server holds the last ones.
 * - `kept`: the server answered with those words, and its list has not shown them yet.
 * - `failed`: the last write failed. An edit or a retry sends the newest words.
 * - `removing`: deleted here, from any state, also while a write is on its way: hidden, and no answer brings it back.
 * - `gone`: no longer on the server. Remembered, so a list read before that never shows it again.
 */

const Context = Schema.Struct({
  comment: Schema.String,
  /** The server's id, once an answer named it. */
  serverId: Schema.NullOr(Schema.String),
  /** Changed here since the server last held the same words: then these win over the ones it holds. */
  edited: Schema.Boolean,
  error: Schema.String,
})

const draftMachine = setup({
  schemas: {
    context: Schema.toStandardSchemaV1(Context),
    events: {
      edit: Schema.toStandardSchemaV1(Schema.Struct({ comment: Schema.String })),
      retry: Schema.toStandardSchemaV1(Schema.Struct({})),
      remove: Schema.toStandardSchemaV1(Schema.Struct({})),
      /** The add was answered: the server holds the draft with `comment`, this page's or another one's. */
      added: Schema.toStandardSchemaV1(Schema.Struct({ id: Schema.String, comment: Schema.String })),
      /** The edit to `comment` was answered. */
      updated: Schema.toStandardSchemaV1(Schema.Struct({ comment: Schema.String })),
      refused: Schema.toStandardSchemaV1(Schema.Struct({ error: Schema.String })),
      /** The server does not hold it any more: deleted, here or elsewhere, or taken by a message. */
      missing: Schema.toStandardSchemaV1(Schema.Struct({})),
    },
  },
}).createFSM({
  id: 'annotations.draft',
  context: { comment: '', serverId: null, edited: false, error: '' },
  initial: 'saving',
  states: {
    saving: {
      on: {
        edit: ({ event }) => ({ context: { comment: event.comment, edited: true } }),
        added: ({ context, event }) =>
          context.edited && context.comment !== event.comment
            ? { context: { serverId: event.id } }
            : { target: 'kept', context: { serverId: event.id, comment: event.comment, edited: false } },
        updated: ({ context, event }) => (context.comment === event.comment ? { target: 'kept', context: { edited: false } } : { context: {} }),
        refused: ({ event }) => ({ target: 'failed', context: { error: event.error } }),
        remove: { target: 'removing' },
        missing: { target: 'gone' },
      },
    },
    kept: {
      on: {
        edit: ({ event }) => ({ target: 'saving', context: { comment: event.comment, edited: true } }),
        remove: { target: 'removing' },
      },
    },
    failed: {
      on: {
        edit: ({ event }) => ({ target: 'saving', context: { comment: event.comment, edited: true, error: '' } }),
        retry: { target: 'saving', context: { error: '' } },
        remove: { target: 'removing', context: { error: '' } },
      },
    },
    removing: { on: { missing: { target: 'gone' } } },
    gone: {},
  },
})

type DraftEvent = Parameters<typeof draftMachine.transition>[1]

/** `draft` after `event`; the same object when the event changes nothing where the draft is. */
export const stepDraft = (draft: LocalDraft, event: DraftEvent): LocalDraft => {
  const context = { comment: draft.comment, serverId: draft.serverId, edited: draft.edited, error: draft.error }
  const [next] = draftMachine.transition({ status: 'active', value: draft.state, context, output: undefined, error: undefined }, event)
  return next.value === draft.state && next.context === context ? draft : { ...draft, ...next.context, state: next.value }
}
