import { Caller, Confirm, defineCliCommand, failure, Output, render } from '@notrecode/cli-plugin'
import { Effect, Schema } from 'effect'
import { checkpointsRewind } from '../contracts.ts'
import { rewindLines } from '../rewind-lines.ts'

/** Neither flag means both: "undo the turn" is the files and the conversation together. */
const rewind = Effect.fn('checkpoints rewind')(function* (options: {
  readonly checkpointId: string
  readonly files: boolean
  readonly conversation: boolean
  readonly yes: boolean
}) {
  const caller = yield* Caller
  const confirm = yield* Confirm
  const out = yield* Output
  const both = !options.files && !options.conversation
  const files = both || options.files
  const conversation = both || options.conversation
  const parts = [files ? 'files' : undefined, conversation ? 'messages' : undefined].filter(part => part !== undefined).join(' and ')
  const accepted = yield* confirm({
    yes: options.yes,
    question: `Rewind the ${parts} to checkpoint ${options.checkpointId}? Files written after it are deleted.`,
    unattended: {
      message: `rewinding ${options.checkpointId} deletes later work and needs confirmation`,
      hint: `Re-run with --yes, or look first with \`notre checkpoints diff ${options.checkpointId}\`.`,
    },
  })
  if (!accepted)
    return yield* failure('rewind stopped; nothing changed', `\`notre checkpoints diff ${options.checkpointId}\` shows what a rewind would restore or delete.`)
  const result = yield* caller.invoke(checkpointsRewind, { checkpointId: options.checkpointId, files, conversation, confirm: true })
  yield* render(
    result,
    Effect.gen(function* () {
      for (const line of rewindLines(result)) yield* out.line(line)
      // A fork is where the work continues: name it, and the list that keeps the other points reachable.
      if (result.conversation !== null)
        yield* out.status(
          `next: \`notre chat ${result.conversation.threadId}\` continues in the fork; \`notre checkpoints list ${result.conversation.sourceThreadId}\` still has every point of the source thread.`,
        )
    }),
  )
})

export const checkpointsRewindCommand = defineCliCommand({
  args: Schema.Struct({
    checkpoint: Schema.String.annotate({ description: 'Checkpoint id from `notre checkpoints list`.' }),
  }),
  flags: Schema.Struct({
    files: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Restore the files only (default: files and messages).' })),
    conversation: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Fork the thread at the checkpoint only (default: files and messages).' })),
    yes: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Rewind without asking; required without a terminal.' })),
  }),
  run: ({ args, flags }) =>
    rewind({ checkpointId: args.checkpoint, files: flags.files ?? false, conversation: flags.conversation ?? false, yes: flags.yes ?? false }),
})
