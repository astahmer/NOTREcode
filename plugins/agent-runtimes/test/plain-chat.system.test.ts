import { assert, describe } from '@effect/vitest'
import { agentRun } from '@maocode/agent-loop'
import { Kernel } from '@maocode/kernel'
import { messagesSend, threadsCreate, threadsSetProject } from '@maocode/threads/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { claudeCodeAgentId } from '../src/index.ts'
import { live, messagesOf, scratch, session, spawns, textOf } from './harness.ts'

/**
 * A plain chat (a thread started with no folder) whose agent is a CLI. Its workspace refuses to name a folder, so the
 * server's own folder is never used; the CLI runs in a private, empty directory of the chat's own instead, and a folder
 * picked later (`threads.setProject`) is where the next turn runs.
 */
describe('a plain chat on a CLI agent', () => {
  live(
    'runs the CLI in the chat’s own directory, never the server’s folder, and moves to a folder picked later',
    () =>
      Effect.flatMap(scratch, dirs =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const chats = path.join(dirs.home, 'chats')
          yield* session(
            { ...dirs, mode: 'claude', plainChatRoot: chats },
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'a plain chat', folder: 'none' })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'hello' }] })
              const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: claudeCodeAgentId, wait: true })
              assert.strictEqual(first.state, 'completed', 'the turn runs instead of asking for a folder')
              const own = path.join(chats, thread.id)
              assert.include(textOf(yield* messagesOf(thread.id)), `cwd:${own} `, 'the CLI ran in the chat’s own directory')
              assert.isTrue(yield* fs.exists(own))
              assert.notInclude(textOf(yield* messagesOf(thread.id)), `cwd:${dirs.workspace} `, 'never in the server’s folder')

              // Picking a folder moves the next turn there.
              yield* kernel.invoke(threadsSetProject, { thread: thread.id, project: dirs.workspace })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'again' }] })
              const second = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: claudeCodeAgentId, wait: true })
              assert.strictEqual(second.state, 'completed')
              assert.include(textOf(yield* messagesOf(thread.id)), `cwd:${dirs.workspace} `, 'the picked folder runs the next turn')
            }),
          )
        }),
      ),
    spawns(2),
  )
})
