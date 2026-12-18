import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentExternalModels } from '@notrecode/agent-runtime-contracts/cli'
import { Clock, Effect, FileSystem, Path, Tracer } from 'effect'
import { accountsAdd, accountsDisable } from '../src/contracts.ts'
import { maintainedModelIds } from '../src/maintained-models.ts'
import { accountsKernel, recordingTracer } from './harness.ts'

/**
 * An account-backed CLI's model catalog, per profile: the exact ids that CLI's own login offers, so a picker can offer a
 * (agent, model) pair the CLI can run instead of a name it may refuse. Two things must never happen here: a read that
 * invents an entitlement nobody listed, and a read that names a profile path or a credential.
 *
 * The CLI is a stand-in: `codex app-server` answering `model/list` per profile, so a correct answer also proves the read
 * selected the profile by environment (the fixture only knows the account through `CODEX_HOME`).
 */
const codexAppServer = `
// Run as node -e <this script> app-server, so the mode is the last argument.
const mode = process.argv.at(-1)
if (mode !== 'app-server') {
  process.stderr.write('fake codex: unexpected args\\n')
  process.exitCode = 2
} else {
  const name = (process.env.CODEX_HOME ?? '').split('/').filter(Boolean).at(-1) ?? ''
  const pages = {
    'codex-1': { data: [{ id: 'gpt-5-codex' }, { id: 'gpt-5' }, { id: 'gpt-5-internal', hidden: true }], nextCursor: null },
    'codex-2': { data: [{ id: 'gpt-5-codex' }, { id: 'o4-mini' }], nextCursor: 'page-2' },
  }
  const answer = message => {
    if (message.method === 'initialize') return { id: message.id, result: { userAgent: 'fake-codex' } }
    const page = pages[name]
    // An older app-server knows no model/list, and a signed-out profile refuses it: both answer with an error.
    if (message.method !== 'model/list' || page === undefined) return { id: message.id, error: { code: -32600, message: 'unavailable' } }
    return { id: message.id, result: page }
  }
  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => {
    buffer += chunk
    let index = buffer.indexOf('\\n')
    while (index >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      index = buffer.indexOf('\\n')
      if (line.trim() === '') continue
      process.stdout.write(JSON.stringify(answer(JSON.parse(line))) + '\\n')
    }
  })
}
`

/**
 * `claude -p` in stream-json, as Claude Code answers the `initialize` control request: the models its picker offers for
 * the login, aliases with the id each resolves to. It answers only for the profile `CLAUDE_CONFIG_DIR` names.
 */
const claudeStreamJson = `
const expected = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence']
if (process.argv.slice(-expected.length).join(' ') !== expected.join(' ')) {
  process.stderr.write('fake claude: unexpected args\\n')
  process.exitCode = 2
} else if (!(process.env.CLAUDE_CONFIG_DIR ?? '').endsWith('/claude-1')) process.exitCode = 1
else {
  process.stdin.setEncoding('utf8')
  let buffer = ''
  process.stdin.on('data', chunk => {
    buffer += chunk
    if (!buffer.includes('\\n')) return
    const request = JSON.parse(buffer.slice(0, buffer.indexOf('\\n')))
    const models = [
      { value: 'default', resolvedModel: 'claude-opus-9' },
      { value: 'opus', resolvedModel: 'claude-opus-9' },
      { value: 'haiku', resolvedModel: 'claude-haiku-9' },
      { value: 'claude-opus-8', resolvedModel: 'claude-opus-8', overflow: true },
    ]
    const response = { subtype: 'success', request_id: request.request_id, response: { models } }
    process.stdout.write(JSON.stringify({ type: 'control_response', response }) + '\\n')
  })
}
`

const catalogKernel = (options: { readonly models?: ReadonlyArray<string> } = {}) => {
  // The codex stand-in answers model/list; a kind this test does not configure keeps the harness's unstartable binary.
  const codex = { binary: process.execPath, args: ['-e', codexAppServer] }
  const configured = options.models === undefined ? codex : { ...codex, models: [...options.models] }
  return accountsKernel({ accounts: { cli: { codex: configured }, cliTimeoutMs: 10_000, probeOnSelect: false } })
}

