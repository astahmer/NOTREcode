import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { migrate } from '@notrecode/storage'
import { threadsPlugin } from '@notrecode/threads'
import { type MessagePart, messagesList, messagesSend, threadsArchive, threadsCreate, threadsDelete, threadsRename } from '@notrecode/threads/contracts'
import { Clock, Deferred, Duration, Effect, Fiber, FileSystem, Logger, Path, Ref, Schedule } from 'effect'
import { SqlClient } from 'effect/sql'
import { sessionsEnable, sessionsImport, sessionsImportRecent, sessionsIndex, sessionsSearch, sessionsShow, sessionsSources } from '../src/contracts.ts'
import type { ImportTurn } from '../src/formats.ts'
import { makeLanes, rankSessions, SessionFormats, sessionsPlugin } from '../src/index.ts'
import { migrations as sessionsMigrations } from '../src/store.ts'
import { claudeSubagentTranscript, claudeTranscript, codexRollout, dshSession, piSession, writeClaudeSession, writeFixtureHome } from './fixtures.ts'

/** A turn's shape as a short string: role, then its parts with their call ids. */
const partLabel = (part: MessagePart): string =>
  part._tag === 'ToolCall' ? `ToolCall(${part.callId},${part.tool})` : part._tag === 'ToolResult' ? `ToolResult(${part.callId})` : part._tag
const turnLabels = (turns: ReadonlyArray<ImportTurn> | undefined): ReadonlyArray<string> =>
  (turns ?? []).map(turn => `${turn.role}:${turn.parts.map(partLabel).join(',')}`)

const alice = human('alice')

