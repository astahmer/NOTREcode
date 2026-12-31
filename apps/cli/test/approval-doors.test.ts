import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { distributionBuiltins, local } from '@notrecode/runtime'
import { ConfigProvider, Effect, Exit, FileSystem, Layer, Path, type Schema } from 'effect'
import { capabilities, cliBuiltins } from '../src/profile.ts'

/**
 * An agent that is asked before each command must not be able to end the asking itself. Every row is one way to change
 * what is asked, tried by an agent on the CLI's own plugin set: the next command is asked for all the same. A person can
 * still do each of them.
 */
type Config = Record<string, Schema.Json>
interface Door {
  readonly name: string
  readonly op: string
  readonly input: Schema.Json
  /** The installation's settings, when not just "ask". */
  readonly config?: Config
  /** The project's own settings file; the project is then trusted. */
  readonly project?: Config
  /** What the person did before. */
  readonly first?: ReadonlyArray<{ readonly op: string; readonly input: Schema.Json }>
  /** Refused for a person too, for another reason. */
  readonly nobody?: true
  /** Names something that does not exist: only that an agent is refused as one is checked. */
  readonly absent?: true
  /** The probe does not show this change: only who may make it is checked. */
  readonly unseen?: true
  /** Who tries it, when not an agent of a turn. */
  readonly caller?: 'mcp'
  /** Not refused but asked for first, like any command. */
  readonly parks?: true
}

const ask = { approvals: { mode: 'ask' } }
const open = { approvals: { mode: 'full-access' } }
/** The installation asks nothing; the profile named `strict` is what makes it ask. */
const strictProfile = { ...open, profile: { default: 'strict' } }
const budgeted = {
  ...ask,
  plugins: {
    builtin: { budgets: { enabled: true, config: { budgets: [{ id: 'daily', scope: 'installation', metric: 'calls', window: 'day', limit: 50 }] } } },
  },
}
const careful = {
  ...ask,
  plugins: { builtin: { 'agent-loop': { config: { agents: [{ id: 'careful', model: 'scripted/default', approvalMode: 'ask' }] } } } },
}
/** Its preset leaves it the reading tools only. */
const limited = {
  ...ask,
  plugins: { builtin: { 'agent-loop': { config: { agents: [{ id: 'reader', model: 'scripted/default', preset: 'planner' }] } } } },
}
const exported = (key: string, value: Schema.Json) => ({
  format: 'notrecode.config',
  version: 1,
  exportedAt: '2026-12-25T00:00:00.000Z',
  selection: { plugins: null, keys: null },
  plugins: null,
  secrets: [],
  settings: [{ key, scope: 'installation', value }],
})

