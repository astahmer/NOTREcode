import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect, Fiber, Stream, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { type MessagePart, messagesList, messagesSend, threadsTurns } from '../src/contracts.ts'
import { agentRedactionPlugin, makeThreadsPlugin, threadsPlugin } from '../src/index.ts'
import { MessagePages } from '../src/message-pages.ts'
import { agent, alice, createThread, database, recordingTracer, send, statements, text } from './harness.ts'

/**
 * `threads.turns`: every turn of a thread as one light row — the message a person sent, its time, a short label, the start
 * of what answered it and what that answer did — so a list over a whole thread costs one read instead of every page. The
 * bodies stay on the server: a tool call with a large payload must not ride along, and an agent reads the labels redacted
 * as it reads the messages themselves.
 */

const turns = (kernel: Parameters<typeof createThread>[0], thread: string) => kernel.invoke(threadsTurns, { thread }).pipe(withInvocation(alice))

/** Threads whose turns are worked out without a pause, and threads nobody works out. */
const filling = makeThreadsPlugin({ turnFill: { pause: 0, calm: 0, resumeAfter: 0 } })
const idle = makeThreadsPlugin({ turnFill: { pause: '1 hour', calm: 0, resumeAfter: '1 hour' } })

/** The turns once the server has worked all of them out. */
const finished = Effect.fnUntraced(function* (kernel: Parameters<typeof createThread>[0], thread: string) {
  let answer = yield* turns(kernel, thread)
  while (answer.missingBefore !== undefined) {
    yield* Effect.yieldNow
    answer = yield* turns(kernel, thread)
  }

  return answer
})

/** The turns of a thread `fill` made: where each stands, its label and the start of its answer. */
const questions = (upto: number): Array<readonly [number, string, string]> => [
  [1, 'Question 1', 'Answer 2'],
  ...Array.from({ length: (upto - 400) / 10 }, (_, at) => 401 + at * 10).map(seq => [seq, `Question ${seq}`, `Answer ${seq + 1}`] as const),
]

/** Messages 2 to `upto` of a thread: one turn of 400 messages, longer than a part, then short ones; `silent: 1` asks nothing more. */
const fill = (thread: string, upto = 1000, silent = 0) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`WITH RECURSIVE n(seq) AS (SELECT 2 UNION ALL SELECT seq + 1 FROM n WHERE seq < ${upto})
      INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at)
      SELECT ${thread} || '-m' || seq, ${thread}, seq,
        json_array(json_object('_tag', 'Text', 'text', CASE WHEN ${silent} = 0 AND seq > 400 AND seq % 10 = 1 THEN 'Question ' ELSE 'Answer ' END || seq)),
        CASE WHEN ${silent} = 0 AND seq > 400 AND seq % 10 = 1 THEN ${JSON.stringify({ id: 'alice', kind: 'human', installation: null })} ELSE ${JSON.stringify({ id: 'bot', kind: 'agent', installation: null })} END,
        NULL, NULL, 'c' || seq, seq FROM n`
  })

