import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'
import { scrub } from '@notrecode/cli-testing/scrub'

/**
 * One recorded transcript (golden rule 9): `NOTRECODE_SCREENSHOTS=1` writes `artifacts/<name>.txt`, and a normal run
 * compares the committed file with what the command printed this time, so a recording that aged goes red instead of
 * staying wrong. The three `backlog start`/`claim`/`reconcile` transcripts (BL3) were written and never compared until
 * this did.
 */
const recording = (options: {
  readonly name: string
  readonly command: string
  readonly text: string
  readonly replace: ReadonlyArray<readonly [string, string]>
}) =>
  Effect.gen(function* () {
    yield* recordOutput({
      directory: 'plugins/backlog/artifacts',
      name: options.name,
      command: options.command,
      text: options.text,
      replace: options.replace,
    })
    const capture = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')).pipe(Effect.orElseSucceed(() => Option.none())))
    if (capture === '1') return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = Option.getOrUndefined(yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none())))
    const committed = yield* fs.readFileString(path.resolve(import.meta.dirname, '..', 'artifacts', `${options.name}.txt`))
    assert.strictEqual(
      committed,
      `$ ${options.command}\n${scrub({ text: options.text, replace: options.replace, home })}`,
      `run NOTRECODE_SCREENSHOTS=1 to refresh artifacts/${options.name}.txt`,
    )
  })

const Board = Schema.fromJsonString(Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })) }))

/** `backlog.claim` and `backlog.release` answer the item; the lease is what the flags asked for, so it is read back. */
const Item = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    status: Schema.String,
    revision: Schema.Int,
    claim: Schema.NullOr(Schema.Struct({ holder: Schema.Struct({ id: Schema.String, kind: Schema.String }), at: Schema.Int, until: Schema.Int })),
  }),
)

/** `backlog.start`: the attempt it opened, without the whole item. */
const StartResult = Schema.fromJsonString(
  Schema.Struct({
    item: Schema.Struct({ id: Schema.String, status: Schema.String }),
    threadId: Schema.String,
    runId: Schema.String,
    workspace: Schema.NullOr(Schema.String),
    reviewMode: Schema.String,
  }),
)

/** `backlog.reconcile`: what it would not settle by itself. */
const ReconcileReport = Schema.fromJsonString(
  Schema.Struct({
    runs: Schema.Array(Schema.Struct({ id: Schema.String, reason: Schema.String })),
    expired: Schema.Array(Schema.String),
    sources: Schema.Array(Schema.Unknown),
  }),
)

