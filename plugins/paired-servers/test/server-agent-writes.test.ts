import { agentRun, agentSteer } from '@notrecode/agent-loop/contracts'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabaseFile } from '@notrecode/storage-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList, messagesSend, threadsCreate, threadsGet, threadsList } from '@notrecode/threads/contracts'
import { projectsAdd, projectsList } from '@notrecode/threads/projects'
import { layerStaticTokens, serve } from '@notrecode/transport'
import { Effect, FileSystem, Layer, Schema } from 'effect'
import { Socket } from 'effect/socket'
import { webOpen, webServerInvoke, webServerStart } from '../src/contracts.ts'
import { pairedServersPlugin } from '../src/plugin.ts'

/** Who a message on a paired server is by: the person for their own words, the agent for an agent's. Two real servers. */

const token = 'paired-owner-token'
const alias = 'secret:SERVER_B'
const owner = human('owner')
const agent: Invocation = { ...owner, participant: { id: 'agent:helper', kind: 'agent', onBehalfOf: owner.participant } }
const webSignIn = defineOperation({
  id: 'web.signIn',
  kind: 'mutation',
  description: 'Signs in.',
  input: Schema.Struct({}),
  output: Schema.Struct({ link: Schema.String, expiresAt: Schema.Number }),
})
/** The other two ways a project there is set up; its workspaces plugin is not loaded. */
const projectWrites = ['projects.clone', 'workspaces.startDefault'].map(id =>
  defineOperation({ id, kind: 'mutation', description: 'Sets up a project.', input: Schema.Struct({}), output: Schema.Null }),
)
/** The turns of a server without its models: who asked for each. */
const turns = (asked: Array<string>) => {
  const note = (operation: string) =>
    Effect.map(CurrentInvocation, caller => {
      asked.push(`${operation} ${caller.participant.kind} ${caller.participant.id}`)
    })
  return definePlugin({
    id: 'turns',
    version: '0.1.0',
    operations: [agentRun, agentSteer, webSignIn, ...projectWrites],
    setup: Effect.succeed([
      contribute(agentRun).impl({ name: 'turns', run: () => Effect.as(note('run'), { runId: 'r1', started: true, state: 'running' as const }) }),
      contribute(agentSteer).impl({ name: 'turns', run: input => Effect.as(note('steer'), { runId: input.runId, delivered: 'next-step' as const }) }),
      contribute(projectsAdd).admit({ name: 'turns', guard: () => Effect.as(note('projects.add'), Verdict.allow) }),
      ...projectWrites.map(write => contribute(write).impl({ name: 'turns', run: () => Effect.as(note(write.id), null) })),
      contribute(webSignIn).impl({ name: 'turns', run: () => Effect.as(note('login'), { link: 'http://b.test/#login=abc', expiresAt: 1 }) }),
    ]),
  })
}
/** An agent's mail, as the mail plugin posts it. */
const mail: Invocation = { ...owner, participant: { id: 'mail:agent:helper', kind: 'automation', onBehalfOf: agent.participant } }

/** A call in the person's name that somebody else makes. */
const inTheirName: Invocation = { ...owner, participant: { ...owner.participant, onBehalfOf: owner.participant } }

/** What a server from before the caller's name existed sees: the address without it. */
const olderServer = Layer.succeed(Socket.WebSocketConstructor, (url: string) => {
  const address = new URL(url)
  address.searchParams.delete('caller')
  return new WebSocket(address)
})

