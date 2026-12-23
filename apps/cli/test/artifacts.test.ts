import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, FileSystem, Option, Path } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'
import { writeRecording } from '@notrecode/cli-testing/scrub'

/**
 * The hand-shaped recordings under `artifacts/` that no other test regenerates: the models evidence (accounts,
 * providers, a bad key), `presence` and the `notre page` refusal path. `runs storage` lives with the runs plugin
 * (`plugins/runs/test/runs-storage.test.ts`). Each case drives the real CLI on a
 * scratch home and compares the committed transcript line for line, so drift goes red instead of aging silently.
 * `README.md` next to them states the convention; a normal run never rewrites, `NOTRECODE_SCREENSHOTS=1` does.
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

/** One recorded command: the `$ …` line, its output, and the rendered `error:`/`hint:` lines when it failed. */
const line = (command: string, result: CliResult) =>
  [
    `$ ${command}`,
    ...(result.output.trimEnd() === '' ? [] : [result.output.trimEnd()]),
    ...(result.success || result.failure === undefined ? [] : [`error: ${result.failure.message}`, `hint: ${result.failure.hint}`]),
  ].join('\n')

const transcript = (lines: ReadonlyArray<string>) => lines.join('\n\n')

const secrets = { NOTRECODE_SECRET_OPENCODE_GO_KEY: 'fake-not-a-real-key', NOTRECODE_SECRET_ANTHROPIC_API_KEY: 'fake-not-a-real-key' }
const bothAccounts = JSON.stringify([
  { id: 'mine', provider: 'opencode-go', apiKey: 'secret:OPENCODE_GO_KEY' },
  { id: 'work', provider: 'anthropic', apiKey: 'secret:ANTHROPIC_API_KEY' },
])

interface Homes {
  readonly catalog: Scratch
  readonly configured: Scratch
  readonly badKey: Scratch
  readonly noAccount: Scratch
  readonly presence: Scratch
}

