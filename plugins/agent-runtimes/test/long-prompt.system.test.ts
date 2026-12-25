import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Path } from 'effect'
import { live, messagesOf, spawns, textOf, threadWith, withSession } from './harness.ts'

/** The CLIs that take their prompt as a launch argument. Command Code, whose account is a key, has its case in its own file. */
const onTheCommandLine = ['codex', 'pi', 'copilot', 'vibe', 'antigravity'] as const

describe.concurrent('a message longer than a command line', () => {
  // Owner 2026-12-24: "allow any size". Linux refuses one argument of 128 KiB and macOS a command line of 1 MiB.
  for (const agent of onTheCommandLine)
    live(
      `reaches ${agent} whole, in a file that is removed after the turn`,
      () =>
        withSession(agent, dirs =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            const text = `${'x'.repeat(2_000_000)}<the end>`
            const threadId = yield* threadWith(text)
            const run = yield* kernel.invoke(agentRun, { threadId, agent, wait: true })
            assert.strictEqual(run.state, 'completed')
            const answer = (yield* messagesOf(threadId)).slice(1)
            assert.include(textOf(answer), `prompt:[from file, ${text.length} characters, ends with xxx<the end>]`)
            assert.isFalse(yield* fs.exists(path.join(dirs.workspace, '.tmp', 'notrecode-prompt', run.runId)))
          }),
        ),
      spawns(1),
    )
})
