import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { projectsAdd } from '@notrecode/threads/projects'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect, FileSystem, Schema } from 'effect'
import { agentContext, agentsList } from '../src/index.ts'
import { Mentions } from '@notrecode/runtime-contracts/mention-tokens'
import { scratch, session } from './harness.ts'

const ResolvedIdentity = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ agent: Schema.Struct({ identity: Schema.String }) })) })

describe('the `@` mention grammar', () => {
  it('reads the three kinds, the way a composer writes them', () => {
    const text = 'look at @file:src/main.ts and @thread:t1 and @agent:reviewer please'
    assert.deepStrictEqual(Mentions.parse(text), [
      { kind: 'file', target: 'src/main.ts' },
      { kind: 'thread', target: 't1' },
      { kind: 'agent', target: 'reviewer' },
    ])
  })

  it("reads a plugin's own kind, and ignores an empty target, a mail address and a kind that is not a name", () => {
    assert.deepStrictEqual(Mentions.parse('@file: and @note:x and mail me at a@b.c and @Nope:y'), [{ kind: 'note', target: 'x' }])
  })

  it('keeps a mention inside a sentence and drops duplicates', () => {
    assert.deepStrictEqual(Mentions.parse('(@file:a.ts) then @file:a.ts'), [{ kind: 'file', target: 'a.ts' }])
  })

  it('finds every token where it stands, repeats included', () => {
    const text = '(@file:a%20b.ts) and @thread:t1, then @file:a%20b.ts'
    const spans = Mentions.spans(text)
    assert.deepStrictEqual(
      spans.map(span => ({ kind: span.kind, target: span.target, written: text.slice(span.start, span.end) })),
      [
        { kind: 'file', target: 'a b.ts', written: '@file:a%20b.ts' },
        { kind: 'thread', target: 't1', written: '@thread:t1' },
        { kind: 'file', target: 'a b.ts', written: '@file:a%20b.ts' },
      ],
    )
    assert.deepStrictEqual(Mentions.spans('mail a@b.c and @file:'), [])
  })

  it('writes the token a composer inserts', () => {
    assert.strictEqual(Mentions.token({ kind: 'file', target: 'src/a b.ts' }), '@file:src/a%20b.ts')
    assert.deepStrictEqual(Mentions.parse(Mentions.token({ kind: 'thread', target: 'x' })), [{ kind: 'thread', target: 'x' }])
  })
})

describe('the query a composer completes', () => {
  it('follows the at-sign being typed', () => {
    assert.strictEqual(Mentions.queryOf('see @src/ma'), 'src/ma')
    assert.strictEqual(Mentions.queryOf('@'), '')
    assert.strictEqual(Mentions.queryOf('ask @file:src/main.ts done'), null)
    assert.strictEqual(Mentions.queryOf('write to a@b.c'), null)
  })

  it('splits the kind from the target', () => {
    assert.strictEqual(Mentions.targetOf('file:src/x.ts'), 'src/x.ts')
    assert.strictEqual(Mentions.targetOf('src/x'), 'src/x')
  })

  it('replaces what is being typed with the picked token', () => {
    assert.strictEqual(Mentions.replace({ text: 'see @src/ma', mention: { kind: 'file', target: 'src/main.ts' }, tail: ' ' }), 'see @file:src/main.ts ')
    assert.strictEqual(Mentions.replace({ text: 'see @', mention: { kind: 'agent', target: 'reviewer' }, tail: ' ' }), 'see @agent:reviewer ')
    assert.strictEqual(Mentions.replace({ text: 'nothing', mention: { kind: 'thread', target: 't1' }, tail: ' ' }), 'nothing@thread:t1 ')
  })
})