// About 0.5 s a case. The first takes 1.2 s: it loads the command line and the plugins' code, once for the file (M1, 2026-12-31).
describe('notre backlog: generated commands with the exposure render specs', () => {
  it.live(
    'bare `notre backlog` lists the board by column; get, move (column ids complete), comment and sync read as text',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { backlog: { enabled: true } } } }))
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const record = (name: string, args: ReadonlyArray<string>, output: string, ids: ReadonlyArray<string>) =>
          recording({
            name,
            command: `notre ${args.map(arg => (/\s/u.test(arg) ? `'${arg}'` : ids.includes(arg) ? `<item${ids.indexOf(arg) + 1}>` : arg)).join(' ')}`,
            text: output,
            replace: [[dirs.home, '<home>'], [dirs.project, '<project>'], ...ids.map((id, index) => [id, `<item${index + 1}>`] as const)],
          })

        assert.isTrue((yield* notre('backlog', 'create', '--title', 'Fix the login', '--priority', 'high')).success)
        assert.isTrue((yield* notre('backlog', 'create', '--title', 'Write docs')).success)
        const items = Schema.decodeUnknownSync(Board)((yield* notre('backlog', 'list', '--json')).stdout).items
        const login = items.find(item => item.title === 'Fix the login')?.id ?? ''
        const ids = items.map(item => item.id)

        const board = yield* notre('backlog')
        assert.isTrue(board.success, board.output)
        assert.match(board.stdout, new RegExp(`^Inbox \\(inbox\\)\\n  b:${login}\\thigh\\t-\\t-\\tFix the login$`, 'mu'))
        assert.match(board.stdout, /^Done \(done\)\n {2}-$/mu)
        yield* record('backlog-list', ['backlog'], board.output, ids)

        assert.isTrue((yield* notre('backlog', 'comment', login, '--body', 'Repro on Safari')).success)
        const moved = yield* notre('backlog', 'move', login, '--status', 'done')
        assert.match(moved.stdout, new RegExp(`^b:${login} → done \\(revision \\d+\\)$`, 'mu'))
        yield* record('backlog-move', ['backlog', 'move', login, '--status', 'done'], moved.output, ids)

        const got = yield* notre('backlog', 'get', login)
        assert.include(got.stdout, `b:${login}  Fix the login`)
        assert.include(got.stdout, 'done · high · unclaimed')
        assert.match(got.stdout, /spent \$0\.00 · 0 calls · 0 tokens · last: moved /u)
        assert.include(got.stdout, 'Repro on Safari')
        yield* record('backlog-get', ['backlog', 'get', login], got.output, ids)

        const sync = yield* notre('backlog', 'sync')
        assert.include(sync.stdout, 'no tracker configured')
        yield* record('backlog-sync', ['backlog', 'sync'], sync.output, ids)

        // Column ids complete `--status` (backlog.list `columns`); item ids complete the positional id (`items`).
        const columns = yield* notre('__complete', '--', 'backlog', 'move', '--status', '')
        assert.deepStrictEqual(columns.stdout.trim().split('\n'), ['inbox', 'todo', 'doing', 'review', 'done', 'dropped'])
        const itemIds = yield* notre('__complete', '--', 'backlog', 'get', '')
        assert.sameMembers(itemIds.stdout.trim().split('\n'), ids)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About a dozen in-process boots of the full CLI profile with the backlog's SQLite tables.
    30_000,
  )

  // Owner ask ask00055, through the CLI an agent runs: one start for each picked item, and the line of one that did not.
  it.live(
    'start-selection starts each picked item and prints the line of the one that did not start',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ plugins: { builtin: { backlog: { enabled: true } } }, approvals: { mode: 'auto-edit' } }),
        )
        yield* withScript(dirs, JSON.stringify([{ text: ['Done.'], usage: { inputTokens: 3, outputTokens: 1 } }]))
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        assert.isTrue((yield* notre('backlog', 'create', '--title', 'First')).success)
        const done = yield* notre('backlog', 'create', '--title', 'Already done')
        const items = Schema.decodeUnknownSync(Board)((yield* notre('backlog', 'list', '--json')).stdout).items
        const first = items.find(item => item.title === 'First')?.id ?? ''
        const second = items.find(item => item.title === 'Already done')?.id ?? ''
        assert.isTrue((yield* notre('backlog', 'move', second, '--status', 'done')).success)

        const started = yield* notre('backlog', 'start-selection', '--ids', first, '--ids', second, '--mode', 'each', '--model', 'scripted/default')
        const why = started.failure === undefined ? started.output : `${started.failure.message}\n${started.failure.hint}`
        assert.isTrue(started.success, `notre backlog start-selection failed: ${why}`)
        assert.match(started.stdout, /thread \S+ run \S+: /u, 'the thread it opened')
        assert.include(started.stdout, `b:${second} did not start:`, 'the item that did not start is named')
        assert.include(started.stdout, '1 item(s) started, 1 did not.')
        assert.isTrue(done.success)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'claim takes an item with its generated holder and lease flags; start names the run and thread it opened; reconcile prints its report',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        // `auto-edit` lets that write land without an approval: a parked approval is not a review, and `--wait` would
        // answer the run's state instead of the gate's.
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ plugins: { builtin: { backlog: { enabled: true } } }, approvals: { mode: 'auto-edit' } }),
        )
        // One scripted turn writes a file, so a start spends nothing and its run parks at the review gate the same way every time.
        const env = yield* withScript(
          dirs,
          JSON.stringify([
            { toolCalls: [{ name: 'fs_write', params: { path: 'done.txt', content: 'Done.\n' } }] },
            { text: ['Done.'], usage: { inputTokens: 3, outputTokens: 1 } },
          ]),
        )
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const record = (name: string, args: ReadonlyArray<string>, output: string, ids: ReadonlyArray<string>) =>
          recording({
            name,
            command: `notre ${args.map(arg => (/\s/u.test(arg) ? `'${arg}'` : ids.includes(arg) ? `<item${ids.indexOf(arg) + 1}>` : arg)).join(' ')}`,
            text: output,
            replace: [[dirs.home, '<home>'], [dirs.project, '<project>'], ...ids.map((id, index) => [id, `<item${index + 1}>`] as const)],
          })

        const titles = ['Fix the login', 'Write docs', 'Ship the release']
        for (const title of titles) assert.isTrue((yield* notre('backlog', 'create', '--title', title)).success)
        const items = Schema.decodeUnknownSync(Board)((yield* notre('backlog', 'list', '--json')).stdout).items
        const idOf = (title: string) => items.find(item => item.title === title)?.id ?? ''
        const ids = items.map(item => item.id)
        const login = idOf('Fix the login')
        const docs = idOf('Write docs')
        const release = idOf('Ship the release')

        // The flags are generated from `backlog.claim`'s input schema: a `holder` Principal nests as `--holder.id` and
        // `--holder.kind`, and the lease is the bounded integer `--lease-minutes`. The board line names the holder it took.
        const claimed = yield* notre('backlog', 'claim', login, '--holder.id', 'someone', '--holder.kind', 'agent', '--lease-minutes', '30')
        assert.isTrue(claimed.success, claimed.output)
        assert.match(claimed.stdout, new RegExp(`^b:${login}\\tinbox\\t-\\tsomeone\\tFix the login$`, 'mu'))
        yield* record(
          'backlog-claim',
          ['backlog', 'claim', login, '--holder.id', 'someone', '--holder.kind', 'agent', '--lease-minutes', '30'],
          claimed.output,
          ids,
        )

        // The same holder renews; `--json` prints the item, whose claim carries the lease those flags asked for.
        const renewed = yield* notre('backlog', 'claim', login, '--holder.id', 'someone', '--holder.kind', 'agent', '--lease-minutes', '30', '--json')
        assert.isTrue(renewed.success, renewed.output)
        const holding = Schema.decodeUnknownSync(Item)(renewed.stdout)
        assert.strictEqual(holding.id, login)
        assert.deepStrictEqual(holding.claim?.holder, { id: 'someone', kind: 'agent' })
        assert.strictEqual((holding.claim?.until ?? 0) - (holding.claim?.at ?? 0), 30 * 60_000)

        // `start` claims the item for the agent, opens a thread and a run, and names both plus the review gate.
        const started = yield* notre('backlog', 'start', docs, '--model', 'scripted/default', '--wait')
        assert.isTrue(started.success, started.output)
        assert.match(started.stdout, new RegExp(`^b:${docs} review: run [0-9a-f-]{36} on thread [0-9a-f-]{36}$`, 'mu'))
        assert.match(
          started.output,
          /^next: `notre runs show [0-9a-f-]{36}` \(a parked run: `notre runs approve [0-9a-f-]{36}`\), then `notre review list` \(review gate: human\)$/mu,
        )
        yield* record('backlog-start', ['backlog', 'start', docs, '--model', 'scripted/default', '--wait'], started.output, ids)

        const startJson = yield* notre('backlog', 'start', release, '--model', 'scripted/default', '--wait', '--json')
        assert.isTrue(startJson.success, startJson.output)
        const attempt = Schema.decodeUnknownSync(StartResult)(startJson.stdout)
        assert.strictEqual(attempt.item.id, release)
        assert.strictEqual(attempt.item.status, 'review')
        assert.strictEqual(attempt.reviewMode, 'human')
        assert.isAbove(attempt.threadId.length, 0)
        assert.isAbove(attempt.runId.length, 0)

        // Reconcile answers the report twice: the board owner reads three lines (nothing waiting, no tracker, the next
        // command), and `--json` is the `ReconcileReport` a script parses. The plugin declares that rendering beside the
        // operation (`plugins/backlog/src/plugin.ts`), which is what a person saw as raw JSON until dogfood B29.
        const reconciled = yield* notre('backlog', 'reconcile')
        assert.isTrue(reconciled.success, reconciled.output)
        assert.include(reconciled.stdout, 'no attempt is waiting for a person.')
        assert.include(reconciled.stdout, 'no tracker configured')
        assert.include(reconciled.stdout, '`notre backlog` shows the board')
        yield* record('backlog-reconcile', ['backlog', 'reconcile'], reconciled.output, ids)

        const reconcileJson = yield* notre('backlog', 'reconcile', '--json')
        assert.isTrue(reconcileJson.success, reconcileJson.output)
        const report = Schema.decodeUnknownSync(ReconcileReport)(reconcileJson.stdout)
        // Nothing failed, no lease ended, and no tracker is configured: reconcile settles the board and says so.
        assert.deepStrictEqual(report.runs, [])
        assert.deepStrictEqual(report.expired, [])
        assert.deepStrictEqual(report.sources, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Three items, ten in-process boots and one scripted attempt with its review gate.
    60_000,
  )
})