/** `opencode models`, as OpenCode prints it: one `<provider>/<model>` per line, among lines that are not ids. */
const opencodeModels = `
if (process.argv.at(-2) !== 'models' || process.argv.at(-1) !== '--standalone') {
  process.stderr.write('fake opencode: unexpected args\\n')
  process.exitCode = 2
} else process.stdout.write(['Models:', 'opencode-go/kimi-k3', 'opencode/deepseek-v4.1-flash-free', '{"json":true}', ''].join('\\n'))
`

const idsOf = (catalog: { readonly choices: ReadonlyArray<{ readonly id: string; readonly source: string }> }) =>
  [...catalog.choices].map(choice => [choice.id, choice.source])

describe('an account-backed CLI model catalog', () => {
  it.live(
    'two profiles answer their own catalogs; a hidden id is not offered and a second page is named, not invented',
    () =>
      Effect.gen(function* () {
        const { kernel, profilesRoot } = yield* catalogKernel()
        yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex', priority: 0 })
        yield* kernel.invoke(accountsAdd, { id: 'codex-2', kind: 'codex', priority: 1 })
        const catalog = yield* kernel.invoke(agentExternalModels, { agent: 'codex', read: true })
        assert.deepStrictEqual(idsOf(catalog).sort(), [
          ['gpt-5', 'discovered'],
          ['gpt-5-codex', 'discovered'],
          ['o4-mini', 'discovered'],
        ])
        assert.strictEqual(catalog.state, 'discovered')
        assert.match(catalog.detail, /more than one page/, 'the second page is reported, not read as if it were the whole list')
        const served = catalog.choices.find(choice => choice.id === 'gpt-5-codex')
        assert.deepStrictEqual(served?.accounts.toSorted(), ['codex-1', 'codex-2'], 'the ids name the accounts that offer them')
        assert.isTrue(served?.available)
        // Nothing the read learned may leave as a path or a credential.
        const shown = JSON.stringify(catalog)
        assert.notInclude(shown, profilesRoot)
        assert.notInclude(shown, 'token')
        assert.notInclude(shown, 'sk-')
      }),
    20_000,
  )

  it.live(
    'a kind with no machine read answers the exact ids the installation lists, labelled configured',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { copilot: { binary: '/nonexistent/copilot', models: ['gpt-5', 'claude-sonnet-4-5'] } }, probeOnSelect: false },
        })
        yield* kernel.invoke(accountsAdd, { id: 'copilot-1', kind: 'copilot' })
        const catalog = yield* kernel.invoke(agentExternalModels, { agent: 'copilot', read: true })
        assert.deepStrictEqual(idsOf(catalog), [
          ['gpt-5', 'configured'],
          ['claude-sonnet-4-5', 'configured'],
        ])
        assert.strictEqual(catalog.state, 'configured')
        assert.match(catalog.detail, /cli\.copilot\.models/, 'the way to add or change them is named')
        assert.notInclude(catalog.detail.toLowerCase(), 'verified', 'a configured id is never called verified')
      }),
    20_000,
  )

  it.live(
    'a CLI with no machine read and no configured ids offers the ids AI accounts keeps for it, labelled configured',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({ accounts: { probeOnSelect: false } })
        yield* kernel.invoke(accountsAdd, { id: 'copilot-1', kind: 'copilot' })
        const catalog = yield* kernel.invoke(agentExternalModels, { agent: 'copilot', read: true })
        assert.deepStrictEqual(
          idsOf(catalog),
          maintainedModelIds.copilot.map(id => [id, 'configured']),
        )
        assert.strictEqual(catalog.state, 'configured')
        assert.match(catalog.detail, /cli\.copilot\.models/, 'the way to replace them is named')
      }),
    20_000,
  )

  it.live(
    'an app-server that refuses the list falls back to the configured ids, so agents.list never fails with it',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* catalogKernel({ models: ['gpt-5-codex'] })
        // Not one of the two profiles the stand-in knows: its model/list answers with an error, as a signed-out one does.
        yield* kernel.invoke(accountsAdd, { id: 'codex-signed-out', kind: 'codex' })
        const catalog = yield* kernel.invoke(agentExternalModels, { agent: 'codex', read: true })
        assert.deepStrictEqual(idsOf(catalog), [['gpt-5-codex', 'configured']])
        assert.strictEqual(catalog.state, 'configured')
      }),
    20_000,
  )

  it.live(
    'a plain ask starts no CLI: it answers what an earlier read recorded, and nothing before one (owner round 37)',
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = recordingTracer()
        const { kernel } = yield* catalogKernel()
        yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })
        const traced = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, Tracer.Tracer, tracer)
        const runs = () => spans.filter(span => span.name === 'account catalog run').length
        const unread = yield* traced(kernel.invoke(agentExternalModels, { agent: 'codex' }))
        assert.strictEqual(runs(), 0, 'listing models never starts a CLI')
        // Before any read, the kept ids answer, so the picker is never empty for a login nobody read yet.
        assert.deepStrictEqual(
          idsOf(unread),
          maintainedModelIds.codex.map(id => [id, 'configured']),
        )
        assert.match(unread.detail, /until its CLI is read/u)
        yield* traced(kernel.invoke(agentExternalModels, { agent: 'codex', read: true }))
        assert.strictEqual(runs(), 1)
        const recorded = yield* traced(kernel.invoke(agentExternalModels, { agent: 'codex' }))
        assert.deepStrictEqual(idsOf(recorded).sort(), [
          ['gpt-5', 'discovered'],
          ['gpt-5-codex', 'discovered'],
        ])
        assert.strictEqual(runs(), 1, 'the recorded reading answers, with no second process')
      }),
    20_000,
  )

  it.live(
    'a plain ask answers the models Codex itself last fetched for the login, newer than the kept list, with no process',
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = recordingTracer()
        const { kernel, profilesRoot } = yield* catalogKernel()
        const added = yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // As Codex writes it on each run: the provider's list for this plan and client, hidden routes flagged.
        const cache = {
          fetched_at: new Date(yield* Clock.currentTimeMillis).toISOString(),
          client_version: '0.177.4',
          models: [
            { slug: 'gpt-next-astra', visibility: 'list' },
            { slug: 'gpt-next-sol', visibility: 'list' },
            { slug: 'gpt-reserve', visibility: 'hide' },
          ],
        }
        yield* fs.writeFileString(path.join(added.profileDir ?? '', 'models_cache.json'), JSON.stringify(cache))
        const catalog = yield* Effect.provideService(kernel.invoke(agentExternalModels, { agent: 'codex' }), Tracer.Tracer, tracer)
        assert.deepStrictEqual(idsOf(catalog), [
          ['gpt-next-astra', 'discovered'],
          ['gpt-next-sol', 'discovered'],
        ])
        assert.strictEqual(catalog.state, 'discovered')
        assert.strictEqual(spans.filter(span => span.name === 'account catalog run').length, 0, 'no CLI started')
        assert.notInclude(JSON.stringify(catalog), profilesRoot)
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'a model Mistral adds reaches the Vibe picker from the catalog Vibe last fetched, with no process and no code change',
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = recordingTracer()
        const { kernel, profilesRoot } = yield* catalogKernel()
        const added = yield* kernel.invoke(accountsAdd, { id: 'vibe-1', kind: 'vibe' })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const model = (id: string, chat = true) => ({ id, label: id, aliases: [], capabilities: { completion_chat: chat, function_calling: chat } })
        // As Vibe 3.2 writes it: one entry per login it fetched for, keyed by a hash, stamped in seconds. The newest wins.
        const cache = {
          older: { stored_at_timestamp: 1_700_000_000, payload: { models: [model('mistral-old')] } },
          newer: {
            stored_at_timestamp: 1_800_000_000,
            payload: { models: [model('mistral-next-flash'), model('mistral-large-4-0'), model('mistral-embed-next', false)] },
          },
        }
        yield* fs.writeFileString(path.join(added.profileDir ?? '', 'model_catalog_cache.json'), JSON.stringify(cache))
        for (const read of [false, true]) {
          const catalog = yield* Effect.provideService(kernel.invoke(agentExternalModels, { agent: 'vibe', read }), Tracer.Tracer, tracer)
          assert.deepStrictEqual(idsOf(catalog), [
            ['mistral-next-flash', 'discovered'],
            ['mistral-large-4-0', 'discovered'],
          ])
          assert.strictEqual(catalog.state, 'discovered')
          assert.notInclude(JSON.stringify(catalog), profilesRoot)
        }
        assert.strictEqual(spans.filter(span => span.name === 'account catalog run').length, 0, 'no CLI started')
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'Claude Code answers the models its picker offers for the login when a stream-json session starts, with no prompt',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: process.execPath, args: ['-e', claudeStreamJson, '--'] } }, cliTimeoutMs: 10_000, probeOnSelect: false },
        })
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        const catalog = yield* kernel.invoke(agentExternalModels, { agent: 'claude-code', read: true })
        assert.deepStrictEqual(idsOf(catalog), [
          ['opus', 'discovered'],
          ['claude-opus-9', 'discovered'],
          ['haiku', 'discovered'],
          ['claude-haiku-9', 'discovered'],
          ['claude-opus-8', 'discovered'],
        ])
        assert.deepStrictEqual(
          catalog.choices.flatMap(choice => (choice.resolves === undefined ? [] : [[choice.id, choice.resolves]])),
          [
            ['opus', 'claude-opus-9'],
            ['haiku', 'claude-haiku-9'],
          ],
          'each alias names the id it resolves to, so a picker lists the model once',
        )
        assert.strictEqual(catalog.state, 'discovered')
      }),
    20_000,
  )

  it.live(
    'a disabled profile contributes nothing, and one read per profile is shared by the next ask',
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = recordingTracer()
        const { kernel } = yield* catalogKernel()
        yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })
        yield* kernel.invoke(accountsAdd, { id: 'codex-2', kind: 'codex' })
        yield* kernel.invoke(accountsDisable, { account: 'codex-2' })
        const traced = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, Tracer.Tracer, tracer)
        const first = yield* traced(kernel.invoke(agentExternalModels, { agent: 'codex', read: true }))
        assert.deepStrictEqual(idsOf(first).sort(), [
          ['gpt-5', 'discovered'],
          ['gpt-5-codex', 'discovered'],
        ])
        assert.deepStrictEqual(first.choices.find(choice => choice.id === 'gpt-5-codex')?.accounts, ['codex-1'])
        const runs = () => spans.filter(span => span.name === 'account catalog run').length
        assert.strictEqual(runs(), 1, 'only the enabled profile was read')
        const second = yield* traced(kernel.invoke(agentExternalModels, { agent: 'codex', read: true }))
        assert.deepStrictEqual(idsOf(second).sort(), idsOf(first).sort())
        assert.strictEqual(runs(), 1, 'a recorded catalog within its TTL starts no second process')
      }),
    20_000,
  )

  it.live(
    'OpenCode answers its own `opencode models` list in the profile, and falls back to the kept ids when it cannot',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { opencode: { binary: process.execPath, args: ['-e', opencodeModels] } }, cliTimeoutMs: 10_000, probeOnSelect: false },
        })
        yield* kernel.invoke(accountsAdd, { id: 'opencode-1', kind: 'opencode' })
        const catalog = yield* kernel.invoke(agentExternalModels, { agent: 'opencode', read: true })
        assert.deepStrictEqual(idsOf(catalog), [
          ['opencode-go/kimi-k3', 'discovered'],
          ['opencode/deepseek-v4.1-flash-free', 'discovered'],
        ])
        assert.strictEqual(catalog.state, 'discovered')

        // A CLI that cannot answer (missing, signed out) never empties the list.
        const missing = yield* accountsKernel({ accounts: { cli: { opencode: { binary: '/nonexistent/opencode' } }, probeOnSelect: false } })
        yield* missing.kernel.invoke(accountsAdd, { id: 'opencode-1', kind: 'opencode' })
        const fallback = yield* missing.kernel.invoke(agentExternalModels, { agent: 'opencode', read: true })
        assert.deepStrictEqual(
          idsOf(fallback),
          maintainedModelIds.opencode.map(id => [id, 'configured']),
        )
        assert.strictEqual(fallback.state, 'configured')
      }),
    20_000,
  )

  it.live(
    'an agent no account maps answers an empty catalog with the reason, never a guessed one',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* catalogKernel()
        const catalog = yield* kernel.invoke(agentExternalModels, { agent: 'reviewer' })
        assert.deepStrictEqual(catalog.choices, [])
        assert.strictEqual(catalog.state, 'unavailable')
        assert.match(catalog.detail, /no subscription CLI/)
      }),
    20_000,
  )
})