/** A fake user home with every tool's fixtures, a fresh SQLite file and a kernel with threads and the archive. */
const archive = <A, E>(
  use: (input: {
    readonly kernel: KernelShape
    readonly cursors: Array<number | undefined>
    readonly home: string
    readonly files: Effect.Success<ReturnType<typeof writeFixtureHome>>
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'sessions-' })
    const home = path.join(root, 'home')
    const files = yield* writeFixtureHome(home)
    return yield* Effect.gen(function* () {
      const cursors: Array<number | undefined> = []
      const observer = definePlugin({
        id: 'sessions-test-reads',
        version: '0.0.0',
        setup: Effect.sync(() => [
          contribute(messagesList).observe({
            name: 'record-message-cursors',
            tap: event =>
              Effect.sync(() => {
                if (event._tag === 'Started') cursors.push(event.input.cursor)
              }),
          }),
        ]),
      })
      const kernel = yield* makeKernelWithBus([threadsPlugin, sessionsPlugin({ home, batchSize: 2 }), observer])
      return yield* use({ kernel, home, files, cursors }).pipe(withInvocation(alice))
    }).pipe(Effect.provide(SqlitePlatform.node({ filename: path.join(root, 'notre.db') })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const enableAll = (kernel: KernelShape) =>
  Effect.forEach(['claude', 'codex', 'opencode', 'pi'] as const, source => kernel.invoke(sessionsEnable, { source, enabled: true }), { discard: true })

describe('session file formats', () => {
  it('reads Claude Code, Codex, pi and opencode sessions into one shape, ignoring lines they do not need', () => {
    const claude = SessionFormats.claude(claudeTranscript, 'fallback')
    assert.deepInclude(claude, { nativeId: 'claude-1', title: 'Flaky login', cwd: '/work/app', startedAt: Date.parse('2026-11-20T10:00:00.000Z') })
    assert.deepStrictEqual(
      claude?.messages.map(message => message.role),
      ['user', 'assistant', 'tool'],
    )
    assert.notInclude(claude?.messages[1]?.text ?? '', 'hidden', 'thinking is not text')

    const codex = SessionFormats.codex(codexRollout, 'fallback')
    assert.deepInclude(codex, { nativeId: 'codex-1', cwd: '/work/api', title: 'Add rate limiting to the login endpoint' })
    assert.deepStrictEqual(
      codex?.messages.map(message => `${message.role}:${message.text}`),
      ['user:Add rate limiting to the login endpoint', 'tool:routes/login.ts', 'assistant:Added a token bucket to the endpoint.'],
      'the replayed environment context is not a user message',
    )

    const pi = SessionFormats.pi(piSession, 'fallback')
    assert.deepInclude(pi, { nativeId: 'pi-1', cwd: '/work/docs', title: 'Rewrite the deployment guide' })
    assert.deepStrictEqual(
      pi?.messages.map(message => message.role),
      ['user', 'tool', 'assistant'],
    )

    const opencode = SessionFormats.opencode(
      {
        session: JSON.stringify({ id: 'ses_9', title: 'T', directory: '/d', time: { created: 1, updated: 2 } }),
        messages: [
          { message: JSON.stringify({ role: 'assistant', time: { created: 20 } }), parts: [JSON.stringify({ type: 'text', text: 'answer' })] },
          { message: JSON.stringify({ role: 'user', time: { created: 10 } }), parts: [JSON.stringify({ type: 'text', text: 'question' })] },
        ],
      },
      'fallback',
    )
    assert.deepStrictEqual(
      opencode?.messages.map(message => message.text),
      ['question', 'answer'],
      'messages are ordered by creation time',
    )
    assert.strictEqual(SessionFormats.claude('not json\n{"type":"queue-operation"}\n', 'x'), undefined, 'no conversation, no session')

    const dsh = SessionFormats.dsh(dshSession, 'session-dsh-1')
    assert.deepInclude(dsh, {
      nativeId: 'dsh-1',
      title: 'Name who stopped the run',
      cwd: '/work/harness-moved',
      startedAt: 1_764_000_000_000,
      updatedAt: 1_764_000_600_000,
    })
    assert.deepStrictEqual(
      dsh?.messages.map(message => message.role),
      ['user', 'assistant', 'user'],
      'each turn is its prompt then its answer; an empty answer is no message',
    )
    assert.strictEqual(
      SessionFormats.dsh(JSON.stringify({ version: 1, record: { lastPromptSeq: 3 } }), 'session-x'),
      undefined,
      'a record with no turns is no session',
    )
    assert.strictEqual(SessionFormats.dsh('not json', 'session-x'), undefined)
  })

  it('reads import turns: one per line, text before calls, each tool part with its call id', () => {
    const claude = SessionFormats.claude(claudeTranscript, 'x')
    assert.deepStrictEqual(turnLabels(claude?.turns), ['user:Text', 'assistant:Text,ToolCall(t1,Read)', 'tool:ToolResult(t1)'])
    assert.notInclude(JSON.stringify(claude?.turns), 'hidden', 'thinking is not a part')

    const codex = SessionFormats.codex(codexRollout, 'x')
    assert.deepStrictEqual(turnLabels(codex?.turns), ['user:Text', 'assistant:ToolCall(c1,shell)', 'tool:ToolResult(c1)', 'assistant:Text'])
    assert.deepInclude(codex?.turns[1]?.parts[0], { _tag: 'ToolCall', callId: 'c1', tool: 'shell', input: { command: ['rg', 'login'] } })

    const pi = SessionFormats.pi(piSession, 'x')
    assert.deepStrictEqual(turnLabels(pi?.turns), ['user:Text', 'assistant:ToolCall(k,read)', 'tool:ToolResult(k)', 'assistant:Text'])
    assert.deepInclude(pi?.turns[1]?.parts[0], { _tag: 'ToolCall', callId: 'k', tool: 'read', input: { path: 'deploy.md' } })
    assert.deepInclude(pi?.turns[2]?.parts[0], { _tag: 'ToolResult', callId: 'k', isError: false })

    const opencode = SessionFormats.opencode(
      {
        session: JSON.stringify({ id: 'ses_9', title: 'T', directory: '/d', time: { created: 1, updated: 2 } }),
        messages: [
          {
            message: JSON.stringify({ role: 'assistant', time: { created: 20 } }),
            parts: [
              JSON.stringify({ type: 'text', text: 'answer' }),
              JSON.stringify({ type: 'tool', tool: 'bash', callID: 'call_1', state: { status: 'completed', input: { command: 'ls' }, output: 'a.ts' } }),
            ],
          },
          { message: JSON.stringify({ role: 'user', time: { created: 10 } }), parts: [JSON.stringify({ type: 'text', text: 'question' })] },
        ],
      },
      'fallback',
    )
    assert.deepStrictEqual(turnLabels(opencode?.turns), ['user:Text', 'assistant:Text,ToolCall(call_1,bash)', 'tool:ToolResult(call_1)'])
  })

  it('ranks sessions that hold more query words first, then by relevance, then newest', () => {
    const ranked = rankSessions({
      words: ['login', 'cookie'],
      matches: [
        { key: 'a', seq: 0, text: 'login login login', rank: -9 },
        { key: 'b', seq: 0, text: 'the login sets a cookie', rank: -1 },
        { key: 'c', seq: 0, text: 'login once', rank: -1 },
        { key: 'd', seq: 0, text: 'login once', rank: -1 },
      ],
      updatedAt: key => (key === 'd' ? 2 : 1),
    })
    assert.deepStrictEqual(
      ranked.map(entry => entry.key),
      ['b', 'a', 'd', 'c'],
    )
  })
})

describe('session archive', () => {
  it.live('resumes changed threads after the last indexed message', () =>
    archive(({ kernel, cursors }) =>
      Effect.gen(function* () {
        const thread = yield* kernel.invoke(threadsCreate, { title: 'Incremental' })
        const first = yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'apricot' }] })
        yield* kernel.invoke(sessionsIndex, {})
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'peach' }] })
        yield* kernel.invoke(sessionsIndex, {})
        assert.deepStrictEqual(cursors, [undefined, first.seq])
        const original = yield* kernel.invoke(sessionsSearch, { query: 'apricot' })
        const appended = yield* kernel.invoke(sessionsSearch, { query: 'peach' })
        assert.strictEqual(original.hits[0]?.session.messages, 2)
        assert.strictEqual(appended.hits[0]?.session.messages, 2)
      }),
    ),
  )

  it.live('indexes nothing from other tools until a source is enabled; notrecode threads are on by default', () =>
    archive(({ kernel }) =>
      Effect.gen(function* () {
        const thread = yield* kernel.invoke(threadsCreate, { title: 'Release checklist' })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'remember the login smoke test' }] })
        const before = yield* kernel.invoke(sessionsSources, {})
        assert.strictEqual(before.enabledExternal, 0)
        assert.deepStrictEqual(
          before.sources.map(source => `${source.source}:${source.enabled}`),
          ['claude:false', 'codex:false', 'opencode:false', 'pi:false', 'dsh:false', 'notrecode:true'],
        )
        assert.include(before.sources[0]?.hint ?? '', 'notre sessions enable claude')

        const report = yield* kernel.invoke(sessionsIndex, {})
        assert.deepInclude(report, { scanned: 1, indexed: 1, unsupported: 0 })
        const found = yield* kernel.invoke(sessionsSearch, { query: 'login' })
        assert.deepStrictEqual(
          found.hits.map(hit => hit.session.id),
          [`notrecode:${thread.id}`],
          'only the NOTREcode thread: the Claude Code file was never read',
        )
      }),
    ),
  )

  // `it.live`: the search waits for the rename's observer through a real schedule, and `it.effect`'s TestClock would
  // never step it.
  it.live('finds a thread by its title with no index command, and a rename is found at once', () =>
    archive(({ kernel }) =>
      Effect.gen(function* () {
        const thread = yield* kernel.invoke(threadsCreate, { title: 'Sticky scroll headers' })
        // No `sessions.index`: a thread created a moment ago is searchable, by the words of its title.
        const found = yield* kernel.invoke(sessionsSearch, { query: 'sticky scroll' })
        assert.deepStrictEqual(
          found.hits.map(hit => hit.session.id),
          [`notrecode:${thread.id}`],
        )
        assert.deepInclude(found.hits[0]?.session, { title: 'Sticky scroll headers', source: 'notrecode', messages: 0 })
        // A rename reaches the archive through an observer, which runs after the call returns: the search waits for it
        // rather than assuming it landed (no fixed sleep, the condition is the one that matters).
        yield* kernel.invoke(threadsRename, { thread: thread.id, title: 'Sticky headers in long files' })
        const renamed = yield* kernel
          .invoke(sessionsSearch, { query: 'long files' })
          .pipe(Effect.repeat({ until: answer => answer.hits.length > 0, schedule: Schedule.spaced(Duration.millis(10)) }))
        assert.deepStrictEqual(
          renamed.hits.map(hit => hit.session.id),
          [`notrecode:${thread.id}`],
        )
        // A purged thread leaves the archive with its messages: no hit that no longer opens.
        yield* kernel.invoke(threadsArchive, { thread: thread.id })
        yield* kernel.invoke(threadsDelete, { threads: [thread.id], confirm: true })
        // The purge's observer runs after the call returns too: wait for the archive to drop the thread.
        const purged = yield* kernel
          .invoke(sessionsSearch, { query: 'sticky headers' })
          .pipe(Effect.repeat({ until: answer => answer.hits.length === 0, schedule: Schedule.spaced(Duration.millis(10)) }))
        assert.deepStrictEqual(purged.hits, [])
      }),
    ),
  )

  it.live('indexes every enabled format, searches them ranked with redacted snippets, and shows a session from its raw file', () =>
    archive(({ kernel, files }) =>
      Effect.gen(function* () {
        yield* enableAll(kernel)
        const report = yield* kernel.invoke(sessionsIndex, {})
        assert.deepInclude(report, { scanned: 4, indexed: 4, unchanged: 0, removed: 0, unsupported: 1, failed: [] })

        const login = yield* kernel.invoke(sessionsSearch, { query: 'login cookie' })
        assert.deepStrictEqual(
          login.hits.map(hit => hit.session.id),
          ['claude:claude-1', 'codex:codex-1', 'opencode:ses_1'],
          'the session with both words first',
        )
        assert.deepInclude(login.hits[0]?.session, { title: 'Flaky login', cwd: '/work/app', source: 'claude', path: files.claude })
        assert.strictEqual(login.hits[0]?.words, 2)

        const secret = yield* kernel.invoke(sessionsSearch, { query: 'expect cookie', source: 'claude' })
        assert.include(secret.hits[0]?.snippet ?? '', '[REDACTED')
        assert.notInclude(secret.hits[0]?.snippet ?? '', 'sk-ant-abcdefghijklmnop')

        const guide = yield* kernel.invoke(sessionsSearch, { query: 'rollbacks' })
        assert.deepStrictEqual(
          guide.hits.map(hit => hit.session.id),
          ['pi:pi-1'],
        )

        const shown = yield* kernel.invoke(sessionsShow, { id: 'claude:claude-1', limit: 2 })
        assert.deepStrictEqual(
          shown.messages.map(message => `${message.seq}:${message.role}`),
          ['1:user', '2:assistant'],
        )
        assert.strictEqual(shown.next, 2)
        const rest = yield* kernel.invoke(sessionsShow, { id: 'claude:claude-1', offset: 2 })
        assert.include(rest.messages[0]?.text ?? '', '[REDACTED:api-key]')
        assert.strictEqual((yield* Effect.flip(kernel.invoke(sessionsShow, { id: 'claude:nope' })))._tag, 'SessionNotFound')
      }),
    ),
  )

  it.live('reindexes only what changed by modification time and size, drops deleted files, and rebuilds from the raw files', () =>
    archive(({ kernel, files }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* enableAll(kernel)
        yield* kernel.invoke(sessionsIndex, {})
        assert.deepInclude(yield* kernel.invoke(sessionsIndex, {}), { scanned: 4, indexed: 0, unchanged: 4 }, 'nothing changed, nothing read')

        yield* fs.writeFileString(
          files.codex,
          `${JSON.stringify({ timestamp: '2026-11-21T09:10:00.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'also add a captcha' }] } })}\n`,
          { flag: 'a' },
        )
        yield* fs.remove(files.pi)
        assert.deepInclude(yield* kernel.invoke(sessionsIndex, {}), { scanned: 3, indexed: 1, unchanged: 2, removed: 1 })
        assert.deepStrictEqual(
          (yield* kernel.invoke(sessionsSearch, { query: 'captcha' })).hits.map(hit => hit.session.id),
          ['codex:codex-1'],
        )
        assert.deepStrictEqual((yield* kernel.invoke(sessionsSearch, { query: 'rollbacks' })).hits, [])

        assert.deepInclude(yield* kernel.invoke(sessionsIndex, { rebuild: true }), { scanned: 3, indexed: 3, unchanged: 0 })
        const status = yield* kernel.invoke(sessionsSources, {})
        assert.deepStrictEqual(
          status.sources.map(source => `${source.source}:${source.sessions}`),
          ['claude:1', 'codex:1', 'opencode:1', 'pi:0', 'dsh:0', 'notrecode:0'],
        )

        yield* kernel.invoke(sessionsEnable, { source: 'claude', enabled: false })
        assert.deepStrictEqual((yield* kernel.invoke(sessionsSearch, { query: 'flaky' })).hits, [], 'disabling a source forgets it')
      }),
    ),
  )

  it.live('indexes DSH sessions from its projection cache once enabled, searches their turns, and refuses to import an outline', () =>
    archive(({ kernel, files }) =>
      Effect.gen(function* () {
        assert.deepStrictEqual((yield* kernel.invoke(sessionsSearch, { query: 'terminal' })).hits, [], 'off by default: DSH is never read')
        yield* kernel.invoke(sessionsEnable, { source: 'dsh', enabled: true })
        assert.deepInclude(yield* kernel.invoke(sessionsIndex, { source: 'dsh' }), { scanned: 1, indexed: 1, failed: [] })
        const found = yield* kernel.invoke(sessionsSearch, { query: 'terminal' })
        assert.deepStrictEqual(
          found.hits.map(hit => hit.session.id),
          ['dsh:dsh-1'],
        )
        assert.deepInclude(found.hits[0]?.session, { title: 'Name who stopped the run', cwd: '/work/harness-moved', source: 'dsh', path: files.dsh })
        const shown = yield* kernel.invoke(sessionsShow, { id: 'dsh:dsh-1' })
        assert.deepStrictEqual(
          shown.messages.map(message => message.role),
          ['user', 'assistant', 'user'],
        )
        assert.deepInclude(yield* kernel.invoke(sessionsIndex, { source: 'dsh' }), { scanned: 1, indexed: 0, unchanged: 1 }, 'unchanged by mtime and size')
        const refused = yield* Effect.flip(kernel.invoke(sessionsImport, { id: 'dsh:dsh-1' }))
        assert.strictEqual(refused._tag, 'SessionImportUnsupported')
      }),
    ),
  )

  it.live('skips Claude Code subagent side chains, whose sessionId would collide with the parent session', () =>
    archive(({ kernel, home }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const sidechain = path.join(home, '.claude', 'projects', '-work-app', 'claude-1', 'subagents', 'agent-1.jsonl')
        yield* fs.makeDirectory(path.dirname(sidechain), { recursive: true })
        yield* fs.writeFileString(sidechain, claudeSubagentTranscript)
        yield* enableAll(kernel)
        assert.deepInclude(yield* kernel.invoke(sessionsIndex, {}), { scanned: 4, indexed: 4, unchanged: 0, failed: [] })
        assert.deepInclude(yield* kernel.invoke(sessionsIndex, {}), { scanned: 4, indexed: 0, unchanged: 4 }, 'an unchanged tree costs nothing on a re-run')
        assert.deepStrictEqual(
          (yield* kernel.invoke(sessionsSearch, { query: 'sidechain', source: 'claude' })).hits,
          [],
          'a side chain never becomes a row of its own',
        )
        assert.deepStrictEqual(
          (yield* kernel.invoke(sessionsSearch, { query: 'flaky', source: 'claude' })).hits.map(hit => hit.session.id),
          ['claude:claude-1'],
          'the parent session keeps its row',
        )
        assert.strictEqual((yield* kernel.invoke(sessionsSources, {})).sources.find(source => source.source === 'claude')?.sessions, 1)
      }),
    ),
  )

  it.live('importRecent indexes only the sessions it imports, never the whole archive first', () =>
    archive(({ kernel, home, files }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const projectDir = path.join(home, '.claude', 'projects', '-work-extra')
        const base = Date.parse('2026-11-23T00:00:00.000Z')
        yield* kernel.invoke(sessionsEnable, { source: 'claude', enabled: true })
        yield* fs.utimes(files.claude, new Date(base - 60_000), new Date(base - 60_000))
        yield* Effect.forEach(
          Array.from({ length: 50 }, (_, index) => index),
          index =>
            writeClaudeSession({ fs, path, projectDir, id: `recent-${index}`, said: `session number ${index} about the login`, mtime: base + index * 1000 }),
          { discard: true, concurrency: 1 },
        )
        const first = yield* kernel.invoke(sessionsImportRecent, { limit: 3 })
        assert.deepStrictEqual(
          first.imported.map(entry => entry.session),
          ['claude:recent-49', 'claude:recent-48', 'claude:recent-47'],
          'the three newest files, newest first',
        )
        assert.strictEqual(
          (yield* kernel.invoke(sessionsSources, {})).sources.find(source => source.source === 'claude')?.sessions,
          3,
          'only the three files it imported were read and indexed',
        )
        const second = yield* kernel.invoke(sessionsImportRecent, { limit: 3 })
        assert.deepStrictEqual(
          second.imported.map(entry => entry.session),
          ['claude:recent-46', 'claude:recent-45', 'claude:recent-44'],
          'an already imported session is skipped without a second import',
        )
      }),
    ),
  )

  it.live('a long index reports its progress per batch on the log', () =>
    archive(({ kernel, home }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const projectDir = path.join(home, '.claude', 'projects', '-work-progress')
        const now = yield* Clock.currentTimeMillis
        yield* Effect.forEach(
          [0, 1, 2, 3],
          index => writeClaudeSession({ fs, path, projectDir, id: `progress-${index}`, said: `progress session ${index}`, mtime: now - index * 1000 }),
          { discard: true },
        )
        yield* kernel.invoke(sessionsEnable, { source: 'claude', enabled: true })
        const logs: Array<string> = []
        const collector = Logger.make(options => {
          logs.push(String(options.message))
        })
        yield* kernel.invoke(sessionsIndex, { source: 'claude' }).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([collector])))
        assert.deepStrictEqual(
          logs.filter(line => line.startsWith('sessions index claude:')),
          [
            'sessions index claude: 5 changed files',
            'sessions index claude: 2/5 files',
            'sessions index claude: 4/5 files',
            'sessions index claude: 5/5 files',
          ],
        )
      }),
    ),
  )

  it.live('imports an external session as a new thread through threads.import, keeping order, roles and times', () =>
    archive(({ kernel }) =>
      Effect.gen(function* () {
        yield* enableAll(kernel)
        yield* kernel.invoke(sessionsIndex, { source: 'codex' })
        const thread = yield* kernel.invoke(sessionsImport, { id: 'codex:codex-1' })
        assert.deepInclude(thread, { title: 'Add rate limiting to the login endpoint', createdAt: Date.parse('2026-11-21T09:00:00.000Z') })
        assert.strictEqual(thread.importedFrom?.threadId, 'imported:codex:codex-1')
        const messages = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 100 })).messages
        assert.deepStrictEqual(
          messages.map(message => `${message.author.kind}:${message.parts[0]?._tag}`),
          ['human:Text', 'agent:ToolCall', 'agent:ToolResult', 'agent:Text'],
        )
        assert.strictEqual(messages[0]?.author.id, 'alice')
        assert.strictEqual(messages[3]?.author.id, 'agent:codex')

        yield* kernel.invoke(sessionsIndex, { source: 'notrecode' })
        const own = yield* kernel.invoke(sessionsSearch, { query: 'token bucket', source: 'notrecode' })
        assert.strictEqual(own.hits[0]?.session.id, `notrecode:${thread.id}`, 'the imported thread is searchable as a notrecode thread')
        assert.strictEqual((yield* Effect.flip(kernel.invoke(sessionsImport, { id: `notrecode:${thread.id}` })))._tag, 'SessionImportUnsupported')
      }),
    ),
  )

  it.live('imports tool calls and results as typed parts with their call ids', () =>
    archive(({ kernel }) =>
      Effect.gen(function* () {
        yield* enableAll(kernel)
        yield* kernel.invoke(sessionsIndex, { source: 'claude' })
        const thread = yield* kernel.invoke(sessionsImport, { id: 'claude:claude-1' })
        const messages = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 100 })).messages
        const call = messages.find(message => message.parts.some(part => part._tag === 'ToolCall'))
        assert.strictEqual(call?.author.id, 'agent:claude-code')
        const callPart = call?.parts.find(part => part._tag === 'ToolCall')
        assert.deepInclude(callPart, { _tag: 'ToolCall', callId: 't1', tool: 'Read', input: { path: 'login.test.ts' } })
        const result = messages.find(message => message.seq > (call?.seq ?? 0) && message.parts.some(part => part._tag === 'ToolResult'))
        assert.deepInclude(result?.parts[0], { _tag: 'ToolResult', callId: 't1', isError: false })
      }),
    ),
  )

  it.live('re-importing returns the same thread; again: true makes a copy', () =>
    archive(({ kernel }) =>
      Effect.gen(function* () {
        yield* enableAll(kernel)
        yield* kernel.invoke(sessionsIndex, { source: 'claude' })
        const first = yield* kernel.invoke(sessionsImport, { id: 'claude:claude-1' })
        const second = yield* kernel.invoke(sessionsImport, { id: 'claude:claude-1' })
        assert.strictEqual(second.id, first.id, 'the same session imports once')
        const copy = yield* kernel.invoke(sessionsImport, { id: 'claude:claude-1', again: true })
        assert.notStrictEqual(copy.id, first.id, 'again: true imports a second copy')
        assert.strictEqual((yield* kernel.invoke(sessionsSources, {})).importedExternal, 1)
        assert.strictEqual((yield* kernel.invoke(messagesList, { thread: first.id, limit: 100 })).messages.length, 3)
      }),
    ),
  )

  it.live('imported text is redacted', () =>
    archive(({ kernel }) =>
      Effect.gen(function* () {
        yield* enableAll(kernel)
        yield* kernel.invoke(sessionsIndex, { source: 'claude' })
        const thread = yield* kernel.invoke(sessionsImport, { id: 'claude:claude-1' })
        const serialized = JSON.stringify((yield* kernel.invoke(messagesList, { thread: thread.id, limit: 100 })).messages)
        assert.notInclude(serialized, 'sk-ant-abcdefghijklmnopqrstuvwxyz0123')
        assert.include(serialized, '[REDACTED:api-key]')
      }),
    ),
  )

  it.live('importRecent indexes, then imports the newest never-imported sessions of other tools; the counts follow', () =>
    archive(({ kernel }) =>
      Effect.gen(function* () {
        yield* enableAll(kernel)
        const before = yield* kernel.invoke(sessionsSources, {})
        assert.deepInclude(before, { indexedExternal: 0, importedExternal: 0 })
        const first = yield* kernel.invoke(sessionsImportRecent, { limit: 2 })
        assert.lengthOf(first.imported, 2)
        const indexed = yield* kernel.invoke(sessionsSearch, { query: 'login', limit: 50 })
        assert.isAbove(indexed.hits.length, 0)
        const after = yield* kernel.invoke(sessionsSources, {})
        assert.strictEqual(after.indexedExternal, 2, 'only the sessions it imported were read, not the whole archive')
        assert.strictEqual(after.importedExternal, 2)
        // Newest first, and never the same session twice.
        const second = yield* kernel.invoke(sessionsImportRecent, { limit: 2 })
        const sessions = [...first.imported, ...second.imported].map(entry => entry.session)
        assert.strictEqual(new Set(sessions).size, sessions.length)
        assert.strictEqual((yield* kernel.invoke(sessionsSources, {})).importedExternal, sessions.length)
        // sessions.import counts too, and a re-index keeps the record.
        yield* kernel.invoke(sessionsIndex, { rebuild: true })
        assert.strictEqual((yield* kernel.invoke(sessionsSources, {})).importedExternal, sessions.length)
      }),
    ),
  )

  it.live('a query in the interactive lane runs while bulk indexing waits for it', () =>
    Effect.gen(function* () {
      const lanes = yield* makeLanes
      const order = yield* Ref.make<ReadonlyArray<string>>([])
      const queryRunning = yield* Deferred.make<void>()
      const finishQuery = yield* Deferred.make<void>()
      const query = yield* Effect.forkChild(
        lanes.interactive(
          Effect.gen(function* () {
            yield* Deferred.succeed(queryRunning, undefined)
            yield* Deferred.await(finishQuery)
            yield* Ref.update(order, entries => [...entries, 'query'])
          }),
        ),
        { startImmediately: true },
      )
      yield* Deferred.await(queryRunning)
      const bulk = yield* Effect.forkChild(lanes.bulk(lanes.batch(Ref.update(order, entries => [...entries, 'batch']))), { startImmediately: true })
      assert.isTrue(yield* lanes.indexing)
      assert.deepStrictEqual(yield* Ref.get(order), [], 'the batch waits while the query runs')
      yield* Deferred.succeed(finishQuery, undefined)
      yield* Fiber.join(query)
      yield* Fiber.join(bulk)
      assert.deepStrictEqual(yield* Ref.get(order), ['query', 'batch'])
      assert.isFalse(yield* lanes.indexing)
    }),
  )

  it.effect('drops a source the archive no longer knows on migration, so the source list still decodes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'sessions-stale-source-' })
      const home = path.join(root, 'home')
      yield* fs.makeDirectory(home, { recursive: true })
      const filename = path.join(root, 'notre.db')
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        // A database from an earlier version: the first two migrations, a source id this archive no longer knows, and its derived rows.
        yield* migrate({ plugin: 'sessions', migrations: sessionsMigrations.slice(0, 2) })
        yield* sql`CREATE VIRTUAL TABLE sessions_fts USING fts5(key UNINDEXED, seq UNINDEXED, text)`
        yield* sql`INSERT INTO sessions_sources (source, enabled, last_indexed_at) VALUES ('oldapp', 1, 100), ('dsh', 1, 200)`
        yield* sql`INSERT INTO sessions_index (key, source, path, fingerprint, title, cwd, started_at, updated_at, messages, indexed_at) VALUES
          ('oldapp:t1', 'oldapp', 'oldapp:t1', 'f', 'Old thread', NULL, NULL, 1, 0, 1),
          ('dsh:s1', 'dsh', '/tmp/s1.json', 'f', 'DSH session', NULL, NULL, 2, 3, 2)`
        yield* sql`INSERT INTO sessions_chunks (key, seq, role, text) VALUES ('oldapp:t1', 1, 'user', 'old text'), ('dsh:s1', 1, 'user', 'kept text')`
        yield* sql`INSERT INTO sessions_fts (key, seq, text) VALUES ('oldapp:t1', 1, 'old text'), ('dsh:s1', 1, 'kept text')`
        yield* migrate({ plugin: 'sessions', migrations: sessionsMigrations })
        const kernel = yield* makeKernelWithBus([threadsPlugin, sessionsPlugin({ home })])
        const sources = yield* kernel.invoke(sessionsSources, {}).pipe(withInvocation(alice))
        assert.notInclude(
          sources.sources.map(source => source.source),
          'oldapp',
        )
        assert.deepInclude(sources.sources.find(source => source.source === 'dsh') ?? {}, { enabled: true, sessions: 1 })
        const indexed = yield* sql<{ key: string }>`SELECT key FROM sessions_index ORDER BY key`
        assert.deepStrictEqual(
          indexed.map(row => row.key),
          ['dsh:s1'],
        )
        const chunks = yield* sql<{ key: string }>`SELECT DISTINCT key FROM sessions_chunks`
        assert.deepStrictEqual(
          chunks.map(row => row.key),
          ['dsh:s1'],
        )
        const fts = yield* sql<{ key: string }>`SELECT DISTINCT key FROM sessions_fts`
        assert.deepStrictEqual(
          fts.map(row => row.key),
          ['dsh:s1'],
        )
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