const paired = (options: { readonly older?: boolean; readonly ownerToken?: boolean } = {}) =>
  Effect.gen(function* () {
    const kernelOn = (name: string, plugins: Parameters<typeof makeKernelWithBus>[0]) =>
      Effect.gen(function* () {
        const database = yield* Layer.build(SqlitePlatform.node({ filename: yield* temporaryDatabaseFile(`${name}.db`) }))
        return yield* makeKernelWithBus([threadsPlugin, ...plugins]).pipe(Effect.provideContext(database))
      })
    const asked: Array<string> = []
    const b = yield* kernelOn('b', [turns(asked)])
    const server = yield* serve({
      expose: [
        threadsCreate.id,
        messagesSend.id,
        messagesList.id,
        agentRun.id,
        agentSteer.id,
        webSignIn.id,
        projectsAdd.id,
        projectsList.id,
        ...projectWrites.map(write => write.id),
      ],
    }).pipe(
      Effect.provideService(Kernel, b),
      Effect.provide(layerStaticTokens(new Map([[token, { participant: owner.participant, scope: {}, owner: options.ownerToken !== false }]]))),
    )
    const a = yield* kernelOn('a', [
      turns([]),
      personOnlyPlugin,
      pairedServersPlugin({
        servers: [{ name: 'b', url: server.url, token: alias }],
        resolveSecret: () => Effect.succeed(token),
        links: options.older === true ? { webSocket: olderServer } : undefined,
      }),
    ])
    const thread = yield* b.invoke(threadsCreate, { title: 'on b' }).pipe(withInvocation(owner))
    const send = (text: string, as: Invocation) =>
      a.invoke(messagesSend, { thread: `server:b/${thread.id}`, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(as))
    const authors = b.invoke(messagesList, { thread: thread.id }).pipe(
      withInvocation(owner),
      Effect.map(page => page.messages.map(message => [message.author.kind, message.author.id, message.onBehalfOf?.id ?? null])),
    )

    const steer = (as: Invocation) => a.invoke(agentSteer, { runId: 'server:b/r1', text: 'and this' }).pipe(withInvocation(as))
    const start = (as: Invocation) => a.invoke(webServerStart, { server: 'b', title: 'started', text: 'go' }).pipe(withInvocation(as))
    const authorsOf = (id: string) =>
      b.invoke(messagesList, { thread: id }).pipe(
        withInvocation(owner),
        Effect.map(page => page.messages.map(message => `${message.author.kind} ${message.author.id}`)),
      )
    const threads = b.invoke(threadsList, {}).pipe(
      withInvocation(owner),
      Effect.map(page => page.threads.length),
    )

    const open = (as: Invocation) => a.invoke(webOpen, { server: 'b' }).pipe(withInvocation(as))
    const starterOf = (id: string) =>
      b.invoke(threadsGet, { thread: id }).pipe(
        withInvocation(owner),
        Effect.map(found => found.createdBy.id),
      )

    const folder = yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped())
    const invoke = (operation: typeof webServerInvoke.input.Type.operation, input: Schema.Json, as: Invocation) =>
      a.invoke(webServerInvoke, { server: 'b', operation, input }).pipe(withInvocation(as))
    /** Each way a project on b is set up, asked for by one caller. */
    const setUp = (as: Invocation) => [
      invoke('projects.add', { path: folder }, as),
      invoke('projects.clone', {}, as),
      invoke('workspaces.startDefault', {}, as),
    ]

    return { send, authors, steer, start, open, invoke, setUp, authorsOf, starterOf, threads, asked, url: server.url }
  })

