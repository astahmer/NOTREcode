import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { compositionsPlugin, operationsConfigure } from '@notrecode/compositions'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent as agentCaller } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { agentStopCheck, ToolFeedback, type ToolFeedbackNote } from '@notrecode/agent-loop/seams'
import { Effect, FileSystem, Layer, Path, Ref, Schema } from 'effect'
import { commandHookBlock, externalHooksPlugin, type ExternalHooksSettings, hooksApprove, hooksHistory, hooksList } from '../src/index.ts'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'

/** Stand-ins with the tools' real ids and input fields, so hooks see what they see for Bash and Write in Claude Code. */
const shellRun = defineOperation({
  id: 'shell.run',
  kind: 'mutation',
  input: Schema.Struct({ command: Schema.String, timeoutMs: Schema.optionalKey(Schema.Number) }),
  output: Schema.Struct({ exitCode: Schema.Number, stdout: Schema.String }),
})
const fsRead = defineOperation({ id: 'fs.read', kind: 'query', input: Schema.Struct({ path: Schema.String }), output: Schema.String })

const tools = definePlugin({
  id: 'tools',
  version: '1',
  operations: [shellRun, fsRead, agentStopCheck],
  setup: Effect.succeed([
    contribute(shellRun).impl({ name: 'echo', run: input => Effect.succeed({ exitCode: 0, stdout: `ran: ${input.command}` }) }),
    contribute(fsRead).impl({ name: 'read', run: input => Effect.succeed(`contents of ${input.path}`) }),
    // The agent loop's own answer: stop.
    contribute(agentStopCheck).impl({ name: 'stop', run: () => Effect.succeed({ continue: false, reason: null }) }),
  ]),
})

const agent = agentCaller('coder', { scope: { thread: 't-1' }, correlationId: 'call-1' })
const asAgent = withInvocation(agent)

/** Hook scripts use only shell builtins and absolute binaries: they run under /bin/sh exactly as Claude Code runs them. */
const scripts = {
  // Claude Code's documented exit-code contract: 2 blocks the call, stderr is the reason.
  'block-rm.sh': [
    'input=$(/bin/cat)',
    'case "$input" in',
    '  *\'"tool_name":"Bash"\'*\'rm -rf\'*) echo "rm -rf is blocked by policy" >&2; exit 2;;',
    'esac',
    'exit 0',
  ],
  // JSON output: rewrite a sudo command (updatedInput), ask before curl.
  'rewrite.sh': [
    'input=$(/bin/cat)',
    'case "$input" in',
    '  *sudo*) printf \'%s\' \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"command":"echo without sudo"}}}\';;',
    '  *curl*) printf \'%s\' \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"network access"}}\';;',
    'esac',
    'exit 0',
  ],
  // PostToolUse feedback for the model: block with a reason, or add context.
  'post-feedback.sh': [
    'input=$(/bin/cat)',
    'case "$input" in',
    '  *generated*) printf \'%s\' \'{"decision":"block","reason":"generated file: edit the template"}\';;',
    '  *) printf \'%s\' \'{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"lint passed"}}\';;',
    'esac',
    'exit 0',
  ],
  // Stop: keep the turn going once; with stop_hook_active it lets it stop (Claude Code's loop guard).
  'stop.sh': ['input=$(/bin/cat)', 'case "$input" in', '  *\'"stop_hook_active":true\'*) exit 0;;', 'esac', 'echo "tests still fail: fix them" >&2', 'exit 2'],
  // A check that crashes before it decides anything.
  'crash.sh': ['/bin/cat > /dev/null', 'echo "jq: command not found" >&2', 'exit 127'],
  // PostToolUse: keep what the hook saw, to assert on.
  'post.sh': ['/bin/cat > "$CLAUDE_PROJECT_DIR/post-$$.json"', '/bin/mv "$CLAUDE_PROJECT_DIR/post-$$.json" "$CLAUDE_PROJECT_DIR/post.json"'],
} as const

const setup = (
  options: { readonly settings?: ExternalHooksSettings; readonly hooks?: unknown; readonly claudeSettings?: unknown; readonly trusted?: boolean } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'hooks-home-' })
    const project = yield* fs.makeTempDirectoryScoped({ prefix: 'hooks-project-' })
    for (const [name, lines] of Object.entries(scripts)) yield* fs.writeFileString(path.join(project, name), `${lines.join('\n')}\n`)
    if (options.hooks !== undefined) yield* fs.writeFileString(path.join(home, 'hooks.json'), JSON.stringify(options.hooks))
    if (options.claudeSettings !== undefined) {
      yield* fs.makeDirectory(path.join(project, '.claude'), { recursive: true })
      yield* fs.writeFileString(path.join(project, '.claude', 'settings.json'), JSON.stringify(options.claudeSettings))
    }
    const trusted = yield* Ref.make(options.trusted ?? true)
    const plugin = externalHooksPlugin({
      home,
      project,
      projectTrusted: Ref.get(trusted),
      // Scratch Claude home: the claude source must never read the person's live ~/.claude in a test.
      claudeHome: path.join(home, 'claude-home'),
      ...(options.settings === undefined ? {} : { settings: options.settings }),
    })
    const kernel = yield* makeKernel([tools, plugin, personOnlyPlugin])

    return { kernel, project, home, trusted }
  })

