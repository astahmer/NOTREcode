import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { HttpServer, HttpServerResponse } from 'effect/http'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * The models surface a person drives from the CLI (golden rules 4 and 7): `models list` flags a configured account
 * ready, `--provider` narrows to one provider, `models recommend` picks from what is available, and a failed turn
 * names the recovery the provider classified — a bad key says which secret to check, a missing account names a valid
 * `secret:ALIAS` to add.
 */
const accounts = [
  { id: 'mine', provider: 'opencode-go', apiKey: 'secret:OPENCODE_GO_KEY' },
  { id: 'work', provider: 'anthropic', apiKey: 'secret:ANTHROPIC_API_KEY' },
]

/** A real HTTP server answering an OpenAI-style 401: what a wrong key looks like on the wire. */
const rejectingProvider = Effect.gen(function* () {
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  const baseUrl = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.succeed(
        HttpServerResponse.text(JSON.stringify({ error: { message: 'Invalid API key', type: 'invalid_request_error', code: 'invalid_api_key' } }), {
          status: 401,
          contentType: 'application/json',
        }),
      ),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))

  return baseUrl
})

describe('models from the CLI', () => {
  it.live(
    'marks a configured account available, filters by provider, and recommends from what is available',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
          runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const secrets = { NOTRECODE_SECRET_OPENCODE_GO_KEY: 'fake-not-a-real-key', NOTRECODE_SECRET_ANTHROPIC_API_KEY: 'fake-not-a-real-key' }
        const set = yield* notre(['config', 'set', 'models.accounts', JSON.stringify(accounts)])
        assert.isTrue(set.success, set.output)

        const listed = yield* notre(['models', 'list'], secrets)
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.stdout, 'ready\topencode-go/deepseek-v4.1-flash', 'a configured opencode-go account is ready')
        assert.include(listed.stdout, 'ready\tanthropic/claude-haiku-4-5', 'a configured anthropic account is ready')
        assert.include(listed.stdout, 'no account\tdeepseek/deepseek-chat', 'a provider without an account stays unavailable')

        const filtered = yield* notre(['models', 'list', '--provider', 'opencode-go'], secrets)
        assert.isTrue(filtered.success, filtered.output)
        // An OpenCode Go key buys a plan: the listing is every model the plan serves, and only that provider's.
        const rows = filtered.stdout.trim().split('\n')
        assert.isAbove(rows.length, 1, '--provider lists the whole plan')
        assert.isTrue(
          rows.every(row => row.split('\t')[2] === 'opencode-go'),
          '--provider lists that provider only',
        )
        assert.include(filtered.stdout, 'ready\topencode-go/deepseek-v4.1-flash')

        const recommended = yield* notre(['models', 'recommend'], secrets)
        assert.isTrue(recommended.success, recommended.output)
        // Every row of the OpenCode Go plan costs the same, so its curated model leads, not its cheapest catalog row.
        assert.strictEqual(JSON.parse(recommended.stdout).recommended, 'opencode-go/deepseek-v4.1-flash')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'a bad key renders the recovery the provider classified, and a missing account names a valid secret reference',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const baseUrl = yield* rejectingProvider
        const notre = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
          runCliIn({ home: dirs.home, project: dirs.project, args, env })

        const set = yield* notre(['config', 'set', 'models.accounts', JSON.stringify([{ id: 'stub', provider: 'acme', baseUrl, apiKey: 'secret:ACME_KEY' }])])
        assert.isTrue(set.success, set.output)
        const rejected = yield* notre(['-p', 'hi', '--model', 'acme/stub-model'], { NOTRECODE_SECRET_ACME_KEY: 'fake-not-a-real-key' })
        assert.isFalse(rejected.success, rejected.output)
        const rendered = `${rejected.output}\n${rejected.failure?.message ?? ''}\n${rejected.failure?.hint ?? ''}`
        assert.include(
          rendered,
          'Check the secret the acme account references in models.accounts.',
          'the classified hint reaches the rendered failure (golden rule 4)',
        )
        assert.include(rejected.failure?.message ?? '', 'rejected the credentials', rendered)
        assert.notMatch(rejected.failure?.message ?? '', /^[A-Z][A-Za-z]+Error:/u, 'the tag stays out of the sentence')
        // The failure is rendered once: the run lines say the state, the error line says the sentence and the one next step.
        assert.notInclude(rejected.output, 'the turn ended', 'the reason is not spliced into the run line')
        assert.strictEqual(rendered.split('rejected the credentials').length - 1, 1, `the reason is said once:\n${rendered}`)
        assert.match(rejected.output, /run [0-9a-f-]{8,}: failed$/mu, 'the run line names the run the hint is about')
        assert.strictEqual(
          rejected.failure?.hint,
          'Check the secret the acme account references in models.accounts.',
          'the classified hint is the one next step',
        )

        const fresh = yield* scratch
        const missing = yield* runCliIn({
          home: fresh.home,
          project: fresh.project,
          args: ['-p', 'hi', '--model', 'opencode-go/deepseek-v4.1-flash'],
        })
        assert.isFalse(missing.success, missing.output)
        const renderedMissing = `${missing.output}\n${missing.failure?.message ?? ''}\n${missing.failure?.hint ?? ''}`
        assert.include(renderedMissing, "apiKey: 'secret:OPENCODE_GO_API_KEY'", 'the suggested alias passes the apiKey pattern')
        assert.include(renderedMissing, 'notre accounts add', 'the other way to add an account is named')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'accounts list renders ON for an enabled account',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const added = yield* notre(['accounts', 'add', '--kind', 'api', '--provider', 'opencode-go', '--secret', 'secret:OPENCODE_GO_KEY', '--id', 'mine'])
        assert.isTrue(added.success, added.output)
        const listed = yield* notre(['accounts', 'list'])
        assert.isTrue(listed.success, listed.output)
        assert.match(listed.stdout, /^mine\s+api\s+local\s+on\s+unchecked\b/mu, 'the ON column shows the enabled state')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'lists Codex and Claude Code subscription model ids from the same catalog as the picker',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const shim = path.join(dirs.root, 'codex')
        yield* fs.writeFileString(shim, '#!/bin/sh\nprintf "Logged in using ChatGPT\\n"\n')
        yield* fs.chmod(shim, 0o755)
        const claudeShim = path.join(dirs.root, 'claude')
        yield* fs.writeFileString(claudeShim, `#!/bin/sh\necho '{"loggedIn":true}'\n`)
        yield* fs.chmod(claudeShim, 0o755)
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({
            plugins: { builtin: { 'ai-accounts': { config: { cli: { codex: { binary: shim }, claude: { binary: claudeShim } } } } } },
          }),
        )
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const added = yield* notre(['accounts', 'add', '--kind', 'codex', '--id', 'codex-test'])
        assert.isTrue(added.success, added.output)
        const claude = yield* notre(['accounts', 'add', '--kind', 'claude', '--id', 'claude-test'])
        assert.isTrue(claude.success, claude.output)
        const aliases = yield* notre(['models', 'list', '--provider', 'claude-code'])
        for (const id of ['opus', 'sonnet', 'haiku', 'fable']) assert.include(aliases.stdout, `\tclaude-code/${id}\tclaude-code\tClaude Code CLI`)
        assert.notInclude(aliases.stdout, '\tcodex/')
        const listed = yield* notre(['models', 'list', '--provider', 'codex'])
        assert.notInclude(listed.stdout, '\tclaude-code/')
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.stdout, '\tcodex/gpt-6.1-sol\tcodex')
        assert.notInclude(listed.stdout, 'no model from provider codex')
        // QA 2026-12-11 codex-b D: with the quota spent, the Codex ids came last, under every `no account` row and a
        // `ready … answers via` line.
        const spent = yield* notre([
          'ops',
          'run',
          'accounts.markRefused',
          JSON.stringify({ account: 'codex-test', refusal: 'quota', message: 'plan spent: Session' }),
        ])
        assert.isTrue(spent.success, spent.output)
        const all = yield* notre(['models', 'list'])
        assert.isTrue(all.success, all.output)
        const lines = all.stdout.split('\n')
        const firstCodex = lines.findIndex(line => line.includes('\tcodex\tCodex CLI'))
        const firstUnserved = lines.findIndex(line => line.startsWith('no account\t'))
        assert.isAtLeast(firstCodex, 0, all.stdout)
        assert.isTrue(firstUnserved === -1 || firstCodex < firstUnserved, all.stdout)
        assert.notInclude(all.stdout, '(codex) answers via the Codex CLI')
        assert.include(all.stdout, '\tclaude-code/haiku\tclaude-code')
        assert.notInclude(all.stdout, '(claude-code) answers via the Claude Code CLI')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'an API key added with accounts add marks its provider ready in models list',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const added = yield* notre(['accounts', 'add', '--kind', 'api', '--provider', 'deepseek', '--secret', 'secret:DEEPSEEK_API_KEY', '--id', 'ds'])
        assert.isTrue(added.success, added.output)
        const listed = yield* notre(['models', 'list', '--provider', 'deepseek'])
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.stdout, 'ready\tdeepseek/deepseek-chat', 'an ai-accounts API key serves its provider')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two CLI boots on a scratch home.
    30_000,
  )
})