describe('a message sent to a paired server', () => {
  it.live("is the person's when they wrote it, and the agent's when an agent or its mail did", () =>
    Effect.gen(function* () {
      const { send, authors } = yield* paired()
      yield* send('mine', owner)
      yield* send('from the agent', agent)
      yield* send('mailed', mail)
      yield* send('mine again', owner)
      assert.deepStrictEqual(yield* authors, [
        ['human', 'owner', null],
        ['agent', 'agent:helper@paired', 'owner'],
        ['agent', 'mail:agent:helper@paired', 'owner'],
        ['human', 'owner', null],
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("stays here when an older server would show an agent's message as the person's", () =>
    Effect.gen(function* () {
      const { send, authors } = yield* paired({ older: true })
      yield* send('mine', owner)
      const refused = yield* Effect.flip(send('mailed', mail))
      assert.include(JSON.stringify(refused), 'Update NOTREcode on b')
      assert.deepStrictEqual(yield* authors, [['human', 'owner', null]])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("stays here when the pairing is not the owner's of that server", () =>
    Effect.gen(function* () {
      const { send, authors } = yield* paired({ ownerToken: false })
      yield* send('mine', owner)
      yield* Effect.flip(send('mailed', mail))
      assert.deepStrictEqual(yield* authors, [['human', 'owner', null]])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a turn there is steered, and a thread there started, under the name of whoever asked', () =>
    Effect.gen(function* () {
      const { steer, start, authorsOf, starterOf, asked } = yield* paired()
      yield* steer(owner)
      yield* steer(agent)
      const mine = yield* start(owner)
      const its = yield* start(agent)
      assert.deepStrictEqual(asked, [
        'steer human owner',
        'steer agent agent:helper@paired',
        'run human owner',
        'login human owner',
        'run agent agent:helper@paired',
      ])
      assert.deepStrictEqual(yield* authorsOf(mine.thread), ['human owner'])
      assert.deepStrictEqual(yield* authorsOf(its.thread), ['agent agent:helper@paired'])
      assert.deepStrictEqual([yield* starterOf(mine.thread), yield* starterOf(its.thread)], ['owner', 'agent:helper@paired'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an older server gets no empty thread from an agent', () =>
    Effect.gen(function* () {
      const { start, threads } = yield* paired({ older: true })
      const before = yield* threads
      assert.include((yield* Effect.flip(start(agent))).hint, 'Update NOTREcode on b')
      assert.strictEqual(yield* threads, before)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('the link that signs a browser in to a paired server', () => {
  it.live("is the owner's own: nobody who acts for them gets one, nor a guest", () =>
    Effect.gen(function* () {
      const { open, asked } = yield* paired()
      assert.strictEqual((yield* open(owner)).link, 'http://b.test/#login=abc')
      const guest = open(human('guest:1')).pipe(Effect.provideService(CallerGrant, new Set([webOpen.id])))
      const refused = yield* Effect.forEach([open(agent), open(inTheirName), open(mail), guest], each => Effect.flip(each))
      assert.deepStrictEqual(
        refused.map(error => error._tag),
        ['OperationDenied', 'OperationDenied', 'OperationDenied', 'OperationDenied'],
      )
      assert.include(JSON.stringify(refused[0]), 'notre web open')
      assert.include(JSON.stringify(refused[3]), 'Ask the owner to invite you on that server')
      assert.deepStrictEqual(asked, ['login human owner'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('comes with a thread the owner started there; anyone acting for them gets its plain address', () =>
    Effect.gen(function* () {
      const { start, threads, asked, url } = yield* paired()
      const mine = yield* start(owner)
      assert.strictEqual(mine.link, `http://b.test/?thread=${mine.thread}#login=abc`)
      for (const other of [agent, inTheirName, mail]) {
        const its = yield* start(other)
        assert.strictEqual(its.link, `${url}/?thread=${its.thread}`)
      }
      assert.deepStrictEqual(
        asked.filter(call => call.startsWith('login')),
        ['login human owner'],
      )
      const before = yield* threads
      const refused = yield* Effect.flip(start(human('guest:1')).pipe(Effect.provideService(CallerGrant, new Set([webServerStart.id]))))
      assert.strictEqual(refused._tag, 'OperationDenied')
      assert.include(JSON.stringify(refused), 'Ask the owner to invite you on that server')
      assert.strictEqual(yield* threads, before)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('a project set up on a paired server', () => {
  const noted = (kind: string, id: string) => ['projects.add', 'projects.clone', 'workspaces.startDefault'].map(operation => `${operation} ${kind} ${id}`)

  it.live("is the person's when they did it, and the agent's when an agent or its mail did", () =>
    Effect.gen(function* () {
      const { setUp, asked } = yield* paired()
      yield* Effect.all(setUp(owner))
      yield* Effect.all(setUp(agent))
      yield* Effect.all(setUp(mail))
      assert.deepStrictEqual(asked, [...noted('human', 'owner'), ...noted('agent', 'agent:helper@paired'), ...noted('agent', 'mail:agent:helper@paired')])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('is refused to an agent where the server cannot show its name, and to a guest; the person still can', () =>
    Effect.gen(function* () {
      const { setUp, asked } = yield* paired({ older: true })
      for (const refused of yield* Effect.forEach(setUp(agent), each => Effect.flip(each))) assert.include(JSON.stringify(refused), 'Update NOTREcode on b')
      const guest = setUp(human('guest:1')).map(each => each.pipe(Effect.provideService(CallerGrant, new Set([webServerInvoke.id]))))
      for (const refused of yield* Effect.forEach(guest, each => Effect.flip(each))) assert.strictEqual(refused._tag, 'OperationDenied')
      assert.deepStrictEqual(asked, [])
      yield* Effect.all(setUp(owner))
      assert.deepStrictEqual(asked, noted('human', 'owner'))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('is still read by an agent', () =>
    Effect.gen(function* () {
      const { invoke } = yield* paired({ older: true })
      assert.deepStrictEqual(yield* invoke('projects.list', {}, agent), { projects: [] })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
