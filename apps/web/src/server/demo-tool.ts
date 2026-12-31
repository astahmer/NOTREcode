import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { invoke } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { notificationsTerminal } from '@notrecode/inbox/contracts'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { reviewsChanges } from '@notrecode/reviews/contracts'
import { Effect, Ref, Schema } from 'effect'

/** A journal of what the demo tool wrote, kept outside `setup` so it survives a kernel generation. */
const journal = Ref.makeUnsafe<ReadonlyArray<string>>([])

/**
 * The one tool the agent may call in the dev app. It is a real operation with a real `ask` guard, so the approval
 * card in the UI is the kernel's `ApprovalRequired`, not a UI invented state.
 */
const demoWrite = defineOperation({
  id: 'demo.write',
  kind: 'mutation',
  description: 'Appends a note to the demo journal. Runs only when the person asked; a human must approve the call.',
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({ written: Schema.String }),
})

/**
 * Stands in for a dev server printing a terminal notification escape (OSC 777): the same `notifications.terminal` call
 * the processes plugin makes, so the dev app can show a thread's unread badge without a real process.
 */
const demoNotify = defineOperation({
  id: 'demo.notify',
  kind: 'mutation',
  description: 'Records a notification from the demo dev server in the inbox, on the calling thread. Runs only when the person asked.',
  input: Schema.Struct({ title: Schema.String, body: Schema.String }),
  output: Schema.Struct({ recorded: Schema.Int }),
})

export const demoToolsPlugin = definePlugin({
  id: 'demo-tools',
  version: '1.0.0',
  operations: [demoWrite, demoNotify],
  setup: Effect.succeed([
    contribute(demoNotify).impl({
      name: 'inbox',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const thread = (yield* CurrentInvocation).scope.thread
          const recorded = yield* invoke(notificationsTerminal, {
            source: { kind: 'process', id: 'dev-server' },
            ...(thread === undefined ? {} : { thread }),
            notifications: [{ title: input.title, body: input.body }],
          }).pipe(Effect.orDie)

          return { recorded: recorded.items.length }
        }),
    }),
    contribute(demoWrite).impl({
      name: 'journal',
      strength: 'default',
      run: input =>
        Effect.as(
          Ref.update(journal, notes => [...notes, input.text]),
          { written: input.text },
        ),
    }),
    // A review shows the demo journal, one added line per note, once the demo tool wrote one; before that, what the run
    // really changed. Only when the reviews plugin is loaded (contributeEach skips an operation nobody registered).
    ...[
      exposeTools({
        name: 'demo-tools',
        entries: [
          { _tag: 'Internal', operation: demoWrite.id, reason: 'the dev app agent’s demo tool; its ask guard is the permission request card under test' },
          { _tag: 'Internal', operation: demoNotify.id, reason: 'stands in for a dev server’s terminal notification in the dev app' },
        ],
      }),
      contribute(reviewsChanges).around({
        name: 'journal',
        wrap: next => input =>
          Effect.flatMap(Ref.get(journal), notes =>
            notes.length === 0
              ? next(input)
              : Effect.succeed({
                  source: 'tool-calls' as const,
                  truncated: false,
                  files: [
                    {
                      path: 'JOURNAL.md',
                      oldPath: null,
                      status: 'modified' as const,
                      additions: notes.length,
                      deletions: 0,
                      binary: false,
                      hunks: [
                        {
                          header: `@@ -0,0 +1,${notes.length} @@`,
                          oldStart: 0,
                          oldLines: 0,
                          newStart: 1,
                          newLines: notes.length,
                          lines: notes.map((text, index) => ({ kind: 'add' as const, text, oldLine: null, newLine: index + 1 })),
                        },
                      ],
                    },
                  ],
                }),
          ),
      }),
    ].map(contribution => contributeEach({ select: operation => operation.id === contribution.operationId, build: () => contribution.spec })),
    contribute(demoWrite).admit({
      name: 'ask-before-write',
      guard: () => Effect.succeed(Verdict.ask('demo.write appends to the demo journal; approve this call to let the turn continue.')),
    }),
  ]),
})
