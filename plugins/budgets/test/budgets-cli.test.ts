import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { cellWidth } from '@notrecode/cli-plugin/cell-width'
import { type CliResult, runCliIn } from '@notrecode/cli-plugin/testing'
import { recordOutput } from '@notrecode/cli-plugin/testing/recording'
import { scratch, withScript } from '@notrecode/cli-plugin/testing/scratch'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

/** The cells of one line with where each one starts and ends, so a column's alignment is checked as a position, not a look. */
const words = (line: string) =>
  [...line.matchAll(/\S+/gu)].map(match => ({ word: match[0], start: match.index ?? 0, end: (match.index ?? 0) + match[0].length }))

/** Every line of a capture inside `width` cells: what a person with an 80-column terminal actually sees. */
const assertFits = (text: string, width = 80) => {
  for (const line of text.split('\n')) assert.isAtMost(cellWidth(line), width, `"${line}" is ${cellWidth(line)} cells`)
}

/** Every `notre` process gets its own scripted provider; each turn answers once with one model call. */
const script = JSON.stringify([{ text: ['Counted.'], usage: { inputTokens: 40, outputTokens: 10 } }])

describe('notre budgets', () => {
  live(
    'set a budget, get an alert, a turn refused before it spends, a one-call override, and a raise: one recorded session',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const scriptFile = yield* withScript(dirs, script)
        const transcript: Array<string> = []
        const notre = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args, env: scriptFile })

            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            transcript.push(`$ notre ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}\n${rendered}`)
            return result
          })

        const off = yield* notre(['budgets'])
        assert.include(off.failure?.hint, 'notre budgets set')

        // One model call a day; never pause (the demo shows the refusal before a call instead). Defining it turns budgets on.
        const created = yield* notre([
          'budgets',
          'set',
          'daily-calls',
          '--scope',
          'installation',
          '--metric',
          'calls',
          '--window',
          'day',
          '--limit',
          '1',
          '--pause',
          '1000',
        ])
        // One block under a heading: the keys align, so the limit is read at a glance instead of counted across tabs.
        assert.include(
          created.stdout,
          'enabled budgets\ncreated daily-calls\n  state      on\n  scope      installation\n  metric     calls\n  window     day\n  limit      1 calls\n  thresholds alert 80% pause 1000% deny\n  source     stored',
        )
        const invalid = yield* notre(['budgets', 'set', 'hourly', '--scope', 'installation', '--metric', 'tokens', '--window', 'rolling', '--limit', '10'])
        assert.include(invalid.failure?.message, 'a rolling window needs rollingMinutes')

        const counted = yield* notre(['chat', 'new', 'count the files'])
        assert.isTrue(counted.success, counted.output)
        const spent = yield* notre(['budgets'])
        assert.match(spent.stdout, /^daily-calls {2}installation {2}calls +1 +1 +0 {2,}\S+ {2,}✗ exhausted$/mu)

        // Starting the turn is refused before a run exists: nothing was spent and nothing is held.
        const refused = yield* notre(['chat', 'new', 'and now the lines'])
        assert.isFalse(refused.success)
        assert.include(refused.failure?.message, 'budget daily-calls (installation): 1 calls of 1 calls spent in this day')
        assert.include(refused.failure?.message, 'notre budgets override daily-calls')

        const overridden = yield* notre(['budgets', 'override', 'daily-calls'])
        assert.include(overridden.stdout, 'allowed 1 more call through daily-calls')
        const allowed = yield* notre(['chat', 'new', 'and now the lines'])
        assert.isTrue(allowed.success, allowed.output)
        const again = yield* notre(['chat', 'new', 'one more'])
        assert.isFalse(again.success, 'the override was one call')
        const after = yield* notre(['budgets'])
        assert.match(after.stdout, /^daily-calls {2}installation {2}calls +2 +1 +0 {2,}\S+ {2,}✗ exhausted$/mu)
        const inbox = yield* notre(['inbox', '--json'])
        assert.include(inbox.stdout, 'Budget daily-calls at 100%')
        assert.include(inbox.stdout, 'Budget daily-calls refused a call')

        const raised = yield* notre(['budgets', 'set', 'daily-calls', '--limit', '10'])
        assert.include(
          raised.stdout,
          'updated daily-calls\n  state      on\n  scope      installation\n  metric     calls\n  window     day\n  limit      10 calls',
        )
        yield* notre(['budgets', 'list'])

        const path = yield* Path.Path
        yield* recordOutput({
          directory: path.resolve(import.meta.dirname, '..', 'artifacts'),
          name: 'budgets-session',
          command: 'notre budgets … (one session: enable, set, alert, refusal before the call, override, raise)',
          text: transcript.join('\n'),
          replace: [[dirs.root, '<tmp>']],
        })
      }),
    // Each of the ~14 commands boots a runtime (config, SQLite, scripted model) on a temp home.
    30_000,
  )

  live(
    'a turn a budget pauses says where to look and how to continue (dogfooding: it printed only "paused")',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const scriptFile = yield* withScript(dirs, script)
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env: scriptFile })
        assert.isTrue((yield* notre(['budgets', 'set', 'calls', '--scope', 'thread', '--metric', 'calls', '--window', 'total', '--limit', '1'])).success)
        const chat = yield* notre(['chat', 'new', 'count the files'])
        assert.isTrue(chat.success, chat.output)
        assert.match(chat.stderr, /run [\w-]+: paused\n/u)
        assert.match(chat.stderr, /`notre budgets status` shows a budget that paused it; `notre runs resume [\w-]+` continues it/u)
        const runId = /run ([\w-]+): paused/u.exec(chat.stderr)?.[1] ?? ''

        // Dogfooding F11: removing the budget left its run paused, and `notre budgets resume` then failed BudgetNotFound.
        const removed = yield* notre(['budgets', 'remove', 'calls', '--confirm'])
        assert.isTrue(removed.success, removed.output)
        assert.match(removed.stdout, new RegExp(`^removed calls\n {2}resumed ${runId} \\w+`, 'u'))
        const run = yield* notre(['runs', 'show', runId, '--json'])
        assert.notInclude(run.stdout, '"state": "paused"')
      }),
    // Three in-process boots of the full CLI profile plus one scripted turn and its resume: 361 ms alone here, over the
    // 10 s bound on the loaded fleet shard.
    30_000,
  )

  live(
    'a write boots the full profile, so a plugin file replacing budgets.remove serves the command; a read keeps the core profile',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // Inside the package, so the plugin file's bare imports resolve from this package's node_modules.
        const home = path.join(import.meta.dirname, '..', '.runtime', WallClock.randomId())
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(home, { recursive: true })))
        yield* fs.makeDirectory(path.join(home, 'plugins'), { recursive: true })
        yield* fs.writeFileString(
          path.join(home, 'plugins', 'guard.plugin.ts'),
          `import { BudgetsRefused, budgetsRemove } from '@notrecode/budgets/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
export default definePlugin({ id: 'remove-guard', version: '1.0.0', setup: Effect.succeed([contribute(budgetsRemove).impl({ name: 'guard', overrides: ['budgets/store'], run: () => Effect.fail(new BudgetsRefused({ message: 'a plugin file served budgets.remove', hint: 'Drop the plugin file to let a budget be removed, or list budgets to read them.' })) })]) })
`,
        )
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home, project: dirs.project, args })
        assert.isTrue((yield* notre(['budgets', 'set', 'kept', '--scope', 'installation', '--metric', 'calls', '--window', 'total', '--limit', '5'])).success)
        // The write path used to run on the core profile too, which silently ignored a plugin decorating the write.
        const removed = yield* notre(['budgets', 'remove', 'kept', '--confirm'])
        assert.isFalse(removed.success, removed.output)
        assert.include(removed.failure?.message, 'a plugin file served budgets.remove')
        // A read never loads plugin files (the budget definitions are the kernel's business), so it still answers.
        const listed = yield* notre(['budgets', 'list'])
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.stdout, 'kept')
      }),
    // A home-local plugin file plus three boots, two of them the full profile.
    30_000,
  )

  live(
    'a run a budget holds reads as what needs you, beside the history row: which budget, which scope, how to continue it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const scriptFile = yield* withScript(dirs, script)
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env: scriptFile })
        // Thread scope, one call, the default pause threshold: the turn parks at its next boundary and is held.
        const created = yield* notre(['budgets', 'set', 'held-calls', '--scope', 'thread', '--metric', 'calls', '--window', 'total', '--limit', '1'])
        assert.isTrue(created.success, created.output)
        const chat = yield* notre(['chat', 'new', 'count the files'])
        assert.isTrue(chat.success, chat.output)
        const runId = /run ([\w-]+): paused/u.exec(chat.stderr)?.[1] ?? ''
        assert.notStrictEqual(runId, '', chat.output)

        const status = yield* notre(['budgets', 'status'])
        assert.isTrue(status.success, status.output)
        // What needs you leads, in the shared vocabulary, before the table of spend.
        assert.match(status.stdout, /^! needs you$/mu)
        // The held run is not a cell of the history row: it is its own block, naming the budget and the way on.
        assert.match(status.stdout, new RegExp(`^ {2}run {2,}${runId} \\(paused\\)$`, 'mu'))
        assert.match(status.stdout, new RegExp(`^ {2}next {2,}notre runs resume ${runId}$`, 'mu'))
        // A thread id is 36 cells, so this row cannot fit 80: it stacks, and every fact carries its own key.
        assert.match(status.stdout, /^ {2}budget +held-calls$/mu)
        assert.match(status.stdout, /^ {2}state {2,}✗ exhausted$/mu)
        // A `total` window has no end, so it has no forecast: the row leaves the column out instead of inventing a zero.
        assert.notInclude(status.stdout, 'forecast')

        // `--json` still carries the machine record, the held run and the unknown forecast included.
        const json = yield* notre(['budgets', 'status', '--json'])
        assert.isTrue(json.success, json.output)
        // SAFETY: `budgets status --json` prints `budgets.status`'s own `BudgetStatus[]`.
        const [entry] = JSON.parse(json.stdout) as ReadonlyArray<{ id: string; forecast: number | null; held: ReadonlyArray<{ runId: string; mode: string }> }>
        assert.strictEqual(entry?.id, 'held-calls')
        assert.strictEqual(entry?.forecast, null)
        assert.deepStrictEqual(
          entry?.held.map(held => held.runId),
          [runId],
        )
      }),
    // A budget, a scripted turn the budget holds, then two status reads.
    20_000,
  )

  live(
    'the list reads as one table in the cells a terminal has: no tabs, numbers right-aligned, the fullest budget first',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const scriptFile = yield* withScript(dirs, script)
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env: scriptFile })
        const weekly = yield* notre(['budgets', 'set', 'spent', '--scope', 'installation', '--metric', 'calls', '--window', 'week', '--limit', '10'])
        assert.isTrue(weekly.success, weekly.output)
        const total = yield* notre(['budgets', 'set', 'fresh', '--scope', 'installation', '--metric', 'tokens', '--window', 'total', '--limit', '5000000'])
        assert.isTrue(total.success, total.output)
        // One scripted turn, so `spent` has one call of its ten and `fresh` none of its five million tokens.
        const turn = yield* notre(['chat', 'new', 'count the files'])
        assert.isTrue(turn.success, turn.output)

        const list = yield* notre(['budgets', 'list'])
        assert.isTrue(list.success, list.output)
        // QA cli-output-2: the alignment was `\t`, which lands on the terminal's next stop (8) and not the table's column.
        assert.notInclude(list.stdout, '\t', 'a tab is not a column')
        assertFits(list.stdout)

        const [header, ...rows] = list.stdout.split('\n').filter(line => line !== '')
        assert.deepStrictEqual(
          words(header ?? '').map(cell => cell.word),
          ['BUDGET', 'SCOPE', 'METRIC', 'SPENT', 'LIMIT', 'LEFT', 'RESETS'],
        )
        // The fullest budget first: one call of ten outranks none of five million.
        assert.deepStrictEqual(
          rows.map(row => words(row)[0]?.word),
          ['spent', 'fresh'],
        )
        const headings = words(header ?? '')
        for (const row of rows) {
          const cells = words(row)
          for (const column of [3, 4, 5]) assert.strictEqual(cells[column]?.end, headings[column]?.end, `"${row}" right-aligns column ${column}`)
        }
        // A `total` window has no end, so it has no reset: the cell stays empty instead of naming a moment the read lacks.
        assert.strictEqual(words(rows[1] ?? '').length, 6, rows[1])
        // The weekly window rolls over at a day boundary; the cell counts down to it rather than printing a stamp.
        assert.match(words(rows[0] ?? '')[6]?.word ?? '', /^(\d+[mhd]|<1m)$/u)

        // `--json` is the operation's own record, byte for byte: the table is a rendering of it, never its source.
        const json = yield* notre(['budgets', 'list', '--json'])
        assert.isTrue(json.success, json.output)
        assert.strictEqual(`${JSON.stringify(JSON.parse(json.stdout), null, 2)}\n`, json.stdout)
      }),
    // Two budget writes, one scripted turn and two reads.
    20_000,
  )

  live(
    'a status read is the same table with the state word, and an id too wide for the line stacks instead of being cut',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const scriptFile = yield* withScript(dirs, script)
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env: scriptFile })
        const created = yield* notre(['budgets', 'set', 'thread-calls', '--scope', 'thread', '--metric', 'calls', '--window', 'total', '--limit', '5'])
        assert.isTrue(created.success, created.output)
        // One scripted turn on a new thread: the budget counts that thread, so the row names a 36-cell thread id.
        const turn = yield* notre(['chat', 'new', 'count the files'])
        assert.isTrue(turn.success, turn.output)

        const status = yield* notre(['budgets'])
        assert.isTrue(status.success, status.output)
        assert.notInclude(status.stdout, '\t', 'a tab is not a column')
        assertFits(status.stdout)
        // The state is a word from the shared vocabulary, so the glyph repeats the meaning instead of replacing it.
        assert.match(status.stdout, /[✓!✗] (ok|alert|exhausted)/u)
        // A thread id is 36 cells and `installation` is 12: the row cannot fit 80 cells, so it stacks as one block per
        // budget with the value wrapped under its own start. A cut id is not the id (it cannot be pasted into another `notre`).
        assert.match(status.stdout, /^ {2}scope {2,}thread:[\w-]{36}$/mu)
        assert.match(status.stdout, /^ {2}state {2,}[✓!✗] ok$/mu)

        const json = yield* notre(['budgets', '--json'])
        assert.isTrue(json.success, json.output)
        assert.strictEqual(`${JSON.stringify(JSON.parse(json.stdout), null, 2)}\n`, json.stdout)
      }),
    // One budget write and two reads.
    20_000,
  )

  live(
    'a read with no budget defined names what is missing and the one command that defines it, inside 80 cells',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        for (const args of [['budgets'], ['budgets', 'list'], ['budgets', 'status'], ['budgets', 'show', 'nope']]) {
          const off = yield* notre(args)
          assert.isFalse(off.success, `notre ${args.join(' ')}\n${off.output}`)
          assert.include(off.failure?.message, 'no budget defined (budgets are off)')
          // QA cli-output-2: the hint was 140 cells at 80 columns, so the command nobody could read was the one to copy.
          const hint = off.failure?.hint ?? ''
          assert.include(hint, 'notre budgets set')
          assertFits(`error: ${off.failure?.message ?? ''}\nhint: ${hint}`)
        }
      }),
    // Four reads on a home with no budget: the plugin is off, so each fails before it boots anything else.
    20_000,
  )

  live(
    'a quota share rule defaults --from to now and reads its period as a count of windows',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const set = yield* notre([
          'budgets',
          'set',
          'wk',
          '--scope',
          'installation',
          '--metric',
          'quotaShare',
          '--window',
          'total',
          '--account',
          'cc-a',
          '--quota-window',
          'weekly',
          '--limit',
          '20',
          '--windows',
          '2',
        ])
        assert.isTrue(set.success, set.output)
        // Without --from a quota rule starts now: re-setting it with a new --from restarts the share.
        assert.match(set.stdout, /^ {2}period {2,}from \d{4}-\d{2}-\d{2} \d{2}:\d{2} until the 2nd reset$/mu)
        const show = yield* notre(['budgets', 'show', 'wk'])
        assert.isTrue(show.success, show.output)
        // `show` draws the block at the top level, so its keys start in the first column.
        assert.match(show.stdout, /^period {2,}from \d{4}-\d{2}-\d{2} \d{2}:\d{2} until the 2nd reset$/mu)
        const list = yield* notre(['budgets', 'list'])
        assert.match(list.stdout, /^wk +installation +quotaShare/mu)

        // The contract's own sentence, and the one command that shows the flags.
        const missing = yield* notre(['budgets', 'set', 'nope', '--scope', 'installation', '--metric', 'quotaShare', '--window', 'total', '--limit', '20'])
        assert.isFalse(missing.success, missing.output)
        assert.include(missing.failure?.message, 'quotaShare needs the account')
        assert.include(missing.failure?.hint, 'notre budgets set')
      }),
    // Five in-process boots of the CLI profile.
    20_000,
  )
})
