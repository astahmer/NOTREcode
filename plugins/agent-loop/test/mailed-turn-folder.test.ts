import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { runsGet } from '@notrecode/runs'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { approvalsSetMode } from '@notrecode/tools-core/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { agentRun } from '../src/index.ts'
import { scratch, session } from './harness.ts'

const owner = withInvocation(human('local', { correlationId: 'owner' }))

/**
 * A turn started from a thread of another folder works in its own thread's folder, under that folder's approvals: the sender's folder and settings neither widen nor narrow what it may do. It is why a sender's settings
 * do not hold such a turn (`worksInThread`). The owner starts both here: who may start a turn is another guard's rule.
 */
describe('a turn started from another folder', () => {
  for (const open of ['sender', 'recipient'] as const)
    it.live(`writes in its own thread's folder, when only the ${open}'s folder lets every tool run`, () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.realPath(path.join(dirs.workspace, '..'))
        const folders = { sender: path.join(root, 'sender'), recipient: path.join(root, 'recipient') }
        yield* Effect.forEach(Object.values(folders), folder => fs.makeDirectory(folder))
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            approvals: { defaultMode: 'ask' },
            turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'new.txt', content: 'created' } }] }, { text: ['done'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(approvalsSetMode, { level: 'project', id: folders[open], mode: 'full-access' }).pipe(owner)
            const sender = yield* kernel.invoke(threadsCreate, { title: 'sender', project: folders.sender })
            const recipient = yield* kernel.invoke(threadsCreate, { title: 'recipient', project: folders.recipient })
            yield* kernel.invoke(messagesSend, { thread: recipient.id, parts: [{ _tag: 'Text', text: 'write the file' }] })
            const turn = yield* kernel
              .invoke(agentRun, { threadId: recipient.id, model: 'scripted/default', wait: true })
              .pipe(withInvocation(human('local', { scope: { project: folders.sender, thread: sender.id }, correlationId: 'mail' })))
            assert.strictEqual((yield* kernel.invoke(runsGet, { runId: turn.runId })).state, open === 'recipient' ? 'completed' : 'waitingApproval')
          }),
        )
        assert.strictEqual(yield* fs.exists(path.join(folders.recipient, 'new.txt')), open === 'recipient')
        assert.isFalse(yield* fs.exists(path.join(folders.sender, 'new.txt')))
        assert.isFalse(yield* fs.exists(path.join(dirs.workspace, 'new.txt')))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    )
})
