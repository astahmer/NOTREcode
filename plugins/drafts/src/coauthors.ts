import { Option, Schema } from 'effect'

/**
 * The `Extension` part a message sent from a shared composer carries when other people typed words it still holds
 * (multiplayer M41, D109): who they are, so the timeline can say "Sent by Sam · with Lee". The drafts plugin is the only
 * one that knows who typed which characters, so it adds the part to `messages.send` itself, from the claim of the
 * revision sent, and drops one a caller wrote: a co-author is derived, never declared.
 *
 * A module of its own, with no Yjs and no store, so the timeline reads the part without loading the drafts plugin.
 * An agent never reads it: a prompt is built from the Text parts.
 */
export const draftCoauthorsKind = 'drafts.coauthors'

/** One co-author, as the invocation named them when they typed: an installation id for a person reached over a peer. */
export const DraftCoauthor = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  installation: Schema.optionalKey(Schema.String),
})
export type DraftCoauthor = typeof DraftCoauthor.Type

export const DraftCoauthors = Schema.Struct({ people: Schema.Array(DraftCoauthor) })
export type DraftCoauthors = typeof DraftCoauthors.Type

const decodeCoauthors = Schema.decodeUnknownOption(DraftCoauthors)

/** The co-authors one message's parts record, none when it carries no such part or one this version cannot read. */
const of = (parts: ReadonlyArray<{ readonly _tag: string; readonly kind?: string; readonly data?: unknown }>): ReadonlyArray<DraftCoauthor> =>
  parts.flatMap(part =>
    part._tag === 'Extension' && part.kind === draftCoauthorsKind
      ? Option.match(decodeCoauthors(part.data), { onNone: () => [], onSome: found => found.people })
      : [],
  )

export const DraftCoauthorParts = { of } as const
