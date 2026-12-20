import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const jqOnPath = await Effect.runPromise(
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make('bash', ['-c', 'command -v jq'], { stdin: 'ignore' }))

    return (yield* handle.exitCode) === 0
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
)

interface SeatAccount {
  readonly id: string
  readonly profileDir: string
  readonly labels?: ReadonlyArray<string>
  readonly remainingPercent: number
  readonly exhausted?: boolean
  readonly models: ReadonlyArray<string>
}

const stubs = {
  notre: `#!/usr/bin/env bash
case "$1 $2" in
  "accounts list") cat "$FIXTURE/accounts.json" ;;
  "accounts models") cat "$FIXTURE/models-$4.json" ;;
  *) exit 2 ;;
esac`,
  codex: '#!/usr/bin/env bash\nprintf %s "$CODEX_HOME" > "$FIXTURE/codex-home"\necho astra answer',
  claude: '#!/usr/bin/env bash\ncat > /dev/null\necho opus answer',
  opencode: '#!/usr/bin/env bash\necho flash answer',
}

/** The bash block of ask-council's "Without subagents" section, run as written with stub CLIs and fixture accounts. */
const runCouncil = (accounts: (home: string) => ReadonlyArray<SeatAccount>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const skill = yield* fs.readFileString(path.resolve(import.meta.dirname, '../../../.agents/skills/ask-council/SKILL.md'))
    const section = skill.slice(skill.indexOf('## Without subagents'))
    const script = section.slice(section.indexOf('```bash\n') + '```bash\n'.length, section.indexOf('\n```', section.indexOf('```bash')))
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'council-seats-' })
    const home = path.join(dir, 'home')
    const bin = path.join(dir, 'bin')
    yield* fs.makeDirectory(bin, { recursive: true })
    yield* fs.makeDirectory(home, { recursive: true })
    for (const [name, body] of Object.entries(stubs)) {
      yield* fs.writeFileString(path.join(bin, name), body)
      yield* fs.chmod(path.join(bin, name), 0o755)
    }
    const listed = accounts(home)
    const views = listed.map(account => ({
      account: { id: account.id, kind: 'codex', enabled: true, host: 'local', profileDir: account.profileDir, labels: account.labels ?? [] },
      auth: { state: 'authenticated' },
      quota: { exhausted: account.exhausted ?? false, remainingPercent: account.remainingPercent },
    }))
    yield* fs.writeFileString(path.join(dir, 'accounts.json'), JSON.stringify(views))
    for (const account of listed)
      yield* fs.writeFileString(path.join(dir, `models-${account.id}.json`), JSON.stringify(account.models.map(id => ({ id, agent: 'codex' }))))
    yield* fs.writeFileString(path.join(dir, 'prompt.txt'), 'Answer from knowledge only.')
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make('bash', ['-c', script], {
        cwd: dir,
        stdin: 'ignore',
        extendEnv: false,
        env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: home, FIXTURE: dir },
      }),
    )
    const [code, stderr] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stderr))], { concurrency: 'unbounded' })
    const read = (name: string) =>
      Effect.flatMap(fs.exists(path.join(dir, name)), found => (found ? fs.readFileString(path.join(dir, name)) : Effect.succeed(null)))
    const [codexHome, astra, opus, flash] = yield* Effect.all([read('codex-home'), read('astra.out'), read('opus.out'), read('flash.out')])

    return { code: Number(code), stderr, codexHome, astra, opus, flash }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe.skipIf(!jqOnPath)('ask-council seats through the official CLIs', () => {
  it.effect('the Astra seat takes the account labelled council first, never ~/.codex', () =>
    Effect.gen(function* () {
      const ran = yield* runCouncil(home => [
        { id: 'personal', profileDir: `${home}/.codex`, remainingPercent: 100, models: ['gpt-6.3-astra'] },
        { id: 'everyday', profileDir: '/profiles/everyday', remainingPercent: 90, models: ['gpt-6.3-astra'] },
        { id: 'council-seat', profileDir: '/profiles/council-seat', labels: ['council'], remainingPercent: 20, models: ['gpt-6.3-astra'] },
      ])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.codexHome, '/profiles/council-seat')
    }),
  )

  it.effect('without a council account listing Astra, any signed-in account with quota whose catalog lists it fills the seat', () =>
    Effect.gen(function* () {
      const ran = yield* runCouncil(() => [
        { id: 'council-seat', profileDir: '/profiles/council-seat', labels: ['council'], remainingPercent: 80, models: ['gpt-6.2-sol'] },
        { id: 'spent', profileDir: '/profiles/spent', remainingPercent: 0, exhausted: true, models: ['gpt-6.3-astra'] },
        { id: 'everyday', profileDir: '/profiles/everyday', remainingPercent: 30, models: ['gpt-6.3-astra'] },
      ])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.codexHome, '/profiles/everyday')
    }),
  )

  it.effect('with no account for Astra the council still runs Opus and Flash, and the Astra answer names the missing seat', () =>
    Effect.gen(function* () {
      const ran = yield* runCouncil(home => [
        { id: 'personal', profileDir: `${home}/.codex`, remainingPercent: 100, models: ['gpt-6.3-astra'] },
        { id: 'spent', profileDir: '/profiles/spent', remainingPercent: 0, exhausted: true, models: ['gpt-6.3-astra'] },
      ])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.codexHome, null, 'codex never ran')
      assert.strictEqual(ran.opus?.trim(), 'opus answer')
      assert.strictEqual(ran.flash?.trim(), 'flash answer')
      assert.match(ran.astra ?? '', /no signed-in account with quota lists gpt-6\.3-astra/)
    }),
  )
})
