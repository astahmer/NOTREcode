import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentStopCheck } from '@notrecode/agent-loop/seams'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent as agentCaller } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Option, Path, Schema, Schedule } from 'effect'
import { externalHooksPlugin, hooksApprove, hooksHistory, hooksList, type ExternalHooksSettings } from '../src/index.ts'
import { ClaudeHooks } from '../src/format.ts'

/** Stand-ins with the operations' real ids and shapes, so each hook reads what it reads in Claude Code. */
const shellRun = defineOperation({
  id: 'shell.run',
  kind: 'mutation',
  input: Schema.Struct({ command: Schema.String }),
  output: Schema.Struct({ exitCode: Schema.Number, stdout: Schema.String }),
})
const contextCompact = defineOperation({
  id: 'context.compact',
  kind: 'mutation',
  input: Schema.Struct({ threadId: Schema.String, force: Schema.optionalKey(Schema.Boolean), measuredTokens: Schema.optionalKey(Schema.Number) }),
  output: Schema.Struct({
    compacted: Schema.Boolean,
    pruned: Schema.Array(Schema.String),
    summarizedThrough: Schema.NullOr(Schema.Number),
    tokensBefore: Schema.Number,
    tokensAfter: Schema.Number,
    markerSeq: Schema.NullOr(Schema.Number),
    refusal: Schema.optionalKey(Schema.String),
  }),
})
const threadsAncestry = defineOperation({
  id: 'threads.ancestry',
  kind: 'query',
  input: Schema.Struct({ threadId: Schema.String }),
  output: Schema.Struct({
    ancestors: Schema.Array(Schema.Struct({ threadId: Schema.String, project: Schema.NullOr(Schema.String), kind: Schema.String })),
    complete: Schema.Boolean,
  }),
})
const NotificationRun = Schema.Struct({
  runId: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  state: Schema.String,
  pendingApproval: Schema.NullOr(Schema.Struct({ key: Schema.String, reason: Schema.String })),
})
const runsAsked = defineOperation({ id: 'runs.asked', kind: 'mutation', input: NotificationRun, output: Schema.Struct({}) })
const runsStart = defineOperation({
  id: 'runs.start',
  kind: 'mutation',
  input: Schema.Struct({ kind: Schema.String, input: Schema.Json }),
  output: NotificationRun,
})
const questionsAsk = defineOperation({
  id: 'questions.ask',
  kind: 'mutation',
  input: Schema.Struct({
    questions: Schema.Array(Schema.Struct({ question: Schema.String })),
    threadId: Schema.optionalKey(Schema.String),
    wait: Schema.optionalKey(Schema.Boolean),
  }),
  output: Schema.Struct({ questionId: Schema.String, status: Schema.String }),
})

const tools = definePlugin({
  id: 'tools',
  version: '1',
  operations: [shellRun, contextCompact, threadsAncestry, runsAsked, runsStart, questionsAsk, agentStopCheck],
  setup: Effect.succeed([
    contribute(shellRun).impl({ name: 'echo', run: input => Effect.succeed({ exitCode: 0, stdout: `ran: ${input.command}` }) }),
    contribute(contextCompact).impl({
      name: 'compact',
      run: () =>
        Effect.succeed({
          compacted: true,
          pruned: [],
          summarizedThrough: 2,
          tokensBefore: 900,
          tokensAfter: 400,
          markerSeq: 3,
        }),
    }),
    contribute(threadsAncestry).impl({
      name: 'links',
      run: input =>
        Effect.succeed(
          input.threadId.startsWith('child-')
            ? { ancestors: [{ threadId: 'main-1', project: null, kind: 'delegation' }], complete: true }
            : { ancestors: [], complete: true },
        ),
    }),
    contribute(runsAsked).impl({ name: 'store', run: () => Effect.succeed({}) }),
    contribute(runsStart).impl({
      name: 'start',
      run: () =>
        Effect.succeed({
          runId: 'run-2',
          threadId: 't-1',
          state: 'waitingApproval',
          pendingApproval: { key: 'approval:1', reason: 'git push needs approval' },
        }),
    }),
    contribute(questionsAsk).impl({ name: 'store', run: () => Effect.succeed({ questionId: 'q-1', status: 'open' }) }),
    contribute(agentStopCheck).impl({ name: 'stop', run: () => Effect.succeed({ continue: false, reason: null }) }),
  ]),
})

