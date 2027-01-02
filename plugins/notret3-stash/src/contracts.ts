import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * The prompt stash (t3code's prompt stash, `docs/user/composer.md`): a person's unsent composer drafts kept on the
 * server as a stack, the newest first. The page calls `composerStash.push` when the stash shortcut is pressed in a
 * non-empty message box and `composerStash.take` in an empty one; neither sends anything. Attachments travel as the
 * data URLs the composer already holds, so a restored draft is exactly the draft that was stashed.
 */

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** One attached file as the composer holds it before a send: enough to put it back in the message box. */
export const StashAttachment = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty({ message: 'an attachment needs a name' })).check(Schema.isMaxLength(256)),
  mediaType: Schema.String.check(Schema.isMaxLength(128)),
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  dataUrl: Schema.String,
  imageRef: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
})
export type StashAttachment = typeof StashAttachment.Type

/** One stashed draft, as it was left in the message box. Its text is the person's unsent words: confidential. */
export const StashEntry = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  text: Schema.String,
  attachments: Schema.Array(StashAttachment),
  createdAt: Millis,
})
export type StashEntry = typeof StashEntry.Type

/** Why a draft cannot be stashed: the message says what, the hint says the next step, neither quotes the words. */
export class ComposerStashInvalid extends Schema.TaggedError<ComposerStashInvalid>()('ComposerStashInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ComposerStashStorageFailure extends Schema.TaggedError<ComposerStashStorageFailure>()('ComposerStashStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const StashError = Schema.Union([ComposerStashInvalid, ComposerStashStorageFailure])

export const composerStashPush = defineOperation({
  id: 'composerStash.push',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  personOnly: {
    step: 'press Mod+S in the message box, or run `notre draft-stash push`',
    undo: 'take the draft back: press Mod+S in an empty message box, or run `notre draft-stash take`',
  },
  confidential: true,
  description:
    "Stashes the caller's own unsent composer draft and its attachments as the newest saved draft, so an empty message box can recall it later. The oldest saved draft is dropped once the stash holds its bound (`notret3-stash.maxEntries`). Only the person who typed the draft may call it: an agent acting for them is refused. Returns the stored draft and how many are now stashed; nothing is sent. Runs only when the user asked.",
  input: Schema.Struct({
    text: Schema.String.annotate({ description: 'The unsent draft text, kept exactly as typed.' }),
    attachments: Schema.Array(StashAttachment).annotate({ description: 'The attached files as data URLs, restored with the text.' }),
  }),
  output: Schema.Struct({ entry: StashEntry, count: Count }),
  error: StashError,
})

export const composerStashTake = defineOperation({
  id: 'composerStash.take',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  personOnly: {
    step: 'press Mod+S in an empty message box, or run `notre draft-stash take`',
    undo: 'stash the draft again: press Mod+S in the message box, or run `notre draft-stash push`',
  },
  confidential: true,
  description:
    "Takes the caller's own newest stashed draft out of the stash and returns it (with its attachments) for the message box, or `entry: null` when nothing is stashed. Only the person may call it: an agent acting for them is refused. Nothing is sent. Runs only when the user asked.",
  input: Schema.Struct({}),
  output: Schema.Struct({ entry: Schema.NullOr(StashEntry), count: Count }),
  error: StashError,
})

export const operations = [composerStashPush, composerStashTake] as const
