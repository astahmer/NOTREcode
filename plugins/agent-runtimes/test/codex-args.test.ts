import { assert, describe, it } from '@effect/vitest'
import { type AgentInfo, agentRun, agentsGet } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { runsWatch } from '@notrecode/runs'
import type { RuntimeServices } from '@notrecode/runtime'
import { Effect, Stream } from 'effect'
import { codexProtocolId } from '@notrecode/agent-runtime-contracts/ids'
import { codexProtocol, McpGateway, McpGatewayServers } from '../src/index.ts'
import { type Scratch, accountIn, live, messagesOf, firstBootInSetup, scratch, session, spawns, textOf, threadWith } from './harness.ts'

firstBootInSetup()

/**
 * C8: what a `codex` turn is started with. `codex exec` refuses a workspace that is no git repository unless the run says
 * `--skip-git-repo-check`, so the flag is part of the protocol and not of the machine; and nothing but the account
 * profile selects `CODEX_HOME`, so a turn never silently reads the config home of whoever runs the harness.
 */

/** The CODEX_HOME the fake CLI ran under, as it echoes it at the end of its answer. */
const codexHomeIn = (text: string) => {
  const start = text.indexOf('codexHome:')
  assert.isAbove(start, -1, `the fake CLI did not echo its CODEX_HOME: ${text}`)
  const from = start + 'codexHome:'.length
  const end = text.indexOf('\n', from)
  return text.slice(from, end < 0 ? undefined : end)
}

/** The runtime under test, through the plugin a distribution ships: agent `codex`, the codex protocol, and the echo. */
const codexProvider = (fakeCli: string) => ({
  definition: {
    id: 'codex',
    description: 'OpenAI Codex through `codex exec --json`, with the flags this protocol sets.',
    protocol: codexProtocolId,
    binary: process.execPath,
    args: [fakeCli, '--fake-codex', '--fake-echo-argv'],
  },
  protocols: [codexProtocol],
})

/** One codex turn in a scratch installation, on `plugins` beside the runtime; answers the thread's text. */
const codexTurn = (dirs: Scratch, plugins: ReadonlyArray<Plugin<RuntimeServices>> = []) =>
  session(
    { ...dirs, mode: 'protocols', providers: [codexProvider(dirs.fakeCli)], plugins },
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const threadId = yield* threadWith('ping')
      const run = yield* kernel.invoke(agentRun, { threadId, agent: 'codex', wait: true })

      assert.strictEqual(run.state, 'completed')
      return textOf(yield* messagesOf(threadId))
    }),
  )

/**
 * One codex turn plus its run journal: the thread's text, and the `Progress` events the turn recorded in order. The run
 * has settled before the stream reads it, so `runs.watch` replays the journal and ends on the run's own completion.
 */
const codexTurnWith = (dirs: Scratch) =>
  session(
    { ...dirs, mode: 'protocols', providers: [codexProvider(dirs.fakeCli)] },
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const threadId = yield* threadWith('ping')
      const run = yield* kernel.invoke(agentRun, { threadId, agent: 'codex', wait: true })
      assert.strictEqual(run.state, 'completed')
      const events = yield* kernel.stream(runsWatch, { runId: run.runId }).pipe(
        Stream.takeUntil(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
        Stream.runCollect,
      )

      return {
        text: textOf(yield* messagesOf(threadId)),
        progress: [...events].flatMap(event => (event.event._tag === 'Progress' ? [event.event] : [])),
      }
    }),
  )