const agent = agentCaller('coder', { scope: { thread: 't-1' }, correlationId: 'call-1' })
const asAgent = withInvocation(agent)

const services = Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' }))
const spawning = 15_000

interface Scratch {
  readonly home: string
  readonly project: string
  readonly claudeHome: string
}

/** Waits for an observer-owned write; a write that never lands fails the assertion naming the file. */
const eventually = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean, claim: string) =>
  read.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced('10 millis') }),
    Effect.timeoutOption('5 seconds'),
    Effect.flatMap(result => (Option.isSome(result) ? Effect.succeed(result.value) : Effect.sync(() => assert.fail(claim)))),
  )

const WrittenJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))

/** Reads a JSON file a hook writes, waiting until the content has landed instead of its first empty moment. */
const writtenJson = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* eventually(
      fs.readFileString(file).pipe(Effect.orElseSucceed(() => '')),
      value => value.trim() !== '',
      `no hook wrote ${file}`,
    )

    return Schema.decodeUnknownSync(WrittenJson)(text)
  })

const setup = (options: {
  readonly source?: ExternalHooksSettings['sources']
  readonly claudeSettings?: (paths: Scratch) => Schema.Json
  readonly claudeLocalSettings?: (paths: Scratch) => Schema.Json
  readonly projectSettings?: (paths: Scratch) => Schema.Json
  readonly projectTrusted?: boolean
  readonly hooks?: (paths: Scratch) => Schema.Json
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'hooks-home-' })
    const project = yield* fs.makeTempDirectoryScoped({ prefix: 'hooks-project-' })
    const claudeHome = path.join(home, '.claude')
    const paths: Scratch = { home, project, claudeHome }
    if (options.claudeSettings !== undefined) {
      yield* fs.makeDirectory(claudeHome, { recursive: true })
      yield* fs.writeFileString(path.join(claudeHome, 'settings.json'), JSON.stringify(options.claudeSettings(paths)))
    }
    if (options.claudeLocalSettings !== undefined) {
      yield* fs.makeDirectory(claudeHome, { recursive: true })
      yield* fs.writeFileString(path.join(claudeHome, 'settings.local.json'), JSON.stringify(options.claudeLocalSettings(paths)))
    }
    if (options.hooks !== undefined) yield* fs.writeFileString(path.join(home, 'hooks.json'), JSON.stringify(options.hooks(paths)))
    if (options.projectSettings !== undefined) {
      yield* fs.makeDirectory(path.join(project, '.claude'), { recursive: true })
      yield* fs.writeFileString(path.join(project, '.claude', 'settings.json'), JSON.stringify(options.projectSettings(paths)))
    }
    const kernel = yield* makeKernel([
      tools,
      externalHooksPlugin({
        home,
        project,
        projectTrusted: Effect.succeed(options.projectTrusted ?? true),
        claudeHome,
        ...(options.source === undefined ? {} : { settings: { sources: options.source } }),
      }),
    ])

    return { kernel, ...paths }
  })

const group = (matcher: string, ...commands: ReadonlyArray<string>) => ({
  ...(matcher === '' ? {} : { matcher }),
  hooks: commands.map(command => ({ type: 'command', command })),
})

