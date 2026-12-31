import * as NodeServices from '@effect/platform-node/NodeServices'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { membersAdd, orgsCreate, threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import { modelsPlugin, scriptedModels, type ScriptedStep } from '@notrecode/models'
import { builtin, type BuiltinPlugin, local } from '@notrecode/runtime'
import { onlyBuiltins } from '@notrecode/runtime/testing'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Record, Schema } from 'effect'

/**
 * Two threads and the people around them. alice, dave are members, bob a viewer, carol is in no organization, and a guest
 * was invited to alice's shared thread; the secret one is alice's alone.
 */
export const root = human('local')
export const alice = human('alice')
export const bob = human('bob')
export const carol = human('carol')
export const dave = human('dave')
export const guest = human('guest:inv_a:1')
export const agentOf = (person: Invocation) => agent('agent:default', { onBehalfOf: person.participant })
export const job: Invocation = { participant: { id: 'automation:sweep', kind: 'automation' }, scope: {}, correlationId: 'sweep' }

const always = ['threads', 'runs', 'usage', 'decide', 'inbox', 'members', 'agent-loop', 'triggers', 'workstream', 'agent-plan', 'workspace', 'reviews']
const models = (turns: ReadonlyArray<ScriptedStep>) =>
  builtin({
    id: 'models',
    description: 'Scripted models.',
    enabledByDefault: true,
    config: Schema.Struct({}),
    plugins: () => [modelsPlugin(), scriptedModels({ turns })],
  })

/**
 * One runtime on a scratch home whose agent loop can wake a thread. `also` names the built-ins a file needs besides,
 * `own` adds its own plugins and `settings` configures some; `inProject` runs it in an empty project, which holds the asks.
 * `turns` is what the model says, and a second boot on the same `home` is the process after a restart.
 * `unasked` lets an agent's tools run without the asks that need a person.
 */
export const boot = <A, E, R>(
  use: Effect.Effect<A, E, R>,
  {
    also = [],
    inProject = false,
    own = [],
    settings = {},
    turns = [{ text: ['done'] }],
    home: kept,
    unasked = false,
  }: {
    readonly also?: ReadonlyArray<string>
    readonly inProject?: boolean
    readonly own?: ReadonlyArray<BuiltinPlugin>
    readonly settings?: Readonly<Record<string, Schema.Json>>
    readonly turns?: ReadonlyArray<ScriptedStep>
    readonly home?: string
    readonly unasked?: boolean
  } = {},
) =>
  Effect.gen(function* () {
    const booted = onlyBuiltins([...always, ...also])
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = kept ?? (yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-words-' }))
    const config: Schema.Json = {
      ...(unasked ? { approvals: { mode: 'full-access' } } : {}),
      plugins: {
        builtin: {
          triggers: { enabled: true },
          workstream: { enabled: true },
          members: { enabled: true },
          'agent-plan': { enabled: true },
          workspace: { enabled: true },
          reviews: { enabled: true, config: { mode: 'human' } },
          'agent-loop': { enabled: true, config: { defaultModel: 'scripted/default', agents: [{ id: 'default', tools: [] }] } },
          ...Record.map(settings, configured => ({ enabled: true, config: configured })),
        },
      },
    }
    const project = inProject ? path.join(home, 'project') : null
    if (project !== null) yield* fs.makeDirectory(project)
    yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(config))

    return yield* use.pipe(
      Effect.scoped,
      Effect.provide(
        local({
          project,
          pluginLoad: 'off',
          builtins: distribution => withConfigBuiltin([...booted.entries(distribution).filter(entry => entry.id !== 'models'), models(turns), ...own]),
        }).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home, NOTRECODE_HOME: home } }))), Layer.provide(NodeServices.layer)),
      ),
      booted.named,
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const Id = Schema.Struct({ id: Schema.String })
const Created = Schema.Struct({ trigger: Id })
const decodeGated = Schema.decodeUnknownEffect(Schema.Struct({ reviewId: Schema.String }))
export const decodeRun = Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String }))
export const decodeId = Schema.decodeUnknownEffect(Id)

