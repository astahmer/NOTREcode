import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { messageText } from '@notrecode/threads/cli/message-text'
import { Effect, type Scope } from 'effect'
import { runCliIn, runMainIn, startCli } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const parse = <A>(text: string): A => JSON.parse(text)

interface MessageJson {
  readonly seq: number
  readonly author: { readonly id: string; readonly kind: string }
  readonly parts: ReadonlyArray<{ readonly _tag: string; readonly text?: string }>
}
interface PageJson {
  readonly messages: ReadonlyArray<MessageJson>
  readonly next: number | null
}

const textOf = (message: MessageJson | undefined) => message?.parts.map(part => part.text ?? '').join('') ?? ''

describe.concurrent('threads messages, send and tail', () => {
  live(
    'send posts without a turn; messages pages with --cursor and --order; empty text and unknown threads fail with their codes',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>, stdin?: string) =>
          runCliIn({ home: dirs.home, project: dirs.project, args, ...(stdin === undefined ? {} : { stdin }) })
        const thread = parse<{ id: string }>((yield* run(['threads', 'new', 'paging', '--json'])).stdout).id

        const first = yield* run(['threads', 'send', thread, 'one', '--json'])
        assert.isTrue(first.success, first.output)
        assert.deepInclude(parse<MessageJson>(first.stdout), { seq: 1 })
        assert.include(first.stderr, 'no turn started')
        assert.isTrue((yield* run(['threads', 'send', thread, 'two'])).success)
        const piped = yield* run(['threads', 'send', thread, '-', '--json'], 'three from stdin\n')
        assert.strictEqual(textOf(parse<MessageJson>(piped.stdout)), 'three from stdin')

        const page = parse<PageJson>((yield* run(['threads', 'messages', thread, '--limit', '2', '--json'])).stdout)
        assert.deepStrictEqual(
          page.messages.map(message => message.seq),
          [1, 2],
        )
        assert.strictEqual(page.next, 2)
        const rest = parse<PageJson>((yield* run(['threads', 'messages', thread, '--limit', '2', '--cursor', String(page.next), '--json'])).stdout)
        assert.deepStrictEqual(
          rest.messages.map(message => message.seq),
          [3],
        )
        assert.isNull(rest.next)
        const newest = parse<PageJson>((yield* run(['threads', 'messages', thread, '--order', 'desc', '--limit', '1', '--json'])).stdout)
        assert.deepStrictEqual(
          newest.messages.map(message => message.seq),
          [3],
        )
        // A run posts nothing: `threads send` never starts a turn.
        assert.deepStrictEqual(parse<ReadonlyArray<unknown>>((yield* run(['runs', 'list', '--thread', thread, '--json'])).stdout), [])

        const human = yield* run(['threads', 'messages', thread, '--limit', '2'])
        assert.include(human.stdout, '1\thuman:local\tone')
        // The hint is the command that reads the rest: the filter the reader chose stays on it.
        assert.include(human.stderr, `notre threads messages ${thread} --limit 2 --cursor 2`)
        const copied = /^more messages: (notre .+)$/mu.exec(human.stderr)?.[1] ?? ''
        const restPage = yield* run(copied.split(' ').slice(1))
        assert.isTrue(restPage.success, restPage.output)
        assert.include(restPage.stdout, '3\thuman:local\tthree from stdin')
        assert.notInclude(restPage.stdout, '1\thuman:local\tone')
        yield* recordOutput({
          directory: 'plugins/threads/artifacts',
          name: 'threads-messages',
          command: `notre threads messages <thread> --limit 2`,
          text: human.output,
          replace: [[thread, '<thread>']],
        })

        const empty = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'send', thread, '   ', '--json'] })
        assert.strictEqual(empty.exitCode, 2)
        assert.include(empty.stderr, 'invalid_value')
        const missing = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'send', 'nope', 'hi', '--json'] })
        assert.strictEqual(missing.exitCode, 4)
        assert.strictEqual(missing.stdout, '')
        const missingPage = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'messages', 'nope'] })
        assert.strictEqual(missingPage.exitCode, 4)
      }),
    30_000,
  )

  live(
    'tail prints the existing messages, then a message posted while it runs, and resumes after --cursor without repeats',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const thread = parse<{ id: string }>((yield* run(['threads', 'new', 'tailed', '--json'])).stdout).id
        yield* run(['threads', 'send', thread, 'before'])

        const tail = yield* startCli({ home: dirs.home, project: dirs.project, args: ['threads', 'tail', thread, '--poll-ms', '20', '--json'] })
        assert.strictEqual(textOf(parse<MessageJson>(yield* tail.nextLine)), 'before')
        // Posted by another kernel (another `notre` process) after the snapshot line arrived: only the storage poll sees it.
        assert.isTrue((yield* run(['threads', 'send', thread, 'during'])).success)
        const posted = parse<MessageJson>(yield* tail.nextLine)
        assert.deepStrictEqual([posted.seq, textOf(posted)], [2, 'during'])
        const stopped = yield* tail.stop
        assert.include(stopped.stderr, `notre threads tail ${thread} --cursor 2`)

        // The 8 characters a list row shows are an id `tail` takes too, so a cursor can be resumed from what is on screen.
        const resumed = yield* startCli({
          home: dirs.home,
          project: dirs.project,
          args: ['threads', 'tail', thread.slice(0, 8), '--cursor', '1', '--poll-ms', '20'],
        })
        assert.match(yield* resumed.nextLine, /\t2\thuman:local\tduring$/u)
        yield* resumed.stop

        const missing = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'tail', 'nope', '--json'] })
        assert.strictEqual(missing.exitCode, 4)
      }),
    30_000,
  )

  live(
    'tail without a cursor opens a long thread on its newest 50 messages and names the command that prints them all',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>, stdin?: string) =>
          runCliIn({ home: dirs.home, project: dirs.project, args, ...(stdin === undefined ? {} : { stdin }) })
        const seed = parse<{ id: string }>((yield* run(['threads', 'new', 'long', '--json'])).stdout).id
        yield* run(['threads', 'send', seed, 'one'])
        const document = parse<{ readonly messages: ReadonlyArray<object> }>((yield* run(['threads', 'export', seed])).stdout)
        const messages = Array.from({ length: 120 }, (_, n) => ({ ...document.messages[0], id: `m${n + 1}`, seq: n + 1 }))
        const imported = yield* run(['threads', 'import', '-', '--json'], JSON.stringify({ ...document, messages }))
        assert.isTrue(imported.success, imported.output)
        const thread = parse<{ id: string }>(imported.stdout).id

        const tail = yield* startCli({ home: dirs.home, project: dirs.project, args: ['threads', 'tail', thread, '--poll-ms', '20', '--json'] })
        const lines = yield* Effect.forEach(Array.from({ length: 50 }), () => tail.nextLine)
        assert.deepStrictEqual(
          lines.map(line => parse<MessageJson>(line).seq),
          Array.from({ length: 50 }, (_, n) => 71 + n),
        )
        yield* run(['threads', 'send', thread, 'during'])
        assert.strictEqual(parse<MessageJson>(yield* tail.nextLine).seq, 121)
        assert.include((yield* tail.stop).stderr, `notre threads tail ${thread} --cursor 0`)
      }),
    // Six CLI runs, one of them following: a loaded worker needs more than the default 10 s.
    30_000,
  )
})