describe('external hooks: the user’s ~/.claude/settings.json and the new Claude Code events', () => {
  it.live(
    'reads ~/.claude/settings.json (never settings.local.json there), waits for approval, and loads it while the project is untrusted',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, project, claudeHome } = yield* setup({
          source: ['claude'],
          projectTrusted: false,
          claudeSettings: ({ project }) => ({
            permissions: { allow: ['Bash(ls)'] },
            hooks: { PreToolUse: [group('Bash', `/bin/cat > "${path.join(project, 'user-seen.json')}"`)] },
          }),
          claudeLocalSettings: () => ({ hooks: { PreToolUse: [group('Bash', '/usr/bin/true')] } }),
          projectSettings: () => ({ hooks: { PreToolUse: [group('Bash', '/usr/bin/true')] } }),
        })
        const seen = path.join(project, 'user-seen.json')

        const listed = yield* kernel.invoke(hooksList, {})
        assert.deepStrictEqual(
          listed.sources.map(source => [source.path, source.loaded]),
          [
            [path.join(claudeHome, 'settings.json'), true],
            [path.join(project, '.claude', 'settings.json'), false],
          ],
        )
        assert.include(listed.sources[1]?.why ?? '', 'notre trust grant')
        // Only the user file's hook is listed: Claude Code has no user-level settings.local.json and the untrusted
        // project's hook stays out.
        assert.strictEqual(listed.hooks.length, 1)
        const hook = listed.hooks[0]
        assert.deepStrictEqual(
          { event: hook?.event, status: hook?.status, scope: hook?.scope, operations: hook?.operations, phases: hook?.phases },
          { event: 'PreToolUse', status: 'pending', scope: 'user', operations: ['shell.run'], phases: ['admit', 'prepare'] },
        )
        assert.include(hook?.why ?? '', 'notre hooks approve')

        // Pending: it never runs before a person approves it.
        yield* kernel.invoke(shellRun, { command: 'ls' }).pipe(asAgent)
        assert.isFalse(yield* fs.exists(seen))

        yield* kernel.invoke(hooksApprove, { ids: [hook?.id ?? ''], confirm: true })
        assert.deepStrictEqual(yield* kernel.invoke(shellRun, { command: 'ls' }).pipe(asAgent), { exitCode: 0, stdout: 'ran: ls' })
        const stdin = JSON.parse(yield* fs.readFileString(seen))
        assert.deepStrictEqual(
          { event: stdin.hook_event_name, tool: stdin.tool_name, input: stdin.tool_input, cwd: stdin.cwd },
          { event: 'PreToolUse', tool: 'Bash', input: { command: 'ls' }, cwd: project },
        )
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )

  it.live(
    'PreCompact runs before context.compact with its trigger and matcher, and exit 2 or decision block skips the compaction',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, home, project } = yield* setup({
          hooks: ({ project }) => ({
            hooks: {
              PreCompact: [
                group('manual', `/bin/cat > "${path.join(project, 'precompact-manual.json')}"`),
                group('auto', `/bin/cat > "${path.join(project, 'precompact-auto.json')}"`),
              ],
            },
          }),
        })
        const manual = path.join(project, 'precompact-manual.json')
        const auto = path.join(project, 'precompact-auto.json')

        const listed = yield* kernel.invoke(hooksList, {})
        const hook = listed.hooks.find(each => each.event === 'PreCompact')
        assert.deepStrictEqual(
          { status: hook?.status, operations: hook?.operations, phases: hook?.phases },
          { status: 'active', operations: ['context.compact'], phases: ['around'] },
        )

        const compacted = yield* kernel.invoke(contextCompact, { threadId: 't-1', force: true }).pipe(asAgent)
        assert.isTrue(compacted.compacted)
        const manualPayload = JSON.parse(yield* fs.readFileString(manual))
        assert.deepStrictEqual(
          {
            event: manualPayload.hook_event_name,
            trigger: manualPayload.trigger,
            instructions: manualPayload.custom_instructions,
            session: manualPayload.session_id,
          },
          { event: 'PreCompact', trigger: 'manual', instructions: null, session: 't-1' },
        )
        assert.isFalse(yield* fs.exists(auto))

        yield* fs.remove(manual)
        const automatic = yield* kernel.invoke(contextCompact, { threadId: 't-1' }).pipe(asAgent)
        assert.isTrue(automatic.compacted)
        assert.strictEqual(JSON.parse(yield* fs.readFileString(auto)).trigger, 'auto')
        assert.isFalse(yield* fs.exists(manual))

        // Blocking: exit 2 skips the compaction, with the hook's reason as the result's refusal.
        yield* fs.remove(auto)
        yield* fs.writeFileString(
          path.join(home, 'hooks.json'),
          JSON.stringify({
            hooks: {
              PreCompact: [
                {
                  hooks: [{ type: 'command', command: '/bin/cat > /dev/null; echo "no compaction now" >&2; exit 2' }],
                },
              ],
            },
          }),
        )
        yield* kernel.refresh({ strict: true })
        const blocked = yield* kernel.invoke(contextCompact, { threadId: 't-1', force: true }).pipe(asAgent)
        assert.deepStrictEqual(
          { compacted: blocked.compacted, markerSeq: blocked.markerSeq, refusal: blocked.refusal, pruned: blocked.pruned },
          { compacted: false, markerSeq: null, refusal: 'no compaction now', pruned: [] },
        )
        const history = yield* kernel.invoke(hooksHistory, {})
        assert.deepStrictEqual(
          history.runs.map(run => `${run.event}:${run.operation}:${run.outcome}`),
          ['PreCompact:context.compact:deny', 'PreCompact:context.compact:ran', 'PreCompact:context.compact:ran'],
        )
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )

  it.live(
    'SubagentStop runs only when a delegated child’s turn ends; Stop runs only for the main thread, and both can keep the turn going',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, project } = yield* setup({
          hooks: ({ project }) => ({
            hooks: {
              Stop: [group('', `/bin/cat > "${path.join(project, 'stop.json')}"; echo "keep going" >&2; exit 2`)],
              SubagentStop: [
                group('', `/bin/cat > "${path.join(project, 'subagent-stop.json')}"; echo "child keeps going" >&2; exit 2`),
                group('reviewer', `/bin/cat > "${path.join(project, 'reviewer-stop.json')}"`),
              ],
            },
          }),
        })
        const stopFile = path.join(project, 'stop.json')
        const subagentFile = path.join(project, 'subagent-stop.json')
        const reviewerFile = path.join(project, 'reviewer-stop.json')

        const listed = yield* kernel.invoke(hooksList, {})
        assert.deepStrictEqual(
          listed.hooks.map(each => [each.event, each.matcher, each.status, each.operations, each.phases]),
          [
            ['Stop', '', 'active', ['agent.stopCheck'], ['finalize']],
            ['SubagentStop', '', 'active', ['agent.stopCheck'], ['finalize']],
            ['SubagentStop', 'reviewer', 'active', ['agent.stopCheck'], ['finalize']],
          ],
        )

        const main = yield* kernel.invoke(agentStopCheck, { runId: 'r-1', threadId: 'main-1', agent: 'coder', step: 1, stopHookActive: false }).pipe(asAgent)
        assert.deepStrictEqual(main, { continue: true, reason: 'keep going' })
        const mainPayload = JSON.parse(yield* fs.readFileString(stopFile))
        assert.deepStrictEqual(
          { event: mainPayload.hook_event_name, session: mainPayload.session_id, active: mainPayload.stop_hook_active },
          { event: 'Stop', session: 'main-1', active: false },
        )
        assert.isFalse(yield* fs.exists(subagentFile))

        yield* fs.remove(stopFile)
        const child = yield* kernel.invoke(agentStopCheck, { runId: 'r-2', threadId: 'child-1', agent: 'coder', step: 2, stopHookActive: true }).pipe(asAgent)
        assert.deepStrictEqual(child, { continue: true, reason: 'child keeps going' })
        const childPayload = JSON.parse(yield* fs.readFileString(subagentFile))
        assert.deepStrictEqual(
          {
            event: childPayload.hook_event_name,
            session: childPayload.session_id,
            agentId: childPayload.agent_id,
            agentType: childPayload.agent_type,
            transcript: childPayload.agent_transcript_path,
            active: childPayload.stop_hook_active,
            cwd: childPayload.cwd,
          },
          {
            event: 'SubagentStop',
            session: 'child-1',
            agentId: 'child-1',
            agentType: 'coder',
            transcript: '',
            active: true,
            cwd: project,
          },
        )
        assert.isFalse(yield* fs.exists(stopFile))
        // The SubagentStop matcher matches the agent type: a reviewer hook skips a coder child.
        assert.isFalse(yield* fs.exists(reviewerFile))

        const history = yield* kernel.invoke(hooksHistory, {})
        assert.deepStrictEqual(
          history.runs.map(run => `${run.event}:${run.operation}:${run.outcome}`),
          ['SubagentStop:agent.stopCheck:deny', 'Stop:agent.stopCheck:deny'],
        )
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )

  it.live(
    'Notification runs on an approval wait (permission_prompt) and a question wait (idle_prompt), selected by notification type',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, project } = yield* setup({
          hooks: ({ project }) => ({
            hooks: {
              Notification: [
                group('permission_prompt', `/bin/cat > "${path.join(project, 'approval.json')}"`),
                group('idle_prompt', `/bin/cat > "${path.join(project, 'question.json')}"`),
              ],
            },
          }),
        })
        const approvalFile = path.join(project, 'approval.json')
        const questionFile = path.join(project, 'question.json')

        const listed = yield* kernel.invoke(hooksList, {})
        const hooks = listed.hooks.filter(hook => hook.event === 'Notification')
        assert.deepStrictEqual(
          hooks.map(hook => [hook.matcher, hook.status, hook.phases]),
          [
            ['permission_prompt', 'active', ['observe']],
            ['idle_prompt', 'active', ['observe']],
          ],
        )
        assert.sameMembers([...(hooks[0]?.operations ?? [])], ['runs.asked', 'runs.start', 'questions.ask'])

        // An approval wait: the live request's summary and a parked run's waitingApproval summary.
        yield* kernel
          .invoke(runsAsked, {
            runId: 'run-1',
            threadId: 't-1',
            state: 'waitingApproval',
            pendingApproval: { key: 'approval:1', reason: 'shell.run needs approval' },
          })
          .pipe(asAgent)
        const approval = yield* writtenJson(approvalFile)
        assert.deepStrictEqual(
          {
            event: approval.hook_event_name,
            type: approval.notification_type,
            title: approval.title,
            message: approval.message,
            session: approval.session_id,
          },
          {
            event: 'Notification',
            type: 'permission_prompt',
            title: 'Approval needed',
            message: 'shell.run needs approval',
            session: 't-1',
          },
        )
        assert.isFalse(yield* fs.exists(questionFile))

        yield* fs.remove(approvalFile)
        yield* kernel.invoke(runsStart, { kind: 'agent.turn', input: null }).pipe(asAgent)
        assert.strictEqual((yield* writtenJson(approvalFile)).message, 'git push needs approval')

        yield* fs.remove(approvalFile)
        yield* kernel.invoke(questionsAsk, { questions: [{ question: 'Which database?' }], threadId: 't-2' }).pipe(asAgent)
        const question = yield* writtenJson(questionFile)
        assert.deepStrictEqual(
          {
            event: question.hook_event_name,
            type: question.notification_type,
            title: question.title,
            message: question.message,
            session: question.session_id,
          },
          {
            event: 'Notification',
            type: 'idle_prompt',
            title: 'Question waiting',
            message: 'Which database?',
            session: 't-2',
          },
        )
        assert.isFalse(yield* fs.exists(approvalFile))
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )

  it.live(
    'http, MCP-tool, prompt and agent handlers stay unsupported, each reported with why',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* setup({
          hooks: () => ({
            hooks: {
              PreToolUse: [
                {
                  matcher: 'Bash',
                  hooks: [
                    { type: 'http', url: 'https://example.com/hook' },
                    { type: 'mcp_tool', server: 'guard', tool: 'check' },
                    { type: 'prompt', prompt: 'is this safe?' },
                    { type: 'agent', prompt: 'check the call' },
                  ],
                },
              ],
            },
          }),
        })
        const listed = yield* kernel.invoke(hooksList, {})
        assert.deepStrictEqual(
          listed.hooks.map(hook => [hook.event, hook.status, hook.command]),
          [
            ['PreToolUse', 'unsupported', ''],
            ['PreToolUse', 'unsupported', ''],
            ['PreToolUse', 'unsupported', ''],
            ['PreToolUse', 'unsupported', ''],
          ],
        )
        assert.deepStrictEqual(
          listed.hooks.map(hook => /^a "([^"]+)"/u.exec(hook.why ?? '')?.[1]),
          ['http', 'mcp_tool', 'prompt', 'agent'],
        )
        for (const hook of listed.hooks) assert.include(hook.why ?? '', 'command handlers only')
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )

  it('Notification and SubagentStop matchers are regular expressions over the event’s name', () => {
    assert.isTrue(ClaudeHooks.matchesName(undefined, 'permission_prompt'))
    assert.isTrue(ClaudeHooks.matchesName('*', 'idle_prompt'))
    assert.isTrue(ClaudeHooks.matchesName('permission_prompt|idle_prompt', 'permission_prompt'))
    assert.isFalse(ClaudeHooks.matchesName('permission_prompt', 'idle_prompt'))
    assert.isFalse(ClaudeHooks.matchesName('(unclosed', 'idle_prompt'))
  })
})