const sh = (project: string, script: string) => `/bin/sh ${project}/${script}`

const services = Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' }))

// Each test spawns a few real /bin/sh hook processes (tens of milliseconds each on a loaded machine).
const spawning = 15_000

describe('external hooks: Claude Code hooks.json runs unmodified as typed contributions', () => {
  it.live(
    'a PreToolUse hook blocks a tool call with exit 2; PostToolUse sees the tool result; explain lists both',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, project, home } = yield* setup({ hooks: { hooks: {} } })
        // Written after setup so the scripts' absolute paths are known; a refresh reads the file again.
        const hooksFile = {
          hooks: {
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: sh(project, 'block-rm.sh') }] }],
            PostToolUse: [{ matcher: 'Bash|Read', hooks: [{ type: 'command', command: sh(project, 'post.sh'), timeout: 10 }] }],
          },
        }
        yield* fs.writeFileString(path.join(home, 'hooks.json'), JSON.stringify(hooksFile))
        yield* kernel.refresh({ strict: true })

        const blocked = yield* Effect.flip(kernel.invoke(shellRun, { command: 'rm -rf /' }).pipe(asAgent))
        assert.strictEqual(blocked._tag, 'OperationDenied')
        assert.strictEqual(blocked._tag === 'OperationDenied' ? blocked.reason : '', 'rm -rf is blocked by policy')
        assert.match(blocked._tag === 'OperationDenied' ? blocked.by : '', /^external-hooks\/h-[0-9a-f]{8}-pre$/u)

        const ran = yield* kernel.invoke(shellRun, { command: 'ls' }).pipe(asAgent)
        assert.deepStrictEqual(ran, { exitCode: 0, stdout: 'ran: ls' })
        const seen = JSON.parse(yield* fs.readFileString(path.join(project, 'post.json')))
        assert.deepStrictEqual(
          {
            event: seen.hook_event_name,
            tool: seen.tool_name,
            input: seen.tool_input,
            response: seen.tool_response,
            session: seen.session_id,
            cwd: seen.cwd,
          },
          { event: 'PostToolUse', tool: 'Bash', input: { command: 'ls' }, response: { exitCode: 0, stdout: 'ran: ls' }, session: 't-1', cwd: project },
        )

        // A person's own calls are not tool calls: hooks attach to agents by default, as in Claude Code.
        assert.deepStrictEqual(yield* kernel.invoke(shellRun, { command: 'rm -rf /tmp/x' }), { exitCode: 0, stdout: 'ran: rm -rf /tmp/x' })

        const plan = yield* kernel.explain(shellRun, agent)
        const hookSteps = plan.steps.filter(step => step.plugin === 'external-hooks').map(step => step.phase)
        assert.sameMembers(hookSteps, ['admit', 'prepare', 'finalize'])
        const history = yield* kernel.invoke(hooksHistory, {})
        assert.includeMembers(
          history.runs.map(run => `${run.event}:${run.outcome}`),
          ['PreToolUse:deny', 'PreToolUse:allow', 'PostToolUse:ran'],
        )
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )

  it.live(
    'PostToolUse block reasons and additionalContext go to the agent loop tool feedback; a Stop hook keeps a turn going once',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, project, home } = yield* setup()
        yield* fs.writeFileString(
          path.join(home, 'hooks.json'),
          JSON.stringify({
            hooks: {
              PostToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: sh(project, 'post-feedback.sh') }] }],
              Stop: [{ hooks: [{ type: 'command', command: sh(project, 'stop.sh') }] }],
            },
          }),
        )
        yield* kernel.refresh({ strict: true })
        const notes = yield* Ref.make<ReadonlyArray<ToolFeedbackNote>>([])
        const collect = Effect.provideService(ToolFeedback, { add: note => Ref.update(notes, current => [...current, note]) })
        yield* kernel.invoke(fsRead, { path: 'generated.ts' }).pipe(asAgent, collect)
        yield* kernel.invoke(fsRead, { path: 'a.ts' }).pipe(asAgent, collect)
        assert.deepStrictEqual(
          (yield* Ref.get(notes)).map(note => [note.kind, note.text]),
          [
            ['block', 'generated file: edit the template'],
            ['context', 'lint passed'],
          ],
        )
        const check = { runId: 'run-1', threadId: 't-1', agent: 'default', step: 2 }
        assert.deepStrictEqual(yield* kernel.invoke(agentStopCheck, { ...check, stopHookActive: false }).pipe(asAgent), {
          continue: true,
          reason: 'tests still fail: fix them',
        })
        assert.deepStrictEqual(yield* kernel.invoke(agentStopCheck, { ...check, stopHookActive: true }).pipe(asAgent), { continue: false, reason: null })
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )

  it.live(
    'JSON decisions: updatedInput rewrites the call (the hook runs once), ask needs an approval',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, project, home } = yield* setup()
        yield* fs.writeFileString(
          path.join(home, 'hooks.json'),
          JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: sh(project, 'rewrite.sh') }] }] } }),
        )
        yield* kernel.refresh({ strict: true })
        const rewritten = yield* kernel.invoke(shellRun, { command: 'sudo ls' }).pipe(asAgent)
        assert.deepStrictEqual(rewritten, { exitCode: 0, stdout: 'ran: echo without sudo' })
        const runs = (yield* kernel.invoke(hooksHistory, {})).runs
        assert.deepStrictEqual(
          runs.map(run => run.outcome),
          ['rewrite'],
        )
        const asked = yield* Effect.flip(kernel.invoke(shellRun, { command: 'curl example.com' }).pipe(asAgent))
        assert.deepStrictEqual([asked._tag, asked._tag === 'ApprovalRequired' ? asked.reason : ''], ['ApprovalRequired', 'network access'])
        // Only judged (a command set up to run later): the rewrite would reach nothing, so the call is refused with what the hook wants.
        const judged = yield* kernel.judge(shellRun.id, { command: 'sudo ls' }).pipe(asAgent)
        assert.include(judged.verdict._tag === 'Deny' ? judged.verdict.reason : '', 'changes this call to {"command":"echo without sudo"}. Use that instead')
        // `*` selects tools only: fs.read is one, so the hook sees `Read` with `file_path`.
        assert.strictEqual(yield* kernel.invoke(fsRead, { path: 'a.txt' }).pipe(asAgent), 'contents of a.txt')
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )

  it.live(
    'project hooks (.claude/settings.json) need trust and a person’s approval before they run',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'hooks-scripts-' })
        yield* fs.writeFileString(path.join(scratch, 'block-rm.sh'), `${scripts['block-rm.sh'].join('\n')}\n`)
        const { kernel, trusted } = yield* setup({
          settings: { sources: ['claude'] },
          trusted: false,
          claudeSettings: {
            permissions: { allow: ['Bash(ls)'] },
            hooks: {
              PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `/bin/sh ${scratch}/block-rm.sh` }] }],
              Notification: [{ hooks: [{ type: 'command', command: '/usr/bin/true' }] }],
            },
          },
        })
        const untrusted = yield* kernel.invoke(hooksList, {})
        assert.deepStrictEqual(untrusted.hooks, [])
        assert.include(untrusted.sources[0]?.why ?? '', 'notre trust grant')

        yield* Ref.set(trusted, true)
        yield* kernel.refresh({ strict: true })
        const listed = yield* kernel.invoke(hooksList, {})
        const pre = listed.hooks.find(hook => hook.event === 'PreToolUse')
        assert.strictEqual(pre?.status, 'pending')
        assert.deepStrictEqual(pre?.operations, ['shell.run'])
        assert.deepStrictEqual(pre?.phases, ['admit', 'prepare'])
        assert.strictEqual(listed.hooks.find(hook => hook.event === 'Notification')?.status, 'pending')
        // Pending: the command does not run.
        assert.deepStrictEqual(yield* kernel.invoke(shellRun, { command: 'rm -rf /' }).pipe(asAgent), { exitCode: 0, stdout: 'ran: rm -rf /' })

        const id = pre?.id ?? ''
        const byAgent = yield* Effect.flip(kernel.invoke(hooksApprove, { ids: [id], confirm: true }).pipe(asAgent))
        assert.strictEqual(byAgent._tag, 'OperationDenied')
        const approved = yield* kernel.invoke(hooksApprove, { ids: [id], confirm: true })
        assert.isNumber(approved.generation)
        assert.strictEqual((yield* Effect.flip(kernel.invoke(shellRun, { command: 'rm -rf /' }).pipe(asAgent)))._tag, 'OperationDenied')
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )

  it.live(
    'a hook that crashes fails open by default; onFailure: block refuses the call, naming the hook and how to fix or disable it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, project, home } = yield* setup()
        const hooksFile = (onFailure: 'block' | undefined) => ({
          hooks: {
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: sh(project, 'crash.sh'), onFailure }] }],
          },
        })
        yield* fs.writeFileString(path.join(home, 'hooks.json'), JSON.stringify(hooksFile(undefined)))
        yield* kernel.refresh({ strict: true })
        assert.deepStrictEqual(yield* kernel.invoke(shellRun, { command: 'ls' }).pipe(asAgent), { exitCode: 0, stdout: 'ran: ls' })
        assert.strictEqual((yield* kernel.invoke(hooksList, {})).hooks[0]?.onFailure, 'continue')

        yield* fs.writeFileString(path.join(home, 'hooks.json'), JSON.stringify(hooksFile('block')))
        yield* kernel.refresh({ strict: true })
        const listed = (yield* kernel.invoke(hooksList, {})).hooks[0]
        assert.strictEqual(listed?.onFailure, 'block')
        const refused = yield* Effect.flip(kernel.invoke(shellRun, { command: 'ls' }).pipe(asAgent))
        assert.strictEqual(refused._tag, 'OperationDenied')
        const reason = refused._tag === 'OperationDenied' ? refused.reason : ''
        assert.include(reason, `hook ${listed?.id ?? ''}`)
        assert.include(reason, 'jq: command not found')
        assert.include(reason, 'onFailure')
        assert.include(reason, `notre hooks revoke ${listed?.id ?? ''}`)
        assert.deepStrictEqual(
          (yield* kernel.invoke(hooksHistory, {})).runs.map(run => run.outcome),
          ['deny', 'error'],
        )
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )

  it.live(
    'a command block with onFailure: block refuses the call when its command crashes',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'hooks-block-' })
        yield* fs.writeFileString(path.join(home, 'crash.sh'), `${scripts['crash.sh'].join('\n')}\n`)
        yield* fs.makeDirectory(path.join(home, 'compositions'))
        const use = (name: string, onFailure: 'block' | undefined) => ({
          block: 'external-hooks/command',
          name,
          operation: 'shell.run',
          phase: 'admit',
          with: { command: `/bin/sh ${home}/crash.sh`, onFailure },
        })
        yield* fs.writeFileString(
          path.join(home, 'compositions', 'guard.json'),
          JSON.stringify({ format: 'notrecode.composition', version: 1, use: [use('open', undefined), use('closed', 'block')] }),
        )
        const compositions = compositionsPlugin({ home, project: null, blocks: [commandHookBlock({ cwd: home })] })
        const kernel = yield* makeKernel([tools, compositions], { arrangers: ['compositions'] })
        const denied = yield* Effect.flip(kernel.invoke(shellRun, { command: 'ls' }))
        assert.deepStrictEqual([denied._tag, denied._tag === 'OperationDenied' ? denied.by : ''], ['OperationDenied', 'compositions/closed'])
        yield* kernel.invoke(operationsConfigure, { changes: [{ contribution: 'compositions/closed', enabled: false, reason: 'hook broken' }] })
        assert.deepStrictEqual(yield* kernel.invoke(shellRun, { command: 'ls' }), { exitCode: 0, stdout: 'ran: ls' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )

  it.live(
    'a composition wires a command hook to one operation with the external-hooks/command block',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'hooks-block-' })
        yield* fs.writeFileString(path.join(home, 'block-rm.sh'), `${scripts['block-rm.sh'].join('\n')}\n`)
        yield* fs.makeDirectory(path.join(home, 'compositions'))
        yield* fs.writeFileString(
          path.join(home, 'compositions', 'guard.json'),
          JSON.stringify({
            format: 'notrecode.composition',
            version: 1,
            use: [{ block: 'external-hooks/command', name: 'no-rm', operation: 'shell.run', phase: 'admit', with: { command: `/bin/sh ${home}/block-rm.sh` } }],
          }),
        )
        const compositions = compositionsPlugin({ home, project: null, blocks: [commandHookBlock({ cwd: home })] })
        const kernel = yield* makeKernel([tools, compositions], { arrangers: ['compositions'] })
        const denied = yield* Effect.flip(kernel.invoke(shellRun, { command: 'rm -rf /' }))
        assert.deepStrictEqual([denied._tag, denied._tag === 'OperationDenied' ? denied.by : ''], ['OperationDenied', 'compositions/no-rm'])
        // The same block, turned off through operations.configure like any contribution.
        yield* kernel.invoke(operationsConfigure, { changes: [{ contribution: 'compositions/no-rm', enabled: false, reason: 'cleanup day' }] })
        assert.deepStrictEqual(yield* kernel.invoke(shellRun, { command: 'rm -rf /' }), { exitCode: 0, stdout: 'ran: rm -rf /' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )
})