describe('the agent loop resolves what a composer mentions', () => {
  it.live(
    'puts a mentioned file, thread and agent into the newest user message',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(dirs.file('src'))
        yield* dirs.write('src/main.ts', 'export const answer = 42\n')
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: 'scripted/default' }, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'target thread' })
            const here = yield* kernel.invoke(threadsCreate, { title: 'where it is mentioned' })
            const agent = (yield* kernel.invoke(agentsList, {}))[0]
            assert.isDefined(agent)
            yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [{ _tag: 'Text', text: 'the other thread answers 7' }],
            })
            yield* kernel.invoke(messagesSend, {
              thread: here.id,
              parts: [{ _tag: 'Text', text: 'read @file:src/main.ts then @thread:' + thread.id + ' and ask @agent:' + (agent?.id ?? '') }],
            })
            const context = yield* kernel.invoke(agentContext, { threadId: here.id })
            const last = context.messages.at(-1)
            assert.strictEqual(last?.role, 'user')
            const text = last !== undefined && last.role === 'user' ? last.content : ''
            assert.include(text, 'read @file:src/main.ts then')
            assert.include(text, 'export const answer = 42')
            assert.include(text, thread.title)
            assert.include(text, 'agent.delegate')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Booting a whole runtime profile takes about two seconds on a loaded machine.
    20_000,
  )

  it.live(
    'resolves an agent mentioned by its identity (D102): this installation’s to its agent and how to reach its live run, another’s named as such',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: 'scripted/default' }, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const agent = (yield* kernel.invoke(agentsList, {}))[0]
            assert.isDefined(agent)
            const handle = agent?.id ?? ''
            // The identity the participants plugin gives this handle (M33): `agent:<handle>@<this installation's did>`.
            const resolved = yield* kernel.invokeEncoded('participants.resolve', { ids: [`agent:${handle}`] })
            const answer = yield* Schema.decodeUnknownEffect(ResolvedIdentity)(resolved)
            const identity = String(answer.profiles[0]?.agent.identity)
            const did = identity.slice(`agent:${handle}@`.length)
            assert.match(did, /^did:/u)
            const thread = yield* kernel.invoke(threadsCreate, { title: 'mentions an agent by identity' })
            const mine = Mentions.token({ kind: 'agent', target: `${handle}@${did}` })
            const theirs = Mentions.token({ kind: 'agent', target: `${handle}@did:key:z6Mkpeer` })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: `ask ${mine} and ${theirs}` }] })
            const context = yield* kernel.invoke(agentContext, { threadId: thread.id })
            const last = context.messages.at(-1)
            const text = last !== undefined && last.role === 'user' ? last.content : ''
            assert.include(text, `${mine} "`, 'this installation’s identity resolves to its agent')
            assert.include(text, `identity agent:${handle}@${did}`)
            assert.include(text, `agent.delegate with agent: "${handle}"`)
            assert.notInclude(text, `${mine} — no agent with this id`)
            assert.include(text, `${theirs} — an agent of another installation`)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    "puts a mentioned project's name, folder and thread count into the message, and says when no project has that folder",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: 'scripted/default' }, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const project = yield* kernel.invoke(projectsAdd, { path: dirs.workspace })
            const thread = yield* kernel.invoke(threadsCreate, { title: 'mentions a project' })
            const named = Mentions.token({ kind: 'project', target: project.path })
            const unknown = Mentions.token({ kind: 'project', target: `${project.path}-gone` })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: `compare ${named} with ${unknown}` }] })
            const context = yield* kernel.invoke(agentContext, { threadId: thread.id })
            const last = context.messages.at(-1)
            const text = last !== undefined && last.role === 'user' ? last.content : ''
            assert.include(text, `${named} "${project.name}" — the project folder ${project.path}`)
            assert.include(text, `${unknown} — no project with this folder; list them with projects.list.`)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Booting a whole runtime profile takes about two seconds on a loaded machine.
    20_000,
  )

  it.live(
    'snapshots a mention once per message: an edited file moves no bytes and a reminder never steals the block',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(dirs.file('src'))
        yield* dirs.write('src/main.ts', 'export const answer = 1\n')
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: 'scripted/default' }, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'snapshot' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'read @file:src/main.ts' }] })
            const first = yield* kernel.invoke(agentContext, { threadId: thread.id })
            const mentionText = first.messages.at(-1)?.role === 'user' ? first.messages.at(-1)?.content : ''
            assert.include(mentionText, 'export const answer = 1')

            // The file changes, and a reminder lands after the person's message: the snapshot and its placement stay.
            yield* dirs.write('src/main.ts', 'export const answer = 2\n')
            const reminder = withInvocation({ participant: { id: 'agent-loop/context-injection', kind: 'service' }, scope: {}, correlationId: 'reminder' })
            yield* kernel
              .invoke(messagesSend, {
                thread: thread.id,
                parts: [
                  { _tag: 'Text', text: '<system-reminder>\nremembered\n</system-reminder>' },
                  {
                    _tag: 'Extension',
                    kind: 'agent-loop.context-injection',
                    data: { agent: 'agent:default', changed: [{ kind: 'memory', key: 'digest', text: 'note', source: 'agent-loop/memory' }], removed: [] },
                  },
                ],
              })
              .pipe(reminder)
            const second = yield* kernel.invoke(agentContext, { threadId: thread.id })
            const person = second.messages.find(message => message.role === 'user' && message.content.startsWith('read @file'))
            const reminderMessage = second.messages.at(-1)
            assert.isDefined(person)
            assert.include(person?.role === 'user' ? person.content : '', 'export const answer = 1', 'the snapshot keeps the bytes sent on the first step')
            assert.notInclude(person?.role === 'user' ? person.content : '', 'export const answer = 2')
            assert.strictEqual(reminderMessage?.role, 'user')
            assert.notInclude(reminderMessage?.role === 'user' ? reminderMessage.content : '', 'Referenced mentions')
            assert.strictEqual(second.messages.length, 2, 'only the person message grew its block')
            assert.deepStrictEqual(second.messages[0], first.messages[0], 'the frozen prefix stays byte-identical across steps')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'resolves a missing file to a path reference with what to do next',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: 'scripted/default' }, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'missing' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: '@file:nope/gone.ts what is this?' }] })
            const context = yield* kernel.invoke(agentContext, { threadId: thread.id })
            const last = context.messages.at(-1)
            const text = last !== undefined && last.role === 'user' ? last.content : ''
            assert.include(text, 'nope/gone.ts')
            assert.include(text, 'fs.glob')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})
