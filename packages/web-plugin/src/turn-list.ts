import { Schema } from 'effect'

/**
 * One turn as a thread panel's rail counts it (`apps/web` `turnsOf`): a message a person sent, and what answered it until
 * the next one. The panel publishes the rail's own list here, so a view that jumps to a turn lists exactly the turns its
 * rail draws instead of counting the messages again (one concern, one system: the rail already groups them).
 */
export const TurnRef = Schema.Struct({
  /** The timeline row that opened the turn (`turnRowId`, scoped to its panel): what a jump scrolls to. */
  elementId: Schema.String,
  /** The person's words, one line, clipped, as the rail's card names the turn. */
  title: Schema.String,
  /** The start of what answered it, clipped, `''` while nothing did. */
  preview: Schema.String,
  /** What the turn did, in DSH's words: `Edited files`, `Ran commands`, `Used tools`, `Answered`, `Error`, `Asked a question`. */
  kind: Schema.String,
})
export type TurnRef = typeof TurnRef.Type

/** The element id of the timeline row that opened the turn at `seq`, before its panel scopes it. */
export const turnRowId = (seq: number): string => `turn-${String(seq)}`

/** The rail's name for a person's message that carried no words (files or a command alone). */
const unnamed = 'User message'

/**
 * What a jump list calls a turn: the person's words, or the start of what answered a message that carried none. A turn
 * whose answer is still empty keeps the rail's name, so a row is never blank.
 */
export const turnName = (turn: TurnRef): string => (turn.title === unnamed && turn.preview !== '' ? turn.preview : turn.title)

/** The turns each thread panel drew last, by thread id. */
const byThread = new Map<string, ReadonlyArray<TurnRef>>()

/**
 * The turns a thread panel publishes for its own islands: the composer's statistics popover lists them and jumps to one
 * (`plugins/usage` `thread-meter`). Keyed by thread id, not one page-wide value, so two thread tabs never read
 * each other's turns. A panel draws on every update, and a reader takes the list when it opens, so a write needs no
 * diffing.
 */
export const turnList = {
  /** The turns the panel showing `thread` drew last, oldest first as the rail draws them; empty before its first draw. */
  of: (thread: string): ReadonlyArray<TurnRef> => byThread.get(thread) ?? [],
  /** Publishes what that panel's rail counts now. */
  publish: ({ thread, turns }: { readonly thread: string; readonly turns: ReadonlyArray<TurnRef> }): void => {
    byThread.set(thread, turns)
  },
}
