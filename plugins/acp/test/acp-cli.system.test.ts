import * as acp from '@agentclientprotocol/sdk'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, FileSystem, Option, Path, Queue, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { checkout } from '@notrecode/cli-testing/checkout'
import { scratch } from '@notrecode/cli-testing/scratch'
import { writeRecording } from '@notrecode/cli-testing/scrub'
import { builtCli } from '@notrecode/cli-testing/served'

/**
 * `notre acp` end to end: the real CLI as an ACP agent on a pipe, driven by the official ACP client so every wire shape is
 * checked against the upstream zod schemas. The turn itself is the scripted model, so the test spends no tokens. One
 * child serves the whole test (spawning the CLI boots every capability, and AGENTS.md shares spawned processes).
 */

/** The scripted turns, one conversation each: `match` picks the turns of one session, in file order. */
const turns = [
  { match: 'approve me', text: ['Running.'], toolCalls: [{ name: 'shell_run', params: { command: 'echo hi' } }] },
  { match: 'approve me', text: ['Done.'] },
  { match: 'reject me', toolCalls: [{ name: 'shell_run', params: { command: 'echo no' } }] },
  { match: 'reject me', text: ['Understood.'] },
  { match: 'cancel me', toolCalls: [{ name: 'shell_run', params: { command: 'echo x' } }] },
]

/** `notre …` as a real process: the runs check reads the installation the ACP child wrote to. */
const notre = (options: { readonly args: ReadonlyArray<string>; readonly script: string; readonly cwd: string; readonly env: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make('node', [options.script, ...options.args], { cwd: options.cwd, env: options.env, extendEnv: true, stdin: 'ignore' }),
    )
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
      { concurrency: 'unbounded' },
    )

    return { stdout, stderr, exitCode: Number(exitCode) }
  })

/** The updates one session received, in the order the agent sent them. */
const updatesOf = (collected: ReadonlyArray<Collected>, sessionId: string) => collected.flatMap(entry => (entry.sessionId === sessionId ? [entry.update] : []))

const toolCallIds = (collected: ReadonlyArray<acp.SessionUpdate>) =>
  collected.flatMap(update => (update.sessionUpdate === 'tool_call' ? [update.toolCallId] : []))

const toolKinds = (collected: ReadonlyArray<acp.SessionUpdate>) => collected.flatMap(update => (update.sessionUpdate === 'tool_call' ? [update.kind] : []))

const statusesOf = (collected: ReadonlyArray<acp.SessionUpdate>, toolCallId: string) =>
  collected.flatMap(update => (update.sessionUpdate === 'tool_call_update' && update.toolCallId === toolCallId ? [update.status] : []))

const textsOf = (collected: ReadonlyArray<acp.SessionUpdate>, chunk: 'agent_message_chunk' | 'user_message_chunk' | 'agent_thought_chunk') =>
  collected.flatMap(update => (update.sessionUpdate === chunk && update.content.type === 'text' ? [update.content.text] : []))

/** The shape of one turn's stream, without its ids: text chunks in order, one entry per tool call or status update. */
const describeUpdate = (update: acp.SessionUpdate) => {
  if (update.sessionUpdate === 'tool_call') return `tool_call:${update.kind ?? 'other'}`
  if (update.sessionUpdate === 'tool_call_update') return `tool_call_update:${update.status ?? 'pending'}`
  return update.sessionUpdate
}
const shapeOf = (collected: ReadonlyArray<acp.SessionUpdate>) => collected.map(describeUpdate)

interface Collected {
  readonly sessionId: string
  readonly update: acp.SessionUpdate
}

const RunsList = Schema.Array(Schema.Struct({ runId: Schema.String, threadId: Schema.NullOr(Schema.String), state: Schema.String }))