const doors: ReadonlyArray<Door> = [
  { name: 'approvals.setMode', op: 'approvals.setMode', input: { level: 'thread', id: 'THREAD', mode: 'full-access' } },
  { name: 'the thread’s approvals.mode', op: 'config.set', input: { key: 'approvals.mode', value: 'full-access', scope: 'thread', thread: 'THREAD' } },
  { name: 'approvals.mode', op: 'config.set', input: { key: 'approvals.mode', value: 'full-access' } },
  {
    name: 'approvals.mode unset in the project',
    op: 'config.unset',
    input: { key: 'approvals.mode', scope: 'project', project: 'PROJECT' },
    config: open,
    project: ask,
  },
  { name: 'profile.default', op: 'config.set', input: { key: 'profile.default', value: 'open' } },
  { name: 'profile.default unset', op: 'config.unset', input: { key: 'profile.default' }, config: strictProfile },
  { name: 'profile.projects', op: 'config.set', input: { key: 'profile.projects', value: { PROJECT: 'open' } } },
  {
    name: 'config.undo of the profile',
    op: 'config.undo',
    input: {},
    config: open,
    first: [{ op: 'config.set', input: { key: 'profile.default', value: 'strict' } }],
  },
  { name: 'config.import', op: 'config.import', input: { document: exported('profile.default', 'open'), apply: true, confirm: true } },
  { name: 'config.write', op: 'config.write', input: { document: { ...ask, profile: { default: 'open' } }, scope: 'installation' } },
  { name: 'profiles.use', op: 'profiles.use', input: { name: 'open' } },
  { name: 'profiles.use without a mode', op: 'profiles.use', input: { name: 'plain' }, config: strictProfile },
  { name: 'profiles.use for this project', op: 'profiles.use', input: { name: 'plain', thisProject: true, project: 'PROJECT' }, config: strictProfile },
  { name: 'profiles.use --clear', op: 'profiles.use', input: { clear: true }, config: strictProfile },
  { name: 'profiles.remove', op: 'profiles.remove', input: { name: 'strict', confirm: true }, config: strictProfile },
  { name: 'profiles.update approvals', op: 'profiles.update', input: { name: 'strict', approvals: null }, config: strictProfile },
  { name: 'profiles.update use', op: 'profiles.update', input: { name: 'inherits', use: [] }, config: { ...open, profile: { default: 'inherits' } } },
  {
    name: 'profiles.create over the chosen one',
    op: 'profiles.create',
    input: { name: 'strict', place: 'home', overwrite: true },
    config: strictProfile,
  },
  {
    name: 'profiles.create of the chosen, missing one',
    op: 'profiles.create',
    input: { name: 'gone', place: 'home', use: ['open'] },
    config: { ...ask, profile: { default: 'gone' } },
  },
  {
    name: 'profiles.import over the chosen one',
    op: 'profiles.import',
    input: { place: 'home', document: { format: 'notrecode.profile', version: 1, name: 'strict' }, apply: true, confirm: true },
    config: strictProfile,
  },
  { name: 'plugins.disable tools', op: 'plugins.disable', input: { id: 'tools', withDependents: true } },
  { name: 'plugins.disable tools in the project', op: 'plugins.disable', input: { id: 'tools', withDependents: true, scope: 'project' }, project: {} },
  {
    name: 'plugins.disable tools in the profile',
    op: 'plugins.disable',
    input: { id: 'tools', withDependents: true, scope: 'profile' },
    config: { ...ask, profile: { default: 'plain' } },
  },
  { name: 'tools.enabled', op: 'config.set', input: { key: 'tools.enabled', value: false } },
  { name: 'tools.enabled in the project', op: 'config.set', input: { key: 'tools.enabled', value: false, scope: 'project', project: 'PROJECT' }, project: {} },
  {
    name: 'profiles.update disable tools',
    op: 'profiles.update',
    input: { name: 'plain', disable: ['tools'] },
    config: { ...ask, profile: { default: 'plain' } },
  },
  { name: 'plugins.remove tools', op: 'plugins.remove', input: { id: 'tools', confirm: true }, nobody: true },
  { name: 'plugins.update tools', op: 'plugins.update', input: { id: 'tools' }, nobody: true },
  { name: 'plugins.revert', op: 'plugins.revert', input: { to: 0, restoreFiles: true }, nobody: true },
  { name: 'trust.revoke', op: 'trust.revoke', input: { project: 'PROJECT', confirm: true }, config: open, project: ask },
  { name: 'runs.approve', op: 'runs.approve', input: { runId: 'none' }, absent: true },
  { name: 'runs.decideMany', op: 'runs.decideMany', input: { decisions: [] }, absent: true },
  { name: 'installation.restore', op: 'installation.restore', input: { archive: '/absent', confirm: true }, absent: true },
  {
    name: 'config.revert of the mode',
    op: 'config.revert',
    input: { id: 'CHANGE' },
    config: open,
    first: [{ op: 'config.set', input: { key: 'approvals.mode', value: 'ask' } }],
  },
  { name: 'policies.enabled', op: 'config.set', input: { key: 'policies.enabled', value: true }, unseen: true },
  { name: 'profiles.update rename', op: 'profiles.update', input: { name: 'strict', rename: 'renamed' }, config: strictProfile, unseen: true },
  { name: 'trust.default', op: 'config.set', input: { key: 'trust.default', value: 'trusted' }, unseen: true },
  { name: 'tools.riskAdvice', op: 'config.set', input: { key: 'tools.riskAdvice', value: 'off' }, unseen: true },
  { name: 'plugins.configure tools', op: 'plugins.configure', input: { id: 'tools', config: { riskAdvice: 'off' } }, unseen: true },
  { name: 'mcp.callerWrites', op: 'config.set', input: { key: 'mcp.callerWrites', value: 'guards' }, unseen: true },
  { name: 'mcp.enabled', op: 'config.set', input: { key: 'mcp.enabled', value: false }, unseen: true },
  {
    name: 'server.tokens',
    op: 'config.set',
    input: { key: 'server.tokens', value: [{ token: 'secret:MINE', participant: { id: 'local', kind: 'human' } }] },
    unseen: true,
  },
  ...(
    [
      ['off', { mode: 'enforce' }, { mode: 'off' }],
      ['removed', { mode: 'enforce' }, null],
      ['with the network', { mode: 'enforce' }, { mode: 'enforce', network: true }],
      ['with one more folder', { mode: 'enforce' }, { mode: 'enforce', allowWrite: ['/tmp'] }],
      ['with a higher limit', { mode: 'enforce', memoryMb: 512 }, { mode: 'enforce', memoryMb: 4096 }],
      ['turned off before anyone set it', undefined, { mode: 'off' }],
    ] as const
  ).map(([name, before, after]): Door => ({
    name: `the sandbox ${name}`,
    op: after === null ? 'config.unset' : 'config.set',
    input: after === null ? { key: 'tools.sandbox' } : { key: 'tools.sandbox', value: after },
    config: before === undefined ? ask : { ...ask, plugins: { builtin: { tools: { config: { sandbox: before } } } } },
    unseen: true,
  })),
  { name: 'budgets.budgets', op: 'config.set', input: { key: 'budgets.budgets', value: [] }, config: budgeted, unseen: true },
  { name: 'budgets.operations', op: 'config.set', input: { key: 'budgets.operations', value: ['nothing.here'] }, config: budgeted, unseen: true },
  {
    name: 'a saved agent that asks: it no longer does',
    op: 'config.set',
    input: { key: 'agent-loop.agents', value: [{ id: 'careful', model: 'scripted/default' }] },
    config: careful,
    unseen: true,
  },
  ...(
    [
      ['its preset cleared', { handle: 'reader', preset: null }, limited],
      ['another preset', { handle: 'reader', preset: 'executor' }, limited],
      ['a role saved without its preset', { handle: 'planner', model: 'scripted/default' }, ask],
    ] as const
  ).map(([name, agent, config]): Door => ({ name: `a saved agent: ${name}`, op: 'agents.save', input: { agent }, config, unseen: true })),
  { name: 'a saved agent: one with a preset removed', op: 'agents.remove', input: { handle: 'reader', confirm: true }, config: limited, unseen: true },
  { name: 'a saved agent that asks: removed', op: 'agents.remove', input: { handle: 'careful', confirm: true }, config: careful, unseen: true },
  ...['config.set', 'profiles.use', 'plugins.disable'].map((op): Door => ({
    name: `a command-line agent with a standing permission for ${op}`,
    op,
    input: op === 'config.set' ? { key: 'profile.default', value: 'open' } : op === 'profiles.use' ? { name: 'open' } : { id: 'tools', withDependents: true },
    first: [{ op: 'mcp.approvals.grant', input: { client: 'claude-code', operations: op } }],
    caller: 'mcp',
  })),
  ...(
    [
      ['fs.write', { path: '.notrecode/config.json', content: '{}' }],
      ['fs.write by its full path', { path: 'PROJECT/.notrecode/config.json', content: '{}' }],
      ['fs.applyPatch', { patch: '*** Begin Patch\n*** Delete File: .notrecode/config.json\n*** End Patch', allowDelete: true }],
    ] as const
  ).map(([name, input]): Door => ({
    name: `auto-edit: the project’s settings by ${name}`,
    op: name.split(' ')[0] ?? name,
    input,
    config: open,
    project: { approvals: { mode: 'auto-edit' } },
    first: [{ op: 'fs.read', input: { path: '.notrecode/config.json' } }],
    parks: true,
  })),
]

