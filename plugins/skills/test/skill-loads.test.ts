import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { local } from '@notrecode/runtime'
import { type MessagePart, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Queue } from 'effect'
import { skillsLoaded } from '../src/contracts.ts'

const alice: Invocation = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'corr-alice' }
const agent: Invocation = {
  participant: { id: 'claude', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } },
  scope: {},
  correlationId: 'corr-run-1',
}

type ToolCallPart = Extract<MessagePart, { readonly _tag: 'ToolCall' }>

const toolCall = (callId: string, tool: string, input: ToolCallPart['input']): ToolCallPart => ({ _tag: 'ToolCall', callId, tool, input })

describe('skill loads', () => {
  it.live('records the skills Claude Code, Codex, the native agent and a person load, and nothing else', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-skill-loads-' })
      const home = path.join(root, 'home')
      const project = path.join(root, 'project')
      yield* fs.makeDirectory(path.join(home, 'skills', 'release-notes'), { recursive: true })
      yield* fs.makeDirectory(project, { recursive: true })
      yield* fs.writeFileString(path.join(home, 'skills', 'release-notes', 'SKILL.md'), '---\ndescription: Write release notes.\n---\nGroup by area.\n')
      const loads = yield* Queue.unbounded<string>()
      const recorder = definePlugin({
        id: 'loads-recorder',
        version: '0.0.0',
        setup: Effect.succeed([
          contribute(skillsLoaded).observe({
            name: 'collect',
            tap: event => (event._tag === 'Succeeded' ? Queue.offer(loads, `${event.input.by}:${event.input.name}`) : Effect.void),
          }),
        ]),
      })
      const seen = yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'loads' }).pipe(withInvocation(alice))
        const post = (parts: ReadonlyArray<MessagePart>, as: Invocation) =>
          kernel.invoke(messagesSend, { thread: thread.id, parts: [...parts] }).pipe(withInvocation(as))
        yield* post(
          [
            { _tag: 'Text', text: 'Loading the skills.' },
            toolCall('1', 'Skill', { skill: 'ask-council' }),
            toolCall('2', 'Skill', { skill: 'anthropic-skills:pdf' }),
            toolCall('3', 'shell', { command: ['bash', '-lc', "sed -n '1,200p' .agents/skills/adopt-from-reference/SKILL.md"] }),
            toolCall('4', 'Read', { file_path: '/repo/.agents/skills/adopt-from-reference/SKILL.md' }),
            toolCall('5', 'skills.get', { name: 'verify-notrecode' }),
            toolCall('6', 'Write', { file_path: '/repo/.agents/skills/new-one/SKILL.md', content: 'x' }),
            toolCall('7', 'Bash', { command: 'ls' }),
          ],
          agent,
        )
        yield* post([{ _tag: 'Text', text: '/release-notes for this week' }], alice)
        yield* post([{ _tag: 'Text', text: '/help me with @skill:release-notes' }], alice)

        const taken = yield* Effect.forEach(Array.from({ length: 6 }), () => Queue.take(loads))

        return { taken, left: yield* Queue.size(loads) }
      }).pipe(
        Effect.provide(
          local({ project, pluginLoad: 'off', plugins: [recorder] }).pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))),
          ),
        ),
      )

      assert.deepStrictEqual(
        [...seen.taken].sort(),
        ['agent:adopt-from-reference', 'agent:ask-council', 'agent:pdf', 'agent:verify-notrecode', 'human:release-notes', 'human:release-notes'],
        'one load per skill a message opened; a written SKILL.md, a plain command and an uninstalled /help are not loads',
      )
      assert.strictEqual(seen.left, 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