describe('the codex protocol argv', () => {
  it('asks for the JSON stream, skips the git-repo check and names a read-only sandbox before the prompt', () => {
    assert.deepStrictEqual(codexProtocol.args({ prompt: 'ping', sessionId: null, fullAccess: false }), [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '-c',
      'project_doc_max_bytes=131072',
      'ping',
    ])
  })

  it('names the model the thread selected, before `resume` and the prompt', () => {
    assert.deepStrictEqual(codexProtocol.args({ prompt: 'ping', sessionId: null, fullAccess: false, model: 'gpt-5-codex' }), [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '-c',
      'project_doc_max_bytes=131072',
      '--model',
      'gpt-5-codex',
      'ping',
    ])
    assert.notInclude(codexProtocol.args({ prompt: 'ping', sessionId: null, fullAccess: false }), '--model', 'no model selected adds no flag')
  })

  it('resumes a stored thread between the flags and the prompt', () => {
    assert.deepStrictEqual(codexProtocol.args({ prompt: 'ping', sessionId: 'thr-1', fullAccess: false }), [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '-c',
      'project_doc_max_bytes=131072',
      'resume',
      'thr-1',
      'ping',
    ])
  })

  it('runs a full-access thread with Codex’s own bypass, which drops the sandbox and the approvals together', () => {
    // `--sandbox danger-full-access` alone keeps Codex's approval escalations, and a headless turn cannot answer one
    // (`approval request failed`, owner r119): the mode that asks for nothing takes the flag that drops both.
    assert.deepStrictEqual(codexProtocol.args({ prompt: 'ping', sessionId: null, fullAccess: true }), [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      'project_doc_max_bytes=131072',
      'ping',
    ])
  })

  it('gives an auto-edit thread a writable sandbox, plus the store its workspace keeps outside the checkout', () => {
    // A jj secondary workspace keeps `.jj/repo` in another checkout, and Codex's workspace-write sandbox refuses the lock
    // that commits the turn unless the store is named (owner r119).
    assert.deepStrictEqual(codexProtocol.args({ prompt: 'ping', sessionId: null, fullAccess: false, editsAllowed: true, writableDirs: ['/main/.jj/repo'] }), [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'workspace-write',
      '--add-dir',
      '/main/.jj/repo',
      '-c',
      'project_doc_max_bytes=131072',
      'ping',
    ])
    // A checkout that keeps its store inside needs no `--add-dir`; a thread whose mode asks stays read-only.
    assert.deepStrictEqual(codexProtocol.args({ prompt: 'ping', sessionId: null, fullAccess: false, editsAllowed: true }), [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'workspace-write',
      '-c',
      'project_doc_max_bytes=131072',
      'ping',
    ])
  })
})