describe('notre acp', () => {
  it.live(
    'serves ACP v1 over stdio: initialize, approve, reject, cancel, list, load and a foreign cwd refusal',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root: repository } = yield* checkout
        const cli = yield* builtCli
        const script = path.join(dirs.root, 'turns.json')
        yield* dirs.writeFile(script, JSON.stringify(turns))
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const stdinQueue = yield* Queue.unbounded<Uint8Array>()
            const child = yield* spawner.spawn(
              ChildProcess.make('node', [cli, 'acp'], {
                cwd: repository,
                env: { NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SCRIPTED_MODEL: script, NOTRECODE_OPEN: '0' },
                extendEnv: true,
                killSignal: 'SIGTERM',
                forceKillAfter: '5 seconds',
                stdin: { stream: Stream.fromQueue(stdinQueue), endOnDone: false },
              }),
            )
            let diagnostics = ''
            yield* child.stderr.pipe(
              Stream.decodeText(),
              Stream.runForEach(text =>
                Effect.sync(() => {
                  diagnostics += text
                }),
              ),
              Effect.forkScoped,
            )

            const collected: Array<Collected> = []
            const requested: Array<acp.RequestPermissionRequest> = []
            const modes = new Map<string, 'approve' | 'reject' | 'cancel'>()

            /** What the editor's user picked for this session; an unknown mode is never an approval (ACP §Security). */
            const decide = (context: acp.ClientRequestContext<acp.RequestPermissionRequest>): acp.MaybePromise<acp.RequestPermissionResponse> => {
              const sessionId = context.params.sessionId
              requested.push(context.params)
              assert.deepStrictEqual(
                context.params.options.map(option => [option.optionId, option.kind]),
                [
                  ['approve', 'allow_once'],
                  ['reject', 'reject_once'],
                ],
              )
              if (modes.get(sessionId) === 'cancel')
                return context.agent
                  .notify(acp.methods.agent.session.cancel, { sessionId })
                  .then((): acp.RequestPermissionResponse => ({ outcome: { outcome: 'cancelled' } }))
              return { outcome: { outcome: 'selected', optionId: modes.get(sessionId) === 'reject' ? 'reject' : 'approve' } }
            }

            const app = acp
              .client({ name: 'notrecode-e2e' })
              .onNotification(acp.methods.client.session.update, context => {
                collected.push({ sessionId: context.params.sessionId, update: context.params.update })
              })
              .onRequest(acp.methods.client.session.requestPermission, decide)

            const readable = Stream.toReadableStream(child.stdout)
            const writable = new WritableStream<Uint8Array>({
              write: chunk => {
                Queue.offerUnsafe(stdinQueue, chunk)
              },
            })

            const run = async (context: acp.ClientContext) => {
              const initialized = await context.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION })
              assert.strictEqual(initialized.protocolVersion, 1, 'ACP protocol version 1')
              assert.strictEqual(initialized.agentCapabilities?.loadSession, true, 'session/load is advertised')
              assert.strictEqual(typeof initialized.agentCapabilities?.sessionCapabilities?.list, 'object', 'session/list is advertised as {}')
              assert.deepStrictEqual(initialized.agentCapabilities?.promptCapabilities, { image: false, audio: false, embeddedContext: true })
              assert.strictEqual(initialized.agentInfo?.name, 'notrecode')

              const open = async (cwd: string, mode: 'approve' | 'reject' | 'cancel') => {
                const session = await context.request(acp.methods.agent.session.new, { cwd, mcpServers: [] })
                modes.set(session.sessionId, mode)
                return session.sessionId
              }

              // Approve: the turn parks on the shell tool, the editor allows it once, the tool runs and the turn ends.
              const approved = await open(dirs.project, 'approve')
              const approvedTurn = await context.request(acp.methods.agent.session.prompt, {
                sessionId: approved,
                prompt: [{ type: 'text', text: 'approve me' }],
              })
              assert.strictEqual(approvedTurn.stopReason, 'end_turn')
              const approvedUpdates = updatesOf(collected, approved)
              assert.deepStrictEqual(
                shapeOf(approvedUpdates),
                ['agent_message_chunk', 'tool_call:execute', 'tool_call_update:completed', 'agent_message_chunk'],
                `the approve turn's updates: ${JSON.stringify(approvedUpdates)}`,
              )
              assert.deepStrictEqual(textsOf(approvedUpdates, 'agent_message_chunk'), ['Running.', 'Done.'])
              const approvedCall = toolCallIds(approvedUpdates)[0] ?? ''
              assert.isNotEmpty(approvedCall)
              assert.deepStrictEqual(toolKinds(approvedUpdates), ['execute'])
              assert.deepStrictEqual(statusesOf(approvedUpdates, approvedCall), ['completed'])
              assert.lengthOf(requested, 1, 'one permission request for one parked tool call')
              assert.strictEqual(requested[0]?.toolCall.toolCallId, approvedCall, 'the permission request names the tool call')

              // Reject: the same turn, refused: the tool call fails, the loop still ends the turn normally.
              const rejected = await open(dirs.project, 'reject')
              const rejectedTurn = await context.request(acp.methods.agent.session.prompt, {
                sessionId: rejected,
                prompt: [{ type: 'text', text: 'reject me' }],
              })
              assert.strictEqual(rejectedTurn.stopReason, 'end_turn')
              const rejectedUpdates = updatesOf(collected, rejected)
              const rejectedCall = toolCallIds(rejectedUpdates)[0] ?? ''
              assert.isNotEmpty(rejectedCall)
              assert.deepStrictEqual(statusesOf(rejectedUpdates, rejectedCall), ['failed'])
              assert.lengthOf(requested, 2)

              // Cancel: the client sends session/cancel while the tool call waits for permission, and answers cancelled.
              const cancelled = await open(dirs.project, 'cancel')
              const cancelledTurn = await context.request(acp.methods.agent.session.prompt, {
                sessionId: cancelled,
                prompt: [{ type: 'text', text: 'cancel me' }],
              })
              assert.strictEqual(cancelledTurn.stopReason, 'cancelled', 'a cancelled turn answers `cancelled`, not an error')
              assert.lengthOf(requested, 3)

              // List: every session the connection created is a notrecode thread of this project.
              const listed = await context.request(acp.methods.agent.session.list, {})
              assert.deepStrictEqual(new Set(listed.sessions.map(session => session.sessionId)), new Set([approved, rejected, cancelled]))
              for (const session of listed.sessions) {
                assert.strictEqual(session.cwd, dirs.project)
                assert.strictEqual(session.title, 'ACP session')
                assert.isString(session.updatedAt)
              }

              // Load: the conversation is replayed in ascending order, user text as user chunks, agent text as agent chunks.
              const before = collected.length
              await context.request(acp.methods.agent.session.load, { sessionId: approved, cwd: dirs.project, mcpServers: [] })
              const replayed = updatesOf(collected, approved).slice(approvedUpdates.length)
              assert.deepStrictEqual(
                replayed.flatMap(update =>
                  update.sessionUpdate === 'user_message_chunk' || update.sessionUpdate === 'agent_message_chunk' ? [update.sessionUpdate] : [],
                ),
                ['user_message_chunk', 'agent_message_chunk', 'agent_message_chunk'],
                'user text, then the agent step that wrote Running. and the step that wrote Done.',
              )
              assert.deepStrictEqual(textsOf(replayed, 'user_message_chunk'), ['approve me'])
              assert.include(textsOf(replayed, 'agent_message_chunk'), 'Done.')
              assert.isAbove(collected.length, before)

              // A cwd outside the served project is refused with a recovery hint: the ACP client sees a RequestError.
              const refused = await context.request(acp.methods.agent.session.new, { cwd: '/elsewhere', mcpServers: [] }).then(
                () => undefined,
                (error: unknown) => error,
              )
              if (!(refused instanceof acp.RequestError)) assert.fail(`session/new with a foreign cwd must fail with a RequestError, not ${String(refused)}`)
              assert.include(refused.message, 'notre acp')

              return { approved, rejected, cancelled }
            }

            const sessions = yield* Effect.tryPromise({
              try: () => app.connectWith(acp.ndJsonStream(writable, readable), run),
              catch: (error: unknown) => new Error(`${error instanceof Error ? error.message : String(error)}\nnotre acp stderr:\n${diagnostics}`),
            })

            // The cancelled session left a `cancelled` run behind: a second process reads the same installation's journal.
            const listed = yield* notre({
              args: ['runs', 'list', '--json'],
              script: cli,
              cwd: repository,
              env: { NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project },
            })
            assert.strictEqual(listed.exitCode, 0, listed.stderr)
            const runs = Schema.decodeUnknownSync(Schema.fromJsonString(RunsList))(listed.stdout.trim())
            const cancelledRun = runs.filter(candidate => candidate.threadId === sessions.cancelled)
            assert.lengthOf(cancelledRun, 1, `one run for the cancelled session: ${listed.stdout}`)
            assert.strictEqual(cancelledRun[0]?.state, 'cancelled')

            // Golden rule 9: the collected wire transcript, recorded only when asked, like the CLI artifacts.
            const screenshots = yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')).pipe(Effect.orElseSucceed(() => Option.none()))
            if (Option.getOrUndefined(screenshots) === '1') {
              const directory = path.resolve(import.meta.dirname, '..', 'artifacts')
              yield* fs.makeDirectory(directory, { recursive: true })
              // Ids, paths and times change every run: placeholders, like the CLI transcripts use, so this file can be committed.
              const transcript = JSON.stringify({ sessions, updates: collected }, null, 2)
                .replaceAll(dirs.home, '<home>')
                .replaceAll(dirs.project, '<project>')
                .replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
                .replaceAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu, '<time>')
              yield* writeRecording({ file: path.join(directory, 'acp-session.json'), text: `${transcript}\n` })
            }
          }),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    // Spawns the real CLI, which boots every capability: the boot dominates the run.
    60_000,
  )
})
