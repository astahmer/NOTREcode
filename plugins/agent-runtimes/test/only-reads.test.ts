import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { Effect, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { antigravityProtocol, claudeCodeProtocol, codexProtocol, McpGatewayServers, opencodeProtocol, piProtocol } from '../src/index.ts'
import { codexAppServerProtocol } from '../src/protocol-codex-app-server.ts'
import { codexReadingHook } from '../src/only-reads-hooks.ts'
import { cannotHold } from '../src/reading-hold.ts'

const base = { prompt: 'hi', sessionId: null, fullAccess: true } as const
const gateway = McpGatewayServers.for({ home: '/h', host: { execPath: '/opt/notre/bin/notre', script: undefined }, shellHook: true })
const shell = { program: '/bin/sh', cliFolder: '/tmp/cli' }

const Hook = Schema.Struct({
  command: Schema.String,
  args: Schema.Array(Schema.String),
  onFailure: Schema.optionalKey(Schema.String),
})
const Group = Schema.Struct({ matcher: Schema.optionalKey(Schema.String), hooks: Schema.Array(Hook) })
const Settings = Schema.fromJsonString(
  Schema.Struct({
    disableAllHooks: Schema.optionalKey(Schema.Boolean),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    hooks: Schema.Record(Schema.String, Schema.Array(Group)),
  }),
)

const settingsOf = (args: ReadonlyArray<string>) => {
  assert.strictEqual(args.filter(arg => arg === '--settings').length, 1, 'the CLI reads the last --settings only')

  return Schema.decodeUnknownSync(Settings)(args[args.indexOf('--settings') + 1])
}
const held = (options: { readonly program?: string } = {}) =>
  settingsOf(claudeCodeProtocol.args({ ...base, mcpGateway: gateway, onlyReads: { shell: { ...shell, program: options.program ?? shell.program } } }))

/** Runs a hook line with the input Claude Code or Codex writes to it. */
const answered = (command: string, args: ReadonlyArray<string>, input: Schema.Json) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, { stdin: Stream.make(new TextEncoder().encode(JSON.stringify(input))), stdout: 'pipe', stderr: 'pipe' }),
    )

    return yield* Effect.all(
      {
        stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        exitCode: child.exitCode,
      },
      { concurrency: 'unbounded' },
    )
  }).pipe(Effect.scoped)

/** What the hold's own hooks say to a call: the shell guard's come after them, and need a server. */
const verdict = (settings: typeof Settings.Type, call: { readonly tool_name: string; readonly tool_input: Schema.Json }) =>
  Effect.gen(function* () {
    const matching = (settings.hooks['PreToolUse'] ?? [])
      .filter(group => new RegExp(`^(?:${group.matcher ?? ''})`, 'u').test(call.tool_name))
      .flatMap(group => group.hooks)
      .filter(hook => hook.args[1] !== gateway.shellHookScript)
    const answers = yield* Effect.forEach(matching, hook => answered(hook.command, hook.args, call))

    return answers.some(answer => answer.stdout.includes('"permissionDecision":"deny"') && answer.stdout.includes(OnlyReads.cliRefusal)) ? 'refused' : 'runs'
  })

