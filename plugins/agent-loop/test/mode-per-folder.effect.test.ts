import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { agent, human as asHuman } from '@notrecode/kernel-test/invocation'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { threadsCreate } from '@notrecode/threads/contracts'
import { approvalsGetMode, approvalsSetMode } from '@notrecode/tools-core/contracts'
import { Effect, Exit } from 'effect'
import { agentMode } from '../src/index.ts'
import { scratch, session } from './harness.ts'

/**
 * Settings `agent-loop.rememberModePerFolder` and `agent-loop.modeByFolder`: a person's permission mode change is
 * remembered for the folder the thread records, so a new thread there starts with it. Plan mode and Bypass permissions
 * are never remembered, an agent's change is never written, and the setting off writes nothing.
 */

const person = (thread?: string) => withInvocation(asHuman('alice', { scope: thread === undefined ? {} : { thread }, correlationId: 'mode-by-folder' }))

const asAgent = (thread: string) => withInvocation(agent('agent:bot', { scope: { thread }, correlationId: 'mode-by-folder-agent' }))

const modeByFolder = (kernel: typeof Kernel.Service) =>
  kernel.invoke(configResolve, { key: 'agent-loop.modeByFolder' }).pipe(Effect.map(resolved => resolved.value))

describe('the permission mode remembered per folder', () => {
  it.live(
    'a person’s mode is remembered for the folder, a new thread there starts with it, and Plan, Bypass permissions and an agent’s change are never written',
    () =>
      Effect.scoped(
        Effect.provide(
          Effect.gen(function* () {
            const dirs = yield* scratch
            yield* session(
              {
                home: dirs.home,
                workspace: dirs.workspace,
                config: true,
                approvals: { defaultMode: 'ask' },
                agentLoop: { agents: [{ id: 'strict', approvalMode: 'ask' }] },
                turns: [],
              },
              Effect.gen(function* () {
                const kernel = yield* Kernel
                const first = yield* kernel.invoke(threadsCreate, { title: 'first', project: dirs.workspace })
                const folder = first.project ?? ''
                assert.notStrictEqual(folder, '', 'the thread records its folder')

                yield* kernel.invoke(approvalsSetMode, { level: 'thread', id: first.id, mode: 'auto-edit' }).pipe(person(first.id))
                assert.deepStrictEqual(yield* modeByFolder(kernel), { [folder]: 'auto-edit' }, 'the person’s change is written for the folder')

                const second = yield* kernel.invoke(threadsCreate, { title: 'second', project: folder })
                assert.deepStrictEqual(
                  yield* kernel.invoke(approvalsGetMode, { thread: second.id }),
                  { mode: 'auto-edit', source: 'project' },
                  'a new thread in the folder starts with the remembered mode',
                )
                assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, { project: folder }), { mode: 'auto-edit', source: 'project' })

                // Unless the thread’s agent names one (`approvalMode: 'ask'` still asks before every change).
                const strict = yield* kernel.invoke(threadsCreate, { title: 'strict', project: folder })
                yield* kernel
                  .invokeEncoded('config.set', { key: 'agent-loop.agent', value: 'strict', scope: 'thread', thread: strict.id })
                  .pipe(person(strict.id))
                assert.deepStrictEqual(
                  yield* kernel.invoke(approvalsGetMode, { thread: strict.id }),
                  { mode: 'ask', source: 'default' },
                  'the agent’s own ask mode wins over the folder memory',
                )

                // Plan mode is never remembered.
                yield* kernel.invoke(agentMode, { threadId: second.id, mode: 'plan' }).pipe(person(second.id))
                assert.deepStrictEqual(yield* modeByFolder(kernel), { [folder]: 'auto-edit' }, 'Plan is not written')

                // Bypass permissions (full-access) is never remembered.
                yield* kernel.invoke(approvalsSetMode, { level: 'thread', id: second.id, mode: 'full-access' }).pipe(person(second.id))
                assert.deepStrictEqual(yield* modeByFolder(kernel), { [folder]: 'auto-edit' }, 'Bypass permissions is not written')

                // A change an agent makes is refused and never written.
                const refused = yield* kernel.invoke(approvalsSetMode, { level: 'thread', id: second.id, mode: 'ask' }).pipe(asAgent(second.id), Effect.exit)
                assert.isTrue(Exit.isFailure(refused), 'an agent cannot change the permission mode')
                assert.deepStrictEqual(yield* modeByFolder(kernel), { [folder]: 'auto-edit' }, 'an agent’s change is not written')

                // With the setting off, nothing is written.
                yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.rememberModePerFolder', value: false, scope: 'installation' }).pipe(person())
                const third = yield* kernel.invoke(threadsCreate, { title: 'third', project: folder })
                yield* kernel.invoke(approvalsSetMode, { level: 'thread', id: third.id, mode: 'ask' }).pipe(person(third.id))
                assert.deepStrictEqual(yield* modeByFolder(kernel), { [folder]: 'auto-edit' }, 'setting off writes nothing')
              }),
            )
          }),
          NodeServices.layer,
        ),
      ),
    60_000,
  )
})