const artifactCases = (homes: Homes) => {
  const at =
    (home: Scratch) =>
    (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
      runCliIn({ home: home.home, project: home.project, args, env })
  const catalog = at(homes.catalog)
  const configured = at(homes.configured)
  const badKey = at(homes.badKey)
  const noAccount = at(homes.noAccount)
  const presence = at(homes.presence)

  const modelsProviders = Effect.gen(function* () {
    return transcript([
      line('NOTRECODE_HOME=<scratch> notre models list', yield* catalog(['models', 'list'])),
      line('NOTRECODE_HOME=<scratch> notre models list --provider opencode-go', yield* catalog(['models', 'list', '--provider', 'opencode-go'])),
      line('NOTRECODE_HOME=<scratch> notre models recommend', yield* catalog(['models', 'recommend'])),
      line(
        `NOTRECODE_HOME=<scratch> notre config set models.accounts '${bothAccounts}'`,
        yield* configured(['config', 'set', 'models.accounts', bothAccounts]),
      ),
      line(
        'NOTRECODE_HOME=<scratch> NOTRECODE_SECRET_OPENCODE_GO_KEY=<not-a-real-key> NOTRECODE_SECRET_ANTHROPIC_API_KEY=<not-a-real-key> notre models list',
        yield* configured(['models', 'list'], secrets),
      ),
      line(
        'NOTRECODE_HOME=<scratch> NOTRECODE_SECRET_OPENCODE_GO_KEY=<not-a-real-key> notre models list --provider opencode-go',
        yield* configured(['models', 'list', '--provider', 'opencode-go'], secrets),
      ),
      line(
        'NOTRECODE_HOME=<scratch> NOTRECODE_SECRET_OPENCODE_GO_KEY=<not-a-real-key> NOTRECODE_SECRET_ANTHROPIC_API_KEY=<not-a-real-key> notre models recommend',
        yield* configured(['models', 'recommend'], secrets),
      ),
      line(
        'NOTRECODE_HOME=<scratch> notre accounts add --kind api --provider opencode-go --secret secret:OPENCODE_GO_KEY --id mine',
        yield* configured(['accounts', 'add', '--kind', 'api', '--provider', 'opencode-go', '--secret', 'secret:OPENCODE_GO_KEY', '--id', 'mine']),
      ),
      line('NOTRECODE_HOME=<scratch> notre accounts list', yield* configured(['accounts', 'list'])),
    ])
  })

  const modelsBadKey = Effect.gen(function* () {
    const one = JSON.stringify([{ id: 'mine', provider: 'opencode-go', apiKey: 'secret:OPENCODE_GO_KEY' }])
    return transcript([
      line(`NOTRECODE_HOME=<scratch> notre config set models.accounts '${one}'`, yield* badKey(['config', 'set', 'models.accounts', one])),
      line(
        'NOTRECODE_HOME=<scratch> notre -p "hi" --model opencode-go/deepseek-v4.1-flash   # OPENCODE_GO_KEY unset: the account is chosen, its secret is not',
        yield* badKey(['-p', 'hi', '--model', 'opencode-go/deepseek-v4.1-flash']),
      ),
      line(
        'NOTRECODE_HOME=<scratch> notre -p "hi" --model opencode-go/deepseek-v4.1-flash   # fresh home, no account configured',
        yield* noAccount(['-p', 'hi', '--model', 'opencode-go/deepseek-v4.1-flash']),
      ),
    ])
  })

  const presenceSession = Effect.gen(function* () {
    // Presence is off in the shipped default (who watches a thread needs other people), so the recording turns it on
    // the way a person would; the enable itself is setup, not part of the transcript.
    const enabled = yield* presence(['plugins', 'enable', 'presence'])
    assert.isTrue(enabled.success, enabled.output)
    const created = yield* presence(['threads', 'new', 'presence check'])

    assert.isTrue(created.success, created.output)
    const thread = created.stdout.trim().split('\n')[0] ?? ''
    assert.match(thread, /^[0-9a-f-]{36}$/u, `threads new printed an id: ${created.output}`)
    return {
      thread,
      text: transcript([
        line('notre presence list <thread>   # nobody has opened it', yield* presence(['presence', 'list', thread])),
        line('notre presence watch <thread> --via cli --session laptop', yield* presence(['presence', 'watch', thread, '--via', 'cli', '--session', 'laptop'])),
        line('notre presence list <thread>', yield* presence(['presence', 'list', thread])),
        line('notre presence leave <thread> --session laptop', yield* presence(['presence', 'leave', thread, '--session', 'laptop'])),
        line('notre presence list <thread>', yield* presence(['presence', 'list', thread])),
      ]),
    }
  })

  const pageRefusal = Effect.gen(function* () {
    return transcript([
      line('notre page tools --pairing 3f5c9a2b   # a pairing id alone is not authority', yield* noAccount(['page', 'tools', '--pairing', '3f5c9a2b'])),
      line('notre page call', yield* noAccount(['page', 'call'])),
    ])
  })

  return { modelsProviders, modelsBadKey, presenceSession, pageRefusal }
}

describe('hand-recorded CLI evidence stays true', () => {
  it.live(
    'regenerates and compares models, presence and the page refusal transcripts',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const homes: Homes = {
          catalog: yield* scratch,
          configured: yield* scratch,
          badKey: yield* scratch,
          noAccount: yield* scratch,
          presence: yield* scratch,
        }
        const pages = artifactCases(homes)
        const presence = yield* pages.presenceSession
        const cases: ReadonlyArray<readonly [string, string]> = [
          ['models-providers', yield* pages.modelsProviders],
          ['models-bad-key', yield* pages.modelsBadKey],
          ['presence-session', presence.text],
          ['page-cli-refusal', yield* pages.pageRefusal],
        ]
        const replacements: ReadonlyArray<readonly [string, string]> = [
          [presence.thread, '<thread>'],
          ...[homes.catalog, homes.configured, homes.badKey, homes.noAccount, homes.presence].flatMap((home): ReadonlyArray<readonly [string, string]> => [
            [home.home, '<scratch>'],
            [home.root, '<scratch>'],
          ]),
        ]
        const appArtifacts = path.resolve(import.meta.dirname, '..', 'artifacts')
        const pluginArtifacts = (plugin: string) => path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', plugin, 'artifacts')
        const directoryOf = (name: string) =>
          name.startsWith('models-')
            ? pluginArtifacts('models')
            : name.startsWith('page-')
              ? pluginArtifacts('webmcp')
              : name.startsWith('presence-')
                ? pluginArtifacts('presence')
                : appArtifacts
        const capture = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')))
        const mismatches: Array<string> = []
        for (const [name, raw] of cases) {
          const text = normalize(raw, replacements)
          const file = path.join(directoryOf(name), `${name}.txt`)
          if (capture === '1') {
            yield* writeRecording({ file, text: `${text}\n` })
            continue
          }
          const committed = (yield* fs.readFileString(file)).trimEnd()
          if (committed !== text) mismatches.push(`${name}\n--- committed\n${committed}\n--- now\n${text}`)
        }
        assert.deepStrictEqual(mismatches, [], 'run NOTRECODE_SCREENSHOTS=1 to refresh the recordings')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000,
  )
})
