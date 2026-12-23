import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, FileSystem, Option, Path } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'
import { writeRecording } from '@notrecode/cli-testing/scrub'

/**
 * The hand-shaped `runs storage` transcript under `artifacts/runs-storage.txt`: the real CLI on a scratch home,
 * compared line for line, so drift goes red instead of aging silently. A normal run never rewrites it,
 * `NOTRECODE_SCREENSHOTS=1` does.
 */
const normalize = (text: string, extra: ReadonlyArray<readonly [string, string]> = []) =>
  extra
    .reduce((current, [from, to]) => current.replaceAll(from, to), text)
    .replaceAll('\\', '/')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu, '<time>')
    .replace(/seen \d+ ms ago/gu, 'seen <ms> ago')
    .replace(/\b1\d{12}\b/gu, '<ms>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<run>')
    .trimEnd()

const line = (command: string, result: CliResult) =>
  [
    `$ ${command}`,
    ...(result.output.trimEnd() === '' ? [] : [result.output.trimEnd()]),
    ...(result.success || result.failure === undefined ? [] : [`error: ${result.failure.message}`, `hint: ${result.failure.hint}`]),
  ].join('\n')

const transcript = (lines: ReadonlyArray<string>) => lines.join('\n\n')

describe('runs storage recording', () => {
  it.live(
    'regenerates and compares the runs storage transcript',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const storage = yield* scratch
        const ours = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
          runCliIn({ home: storage.home, project: storage.project, args, env })
        const scripted = yield* withScript(storage, [{ text: ['Recorded.'] }])
        const raw = transcript([
          line('notre runs storage   # a fresh home', yield* ours(['runs', 'storage'])),
          line('notre runs storage --json   # a fresh home', yield* ours(['runs', 'storage', '--json'])),
          line(
            'NOTRECODE_SCRIPTED_MODEL=turns.json notre -p "hi" --model scripted/default   # one scripted turn',
            yield* ours(['-p', 'hi', '--model', 'scripted/default'], scripted),
          ),
          line('notre runs storage', yield* ours(['runs', 'storage'])),
          line('notre runs storage --json', yield* ours(['runs', 'storage', '--json'])),
        ])
        const text = normalize(raw, [
          [storage.home, '<scratch>'],
          [storage.root, '<scratch>'],
        ])
        const file = path.resolve(import.meta.dirname, '..', 'artifacts', 'runs-storage.txt')
        const capture = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')))
        if (capture === '1') return yield* writeRecording({ file, text: `${text}\n` })
        assert.strictEqual((yield* fs.readFileString(file)).trimEnd(), text, 'run NOTRECODE_SCREENSHOTS=1 to refresh the recording')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
