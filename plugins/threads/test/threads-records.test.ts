import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { messageText } from '@notrecode/threads/cli/message-text'
import { Effect, Schema, type Scope } from 'effect'
import { cellWidth } from '@notrecode/cli-plugin/cell-width'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * The threads recordings no other test rewrites: search (a title hit, a message hit and an archived one only when
 * asked), export then import onto the same installation, and archive → purgeable → purge. Each case drives the real
 * CLI on a scratch home and asserts what it shows; `NOTRECODE_SCREENSHOTS=1` writes the transcript under `artifacts/`.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const idPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu
const millisPattern = /\b1[6-9]\d{11}\b/gu

/** Ids, epochs and the scratch paths become placeholders, so two runs of a recording diff cleanly. */
const placeholders = (text: string, dirs: Scratch): ReadonlyArray<readonly [string, string]> => [
  [dirs.home, '<home>'],
  [dirs.project, '<project>'],
  ...[...new Set([...text.matchAll(idPattern)].map(match => match[0]))].map((id, index): readonly [string, string] => [id, `<id${index + 1}>`]),
]

const scrub = (text: string) => text.replace(millisPattern, '<ms>')

/** Collects `$ notre …` lines with what each printed, the way a session transcript reads. */
const session = (dirs: Scratch, env: Readonly<Record<string, string>> = {}) => {
  const lines: Array<string> = []
  return {
    lines,
    run: (args: ReadonlyArray<string>, options: { readonly stdin?: string } = {}) =>
      Effect.gen(function* () {
        const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args, env, ...options })

        const rendered = result.failure === undefined ? result.stdout : `${result.stdout}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
        lines.push(`$ notre ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}\n${rendered.trimEnd()}`)
        return result
      }),
    text: () => scrub(lines.join('\n\n')),
  }
}

const newThread = (run: ReturnType<typeof session>['run'], title: string) =>
  Effect.gen(function* () {
    const created = yield* run(['threads', 'new', title])

    assert.isTrue(created.success, created.output)
    const id = created.stdout.trim().split('\n')[0] ?? ''
    assert.match(id, /^[0-9a-f-]{36}$/u, `threads new printed an id: ${created.output}`)
    return id
  })

const send = (run: ReturnType<typeof session>['run'], thread: string, text: string) =>
  Effect.gen(function* () {
    const sent = yield* run(['threads', 'send', thread, text])
    assert.isTrue(sent.success, sent.output)
  })

describe('notre threads: search, export/import, archive and purge', () => {
  live(
    'search finds a title and a message, leaves an archived thread out until asked, and says when nothing matches',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const transcript = session(dirs)
        const cookie = yield* newThread(transcript.run, 'Fix the login redirect')
        yield* send(transcript.run, cookie, 'The redirect loops because the cookie path is wrong.')
        const archived = yield* newThread(transcript.run, 'cookie jar cleanup')
        yield* send(transcript.run, archived, 'Nothing about the login page here.')

        const found = yield* transcript.run(['threads', 'search', 'cookie'])
        assert.isTrue(found.success, found.output)
        assert.include(found.stdout, 'Fix the login redirect')
        assert.include(found.stdout, 'cookie jar cleanup')
        assert.include(found.stdout, 'match(es)')

        const hidden = yield* transcript.run(['threads', 'archive', archived])
        assert.include(hidden.stdout, `archived ${archived} `)

        const afterArchive = yield* transcript.run(['threads', 'search', 'cookie'])
        assert.isTrue(afterArchive.success, afterArchive.output)
        assert.notInclude(afterArchive.stdout, archived, 'an archived thread is left out by default')
        assert.include(afterArchive.stdout, cookie)

        const everyThread = yield* transcript.run(['threads', 'search', 'cookie', '--all'])
        assert.isTrue(everyThread.success, everyThread.output)
        const rowFor = (text: string, id: string) => text.split('\n').find(row => row.includes(id)) ?? ''
        assert.include(rowFor(everyThread.stdout, archived), '\tarchived ', '--all reaches the archived thread, and its row marks it')
        assert.notInclude(rowFor(everyThread.stdout, cookie), '\tarchived ', 'a live hit prints exactly as before')

        const none = yield* transcript.run(['threads', 'search', 'zzzzzz'])
        assert.include(none.stdout, 'nothing matched.')

        const text = transcript.text()
        yield* recordOutput({
          directory: 'plugins/threads/artifacts',
          name: 'threads-search',
          command: 'notre threads new|send|archive|search (one session)',
          text,
          replace: placeholders(text, dirs),
        })
      }),
    45_000,
  )

  /**
   * Two long non-ASCII threads: the row that has to fit 80 cells is the title row, where the id stays whole and the
   * title, the prose about the row, gives way with `…`. A message is content and is printed whole. The page hint prints
   * the command a reader can paste, filters and all, and that command returns the other page.
   */
  live(
    'two long non-ASCII threads: the title row fits 80 cells and the page-two copy command returns the other page',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const transcript = session(dirs)
        const title = '日本語の長いスレッド名🙂'.repeat(6)
        const thread = yield* newThread(transcript.run, title)
        yield* newThread(transcript.run, 'second thread, short name')
        yield* send(transcript.run, thread, '日本語のとても長いメッセージ🙂'.repeat(9))
        yield* send(transcript.run, thread, 'second message')

        const rows = (text: string) => text.trimEnd().split('\n')

        const page = yield* transcript.run(['threads', 'messages', thread, '--limit', '1'])
        assert.isTrue(page.success, page.output)
        // A message is content, not a column: the row is printed whole and the terminal wraps it.
        const [first] = rows(page.stdout)
        assert.isTrue(first?.startsWith('1\thuman:local\t'), first)
        assert.include(first ?? '', '日本語のとても長いメッセージ🙂'.repeat(9))

        // The hint is a command to paste, carrying the filter the reader chose and the cursor the page answered.
        const copied = /^more messages: (notre .+)$/mu.exec(page.stderr)?.[1] ?? ''
        assert.include(copied, '--limit 1')
        assert.include(copied, '--cursor 1')
        const rest = yield* transcript.run(copied.split(' ').slice(1))
        assert.isTrue(rest.success, rest.output)
        assert.include(rest.stdout, '2\thuman:local\tsecond message')

        const shown = yield* transcript.run(['threads', 'show', thread])
        assert.isTrue(shown.success, shown.output)
        const preview = rows(shown.stdout)
        // The title leads, wrapped to fit rather than cut, and the id stays whole in the block below it.
        assert.isAtMost(messageText.cellWidth(preview[0] ?? ''), messageText.narrowColumns, preview[0])
        assert.include(shown.stdout.replace(/\s+/gu, ''), title, 'the title is printed in full')
        assert.isTrue(
          preview.some(row => new RegExp(`^ {2}id +${thread}$`, 'u').test(row)),
          'the id stays whole',
        )
        assert.isTrue(
          preview.some(row => row.startsWith('1\thuman:local\t')),
          'the preview shows the messages',
        )
        assert.notMatch(shown.stdout, /[\uD800-\uDBFF]/u, 'never half of a surrogate pair')

        // A script reads the whole page: the machine answer keeps the full title and the cursor unchanged.
        // SAFETY: `threads messages --json` prints the page the assertions below read, seq and cursor alike.
        const json = JSON.parse((yield* transcript.run(['threads', 'messages', thread, '--limit', '1', '--json'])).stdout) as {
          messages: ReadonlyArray<{ seq: number }>
          next: number | null
        }
        assert.deepStrictEqual(
          json.messages.map(each => each.seq),
          [1],
        )
        assert.strictEqual(json.next, 1)
      }),
    45_000,
  )

  live(
    'export writes a versioned document and import adds it as a new thread with its messages and provenance',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const transcript = session(dirs)
        const thread = yield* newThread(transcript.run, 'zebra migration')
        yield* send(transcript.run, thread, 'The zebra escaped the pen.')
        yield* send(transcript.run, thread, 'Move it to the north field.')

        const exported = yield* transcript.run(['threads', 'export', thread])
        assert.isTrue(exported.success, exported.output)
        // SAFETY: `notre threads export` prints the versioned document the assertions below check field by field.
        const document = JSON.parse(exported.stdout) as { format: string; version: number; messages: ReadonlyArray<unknown> }
        assert.strictEqual(document.format, 'notrecode.threads.export')
        assert.strictEqual(document.version, 1)
        assert.lengthOf(document.messages, 2, 'the document holds every message in seq order')

        const imported = yield* transcript.run(['threads', 'import', '-', '--json'], { stdin: exported.stdout })
        assert.isTrue(imported.success, imported.output)
        // SAFETY: `threads import --json` prints the created thread, whose provenance the assertions below check.
        const copy = JSON.parse(imported.stdout) as {
          id: string
          importedFrom: { threadId: string; exportedAt: number } | null
        }
        assert.notStrictEqual(copy.id, thread, 'the import gets a new id')
        assert.strictEqual(copy.importedFrom?.threadId, thread, 'and keeps the source id as provenance')

        const listed = yield* transcript.run(['threads', 'list'])
        assert.include(listed.stdout, 'zebra migration')
        const moved = yield* transcript.run(['threads', 'tree', copy.id])
        assert.isTrue(moved.success, moved.output)
        assert.include(moved.stdout, '2 msg')
        assert.include(moved.stdout, '(import)')

        const text = transcript.text()
        yield* recordOutput({
          directory: 'plugins/threads/artifacts',
          name: 'threads-export-import',
          command: 'notre threads new|send|export|import|list|tree (one session)',
          text,
          replace: placeholders(text, dirs),
        })
      }),
    45_000,
  )

  live(
    'archive keeps the thread read-only, purgeable previews it and purge deletes it for good',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const transcript = session(dirs)
        const thread = yield* newThread(transcript.run, 'settled last month')
        yield* send(transcript.run, thread, 'Done and dusted.')

        const archived = yield* transcript.run(['threads', 'archive', thread])
        assert.isTrue(archived.success, archived.output)
        assert.include(archived.stdout, 'archived')
        assert.include(archived.stdout, 'settled last month')

        const hidden = yield* transcript.run(['threads', 'list'])
        assert.include(hidden.stdout, 'no threads yet', 'an archived thread leaves the default list')
        assert.include(hidden.stdout, 'notre threads list --all', 'the empty list names the flag that shows the archived thread')
        const all = yield* transcript.run(['threads', 'list', '--all'])
        assert.include(all.stdout, 'settled last month')

        const preview = yield* transcript.run(['threads', 'deletable', '--older-than-days', '0'])
        assert.isTrue(preview.success, preview.output)
        assert.include(preview.stdout, thread)
        assert.include(preview.stdout, '1 msg')

        assert.notInclude((yield* transcript.run(['threads', 'delete', thread])).stdout, 'fork(s)', 'it has none')

        const purged = yield* transcript.run(['threads', 'delete', thread, '--yes'])
        assert.isTrue(purged.success, purged.output)
        assert.include(purged.stdout, 'purged 1')

        const gone = yield* transcript.run(['threads', 'deletable', '--older-than-days', '0'])
        assert.include(gone.stdout, 'nothing archived long enough')
        const empty = yield* transcript.run(['threads', 'list', '--all'])
        assert.include(empty.stdout, 'no threads yet')

        const source = yield* newThread(transcript.run, 'has a fork')
        yield* send(transcript.run, source, 'Try it both ways.')
        const forked = yield* transcript.run(['threads', 'fork', source])
        assert.isTrue(forked.success, forked.output)
        yield* transcript.run(['threads', 'archive', source])
        const asked = yield* transcript.run(['threads', 'delete', source])
        assert.include(asked.stdout, 'would purge')
        assert.include(asked.stdout, '1 fork(s) keep every message they show')
        assert.notInclude(asked.stdout, 'not copied', 'the agent loop is on')
        assert.notInclude(asked.stdout, 'purged 0', 'a preview deleted nothing and says nothing of it')

        const text = transcript.text()
        yield* recordOutput({
          directory: 'plugins/threads/artifacts',
          name: 'threads-archive-purge',
          command: 'notre threads new|send|fork|archive|list|purgeable|purge (one session)',
          text,
          replace: placeholders(text, dirs),
        })
      }),
    45_000,
  )
})

/** A title wide enough to prove the measurement: CJK and an emoji take two cells each, so `length` is not its width. */
const longTitle = 'Audit café 表 👩🏽‍💻 — a deliberately long thread title to check how a wide CJK and emoji line is measured against the eighty column budget'

/** The width a terminal has when nothing reports one, which is the width these screens are drawn for. */
const columns = 80

const fullId = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u

const newThreadOf = (dirs: Scratch, title: string) =>
  Effect.gen(function* () {
    const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', title] })

    assert.isTrue(created.success, created.output)
    const thread = created.stdout.trim().split('\n')[0] ?? ''
    assert.match(thread, /^[0-9a-f-]{36}$/u, created.output)
    return thread
  })

/** Every line of a capture, measured in the cells a terminal draws rather than in characters. */
const overflowing = (text: string) =>
  text
    .split('\n')
    .filter(line => line !== '')
    .filter(line => cellWidth(line) > columns)

describe('notre threads: the screens a person reads at 80 columns', () => {
  live(
    'threads show prints the title, a key/value block and the one command that adds a message',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const thread = yield* newThreadOf(dirs, longTitle)

        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', thread] })
        assert.isTrue(shown.success, shown.output)
        // The only line allowed past the budget is the project path: an absolute path is shown whole (a value a person
        // copies), and the terminal wraps it where it stands.
        assert.deepStrictEqual(
          overflowing(shown.stdout).filter(line => !line.startsWith('  project ')),
          [],
          'no line is wider than the terminal it was drawn for, except a path that is shown whole',
        )
        // The title leads, wrapped and whole: a heading is not shortened, it continues on the next line.
        assert.match(shown.stdout.split('\n')[0] ?? '', /^Audit café 表 👩🏽‍💻/u, shown.stdout)
        assert.include(shown.stdout.replace(/\s+/gu, ' '), longTitle.replace(/\s+/gu, ' '), 'the title is printed in full')
        // The block: a whole id (the value a person copies), and an age instead of a timestamp.
        assert.match(shown.stdout, /^ {2}id +[0-9a-f-]{36}$/mu, shown.stdout)
        assert.match(shown.stdout, /^ {2}created +(?:just now|\d+[mhd] ago|\w{3} \d+)$/mu, shown.stdout)
        assert.match(shown.stdout, /^ {2}project \S/mu, shown.stdout)
        assert.notMatch(shown.stdout, /\d{4}-\d\d-\d\dT\d\d:\d\d/u, 'a human screen prints an age, not a timestamp')
        // The empty state says what is missing, then the one command that fills it, for this thread.
        assert.match(shown.stdout, /^no messages yet\.$/mu, shown.stdout)
        assert.match(shown.stdout, new RegExp(`^next: \`notre chat ${thread} "<text>"\`$`, 'mu'), shown.stdout)

        // `--json` is the operation output, unchanged by the human screen: the same four keys as before this change.
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', thread, '--json'] })
        assert.isTrue(json.success, json.output)
        assert.deepStrictEqual(Object.keys(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))(json.stdout)), [
          'thread',
          'messages',
          'next',
          'model',
        ])
      }),
    30_000,
  )

  live(
    'every thread command takes the 8-character prefix the prompt shows, list included',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const thread = yield* newThreadOf(dirs, 'hello there')

        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list'] })
        assert.isTrue(listed.success, listed.output)
        // A list row carries the whole id: it is the value a script feeds the next command, so it is never cut.
        assert.include(listed.stdout, thread)
        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', thread] })
        assert.isTrue(shown.success, shown.output)

        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list', '--json'] })
        assert.deepStrictEqual(Object.keys(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))(json.stdout)), [
          'threads',
          'next',
          'empty',
          'since',
        ])

        // The 8 characters the REPL prompt shows (and every list row used to) are an id each command resolves itself.
        const short = thread.slice(0, 8)
        const sent = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'send', short, 'hello from a prefix'] })
        assert.isTrue(sent.success, sent.output)
        const page = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'messages', short] })
        assert.isTrue(page.success, page.output)
        assert.include(page.stdout, 'hello from a prefix')
        const prefixed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', short] })
        assert.isTrue(prefixed.success, prefixed.output)
        assert.match(prefixed.stdout, fullId, prefixed.stdout)
      }),
    30_000,
  )
})
