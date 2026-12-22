import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { scrub, writeRecording } from '../src/scrub.ts'

const uuid = (seed: string) => `${seed}-aaaa-4bbb-8ccc-dddddddddddd`
const scratch = (seed: string) => `/var/folders/x1/y2/T/notrecode-cli-${seed}`

/** One recorded session: a status line with a run id, a temp path, and a tab-separated inbox section. */
const session = (options: { readonly runId: string; readonly root: string }) =>
  [
    "$ notre chat new 'count the files'",
    'Counted.',
    '[run completed]',
    `run ${options.runId}: completed`,
    `  ${options.root}/home/config.json: plugins.builtin.pr-steward.enabled = true`,
    '',
    '$ notre inbox',
    `${options.runId}\t \t*\tfinished\t2026-01-01T12:00:00.000Z\tRun finished: agent.turn\trun ${options.runId}`,
  ].join('\n')

describe('scrubbed recordings', () => {
  it.live('refuses residual dates, IDs and absolute roots without writing over a clean recording', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped()
      const file = path.join(dir, 'evidence.txt')
      const text = '$ notre inspect <tmp>/home/config.json\nrun <id-1> finished at <time>\n'
      yield* writeRecording({ file, text })
      for (const entry of [
        { category: 'ISO date', text: 'served 2026-01-02T12:30:45+02:00' },
        { category: 'ISO date', text: 'created 2026-01-02' },
        { category: 'UUID', text: `run_${uuid('AAAB1111').toUpperCase()}` },
        { category: 'absolute home/tmp path', text: '$ notre ls /Users/sample/project' },
        { category: 'absolute home/tmp path', text: '/private/tmp/custom/output' },
        { category: 'absolute home/tmp path', text: 'C:\\Users\\sample\\project' },
      ]) {
        const error = yield* Effect.flip(writeRecording({ file, text: entry.text }))
        assert.include(error.message, entry.category)
        assert.notInclude(error.message, entry.text)
        assert.strictEqual(yield* fs.readFileString(file), text)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('two recordings of one session with different random ids and temp dirs come out byte-identical', () => {
    const first = scrub({
      text: session({ runId: uuid('aaaa1111'), root: scratch('one') }),
      replace: [[scratch('one'), '<tmp>']],
    })
    const second = scrub({
      text: session({ runId: uuid('bbbb2222'), root: scratch('two') }),
      replace: [[scratch('two'), '<tmp>']],
    })
    assert.strictEqual(first, second)
    assert.include(first, 'run <id-1>: completed')
    assert.include(first, '<tmp>/home/config.json')
  })

  it('numbers ids by first appearance, so the same run mentioned twice keeps one placeholder', () => {
    const text = scrub({
      text: `${uuid('aaaa1111')} started\n${uuid('bbbb2222')} refused\n${uuid('aaaa1111')} completed`,
    })
    assert.strictEqual(text, '<id-1> started\n<id-2> refused\n<id-1> completed')
  })

  it('scrubs the prefixed ids and the note hash the registry generates too', () => {
    const text = scrub({ text: 'trigger trg_AbC123 recorded; notes n:9f2c1a4b; case fire_x-y_z' })
    assert.strictEqual(text, 'trigger <trg-1> recorded; notes <note-1>; case <fire-1>')
  })

  it('turns a temp root into <tmp> and the recorded HOME into <home>, without eating the files under them', () => {
    const text = scrub({
      text: `stored under ${scratch('abc')}/home/lkg and /private/var/folders/q/T/notrecode-x/data.db in /home/me/.notrecode`,
      home: '/home/me',
    })
    assert.strictEqual(text, 'stored under <tmp>/home/lkg and <tmp>/data.db in <home>/.notrecode')
  })

  it('scrubs the macOS canonical form of a temp root, so /var/folders/… and /private/var/folders/… record the same', () => {
    const keptIn = (root: string, directory: string) => `kept in ${root}/folders/x1/y2/T/${directory}/config.json`
    assert.strictEqual(scrub({ text: keptIn('/var', 'notrecode-cli-abc') }), 'kept in <tmp>/config.json')
    assert.strictEqual(scrub({ text: keptIn('/private/var', 'notre-config-AbC123') }), 'kept in <tmp>/config.json')
    assert.strictEqual(scrub({ text: '/private/tmp/notrecode-cli-abc/home/config.json' }), '<tmp>/home/config.json')
  })

  it('an ISO timestamp and an epoch-millisecond count become <time> and <ms>', () => {
    assert.strictEqual(scrub({ text: 'at 2026-01-01T12:00:00.000Z seen 1767268800000' }), 'at <time> seen <ms>')
  })

  it('a table keeps its columns after a scrubbed id changes the cell width', () => {
    const recording = (ids: ReadonlyArray<string>) => scrub({ text: ['id  name   size', `${ids[0]}  alpha  1`, `${ids[1]}  beta  22`].join('\n') })
    const first = recording(['trg_abcdefgh', 'trg_abc'])
    const second = recording(['trg_xxxxxxxxxxxx', 'trg_zzz'])
    assert.strictEqual(first, second)
    const lines = first.split('\n')
    assert.strictEqual(lines[1]?.indexOf('alpha'), lines[2]?.indexOf('beta'), 'the name column starts at the same offset')
    assert.strictEqual(lines[1]?.length, lines[2]?.length, 'a numeric column stays right-aligned: both rows end in the same column')
    assert.isTrue(lines[1]?.endsWith('1') === true && lines[2]?.endsWith('22') === true)
  })

  it('a right-aligned numeric column keeps its alignment when an id widens', () => {
    const lines = scrub({ text: ['name    count', `${uuid('aaaa1111')}    2`, 'b  12'].join('\n') }).split('\n')
    assert.strictEqual(lines[1]?.indexOf('2'), (lines[0]?.indexOf('count') ?? 0) + 'count'.length - 1)
    assert.strictEqual(lines[2]?.indexOf('12'), (lines[0]?.indexOf('count') ?? 0) + 'count'.length - 2)
  })

  it('a block without a tab-separated table and without a scrubbed width keeps the generator’s own spacing', () => {
    const text = 'ok      home      /home/me is writable\nwarn    model     nothing answers'
    assert.strictEqual(scrub({ text }), text)
  })

  it('applies the caller’s replacements before its own placeholders', () => {
    const thread = uuid('cccc3333')
    const text = scrub({ text: `thread ${thread} started`, replace: [[thread, '<thread>']] })
    assert.strictEqual(text, 'thread <thread> started')
  })
})