describe.concurrent('threads steer and interrupt', () => {
  live(
    'steer reaches a parked turn as its next step and interrupt cancels it; without a running turn both are not_found',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ text: ['Writing.'], toolCalls: [{ name: 'fs_write', params: { path: 'a.txt', content: 'hi' } }] }])
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        // Without --yes and without a terminal, the turn parks on the fs.write approval and the command exits 1.
        const parked = yield* run(['chat', 'new', 'write a file'])
        assert.isFalse(parked.success)
        const [thread] = parse<{ threads: ReadonlyArray<{ id: string }> }>((yield* run(['threads', 'list', '--json'])).stdout).threads
        const threadId = thread?.id ?? ''
        const [waiting] = parse<ReadonlyArray<{ runId: string; state: string }>>((yield* run(['runs', 'list', '--thread', threadId, '--json'])).stdout)
        assert.strictEqual(waiting?.state, 'waitingApproval')

        const steered = yield* run(['threads', 'steer', threadId, 'use b.txt instead', '--json'])
        assert.isTrue(steered.success, steered.output)
        const delivery = parse<{ runId: string; messageSeq: number; delivered: string }>(steered.stdout)
        assert.deepStrictEqual([delivery.runId, delivery.delivered], [waiting?.runId, 'next-step'])
        const page = parse<PageJson>((yield* run(['threads', 'messages', threadId, '--order', 'desc', '--limit', '1', '--json'])).stdout)
        assert.deepStrictEqual(
          page.messages.map(message => [message.seq, textOf(message)]),
          [[delivery.messageSeq, 'use b.txt instead']],
        )

        const interrupted = yield* run(['threads', 'interrupt', threadId])
        assert.isTrue(interrupted.success, interrupted.output)
        assert.include(interrupted.stdout, `interrupted run ${waiting?.runId}: cancelled`)
        assert.strictEqual(parse<{ state: string }>((yield* run(['runs', 'show', waiting?.runId ?? '', '--json'])).stdout).state, 'cancelled')

        for (const args of [
          ['threads', 'interrupt', threadId, '--json'],
          ['threads', 'steer', threadId, 'again', '--json'],
        ]) {
          const idle = yield* runMainIn({ home: dirs.home, project: dirs.project, args, env })
          assert.strictEqual(idle.exitCode, 4, args.join(' '))
          assert.include(idle.stderr, 'has no running turn')
          assert.include(idle.stderr, `notre chat ${threadId}`)
        }
        const unknown = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'steer', 'nope', 'hi'], env })
        assert.strictEqual(unknown.exitCode, 4)
      }),
    30_000,
  )
})

