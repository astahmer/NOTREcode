import { assert, describe, it } from '@effect/vitest'
import { agentInterrupt, agentRun } from '@notrecode/agent-loop/contracts'
import { runsWatch } from '@notrecode/runs'
import { messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Fiber, FileSystem, Path, Stream } from 'effect'
import { repoRoot } from './support/processes.ts'
import { buildCli, client, installation, jjEnvironment, jjRepository, notreOk, platform, serve } from './support/installation.ts'

/**
 * The recorded `claude -p --output-format stream-json` stand-in from @notrecode/agent-runtimes: it echoes the prompt, the
 * resume id and its working directory, reports a tool call and usage, or hangs (`--fake-hang`). Run by this Node.
 */
const runtimesPlugin = (fakeCli: string) => `import { claudeCodeRuntime } from '@notrecode/agent-runtimes'

export default claudeCodeRuntime({ binary: globalThis.process.execPath, args: [${JSON.stringify(fakeCli)}] })
`
const hangingPlugin = (fakeCli: string) => `import { externalAgentPlugin } from '@notrecode/agent-runtimes'

export default externalAgentPlugin({
  id: 'claude-hang',
  description: 'A Claude Code session that never finishes.',
  protocol: 'claude-code',
  binary: globalThis.process.execPath,
  args: [${JSON.stringify(fakeCli)}, '--fake-hang'],
})
`

describe('criterion 8: a thread runs on an external agent CLI through agent.run', () => {
  it.live(
    '`notre chat --agent claude-code` runs the CLI in the thread workspace, resumes its session on the next turn, and agent.interrupt cancels a running one',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const fakeCli = path.join(yield* repoRoot, 'plugins/agent-runtimes/test/fixtures/fake-cli.mjs')
        const cli = yield* buildCli
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-acceptance-external-' })
        const project = path.join(scratch, 'project')
        yield* jjRepository(project, { 'README.md': '# demo\n' })
        const where = yield* installation({ project })
        yield* where.writePlugin('claude-code.plugin.ts', runtimesPlugin(fakeCli))
        yield* where.writePlugin('claude-hang.plugin.ts', hangingPlugin(fakeCli))

        // Same command, same thread model, same workspace isolation as the native loop; only --agent differs.
        const first = yield* notreOk(cli, where, ['chat', 'new', 'hello claude', '--agent', 'claude-code', '--workspace'], jjEnvironment)
        const workspace = /^workspace (.+)$/m.exec(first.stderr)?.[1] ?? ''
        assert.notStrictEqual(workspace, '', first.stderr)
        assert.match(first.stderr, /run [0-9a-f-]+: completed/)
        const threadId = (yield* notreOk(cli, where, ['threads', 'list'])).stdout.split('\t')[0] ?? ''
        const transcript = (yield* notreOk(cli, where, ['threads', 'show', threadId])).stdout
        assert.include(transcript, 'prompt:hello claude resume:none cwd:')
        // The CLI reports its realpath (/private/var on macOS); the workspace directory name is the stable part.
        assert.include(transcript, `${path.basename(workspace)}`, `the external CLI ran inside the thread workspace:\n${transcript}`)
        // `threads show` prints `kind:id`: the external agent's id already carries its kind, so it is not prefixed twice
        // (dogfooding F20; the unit test is plugins/threads/test/w2-threads.test.ts).
        assert.include(transcript, 'agent:claude-code', 'its output is posted as the external agent')
        assert.include(transcript, '[tool Read]', 'its own tool calls are shown, not re-run')

        const second = yield* notreOk(cli, where, ['chat', threadId, 'and again', '--agent', 'claude-code'])
        assert.match(second.stderr, /run [0-9a-f-]+: completed/)
        const resumed = (yield* notreOk(cli, where, ['threads', 'show', threadId])).stdout
        assert.include(resumed, 'prompt:and again resume:sess-1', 'the next turn resumed the stored CLI session with only the new prompt')
        const runs = (yield* notreOk(cli, where, ['runs', 'list'])).stdout
        assert.strictEqual(runs.split('\n').filter(line => / completed +agent\.external\.claude-code /u.test(line)).length, 2, runs)

        // Run control: a running external turn is interrupted like a native one (the CLI's process group is killed).
        // The CLI runs on the owner's subscription login, so the caller is the owner's own credential: a grant is refused.
        yield* where.writeConfig({ server: { tokens: [{ token: 'secret:SERVER_OWNER', participant: { id: 'alice', kind: 'human' } }] } })
        const served = yield* serve(cli, where, { NOTRECODE_SECRET_SERVER_OWNER: 'alice-token' })
        const alice = yield* client(served.wsUrl, 'alice-token')
        const thread = yield* alice.invoke(threadsCreate, { title: 'long task' })
        const working = yield* Effect.forkScoped(
          alice.stream(messagesWatch, { thread: thread.id }).pipe(
            Stream.filter(event => event._tag === 'Delta' && JSON.stringify(event.message.parts).includes('working')),
            Stream.runHead,
          ),
        )
        yield* alice.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'do the long thing' }] })
        const started = yield* alice.invoke(agentRun, { threadId: thread.id, agent: 'claude-hang' })
        assert.isTrue(started.started)
        // The CLI is up and talking once its first assistant line is in the thread.
        yield* Fiber.join(working).pipe(Effect.timeout('10 seconds'))
        yield* alice.invoke(agentInterrupt, { runId: started.runId, reason: 'stop' })
        const ended = yield* alice.stream(runsWatch, { runId: started.runId }).pipe(
          Stream.filter(entry => entry.event._tag === 'Lifecycle' && ['cancelled', 'failed', 'completed'].includes(entry.event.state)),
          Stream.runHead,
          Effect.timeout('10 seconds'),
        )
        assert.strictEqual(ended._tag === 'Some' && ended.value.event._tag === 'Lifecycle' ? ended.value.event.state : 'none', 'cancelled')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Bundling plus seven CLI processes (two external turns with JJ), a server and three fake-CLI processes.
    60_000,
  )
})
