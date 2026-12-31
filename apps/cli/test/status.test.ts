import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Read, then edit: an edit parks the turn on an approval in the default `ask` mode, so one run is left `waitingApproval`. */
const editScript = [
  { text: ['Reading.'], toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }] },
  { toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }] },
  { text: ['Edited.'] },
]

/** The plugins' status items `--json` carries (`StatusItem`): each one with a text now, and the rows it prints. */
const decodeStatusItems = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      statusItems: Schema.NullOr(
        Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String, lines: Schema.optionalKey(Schema.Array(Schema.String)) })),
      ),
    }),
  ),
)

/** The rows one status item printed, by `plugin.id`; `undefined` when that item had no text (or its plugin is off). */
const rowsOf = (printed: string, id: string) => decodeStatusItems(printed).statusItems?.find(item => item.id === id)?.lines

/** What `Elsewhere` says on an installation that names nowhere else and was not asked to check. */
const notChecked = /^ {2}not checked \(notre servers list, notre harness peers\)$/mu

/** Where this process ran: `mode`, because `profile` is the settings profile `notre profiles` names. */
const Where = Schema.Struct({ mode: Schema.Literals(['local', 'server', 'worker']) })
const decodeWhere = Schema.decodeUnknownSync(Schema.fromJsonString(Where))

