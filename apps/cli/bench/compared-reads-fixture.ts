import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Console, Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess } from 'effect/process'

/**
 * The data `compared-reads.ts` answers from: a jj project with a skill, one real scripted turn (a run, its usage and the
 * review it waits on), a workspace, a goal, a trigger, a note, a question, todos, two fixture accounts and an indexed
 * session. A read with nothing to report proves nothing, so a new read starts here: add the call that gives it data.
 */

export interface Places {
  readonly home: string
  readonly project: string
  /** `HOME` of the process: where the harnesses keep their sessions. */
  readonly user: string
  /** The scripted model's turns, set for the boot that writes the data only. */
  readonly script: string
}

/** What the reads are asked about: ids the data got. */
export interface Subjects {
  readonly thread: string
  readonly run: string
  readonly review: string
  readonly session: string
  readonly account: string
  readonly commit: string
}

const lines = (records: ReadonlyArray<unknown>) => `${records.map(record => JSON.stringify(record)).join('\n')}\n`

const said = (role: string, type: string, text: string) => ({
  timestamp: '2026-11-21T09:00:02.000Z',
  type: 'response_item',
  payload: { type: 'message', role, content: [{ type, text }] },
})

const codexSession = (project: string) =>
  lines([
    { timestamp: '2026-11-21T09:00:00.000Z', type: 'session_meta', payload: { id: 'codex-1', cwd: project, timestamp: '2026-11-21T09:00:00.000Z' } },
    said('user', 'input_text', 'Fix the sticky scroll of the table headers'),
    said('assistant', 'output_text', 'The sticky scroll follows the header row now.'),
  ])

const turns = [
  {
    toolCalls: [{ name: 'fs.write', params: { path: 'greeting.ts', content: 'export const greeting = 1\n' } }],
    usage: { inputTokens: 1200, outputTokens: 80 },
  },
  { text: ['Wrote the greeting.'], usage: { inputTokens: 1400, outputTokens: 40 } },
]

const command = (cwd: string, name: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* ChildProcess.make(name, args, {
        cwd,
        env: { JJ_USER: 'Compared Reads', JJ_EMAIL: 'compared@example.invalid' },
        extendEnv: true,
        stdin: 'ignore',
      })
      const [exitCode, stdout] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })
      if (Number(exitCode) !== 0) return yield* Effect.die(`${name} ${args.join(' ')} exited ${exitCode}`)

      return stdout.trim()
    }),
  )

/** The files, before any boot; answers the commit the project's bookmark holds. */
export const writeFiles = Effect.fn('write the compared files')(function* (places: Places) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const write = (file: string, text: string) => Effect.andThen(fs.makeDirectory(path.dirname(file), { recursive: true }), fs.writeFileString(file, text))
  const config = { plugins: { builtin: { processes: { config: { limits: [{ command: 'vitest', max: 2 }] } }, reviews: { config: { mode: 'human' } } } } }
  yield* write(path.join(places.home, 'config.json'), JSON.stringify(config))
  yield* write(places.script, JSON.stringify(turns))
  yield* write(path.join(places.project, '.agents/skills/hello/SKILL.md'), '---\nname: hello\ndescription: Says hello to a person.\n---\nSay hello.\n')
  yield* write(path.join(places.project, 'a.ts'), 'export const hello = 1\n')
  yield* write(path.join(places.project, 'AGENTS.md'), '# Rules\n\nBe brief.\n')
  yield* write(path.join(places.user, '.codex/sessions/2026/11/21/rollout-2026-11-21T09-00-00-codex-1.jsonl'), codexSession(places.project))
  const jj = (...args: ReadonlyArray<string>) => command(places.project, 'jj', args)
  yield* jj('git', 'init', '--colocate')
  yield* jj('describe', '-m', 'add hello skill')
  yield* jj('bookmark', 'create', 'trunk', '-r', '@')
  yield* jj('new', '-m', 'work')

  return yield* command(places.project, 'git', ['rev-parse', 'trunk'])
})

const Made = Schema.Struct({ id: Schema.String })
const Started = Schema.Struct({ runId: Schema.String })
const Listed = Schema.NonEmptyArray(Made)
const Workspace = Schema.Struct({ path: Schema.String })
const Found = Schema.Struct({ hits: Schema.NonEmptyArray(Schema.Struct({ session: Made })) })

/** The data itself, on one full boot. A call that fails stops the comparison: its read would be compared with nothing. */
export const writeData = Effect.fn('write the compared data')(function* (kernel: KernelShape, places: Places, commit: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const call = (operation: string, input: Schema.Json) =>
    kernel.invokeEncoded(operation, input).pipe(
      Effect.timeout('60 seconds'),
      Effect.tapError(error => Console.error(`the data call ${operation} failed: ${JSON.stringify(error)}`)),
    )
  const answer = <A>(shape: Schema.Decoder<A>, operation: string, input: Schema.Json) =>
    Effect.flatMap(call(operation, input), output =>
      Schema.decodeUnknownEffect(shape)(output).pipe(
        Effect.tapError(() => Console.error(`the data call ${operation} answered ${JSON.stringify(output)?.slice(0, 400)}`)),
      ),
    )
  const thread = (yield* answer(Made, 'threads.create', { title: 'Sticky scroll headers', project: places.project })).id
  yield* call('approvals.setMode', { level: 'thread', id: thread, mode: 'full-access' })
  const workspace = yield* answer(Workspace, 'workspaces.create', { thread, project: places.project, base: 'trunk' })
  yield* fs.writeFileString(path.join(workspace.path, 'a.ts'), 'export const hello = 2\n')
  yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: 'hello world' }] })
  // The turn runs to its end and waits there for the review it opened, so the run, its usage and the review stay listed.
  const { runId } = yield* answer(Started, 'agent.run', { threadId: thread, model: 'scripted/default', wait: true })
  const review = (yield* answer(Listed, 'reviews.list', { threadId: thread }))[0].id
  yield* call('goals.create', { threadId: thread, objective: 'Say hello to every person', start: false })
  yield* call('triggers.create', {
    name: 'Say hello later',
    source: { type: 'timer', config: { every: '30d' } },
    action: { _tag: 'Wake', threadId: thread, message: 'hello' },
  })
  yield* call('memory.note', { scope: 'project', kind: 'project', text: 'Say hello to a person by name.' })
  yield* call('questions.ask', {
    threadId: thread,
    wait: false,
    questions: [{ question: 'Ship it?', options: [{ label: 'Yes', recommended: true }, { label: 'No' }] }],
  })
  yield* call('todos.write', { threadId: thread, todos: [{ content: 'one', status: 'pending' }], steps: [{ step: 'one', status: 'pending' }] })
  const account = (yield* answer(Made, 'accounts.add', { kind: 'api', provider: 'anthropic', secret: 'secret:COMPARED', displayName: 'Compared key' })).id
  yield* call('accounts.add', { kind: 'codex', displayName: 'Compared codex' })
  yield* call('sessions.enable', { source: 'codex', enabled: true })
  yield* call('sessions.index', {})
  const found = yield* answer(Found, 'sessions.search', { query: 'sticky scroll' })

  return { thread, run: runId, review, session: found.hits[0].session.id, account, commit } satisfies Subjects
})