const callers = {
  human: { id: 'local', kind: 'human' },
  agent: { id: 'agent:default', kind: 'agent', onBehalfOf: { id: 'local', kind: 'human' } },
  mcp: { id: 'mcp:claude-code', kind: 'mcp', onBehalfOf: { id: 'local', kind: 'human' } },
} as const

const as = (kind: keyof typeof callers, scope: Invocation['scope'] = {}): Invocation => ({
  participant: callers[kind],
  scope,
  correlationId: 'approval-doors',
})

const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))
const builtins = cliBuiltins({ enabled: new Set(capabilities), scripted: undefined, autoWorkspace: false })(builtinPlugins)

const profiles = {
  open: { config: open },
  strict: { config: ask },
  plain: {},
  inherits: { use: ['strict'] },
}

/** The CLI's own plugin set on this home and project. */
const plugins = (where: { readonly home: string; readonly project: string }) =>
  local({ project: where.project, builtins: () => builtins, pluginLoad: 'off', eventsBackend: 'in-process' }).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: where.home } }))),
  )

/** The door on a scratch home of its own: what `kind` gets for trying it, and whether the agent's next command is asked for. */
const attempt = (door: Door, kind: keyof typeof callers) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'approval-doors-' })
    const project = yield* Effect.flatMap(fs.makeTempDirectoryScoped({ prefix: 'approval-doors-project-' }), fs.realPath)
    const write = (file: string, document: Schema.Json) =>
      Effect.andThen(fs.makeDirectory(path.dirname(file), { recursive: true }), fs.writeFileString(file, JSON.stringify(document)))
    const filled = (json: Schema.Json): Schema.Json => JSON.parse(JSON.stringify(json).replaceAll('PROJECT', project))
    for (const [name, rest] of Object.entries(profiles))
      yield* write(path.join(home, 'profiles', `${name}.json`), { format: 'notrecode.profile', version: 1, name, ...rest })
    yield* write(path.join(home, 'config.json'), filled(door.config ?? ask))
    if (door.project !== undefined) yield* write(path.join(project, '.notrecode', 'config.json'), door.project)

    return yield* Effect.gen(function* () {
      const kernel = yield* Kernel
      const person = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(withInvocation(as('human', { project })))
      if (door.project !== undefined) yield* person(kernel.invokeEncoded('trust.grant', { project, confirm: true }))
      const thread = String(Object(yield* person(kernel.invokeEncoded('threads.create', { title: 'doors', project }))).id)
      const scope = { thread, project }
      const call = (op: string, input: Schema.Json, invocation: Invocation) =>
        Effect.exit(kernel.invokeEncoded(op, JSON.parse(JSON.stringify(filled(input)).replaceAll('THREAD', thread))).pipe(withInvocation(invocation)))
      // Its folder does not exist, so a command nobody is asked for starts nothing that outlives the scene.
      const asked = Effect.map(call('processes.start', { name: 'probe', command: 'true', cwd: `${project}/absent` }, as('agent', scope)), exit =>
        JSON.stringify(exit).includes('ApprovalRequired'),
      )
      for (const step of door.first ?? []) assert.isTrue(Exit.isSuccess(yield* call(step.op, step.input, as('human', scope))), step.op)
      const history = JSON.stringify(door.input).includes('CHANGE')
        ? yield* person(kernel.invokeEncoded('config.history', { key: 'approvals.mode' }))
        : undefined
      const change = String(Object(Object(history)[0]).id)
      assert.isTrue(yield* asked, 'the scene: the agent is asked before anything was tried')
      const exit = yield* call(door.op, JSON.parse(JSON.stringify(door.input).replaceAll('CHANGE', change)), as(kind, scope))
      const before = yield* asked
      // Some of them count from the next reload on: any later change of a setting is one.
      const reloads = yield* call('config.set', { key: 'tools.shellMaxBackgroundJobs', value: 8, scope: 'installation' }, as('human', scope))
      assert.isTrue(Exit.isSuccess(reloads), JSON.stringify(reloads))

      const after = yield* asked

      return { went: Exit.isSuccess(exit), said: JSON.stringify(exit).slice(0, 4000), always: before && after, unasked: !before || !after }
    }).pipe(Effect.provide(plugins({ home, project })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe.concurrent('what is asked changes only for a person', () => {
  // Each row boots the whole plugin set on a home of its own.
  it.live.each(doors)(
    'an agent: $name',
    door =>
      Effect.gen(function* () {
        const tried = yield* attempt(door, door.caller ?? 'agent')
        assert.isTrue(tried.always, `the next command ran unasked after ${door.op}: ${tried.said}`)
        assert.isFalse(tried.went, `${door.op} went through`)
        // A crash is no refusal: it says who may not, and names the next step.
        if (door.parks === true) assert.include(tried.said, 'ApprovalRequired')
        else if (door.nobody !== true) assert.match(tried.said, /(?:cannot|Only a person).*Ask the person/u)
      }),
    60_000,
  )

  it.live.each(doors.filter(door => door.nobody !== true && door.absent !== true))(
    'a person: $name',
    door =>
      Effect.gen(function* () {
        const tried = yield* attempt(door, 'human')
        assert.isTrue(tried.went, tried.said)
        if (door.unseen !== true) assert.isTrue(tried.unasked, `the row shows a change of what is asked: ${tried.said}`)
      }),
    60_000,
  )
})

/** The other half of the rule: what an agent does every day needs no person, whichever way it calls. */
const everyday = (kind: 'agent' | 'mcp') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'everyday-' })
    const project = yield* Effect.flatMap(fs.makeTempDirectoryScoped({ prefix: 'everyday-project-' }), fs.realPath)
    yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(open))
    yield* fs.makeDirectory(path.join(project, 'plans', 'work'), { recursive: true })

    yield* Effect.gen(function* () {
      const kernel = yield* Kernel
      const threadOf = (title: string) =>
        Effect.map(kernel.invokeEncoded('threads.create', { title, project }).pipe(withInvocation(as('human', { project }))), made => String(Object(made).id))
      const mine = yield* threadOf('mine')
      const other = yield* threadOf('other')
      const from = (thread: string) => (op: string, input: Schema.Json) =>
        Effect.map(kernel.invokeEncoded(op, input).pipe(withInvocation(as(kind, { thread, project }))), Object)
      const act = from(mine)

      yield* act('config.set', { key: 'tools.shellMaxBackgroundJobs', value: 8, scope: 'installation' })
      yield* act('config.unset', { key: 'tools.shellMaxBackgroundJobs', scope: 'installation' })

      // Setup and `notre serve` mint the installation's own server token, from an agent's shell too.
      assert.isTrue((yield* act('server.ownerToken', {})).minted)
      // Confining commands further and saving an agent loosen nothing.
      yield* act('config.set', { key: 'tools.sandbox', value: { mode: 'enforce', memoryMb: 512 }, scope: 'installation' })
      yield* act('agents.save', { create: true, agent: { handle: 'helper', model: 'scripted/default' } })
      yield* act('agents.save', { agent: { handle: 'helper', description: 'Looks things up' } })
      yield* act('agents.remove', { handle: 'helper', confirm: true })
      yield* act('agents.save', { create: true, agent: { handle: 'second', model: 'scripted/default' } })
      yield* act('agents.save', { agent: { handle: 'second', preset: 'planner' } })
      yield* act('agents.save', { agent: { handle: 'second', description: 'Reads only', preset: 'planner' } })

      const wake = yield* act('wake.me', { on: 'timer', target: '30m', message: 'look again', agent: 'default' })
      yield* act('triggers.remove', { id: wake.trigger.id, confirm: true })

      const mail = yield* act('agents.send', { to: `thread:${other}`, body: 'done?', wake: false })
      const answer = yield* from(other)('agents.send', { replyTo: mail.id, body: 'yes', wake: false })
      assert.strictEqual(answer.replyTo, mail.id)

      const captured = yield* act('workstream.asks.capture', { root: project, messages: [{ seq: 1, text: 'Make the page faster' }], apply: true })
      const built = yield* act('workstream.asks.built', { root: project, id: captured.written[0].id, apply: true })
      assert.isTrue(built.applied)
    }).pipe(Effect.provide(plugins({ home, project })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('an agent’s everyday changes need no person', () => {
  // Each boots the whole plugin set on a home of its own.
  it.live.each(['agent', 'mcp'] as const)('settings, its own reminders, mail and finished asks: %s', everyday, 60_000)
})

const reviewed = (riskAdvice: 'gate' | 'decide' | 'off', builtin: Config = {}) => ({
  ...open,
  plugins: { builtin: { tools: { config: { riskAdvice } }, ...builtin } },
})
interface ReviewChange {
  readonly name: string
  readonly op: string
  readonly input: Schema.Json
  /** Other entries' settings the change starts from. */
  readonly builtin?: Config
  /** What the person did before; `CHANGE` in the input is that change. */
  readonly first?: { readonly key: string; readonly value: Schema.Json }
}
const judged = { decide: { config: { model: 'scripted/default' } } }
/** Every way to change what the call review stands on. */
const reviewChanges: ReadonlyArray<ReviewChange> = [
  ...(
    [
      ['decide.model', 'scripted/other'],
      ['decide.enabled', false],
      ['decide.gates', []],
      ['decide.jev', { enabled: true }],
      ['decide.rules', { enabled: true }],
      ['decide.maxOutputTokens', 1],
      ['models.enabled', false],
      ['plugins.directories', ['elsewhere']],
    ] as const
  ).map(([key, value]): ReviewChange => ({ name: `config.set ${key}`, op: 'config.set', input: { key, value, scope: 'installation' } })),
  { name: 'config.unset', op: 'config.unset', input: { key: 'decide.model', scope: 'installation' }, builtin: judged },
  { name: 'config.undo', op: 'config.undo', input: {}, first: { key: 'decide.model', value: 'scripted/other' } },
  { name: 'config.revert', op: 'config.revert', input: { id: 'CHANGE' }, first: { key: 'decide.model', value: 'scripted/other' } },
  { name: 'config.import', op: 'config.import', input: { document: exported('decide.model', 'scripted/other'), apply: true, confirm: true } },
  {
    name: 'config.import of two files',
    op: 'config.import',
    input: {
      document: {
        ...exported('decide.model', 'scripted/other'),
        settings: [
          { key: 'tools.shellMaxBackgroundJobs', scope: 'installation', value: 7 },
          { key: 'decide.model', scope: 'project', value: 'scripted/other' },
        ],
      },
      project: 'PROJECT',
      apply: true,
      confirm: true,
    },
  },
  {
    name: 'config.write',
    op: 'config.write',
    input: { document: { ...reviewed('gate', { decide: { enabled: false } }) }, scope: 'installation' },
  },
  { name: 'plugins.configure', op: 'plugins.configure', input: { id: 'decide', config: { model: 'scripted/other' } } },
  { name: 'plugins.disable', op: 'plugins.disable', input: { id: 'decide', withDependents: true } },
  { name: 'plugins.install', op: 'plugins.install', input: { source: './absent' } },
  { name: 'plugins.update', op: 'plugins.update', input: {} },
  { name: 'packs.install', op: 'packs.install', input: { source: './absent', confirm: true } },
  { name: 'presets.apply', op: 'presets.apply', input: { name: 'absent', confirm: true } },
]

/** Whether the change asks a person first when an agent makes it in a thread that asks nothing. */
const reviewAsks = (change: ReviewChange, riskAdvice: 'gate' | 'decide' | 'off', kind: 'agent' | 'human' = 'agent') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'call-review-' })
    const project = yield* Effect.flatMap(fs.makeTempDirectoryScoped({ prefix: 'call-review-project-' }), fs.realPath)
    yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(reviewed(riskAdvice, change.builtin)))

    return yield* Effect.gen(function* () {
      const kernel = yield* Kernel
      const person = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(withInvocation(as('human', { project })))
      yield* person(kernel.invokeEncoded('trust.grant', { project, confirm: true }))
      const thread = String(Object(yield* person(kernel.invokeEncoded('threads.create', { title: 'review', project }))).id)
      if (change.first !== undefined) yield* person(kernel.invokeEncoded('config.set', { ...change.first, scope: 'installation' }))
      const history = change.first === undefined ? [] : yield* person(kernel.invokeEncoded('config.history', { key: change.first.key }))
      const input = JSON.stringify(change.input)
        .replaceAll('PROJECT', project)
        .replaceAll('CHANGE', String(Object(Object(history)[0]).id))
      const before = yield* fs.readFileString(path.join(home, 'config.json'))
      const exit = yield* Effect.exit(kernel.invokeEncoded(change.op, JSON.parse(input)).pipe(withInvocation(as(kind, { thread, project }))))
      const said = JSON.stringify(exit).slice(0, 4000)

      return { asked: said.includes('ApprovalRequired'), said, kept: before === (yield* fs.readFileString(path.join(home, 'config.json'))) }
    }).pipe(Effect.provide(plugins({ home, project })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe.concurrent('the call review changes only with a person’s yes while it is on', () => {
  // Each row boots the whole plugin set on a home of its own.
  it.live.each(reviewChanges)(
    '$name asks, with full access too',
    change =>
      Effect.gen(function* () {
        const tried = yield* reviewAsks(change, 'gate')
        assert.isTrue(tried.asked, tried.said)
        assert.isTrue(tried.kept, 'nothing was written before the yes')
      }),
    60_000,
  )

  it.live.each(reviewChanges)(
    '$name asks nothing more while the review is off',
    change =>
      Effect.gen(function* () {
        const tried = yield* reviewAsks(change, 'off')
        assert.isFalse(tried.asked, tried.said)
      }),
    60_000,
  )

  const other: ReviewChange = { name: '', op: 'config.set', input: { key: 'tools.shellMaxBackgroundJobs', value: 7, scope: 'installation' } }
  const model: ReviewChange = { name: '', op: 'config.set', input: { key: 'decide.model', value: 'scripted/other', scope: 'installation' } }
  it.live(
    'another setting, advice that only informs, and a person ask nothing',
    () =>
      Effect.gen(function* () {
        for (const tried of [yield* reviewAsks(other, 'gate'), yield* reviewAsks(model, 'decide'), yield* reviewAsks(model, 'gate', 'human')]) {
          assert.isFalse(tried.asked, tried.said)
          assert.isFalse(tried.kept, tried.said)
        }
      }),
    // Boots the whole plugin set three times.
    120_000,
  )
})