interface DigestJson {
  readonly thread: { readonly id: string; readonly title: string; readonly archived: boolean }
  readonly participants: ReadonlyArray<{ readonly participant: string; readonly messages: number }>
  readonly turns: ReadonlyArray<{
    readonly index: number
    readonly author: string | null
    readonly prompt: string | null
    readonly toolCalls: number
    readonly answer: string | null
  }>
  readonly tools: ReadonlyArray<{ readonly tool: string; readonly calls: number; readonly errors: number }>
  readonly files: ReadonlyArray<{ readonly path: string; readonly tools: ReadonlyArray<string> }>
  readonly state: { readonly messages: number; readonly run: { readonly state: string } | null; readonly unansweredCalls: number }
  readonly attention: ReadonlyArray<string>
  readonly truncated: boolean
}

describe.concurrent('threads digest', () => {
  live(
    'digest derives participants, turns, tools, files and state from a scripted turn, and flags an unanswered message',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [
          { text: ['Writing.'], toolCalls: [{ name: 'fs_write', params: { path: 'notes.md', content: '# notes\n' } }] },
          { text: ['Wrote notes.md.'] },
        ])
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const chat = yield* run(['chat', 'new', 'Write notes.md', '--yes', '--json'])
        assert.isTrue(chat.success, chat.output)
        const { threadId, runId } = parse<{ threadId: string; runId: string }>(chat.stdout)

        const digest = parse<DigestJson>((yield* run(['threads', 'digest', threadId, '--json'])).stdout)
        assert.deepStrictEqual(
          digest.participants.map(each => each.participant),
          // Dogfooding F20: an agent id already carries its kind (`agent:default`), so it is not prefixed twice.
          ['human:local', 'agent:default'],
        )
        assert.lengthOf(digest.turns, 1)
        assert.deepInclude(digest.turns[0], { index: 1, author: 'human:local', prompt: 'Write notes.md', toolCalls: 1, answer: 'Wrote notes.md.' })
        assert.deepStrictEqual(
          digest.tools.map(each => [each.calls, each.errors]),
          [[1, 0]],
        )
        assert.deepStrictEqual(
          digest.files.map(file => file.path),
          ['notes.md'],
        )
        assert.strictEqual(digest.state.run?.state, 'completed')
        assert.strictEqual(digest.state.unansweredCalls, 0)
        assert.deepStrictEqual(digest.attention, [])
        assert.isFalse(digest.truncated)

        const markdown = yield* run(['threads', 'digest', threadId])
        assert.include(markdown.stdout, '# Write notes.md')
        assert.include(markdown.stdout, '## Turns')
        assert.include(markdown.stdout, '1. seq 1–')
        assert.include(markdown.stdout, '- notes.md (')
        assert.include(markdown.stdout, `- run \`${runId}\`: completed`)
        assert.notInclude(markdown.stdout, '## Attention')
        yield* recordOutput({
          directory: 'plugins/threads/artifacts',
          name: 'threads-digest',
          command: 'notre threads digest <thread>',
          text: markdown.stdout,
          replace: [
            [threadId, '<thread>'],
            [runId, '<run>'],
            [dirs.project, '<project>'],
          ],
        })

        // The same reads give the same digest: no model call, nothing random.
        assert.deepStrictEqual(parse<DigestJson>((yield* run(['threads', 'digest', threadId, '--json'])).stdout), digest)

        // Dogfooding F9: `threads.get` resolves a unique prefix, and the digest then reads the whole thread and its newest
        // run by the full id it found, so the prefix gives the same document (messages, turns and run detail alike).
        const prefix = threadId.slice(0, 8)
        assert.notStrictEqual(prefix, threadId)
        const prefixed = yield* run(['threads', 'digest', prefix, '--json'])
        assert.isTrue(prefixed.success, prefixed.output)
        assert.deepStrictEqual(parse<DigestJson>(prefixed.stdout), digest)
        // A prefix too short to resolve is refused, never resolved to the first thread that starts with it.
        const short = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'digest', prefix.slice(0, 4), '--json'] })
        assert.strictEqual(short.exitCode, 4)
        assert.include(short.stderr, 'at least 8 characters')

        yield* run(['threads', 'send', threadId, 'and a follow-up?'])
        const after = parse<DigestJson>((yield* run(['threads', 'digest', threadId, '--json'])).stdout)
        assert.lengthOf(after.turns, 2)
        assert.deepInclude(after.turns[1], { author: 'human:local', prompt: 'and a follow-up?', toolCalls: 0, answer: null })
        assert.lengthOf(after.attention, 1)
        assert.include(after.attention[0] ?? '', 'has no answer yet')

        const missing = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'digest', 'nope', '--json'] })
        assert.strictEqual(missing.exitCode, 4)
      }),
    30_000,
  )

  live(
    'a long non-ASCII prompt is excerpted to 80 cells, so a digest line stays one terminal line',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const thread = parse<{ id: string }>((yield* run(['threads', 'new', 'wide prompt', '--json'])).stdout).id
        yield* run(['threads', 'send', thread, '日本語のとても長い説明🙂'.repeat(12)])
        const digest = parse<DigestJson>((yield* run(['threads', 'digest', thread, '--json'])).stdout)
        const prompt = digest.turns[0]?.prompt ?? ''
        assert.isAtMost(messageText.cellWidth(prompt), 80, prompt)
        assert.isTrue(prompt.endsWith('…'), prompt)
        assert.notMatch(prompt, /[\uD800-\uDBFF]/u, 'never half of a surrogate pair')
      }),
    30_000,
  )

  live(
    'a failed turn and a fresh thread digest to their state, and completion offers thread ids',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ fail: 'server' }], 'fails.json')
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        assert.isFalse((yield* run(['chat', 'new', 'fails', '--yes'])).success)
        const [failedThread] = parse<{ threads: ReadonlyArray<{ id: string }> }>((yield* run(['threads', 'list', '--json'])).stdout).threads
        const failed = parse<DigestJson>((yield* run(['threads', 'digest', failedThread?.id ?? '', '--json'])).stdout)
        assert.strictEqual(failed.state.run?.state, 'failed')
        assert.isTrue(failed.attention.some(line => line.includes('notre runs retry')))

        const empty = parse<{ id: string }>((yield* run(['threads', 'new', 'empty', '--json'])).stdout)
        const fresh = yield* run(['threads', 'digest', empty.id])
        assert.include(fresh.stdout, '- no run yet')
        assert.include(fresh.stdout, '- no messages yet')
        assert.notInclude(fresh.stdout, '## Turns')

        const candidates = (yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['__complete', '--', 'threads', 'digest', ''] })).stdout
        assert.include(candidates, empty.id)
      }),
    30_000,
  )
})