export const calls = Effect.gen(function* () {
  const kernel = yield* Kernel
  const read = (who: Invocation, operation: string, input: Schema.Json = {}) => kernel.invokeEncoded(operation, input).pipe(withInvocation(who))
  /** The whole answer as text, or the refusal's tag. */
  const said = (who: Invocation, operation: string, input: Schema.Json = {}) =>
    read(who, operation, input).pipe(
      Effect.match({
        onSuccess: answer => JSON.stringify(answer),
        onFailure: error =>
          Option.match(Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }))(error), { onNone: () => 'failed', onSome: ({ _tag }) => _tag }),
      }),
    )
  const threadOf = (who: Invocation, title: string) =>
    Effect.gen(function* () {
      const { id } = yield* kernel.invoke(threadsCreate, { title }).pipe(withInvocation(who))
      yield* kernel.invoke(messagesSend, { thread: id, parts: [{ _tag: 'Text', text: `${title} words` }] }).pipe(withInvocation(who))
      yield* read(agentOf(who), 'questions.ask', {
        threadId: id,
        wait: false,
        questions: [{ question: `${title} question?`, options: [{ label: 'a' }, { label: 'b' }] }],
      })
      const wake = yield* read(who, 'wake.me', { threadId: id, on: 'timer', every: '2h', message: `${title} wake` }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Created)),
      )
      yield* read(root, 'triggers.runNow', { id: wake.trigger.id, dryRun: true, summary: `${title} fire` })

      return { id, trigger: wake.trigger.id }
    })

  return { kernel, read, said, threadOf }
})

export type Calls = Effect.Success<typeof calls>
export type Threads = Record<'secret' | 'shared', Effect.Success<ReturnType<Calls['threadOf']>>>

/** The threads first, then the organization that decides who reads them; `prepare` adds to them in between. */
export const sceneWith = <A, E, R>(prepare: (calls: Calls, threads: Threads) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const made = yield* calls
    const { kernel, threadOf } = made
    const secret = yield* threadOf(alice, 'Secret')
    const shared = yield* threadOf(alice, 'Shared')
    const prepared = yield* prepare(made, { secret, shared })
    yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
    for (const [participant, role] of [
      ['alice', 'member'],
      ['dave', 'member'],
      ['bob', 'viewer'],
    ] as const)
      yield* kernel.invoke(membersAdd, { org: 'acme', participant, role }).pipe(withInvocation(root))
    yield* kernel.invoke(threadsUnshare, { thread: secret.id }).pipe(withInvocation(alice))
    yield* kernel.invoke(threadsShare, { thread: shared.id, with: 'guest:inv_a:*', rights: ['read'] }).pipe(withInvocation(root))

    return { ...made, secret, shared, prepared }
  })
export const scene = sceneWith(() => Effect.void)

/** One review waiting on each thread: a file its run wrote and what its agent said. A thread made in no project gets a folder. */
export const reviewsOf = ({ kernel, read }: Calls, { secret, shared }: Threads, { inProject = false } = {}) =>
  Effect.gen(function* () {
    const folder = yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped({ prefix: 'notrecode-words-folder-' }))
    const reviewOf = (thread: string, title: string) =>
      Effect.gen(function* () {
        if (!inProject) yield* read(root, 'threads.setProject', { thread, project: folder })
        const runId = `run-${title}`
        yield* kernel
          .invoke(messagesSend, {
            thread,
            parts: [
              { _tag: 'Extension', kind: 'agent.step', data: { runId, step: 1 } },
              { _tag: 'ToolCall', callId: `call-${title}`, tool: 'fs.write', input: { path: `${title}-plan.txt`, content: title } },
              { _tag: 'Text', text: `${title} summary` },
            ],
          })
          .pipe(withInvocation(agentOf(alice)))
        const { reviewId } = yield* read(root, 'reviews.open', {
          runId,
          threadId: thread,
          agent: 'default',
          startedBy: { id: 'alice', kind: 'human' },
          project: null,
          round: 1,
        }).pipe(Effect.flatMap(decodeGated))

        return reviewId
      })

    return { Secret: yield* reviewOf(secret.id, 'Secret'), Shared: yield* reviewOf(shared.id, 'Shared') }
  })

export const everyone = [
  { name: 'owner', who: root, reads: ['Secret', 'Shared'] },
  { name: 'creator', who: alice, reads: ['Secret', 'Shared'] },
  { name: 'member', who: dave, reads: ['Shared'] },
  { name: 'viewer', who: bob, reads: ['Shared'] },
  { name: 'agent of a member', who: agentOf(dave), reads: ['Shared'] },
  { name: 'no organization', who: carol, reads: [] },
  { name: 'guest', who: guest, reads: ['Shared'] },
]