describe('Claude Code in a thread that only reads', () => {
  it('keeps the arguments of the parent but for its settings, so the cached context stays the same', () => {
    const free = claudeCodeProtocol.args({ ...base, mcpGateway: gateway })
    const args = claudeCodeProtocol.args({ ...base, mcpGateway: gateway, onlyReads: { shell } })
    const without = (all: ReadonlyArray<string>) => all.filter((_, index) => index !== all.indexOf('--settings') + 1)
    assert.deepStrictEqual(without(args), without(free))
    assert.include(args, 'bypassPermissions')
  })

  it('runs its commands in the reading shell, keeps the shell guard, and no setting of the person switches the hooks off', () => {
    const settings = held()
    const guard = settingsOf(claudeCodeProtocol.args({ ...base, mcpGateway: gateway }))
    assert.strictEqual(settings.disableAllHooks, false)
    assert.strictEqual(settings.env?.['CLAUDE_CODE_SHELL'], shell.program)
    assert.strictEqual(settings.env?.['CLAUDE_CODE_TMPDIR'], shell.cliFolder)
    for (const event of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'])
      for (const group of guard.hooks[event] ?? []) assert.deepInclude(settings.hooks[event] ?? [], group)
    // A hook that cannot start, hangs or fails refuses the call instead of letting it run.
    for (const group of settings.hooks['PreToolUse'] ?? []) for (const hook of group.hooks) assert.strictEqual(hook.onFailure, 'block')
  })

  it.effect('refuses every tool that can write, a tool nobody has heard of included, and runs the ones that read', () =>
    Effect.gen(function* () {
      const settings = held()
      const refused = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'EnterWorktree', 'CronCreate', 'mcp__files__write', 'mcp__notrecode2__fs_write', 'Reader']
      for (const tool_name of refused) assert.strictEqual(yield* verdict(settings, { tool_name, tool_input: {} }), 'refused', tool_name)
      for (const tool_name of ['Read', 'Grep', 'Glob', 'Bash', 'Agent', 'WebFetch', 'mcp__notrecode__fs_read'])
        assert.strictEqual(yield* verdict(settings, { tool_name, tool_input: {} }), 'runs', tool_name)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a subagent that asks for a worktree, not one that only speaks of it', () =>
    Effect.gen(function* () {
      const settings = held()
      const agent = (tool_input: Schema.Json) => verdict(settings, { tool_name: 'Agent', tool_input })
      assert.strictEqual(yield* agent({ prompt: 'look', isolation: 'worktree' }), 'refused')
      assert.strictEqual(yield* agent({ prompt: 'say "isolation": "worktree" to me' }), 'runs')
      const worktree = settings.hooks['WorktreeCreate']?.[0]?.hooks[0]
      const answer = yield* answered(worktree?.command ?? '', worktree?.args ?? [], { name: 'x' })
      assert.deepStrictEqual(answer, { stdout: '', stderr: `${OnlyReads.cliRefusal}\n`, exitCode: ChildProcessSpawner.ExitCode(1) })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a command when the reading shell is gone, because the CLI would take the person’s own shell', () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* verdict(held({ program: '/nowhere/it’s gone/zsh' }), { tool_name: 'Bash', tool_input: { command: 'ls' } }), 'refused')
      const none = settingsOf(claudeCodeProtocol.args({ ...base, mcpGateway: gateway, onlyReads: { shell: null } }))
      assert.strictEqual(yield* verdict(none, { tool_name: 'Bash', tool_input: { command: 'ls' } }), 'refused')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('tells the agent why a command failed when the sandbox refused its write, and nothing otherwise', () =>
    Effect.gen(function* () {
      const hint = held().hooks['PostToolUseFailure']?.[0]?.hooks[0]
      const says = (error: string) => Effect.map(answered(hint?.command ?? '', hint?.args ?? [], { error }), answer => answer.stdout)
      assert.include(yield* says('touch: a: Operation not permitted'), 'commands run in a sandbox')
      assert.include(yield* says('touch: a: Read-only file system'), 'commands run in a sandbox')
      assert.strictEqual(yield* says('ls: nope: No such file or directory'), '')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('Codex in a thread that only reads', () => {
  it('runs in its read-only sandbox and asks nobody to leave it, whatever the mode of the thread', () => {
    for (const mode of [{ fullAccess: true }, { fullAccess: false }, { fullAccess: false, editsAllowed: true }]) {
      const args = codexProtocol.args({ ...base, ...mode, mcpGateway: gateway, onlyReads: { shell: null } })
      assert.strictEqual(args[args.indexOf('--sandbox') + 1], 'read-only')
      assert.include(args, 'approval_policy="never"')
      assert.notInclude(args, '--dangerously-bypass-approvals-and-sandbox')
      assert.notInclude(args, '--add-dir')
    }
  })

  it.effect('has a hook that refuses its patch tool and every MCP tool but notrecode’s, after the shell guard', () =>
    Effect.gen(function* () {
      const args = codexProtocol.args({ ...base, mcpGateway: gateway, onlyReads: { shell: null } })
      const hooks = args.find(arg => arg.startsWith('hooks.PreToolUse=')) ?? ''
      const { command, matcher } = codexReadingHook('notrecode')
      assert.isAbove(hooks.indexOf(JSON.stringify(command)), hooks.indexOf('matcher = "Bash"'))
      const matches = (tool: string) => new RegExp(matcher, 'u').test(tool)
      for (const tool of ['apply_patch', 'Edit', 'Write', 'mcp__files__write', 'mcp__notre__x', 'mcp__notrecode2__fs_write', 'mcp__notrecode_', 'mcp__n'])
        assert.isTrue(matches(tool), tool)
      for (const tool of ['Bash', 'mcp__notrecode__fs_read']) assert.isFalse(matches(tool), tool)
      const answer = yield* answered('/bin/sh', ['-c', command], { tool_name: 'apply_patch' })
      assert.include(answer.stdout, '"permissionDecision":"deny"')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('a CLI NOTREcode cannot hold', () => {
  const turn = { held: { by: 'lead', why: 'setting' as const }, local: true, isolated: false }

  it('never starts a turn in a thread that only reads', () => {
    for (const protocol of [claudeCodeProtocol, codexProtocol, codexAppServerProtocol]) assert.isUndefined(cannotHold({ ...turn, protocol }), protocol.id)
    for (const protocol of [opencodeProtocol, piProtocol, antigravityProtocol]) assert.include(cannotHold({ ...turn, protocol })?.message, protocol.id)
    assert.include(cannotHold({ ...turn, protocol: claudeCodeProtocol, local: false })?.message, 'another machine')
    assert.include(cannotHold({ ...turn, protocol: claudeCodeProtocol, isolated: true })?.message, 'isolated')
    assert.include(cannotHold({ ...turn, protocol: piProtocol })?.hint, '--thread lead', 'the way out names the thread that decides')
    const planning = cannotHold({ ...turn, held: { by: 'plans', why: 'plan' }, protocol: piProtocol })
    assert.include(planning?.message, 'only reads')
    assert.include(planning?.hint, 'notre mode plans build')
  })
})