describe('threads.turns', () => {
  it.live('reads one row per turn of the whole thread, oldest first, without the bodies', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      yield* send(kernel, thread.id, 'First: the build\nand its notes')
      yield* kernel
        .invoke(messagesSend, {
          thread: thread.id,
          parts: [
            { _tag: 'Text', text: 'Answer 1: renamed the helper.' },
            { _tag: 'ToolCall', callId: 'c1', tool: 'fs.write', input: { path: '/a', body: 'x'.repeat(4000) } },
            { _tag: 'ToolResult', callId: 'c1', output: { ok: true }, isError: false },
          ],
        })
        .pipe(withInvocation(agent))
      yield* send(kernel, thread.id, 'Second: the tests')
      yield* kernel
        .invoke(messagesSend, {
          thread: thread.id,
          parts: [
            { _tag: 'ToolCall', callId: 'c2', tool: 'shell.run', input: { command: 'pnpm test' } },
            { _tag: 'ToolResult', callId: 'c2', output: { code: 1 }, isError: true },
          ],
        })
        .pipe(withInvocation(agent))

      const answer = yield* turns(kernel, thread.id)
      assert.strictEqual(answer.thread, thread.id)
      assert.deepStrictEqual(
        answer.turns.map(turn => [turn.seq, turn.label, turn.state, turn.failed]),
        [
          [1, 'First: the build and its notes', 'edited', false],
          [3, 'Second: the tests', 'commands', true],
        ],
      )
      // The start of the answer, one line, and nothing else of it: the 4 kB tool payload is not in the answer.
      assert.strictEqual(answer.turns[0]?.preview, 'Answer 1: renamed the helper.')
      assert.strictEqual(answer.turns[1]?.preview, '')
      assert.deepStrictEqual(new Set(answer.turns.map(turn => turn.by)), new Set(['alice']), 'each turn names who sent it')
      // How the work after each message went on: the last words when somebody said any, else the newest message.
      assert.deepStrictEqual(
        answer.turns.map(turn => (!turn.work ? null : [turn.work.seq, turn.work.messages, turn.work.failures, turn.work.edits, turn.work.last])),
        [
          [2, 1, 0, 1, 'Answer 1: renamed the helper.'],
          [4, 1, 1, 0, ''],
        ],
      )
      assert.notInclude(JSON.stringify(answer), 'x'.repeat(100), 'no message body travels with the turns')
      assert.isBelow(JSON.stringify(answer).length, 2000, 'a thread of two turns reads a couple of hundred bytes')
      // A question tool is what a person is asked with, whatever the turn's other tools did.
      yield* kernel
        .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'ToolCall', callId: 'c3', tool: 'questions.ask', input: { question: 'Which?' } }] })
        .pipe(withInvocation(agent))
      const more = yield* turns(kernel, thread.id)
      assert.strictEqual(more.turns.length, 2, 'a question asked inside a turn opens no turn of its own')
      assert.strictEqual(more.turns.at(-1)?.question, true, 'the turn that asked a person something says so')
      // A person's message with no words still names its turn.
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: '   ' }] }).pipe(withInvocation(alice))
      const blank = yield* turns(kernel, thread.id)
      assert.strictEqual(blank.turns.at(-1)?.label, 'User message')
      // The newest turns alone, still oldest first, with the same rows a whole read gives them.
      const newest = yield* kernel.invoke(threadsTurns, { thread: thread.id, last: 2 }).pipe(withInvocation(alice))
      assert.deepStrictEqual(newest.turns, blank.turns.slice(-2))
      // A long message is clipped where a list row stops reading it.
      yield* send(kernel, thread.id, 'w'.repeat(400))
      const clipped = yield* turns(kernel, thread.id)
      assert.strictEqual(clipped.turns.at(-1)?.label.length, 120)
      assert.match(clipped.turns.at(-1)?.label ?? '', /…$/u)
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [text('a'.repeat(400))] }).pipe(withInvocation(agent))
      const answered = yield* turns(kernel, thread.id)
      // The place names the turn: a message id is 36 random characters no compression shortens, on every row.
      assert.deepStrictEqual(Object.keys(answered.turns[0] ?? {}).sort(), ['at', 'by', 'failed', 'label', 'preview', 'question', 'seq', 'state', 'work'])
      assert.notProperty(answered.turns.at(-1)?.work, 'id')
    }).pipe(Effect.provide(database)),
  )

  // 2026-12-24: a long thread's turns weighed 678 KB at its open, most of it words the page drew only later (n6yb4hcs).
  it.live('reads the marks without the words when asked, and the same rows otherwise', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      yield* send(kernel, thread.id, 'First: the build')
      yield* kernel
        .invoke(messagesSend, {
          thread: thread.id,
          parts: [
            { _tag: 'Text', text: 'Renamed the helper.' },
            { _tag: 'ToolCall', callId: 'c1', tool: 'fs.write', input: { path: '/a' } },
            { _tag: 'ToolResult', callId: 'c1', output: { ok: true }, isError: true },
          ],
        })
        .pipe(withInvocation(agent))
      yield* send(kernel, thread.id, 'Second: the tests')

      const whole = yield* turns(kernel, thread.id)
      const marks = yield* kernel.invoke(threadsTurns, { thread: thread.id, words: false }).pipe(withInvocation(alice))
      const blank = (turn: (typeof whole.turns)[number]) => ({ ...turn, label: '', preview: '', ...(turn.work ? { work: { ...turn.work, last: '' } } : {}) })
      assert.deepStrictEqual(marks.turns, whole.turns.map(blank), 'everything a mark draws, none of the words')
      assert.strictEqual(whole.turns[0]?.work?.last, 'Renamed the helper.')
      assert.isBelow(JSON.stringify(marks).length, JSON.stringify(whole).length)
      // A newer read with the words, as the page asks for once it shows them.
      const later = yield* kernel.invoke(threadsTurns, { thread: thread.id, from: 3, words: true }).pipe(withInvocation(alice))
      assert.deepStrictEqual(later.turns, whole.turns.slice(-1))
    }).pipe(Effect.provide(database)),
  )

  it.live('refuses a thread this caller may not read, and redacts the labels an agent reads', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, agentRedactionPlugin()])
      const thread = yield* createThread(kernel)
      yield* send(kernel, thread.id, 'key sk-live1234567890abcdef')

      const refused = yield* kernel.invoke(threadsTurns, { thread: 'no-such-thread' }).pipe(withInvocation(alice), Effect.flip)
      assert.strictEqual(refused._tag, 'ThreadNotFound')
      assert.include(refused.hint, 'threads list', 'the refusal names how to find the right id')

      const human = yield* turns(kernel, thread.id)
      assert.strictEqual(human.turns[0]?.label, 'key sk-live1234567890abcdef')
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [text('it is sk-live1234567890abcdef')] }).pipe(withInvocation(agent))
      const bot = yield* kernel.invoke(threadsTurns, { thread: thread.id }).pipe(withInvocation(agent))
      assert.strictEqual(bot.turns[0]?.work?.last, 'it is [redacted]', 'the last words go the same way')
      assert.strictEqual(bot.turns[0]?.label, 'key [redacted]', 'an agent reads the redacted label, as it reads the message')
    }).pipe(Effect.provide(database)),
  )

  it.live('answers an empty list for a thread nobody wrote in yet', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [text('only the agent spoke')] }).pipe(withInvocation(agent))
      const answer = yield* turns(kernel, thread.id)
      assert.deepStrictEqual(answer.turns, [], 'a thread whose turns a person never opened has no rows')
    }).pipe(Effect.provide(database)),
  )

  // 2026-12-25: naming who sent each of 264 turns read 941 pages of message text, and the live server stood still for 0.6 s.
  it.live('names who sent each turn without reading its message again', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      yield* send(kernel, thread.id, 'One')
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [text('Answer one')] }).pipe(withInvocation(agent))
      yield* turns(kernel, thread.id)
      const sql = yield* SqlClient.SqlClient
      const nameInMessage = (id: string) => sql`UPDATE messages SET author = json_set(author, '$.id', ${id}) WHERE thread_id = ${thread.id} AND seq = 1`
      yield* nameInMessage('read-again')
      assert.strictEqual((yield* turns(kernel, thread.id)).turns[0]?.by, 'alice', 'the kept turn says it')
      // A turn written by the version before has no author kept: its message still names it.
      yield* sql`UPDATE thread_turns SET author_id = NULL WHERE thread_id = ${thread.id}`
      assert.strictEqual((yield* turns(kernel, thread.id)).turns[0]?.by, 'read-again')
    }).pipe(Effect.provide(database)),
  )

  // 2026-12-23: every message of a running agent makes an open page ask, and one read of the 62k-message orchestrator
  // thread copied its 98 MB of bodies into a temporary table and a sort: 317 MB written, the server silent meanwhile.
  it.live('never carries a message body through a temporary table or a sort of the whole thread', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      yield* send(kernel, thread.id, 'One')
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [text('Answer one')] }).pipe(withInvocation(agent))
      const statements: Array<string> = []
      const recording = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          const attribute = span.attribute.bind(span)
          span.attribute = (key, value) => {
            if (key === 'db.query.text' && typeof value === 'string' && value.includes('FROM messages') && value.includes('parts')) statements.push(value)
            attribute(key, value)
          }
          return span
        },
      })
      yield* turns(kernel, thread.id).pipe(Effect.provideService(Tracer.Tracer, recording))
      yield* kernel.invoke(threadsTurns, { thread: thread.id, last: 1 }).pipe(withInvocation(alice), Effect.provideService(Tracer.Tracer, recording))
      assert.strictEqual(statements.length, 1, 'the whole read; the newest turns are among what it kept')
      const sql = yield* SqlClient.SqlClient
      for (const statement of statements) {
        const plan = yield* sql.unsafe<{ readonly id: number; readonly parent: number; readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
          Array.from({ length: statement.split('?').length - 1 }, () => 1),
        )
        // A subquery run for one turn may sort that turn's few values; anything held for the thread as a whole may not.
        const perTurn = (id: number): boolean => {
          const step = plan.find(row => row.id === id)
          return step !== undefined && (step.detail.startsWith('CORRELATED') || perTurn(step.parent))
        }
        const whole = plan.filter(step => /^(?:MATERIALIZE|USE TEMP B-TREE)/u.test(step.detail) && !perTurn(step.parent))
        assert.deepStrictEqual(
          whole.map(step => step.detail),
          [],
          plan.map(step => step.detail).join('\n'),
        )
      }
    }).pipe(Effect.provide(database)),
  )

  // 2026-12-24: each page that opened a long thread read all its bodies again, 5 to 14 s with the server silent.
  it.live('reads a message once: later reads fold only what came since, into the turn still going on', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      const answers = (...parts: ReadonlyArray<MessagePart>) => kernel.invoke(messagesSend, { thread: thread.id, parts }).pipe(withInvocation(agent))
      yield* send(kernel, thread.id, 'One')
      yield* answers(text('Answer one'))
      yield* send(kernel, thread.id, 'Two')
      const first = yield* turns(kernel, thread.id)
      // Reading any of these bodies again fails: they are no JSON any more.
      const sql = yield* SqlClient.SqlClient
      yield* sql`UPDATE messages SET parts = '"Text" "ToolCall" no JSON' WHERE thread_id = ${thread.id}`
      assert.deepStrictEqual((yield* turns(kernel, thread.id)).turns, first.turns)

      yield* answers(text('Answer two'), { _tag: 'ToolCall', callId: 'c1', tool: 'fs.write', input: {} })
      yield* turns(kernel, thread.id)
      yield* answers(text('More of it'), { _tag: 'ToolResult', callId: 'c1', output: {}, isError: true })
      const grown = yield* turns(kernel, thread.id)
      assert.deepStrictEqual(
        grown.turns.map(turn => [turn.seq, turn.label, turn.preview, turn.state, turn.failed]),
        [
          [1, 'One', 'Answer one', 'answered', false],
          [3, 'Two', 'Answer two', 'edited', true],
        ],
      )
      const work = grown.turns[1]?.work
      assert.deepStrictEqual([work?.seq, work?.messages, work?.failures, work?.edits, work?.last], [5, 2, 1, 1, 'More of it'])
    }).pipe(Effect.provide(database)),
  )

  it.live('answers a long thread at once with what is stored, says what may be missing, and reads the whole once it is worked out', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([filling])
      const thread = yield* createThread(kernel)
      yield* send(kernel, thread.id, 'Question 1')
      yield* fill(thread.id)
      const [one, other] = yield* Effect.all([turns(kernel, thread.id), turns(kernel, thread.id)], { concurrency: 'unbounded' })
      for (const answer of [one, other]) assert.isDefined(answer.missingBefore, 'an unfinished answer never looks complete')

      const done = yield* finished(kernel, thread.id)
      assert.deepStrictEqual(
        done.turns.map(turn => [turn.seq, turn.label, turn.preview] as const),
        questions(1000),
      )
      const work = done.turns[0]?.work
      assert.deepStrictEqual([work?.seq, work?.until, work?.messages, work?.last], [400, 400, 399, 'Answer 400'], 'a turn cut into many pieces is one turn')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // 2026-12-25, live: the first `threads.turns` of a long thread folded 7,088 messages in 4.6 s, `messages.list` waited 17.6 s.
  it.live('a first read of 20,000 messages goes over a small part of them', () =>
    Effect.gen(function* () {
      // Nothing fills it here: what is counted is the reads' own.
      const kernel = yield* makeKernelWithBus([idle])
      const thread = yield* createThread(kernel)
      yield* send(kernel, thread.id, 'Question 1')
      yield* fill(thread.id, 20_000, 1)
      const cost = <A, E, R>(read: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const { spans, tracer } = recordingTracer()
          const answer = yield* read.pipe(Effect.provideService(Tracer.Tracer, tracer))
          const ran = statements(spans)

          return { answer, statements: ran.length, folds: ran.filter(statement => statement.includes('AS asked')).length }
        })

      const first = yield* cost(turns(kernel, thread.id))
      assert.strictEqual(first.folds, 0, 'no message is worked out while a reader waits')
      assert.isAtMost(first.statements, 8)
      assert.deepStrictEqual([first.answer.turns, first.answer.missingBefore], [[], 20_001])

      const people = yield* cost(kernel.invoke(messagesList, { thread: thread.id, author: 'human', order: 'desc' }).pipe(withInvocation(alice)))
      assert.deepStrictEqual(people.answer.messages, [], 'the only one is the first message, far back')
      assert.strictEqual(people.answer.partial, true, 'nobody is told that no person wrote')
      const next = people.answer.next ?? 0
      assert.isAtLeast(next, 18_800, 'about a thousand messages gone over')
      assert.isAtMost(people.statements, 60)
      // Going on from `next`, in either order, finds it and leaves none out.
      const seqs = (order: 'asc' | 'desc') =>
        Stream.runCollect(
          MessagePages.each(page => kernel.invoke(messagesList, page).pipe(withInvocation(alice)), {
            query: { thread: thread.id, author: 'human', order },
            why: 'test',
          }),
        ).pipe(Effect.map(pages => [...pages].flatMap(page => page.messages.map(message => message.seq))))
      assert.deepStrictEqual([yield* seqs('asc'), yield* seqs('desc')], [[1], [1]])
    }).pipe(Effect.provide(database)),
  )

  it.live('loses, doubles and halves no turn when two readers and new messages come while it is worked out', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([filling])
      const sql = yield* SqlClient.SqlClient
      const thread = yield* createThread(kernel)
      yield* send(kernel, thread.id, 'Question 1')
      yield* fill(thread.id)
      const spans = () => sql<{ after: number }>`SELECT after FROM thread_turn_spans WHERE thread_id = ${thread.id}`
      const reader = yield* Effect.forkChild(finished(kernel, thread.id))
      let unfinished = 0
      // Each round: a question, half its answer, a read between, the other half.
      for (let round = 0; round < 6; round += 1) {
        yield* send(kernel, thread.id, `New ${round}`)
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [text(`Start ${round}`)] }).pipe(withInvocation(agent))
        if ((yield* turns(kernel, thread.id)).missingBefore !== undefined) unfinished += 1
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [text(`End ${round}`)] }).pipe(withInvocation(agent))
      }
      assert.isAbove(unfinished, 0, 'messages came while it was worked out')
      yield* Fiber.join(reader)
      const grown = yield* finished(kernel, thread.id)
      assert.strictEqual((yield* spans()).length, 1)

      assert.deepStrictEqual(
        grown.turns.map(turn => [turn.label, turn.preview, turn.work?.messages, turn.work?.last]),
        [
          ['Question 1', 'Answer 2', 399, 'Answer 400'],
          ...questions(1000)
            .slice(1)
            .map(([seq, label, preview]) => [label, preview, 9, `Answer ${Number(seq) + 9}`]),
          ...Array.from({ length: 6 }, (_, round) => [`New ${round}`, `Start ${round}`, 2, `End ${round}`]),
        ],
      )
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('goes on after a restart where it was, and works out no finished thread again', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const [half, whole] = yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([filling])
        const made = [yield* createThread(kernel), yield* createThread(kernel)] as const
        for (const { id } of made) {
          yield* send(kernel, id, 'Question 1')
          yield* fill(id)
        }
        yield* finished(kernel, made[0].id)
        yield* finished(kernel, made[1].id)

        return [made[0].id, made[1].id] as const
      }).pipe(Effect.scoped)
      const expected = questions(1000)
      // The first as a server leaves it halfway: its newest part, from a question on. Every kept message fails when it is read again.
      yield* sql`DELETE FROM thread_turns WHERE thread_id = ${half} AND seq < 501`
      yield* sql`DELETE FROM thread_turn_reads WHERE thread_id = ${half}`
      yield* sql`UPDATE thread_turn_spans SET after = 500 WHERE thread_id = ${half}`
      yield* sql`UPDATE messages SET parts = '"Text" "ToolCall" no JSON' WHERE thread_id = ${whole} OR (thread_id = ${half} AND seq > 500)`

      // Nobody opens it: the server itself goes on.
      const kernel = yield* makeKernelWithBus([filling])
      const isDone = Effect.map(sql`SELECT 1 FROM thread_turn_spans WHERE thread_id = ${half} AND after = 0`, rows => rows.length === 1)
      while (!(yield* isDone)) yield* Effect.yieldNow
      for (const thread of [half, whole]) {
        const answer = yield* turns(kernel, thread)
        assert.isUndefined(answer.missingBefore)
        assert.deepStrictEqual(
          answer.turns.map(turn => [turn.seq, turn.label, turn.preview] as const),
          expected,
        )
      }
    }).pipe(Effect.provide(database)),
  )

  // The server of the version before writes its own rows until it has drained.
  it.live('takes what an older server adds to a whole thread, and works a half done one out again', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([idle])
      const sql = yield* SqlClient.SqlClient
      const thread = yield* createThread(kernel)
      yield* send(kernel, thread.id, 'One')
      yield* turns(kernel, thread.id)
      const mark = (upto: number, withWork: number) =>
        sql`INSERT OR REPLACE INTO thread_turn_reads (thread_id, read_to, with_work) VALUES (${thread.id}, ${upto}, ${withWork})`
      const spans = () => sql`SELECT after, upto FROM thread_turn_spans WHERE thread_id = ${thread.id} ORDER BY upto`
      yield* mark(9, 1)
      assert.deepStrictEqual(yield* spans(), [{ after: 0, upto: 9 }])
      yield* sql`UPDATE thread_turn_spans SET after = 4 WHERE thread_id = ${thread.id}`
      yield* mark(12, 1)
      assert.deepStrictEqual(yield* spans(), [], 'half done: folded again')
      yield* sql`INSERT INTO thread_turn_spans (thread_id, upto, after) VALUES (${thread.id}, 12, 0)`
      yield* mark(14, 0)
      assert.deepStrictEqual(yield* spans(), [], 'kept without the work')
    }).pipe(Effect.provide(database)),
  )

  // 2026-12-25: after a restart several long threads open at once, and their parts together would stop the server.
  it.live('works out one long thread at a time, and a short one does not wait for it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([filling])
      const long = yield* Effect.forEach([1, 2, 3], () =>
        Effect.gen(function* () {
          const thread = yield* createThread(kernel)
          yield* send(kernel, thread.id, 'Question 1')
          yield* fill(thread.id)

          return thread.id
        }),
      )
      const short = yield* createThread(kernel)
      yield* send(kernel, short.id, 'A short one')
      for (const thread of long) assert.isDefined((yield* turns(kernel, thread)).missingBefore)
      const quick = yield* turns(kernel, short.id)
      assert.deepStrictEqual([quick.turns.length, quick.missingBefore], [1, undefined])
      for (const thread of long) assert.strictEqual((yield* finished(kernel, thread)).turns.length, 61)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('reads from one turn on, that turn with what came after it, and the same rows as the whole read', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      const answers = (...parts: ReadonlyArray<MessagePart>) => kernel.invoke(messagesSend, { thread: thread.id, parts }).pipe(withInvocation(agent))
      yield* send(kernel, thread.id, 'One')
      yield* answers(text('Answer one'))
      yield* send(kernel, thread.id, 'Two')
      // Names `"Text"` in a tool's input and carries no words: the preview is the message after it.
      yield* answers({ _tag: 'ToolCall', callId: 'c1', tool: 'fs.write', input: { kind: 'Text' } })
      yield* answers(text('Answer two,'), text('its second part'))
      yield* answers(text('A later answer'))
      yield* answers({ _tag: 'ToolCall', callId: 'c2', tool: 'shell.run', input: { command: 'ls' } })
      yield* send(kernel, thread.id, 'Three')

      const whole = yield* turns(kernel, thread.id)
      // The last words are the newest message that has any, not the tool call after it; the count takes them all.
      const work = whole.turns[1]?.work
      assert.deepStrictEqual([work?.seq, work?.messages, work?.edits, work?.last], [6, 4, 1, 'A later answer'])
      assert.strictEqual(whole.turns[2]?.work, null, 'nothing followed the newest message')
      assert.deepStrictEqual(
        whole.turns.map(turn => [turn.seq, turn.label, turn.preview, turn.state]),
        [
          [1, 'One', 'Answer one', 'answered'],
          [3, 'Two', 'Answer two,', 'edited'],
          [8, 'Three', '', 'answered'],
        ],
      )
      const later = yield* kernel.invoke(threadsTurns, { thread: thread.id, from: 3 }).pipe(withInvocation(alice))
      assert.deepStrictEqual(later.turns, whole.turns.slice(1))
    }).pipe(Effect.provide(database)),
  )
})