describe('notre status', () => {
  live(
    'keeps the recovery command intact, headings in order and values aligned on a 40-column terminal',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const columns = 40
        const status = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['status'], terminal: true, columns })
        assert.isTrue(status.success, status.output)
        const lines = status.stdout.split('\n')
        const headings = ['Installation', 'Model & approvals', 'Elsewhere']
        assert.deepStrictEqual(
          lines.filter(line => headings.includes(line)),
          headings,
        )
        const verdict = lines.slice(0, lines.indexOf('Installation'))
        assert.match(verdict.join(' '), /^! needs an account\b/u)
        // A recovery command must be copyable from one physical line, even when the explanation wraps.
        assert.isTrue(
          verdict.some(line => line.includes('notre accounts adopt')),
          status.stdout,
        )
        assert.isTrue(
          verdict.some(line => line.includes('notre setup')),
          status.stdout,
        )
        assert.strictEqual(
          verdict
            .map(line => line.trim())
            .join(' ')
            .trim(),
          '! needs an account — nothing answers yet: run notre accounts adopt, or notre setup to add one',
        )
        const elsewhere = lines.slice(lines.indexOf('Elsewhere') + 1).map(line => line.trim())
        assert.isTrue(
          elsewhere.some(line => line.includes('notre servers list')),
          status.stdout,
        )
        assert.isTrue(
          elsewhere.some(line => line.includes('notre harness peers')),
          status.stdout,
        )
        assert.include(elsewhere.join(' '), 'not checked (notre servers list, notre harness peers)')
        const valueColumn = presentation.cellWidth('  approvals ')
        for (const key of ['home', 'project', 'who', 'plugins', 'builtins', 'trust', 'sharing', 'model', 'approvals']) {
          const row = lines.find(line => line.startsWith('  ' + key + ' '))
          if (row === undefined) return assert.fail('missing status row for ' + key)
          const prefix = row.slice(0, row.length - row.slice(2 + key.length).trimStart().length)
          assert.strictEqual(presentation.cellWidth(prefix), valueColumn, row)
        }
        // The sharing value alone needs more than the 28 cells left after its key.
        const sharing = lines.findIndex(line => line.startsWith('  sharing '))
        const continuation = lines[sharing + 1] ?? ''
        assert.match(continuation, /^ {12}\S/u)
        assert.strictEqual([lines[sharing]?.slice(valueColumn), continuation.trim()].join(' '), 'Solo: only you use this installation')
        for (const line of lines) assert.isAtMost(presentation.cellWidth(line), columns, line)
      }),
    20_000,
  )

  live(
    'opens with the verdict and the one command a fresh installation needs, then one aligned key block per section',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const status = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['status'] })
        assert.isTrue(status.success, status.output)
        const lines = status.stdout.split('\n')
        // The verdict comes first, not a header: a fresh installation has setup steps still owed, so the first thing a
        // person reads is the one command that answers them instead of the middle of a list. What is missing here is
        // the setup, not the account: the step that picks a model is still `todo`.
        assert.strictEqual(lines[0], '! needs an account — nothing answers yet: run notre accounts adopt, or notre setup to add one')
        assert.strictEqual(lines[1], '')
        assert.strictEqual(lines[2], 'Installation')
        // Keys are aligned by the vocabulary, and the home this shell already calls home reads `~`.
        assert.match(status.stdout, /^ {2}home +~$/mu)
        assert.match(status.stdout, /^ {2}project +\S+$/mu)
        assert.match(status.stdout, /^ {2}who +local \(human\)$/mu)
        // The database file is an implementation detail of this installation: `--json` and `--verbose` carry it, the
        // block a person reads does not.
        assert.notInclude(status.stdout, 'sqlite')
        // Trust reads as a word, never as the switch that produced it.
        assert.match(status.stdout, /^ {2}trust +trusted$/mu)
        // Solo or shared (M36), in the same aligned block: a fresh home is solo until someone shares.
        assert.match(status.stdout, /^ {2}sharing +Solo: only you use this installation$/mu)
        assert.notInclude(status.stdout, 'nothing-to-load')
        // The plugin setting names the plugin *files*; the builtins load whatever it says, so the block says which is
        // which and counts them instead of printing a wall on one line.
        assert.match(status.stdout, /^ {2}plugins +off: no plugin files load$/mu)
        assert.match(status.stdout, /^ {2}builtins +\d+ \(--verbose lists them\)$/mu)
        assert.notMatch(status.stdout, /^ {2}builtins +[a-z-]+, /mu)
        // The one section naming what a turn depends on; the model row states it without repeating the verdict's command.
        assert.match(status.stdout, /^Model & approvals$/mu)
        // No account and no test fallback: no model is named, and the row says nothing answers.
        assert.match(status.stdout, /^ {2}model +none — nothing answers yet$/mu)
        assert.notInclude(status.stdout, 'offline')
        assert.match(status.stdout, /^ {2}approvals +ask: \S.*$/mu)
        // Nothing runs here: no empty section, one line, so an installation doing nothing still fits a screen. Elsewhere
        // says what it did not check: this installation names nowhere else, and nothing else was probed.
        assert.notInclude(status.stdout, 'Activity')
        assert.match(status.stdout, /^· nothing runs here$/mu)
        assert.match(status.stdout, notChecked)
      }),
    20_000,
  )

  live(
    'after the blocking setup steps are answered, the verdict names the missing account instead of setup again',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        // The two blocking steps a completed `notre setup` leaves done: a chosen default model and an approval mode.
        // Nothing adopted a login, so the model that was chosen has no account behind it.
        const model = yield* notre(['config', 'set', 'agent-loop.defaultModel', 'anthropic/claude-sonnet-4-5'])
        assert.isTrue(model.success, model.output)
        const approvals = yield* notre(['config', 'set', 'approvals.mode', 'ask'])
        assert.isTrue(approvals.success, approvals.output)
        const status = yield* notre(['status'])
        assert.isTrue(status.success, status.output)
        const lines = status.stdout.split('\n')
        assert.match(lines[0] ?? '', /^! needs an account/u)
        assert.include(lines[0] ?? '', 'notre accounts adopt')
        // Nothing answers meanwhile (the offline demo is a test model); telling a person who just walked `notre setup` to
        // run it again is the loop the 2026-12-01 dogfood walked into.
        assert.include(lines[0] ?? '', 'nothing answers yet')
        assert.notInclude(status.stdout, 'needs setup', 'setup finished: nothing asks for it again')
        // The model row states the same fact without repeating the verdict's command.
        assert.match(status.stdout, /^ {2}model +none — nothing answers yet$/mu)
      }),
    20_000,
  )

  live(
    '--verbose names the builtins in columns and adds the facts a person reads only when diagnosing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const status = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['status', '--verbose'] })
        assert.isTrue(status.success, status.output)
        // The count is still there, without the pointer to the flag that just printed the names.
        assert.match(status.stdout, /^ {2}builtins +\d+$/mu)
        assert.notInclude(status.stdout, '--verbose lists them')
        const heading = /^Builtins \((\d+)\)$/mu.exec(status.stdout)
        assert.isDefined(heading, status.stdout)
        const after = status.stdout
          .slice((heading?.index ?? 0) + (heading?.[0].length ?? 0))
          .split('\n')
          .slice(1)
        const end = after.findIndex(line => line.trim() === '')
        const block = end === -1 ? after : after.slice(0, end)
        assert.isAtLeast(block.length, 2, 'the names are laid out over several lines')
        const rows = block.map(line => line.trim().split(/ {2,}/u))
        assert.isTrue(
          rows.some(names => names.length > 1),
          'the names are laid out in columns, not one per line',
        )
        const named = rows.flat()
        assert.strictEqual(new Set(named).size, named.length, 'every builtin is named once')
        assert.include(named, 'threads')
        assert.match(status.stdout, /^ {2}sqlite +\S+$/mu)
      }),
    20_000,
  )

  live(
    'Activity is one line when nothing runs and one row per parked run, with its state, its age and the follow hint',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const status = (args: ReadonlyArray<string>, env?: Readonly<Record<string, string>>) => {
          const run = { home: dirs.home, project: dirs.project, args }
          return env === undefined ? runCliIn(run) : runCliIn({ ...run, env })
        }
        // Nothing ran on this home: no heading takes two lines to say so, one idle line says it.
        const idle = yield* status(['status'])
        assert.isTrue(idle.success, idle.output)
        assert.notInclude(idle.stdout, 'Activity')
        assert.match(idle.stdout, /^· nothing runs here$/mu)

        yield* dirs.write('notes.txt', 'hello world\n')
        const turn = yield* status(['-p', 'change hello', '--output-format', 'json'], yield* withScript(dirs, editScript, 'edit.json'))
        // The turn parks on the edit's approval: the run is what stayed behind, and what the section has to name.
        const run = yield* status(['runs', 'list', '--json'])
        const runs = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Array(Schema.Struct({ threadId: Schema.NullOr(Schema.String), state: Schema.String }))),
        )(run.stdout)
        const threadId = runs[0]?.threadId ?? ''
        assert.strictEqual(runs[0]?.state, 'waitingApproval', turn.output)
        const short = threadId.slice(0, 8)

        const busy = yield* status(['status'])
        assert.isTrue(busy.success, busy.output)
        assert.match(busy.stdout, /^Activity$/mu)
        // The age is the shared vocabulary's (`just now`, `5m ago`), never a second spelling of the same duration.
        assert.match(busy.stdout, new RegExp(`^ {2}thread ${short} waiting for you · (?:just now|\\d+[mhd] ago) · notre chat ${short} --follow$`, 'mu'))
        assert.notInclude(busy.stdout, 'nothing runs here')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'status-running',
          command: 'notre status',
          text: busy.stdout,
          replace: [
            [dirs.home, '<home>'],
            [dirs.project, '<project>'],
            [threadId, '<thread>'],
            // The block prints the 8-character prefix `notre chat` takes, so the recording replaces it beside the full id.
            [short, '<thread>'],
          ],
        })

        // `--json` carries the same reading as data, so a script never parses the block: the runs plugin's item, with
        // the row it printed.
        const printed = (yield* status(['status', '--json'])).stdout
        assert.deepStrictEqual(
          rowsOf(printed, 'runs.here')?.map(line => line.replace(/ · (?:just now|\d+[mhd] ago) · /u, ' · <age> · ')),
          [`thread ${short} waiting for you · <age> · notre chat ${short} --follow`],
        )
        // A one-shot `notre status` boots no capability, so the supervisor's table is not served here: its item has no
        // text, and the section leaves the line out rather than claiming no process runs.
        assert.isUndefined(rowsOf(printed, 'processes.running'))
        // The parked turn left an artifact nobody will read back: whatever the ledger counts, the line counts the same.
        const leftovers = decodeStatusItems(printed).statusItems?.find(item => item.id === 'leftovers.count')
        if (leftovers !== undefined) assert.match(busy.stdout, new RegExp(`^ {2}${leftovers.text}$`, 'mu'))
      }),
    40_000,
  )

  live(
    'the Activity section lists a managed process an installation enables, with its age and the command that shows more',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // The supervisor is a capability a plain command does not boot: an installation opts in, and status reads it.
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { processes: { enabled: true } } } }))
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const started = yield* notre(['processes', 'start', 'ticker', '--command', 'sleep 30'])
        assert.isTrue(started.success, started.output)
        yield* Effect.addFinalizer(() => notre(['processes', 'stop', 'ticker']).pipe(Effect.ignore))
        yield* Effect.addFinalizer(() => notre(['processes', 'shutdown']).pipe(Effect.ignore))

        const status = yield* notre(['status'])
        assert.isTrue(status.success, status.output)
        assert.match(status.stdout, /^Activity$/mu)
        assert.match(status.stdout, /^ {2}process ticker running · (?:just now|\d+[mhd] ago) · notre ps$/mu)
        assert.notInclude(status.stdout, 'nothing runs here')
        const rows = rowsOf((yield* notre(['status', '--json'])).stdout, 'processes.running')
        assert.deepStrictEqual(
          rows?.map(line => line.split(' ')[1]),
          ['ticker'],
        )
      }),
    40_000,
  )

  live(
    'calls the runtime `mode`, so `profile` in this installation answers only what `notre profiles` says it does',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const status = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['status', '--json'] })
        assert.isTrue(status.success, status.output)
        // `local`/`server`/`worker` is how this process runs, which `runtime.info` calls a profile; a reader asking
        // `jq .profile` which profile of settings applied got `local`, a name `notre profiles` never prints.
        assert.strictEqual(decodeWhere(status.stdout).mode, 'local')
        assert.notInclude(status.stdout, '"profile":', 'the one word `profile` is the settings profile')
        // The question the old key answered wrongly, answered by the command that owns the word.
        const profiles = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['profiles', 'list'] })
        assert.isTrue(profiles.success, profiles.output)
        assert.match(profiles.stdout, /^active: /mu)
      }),
    20_000,
  )

  live(
    'Elsewhere names the servers this installation signs into, and says that nothing elsewhere was checked',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        // This installation names nowhere else: the section says how little was checked instead of claiming nothing runs
        // anywhere, and the idle line keeps meaning exactly here.
        const alone = yield* notre(['status'])
        assert.isTrue(alone.success, alone.output)
        assert.match(alone.stdout, /^Elsewhere$/mu)
        assert.match(alone.stdout, notChecked)
        assert.match(alone.stdout, /^· nothing runs here$/mu)
        assert.deepStrictEqual(rowsOf((yield* notre(['status', '--json'])).stdout, 'runs.elsewhere'), ['not checked (notre servers list, notre harness peers)'])

        // One paired server is a place this installation could ask: the name is listed, the address and the token
        // reference are not — a status screen is not a credential store.
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({
            plugins: { builtin: { 'paired-servers': { config: { servers: [{ name: 'linux', url: 'https://linux.example:3000', token: 'secret:VPS' }] } } } },
          }),
        )
        const paired = yield* notre(['status'])
        assert.isTrue(paired.success, paired.output)
        assert.match(paired.stdout, /^Elsewhere$/mu)
        assert.match(paired.stdout, /^ {2}server linux · notre servers list$/mu)
        assert.notInclude(paired.stdout, 'linux.example')
        assert.notInclude(paired.stdout, 'secret:VPS')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'status-elsewhere',
          command: 'notre status',
          text: paired.stdout,
          replace: [
            [dirs.home, '<home>'],
            [dirs.project, '<project>'],
          ],
        })

        // The same reading as data: a script never parses the block, and nothing claims a check that did not run.
        assert.deepStrictEqual(rowsOf((yield* notre(['status', '--json'])).stdout, 'runs.elsewhere'), [
          'server linux · notre servers list',
          'not probed: cached places only · notre status --probe',
        ])
      }),
    40_000,
  )
})
