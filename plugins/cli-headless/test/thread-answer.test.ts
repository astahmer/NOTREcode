import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { local } from '@notrecode/runtime'
import { onlyBuiltins } from '@notrecode/runtime/testing'
import { type Message, messagesList, threadsCreate, threadsExport, threadsImport } from '@notrecode/threads/contracts'
import { ConfigProvider, Effect, FileSystem, Layer } from 'effect'
import { answerFromThread } from '../src/cli/thread-answer.ts'

const startedAt = 1_700_000_000_000

/** 600 older messages, more than one page of `messages.list`, then the turn: the prompt and two answers of the agent. */
const messagesOf = (thread: string): ReadonlyArray<Message> =>
  Array.from({ length: 603 }, (_, n) => {
    const seq = n + 1
    return {
      id: `m${seq}`,
      thread,
      seq,
      parts: [{ _tag: 'Text', text: seq <= 600 ? `old ${seq}` : seq === 601 ? 'the prompt' : `answer ${seq - 601}` }],
      author: seq === 601 ? { id: 'alice', kind: 'human', installation: null } : { id: 'claude', kind: 'agent', installation: null },
      onBehalfOf: null,
      correlationId: seq <= 600 ? 'before' : 'turn',
      at: seq <= 600 ? startedAt - 601 + seq : startedAt + seq,
    }
  })

describe('the answer of an external agent', () => {
  it.live('a turn at the end of a long thread is answered with its own messages, oldest first', () =>
    Effect.gen(function* () {
      const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-thread-answer-' })
      const booted = onlyBuiltins(['threads'])
      const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
      const runtime = local({ project: null, pluginLoad: 'off', builtins: booted.entries, plugins: [] }).pipe(Layer.provide(environment))
      yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const { id } = yield* kernel.invoke(threadsCreate, { title: 'long' })
        const document = yield* kernel.invoke(threadsExport, { threadId: id })
        const long = yield* kernel.invoke(threadsImport, { document: { ...document, messages: messagesOf(id) }, asNew: true })
        assert.strictEqual(yield* answerFromThread(input => kernel.invoke(messagesList, input), long.id, startedAt), 'answer 1\nanswer 2')
      }).pipe(withInvocation(human('alice')), Effect.scoped, Effect.provide(runtime), booted.named)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