describe.concurrent('a codex turn on the CLI', () => {
  live(
    'runs `codex exec --json --skip-git-repo-check` and takes its config home from the account profile alone',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const profileDir = `${dirs.home}/profiles/codex-work`
        const text = yield* codexTurn(dirs, [
          accountIn({ runtime: 'codex', account: 'codex-work', profileDir, environment: profile => ({ CODEX_HOME: profile }) }),
        ])
        // The protocol's own flags follow the fake CLI's own: `exec`, the JSON stream, the flag that makes a workspace
        // without a repository usable, the sandbox the turn can write nothing under, and the prompt last.
        assert.include(text, 'argv:[--fake-codex --fake-echo-argv exec --json --skip-git-repo-check --sandbox read-only -c project_doc_max_bytes=131072 ping]')
        assert.strictEqual(codexHomeIn(text), profileDir, 'the account profile is the CLI config home, nothing else')
      }),
    spawns(1),
  )

  /**
   * The floor a subscription turn owes the app (quality-web-real finding 3): `codex exec` cannot park a guarded write for
   * a person, so a non-full-access thread must not hand it a writable sandbox. The policy is journaled once, before the
   * process exists, so a run card or a reader of the journal names where a guarded action has to go instead.
   */
  live(
    'runs the CLI read-only and records the approval policy once before it starts',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seen = yield* codexTurnWith(dirs)
        assert.include(
          seen.text,
          'argv:[--fake-codex --fake-echo-argv exec --json --skip-git-repo-check --sandbox read-only -c project_doc_max_bytes=131072 ping]',
        )
        assert.notInclude(seen.text, 'workspace-write', 'a thread that never opted out of asking gets no writable sandbox')
        // One entry, keyed so a reader finds it, and it comes before the first tool the CLI ran: the policy was settled
        // before the process started, not inferred from what the CLI said afterwards.
        const policy = seen.progress.flatMap((event, index) => (event.key === 'external-approval-policy' ? [[index, event.label, event.phase] as const] : []))
        assert.deepStrictEqual(policy, [[0, 'read-only', 'succeeded']], 'one policy entry, first in the journal')
      }),
    spawns(1),
  )

  // Owner d22#1099: a role picked in the composer runs on the model the picker chose; on a CLI that model's turn still
  // carries the role's brief, as Codex's developer instructions (`-c developer_instructions=…`).
  live(
    "carries the brief of the agent profile a role's turn names as Codex's developer instructions",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const reviewer: AgentInfo = {
          id: 'reviewer',
          description: 'Reviews.',
          instructions: 'Review the diff.',
          model: null,
          systemPrompt: '',
          tools: [],
          approvalMode: 'inherit',
          maxSteps: null,
          isDefault: false,
        }
        const profiles = definePlugin({
          id: 'fixture-reviewer-profile',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(agentsGet).around({
              name: 'reviewer',
              band: 'policy',
              wrap: next => input => (input.id === 'reviewer' ? Effect.succeed(reviewer) : next(input)),
            }),
          ]),
        })
        const text = yield* session(
          { ...dirs, mode: 'protocols', providers: [codexProvider(dirs.fakeCli)], plugins: [profiles] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('ping')
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'codex', profile: 'reviewer', wait: true })

            assert.strictEqual(run.state, 'completed')
            return textOf(yield* messagesOf(threadId))
          }),
        )
        assert.include(text, '--sandbox read-only -c developer_instructions="Review the diff." -c project_doc_max_bytes=131072 ping]')
      }),
    spawns(1),
  )

  live(
    'hands a turn on this machine the MCP gateway the runtime was set up with, scoped to the turn’s thread and run',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seen = yield* session(
          { ...dirs, mode: 'protocols', providers: [codexProvider(dirs.fakeCli)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('ping')
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'codex', wait: true })

            assert.strictEqual(run.state, 'completed')
            return { threadId, runId: run.runId, text: textOf(yield* messagesOf(threadId)) }
          }),
        ).pipe(Effect.provideService(McpGateway, McpGatewayServers.for({ home: dirs.home, host: { execPath: 'notre', script: undefined } })))
        assert.include(seen.text, '--sandbox read-only -c mcp_servers.notrecode.command="notre" -c mcp_servers.notrecode.args=')
        // The calls the agent makes through notrecode's server run in its own thread, as its shell commands' `notre` calls do.
        assert.include(
          seen.text,
          `mcp_servers.notrecode.env={ NOTRECODE_HOME = "${dirs.home}", NOTRE_THREAD_ID = "${seen.threadId}", NOTRE_AGENT_ID = "agent:codex", NOTRE_RUN_ID = "${seen.runId}" } -c project_doc_max_bytes=131072 ping]`,
        )
      }),
    spawns(1),
  )

  live(
    'runs the reasoning effort agent.run asked for, as the native loop does',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const text = yield* session(
          { ...dirs, mode: 'protocols', providers: [codexProvider(dirs.fakeCli)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('ping')
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'codex', wait: true, reasoningEffort: 'high' })

            assert.strictEqual(run.state, 'completed')
            return textOf(yield* messagesOf(threadId))
          }),
        )
        assert.include(text, '--sandbox read-only -c model_reasoning_effort="high" -c project_doc_max_bytes=131072 ping]')
      }),
    spawns(1),
  )

  live(
    'adds no CODEX_HOME of its own: with no account profile the CLI keeps the environment it was started in',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const text = yield* codexTurn(dirs)
        // Nothing registered `agent.external.account`, so the profile is empty and the CLI inherits this process's: a
        // runtime that picked a home for the user would break the login the user already made.
        assert.strictEqual(codexHomeIn(text), process.env.CODEX_HOME ?? 'unset')
      }),
    spawns(1),
  )
})
