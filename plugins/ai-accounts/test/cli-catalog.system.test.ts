import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentExternalModels } from '@notrecode/agent-runtime-contracts/cli'
import { agentExternalAccount } from '@notrecode/agent-runtime-contracts/accounts'
import { Clock, Effect, Exit, FileSystem, Path, Schema, Tracer } from 'effect'
import { accountsAdd, accountsDisable } from '../src/contracts.ts'
import { maintainedModelIds } from '../src/maintained-models.ts'
import { AiAccountsOptions } from '../src/options.ts'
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
  const levels = (...names) => names.map(reasoningEffort => ({ reasoningEffort, description: '' }))
  const pages = {
    'codex-1': { data: [{ id: 'gpt-5-codex', supportedReasoningEfforts: levels('low', 'xhigh', 'max', 'galactic') }, { id: 'gpt-5' }, { id: 'gpt-5-internal', hidden: true }], nextCursor: null },
    'codex-2': { data: [{ id: 'gpt-5-codex', supportedReasoningEfforts: levels('low', 'medium') }, { id: 'o4-mini' }], nextCursor: 'page-2' },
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
      { value: 'opus', resolvedModel: 'claude-opus-9', supportsEffort: true, supportedEffortLevels: ['low', 'high', 'xhigh', 'max'] },
      { value: 'haiku', resolvedModel: 'claude-haiku-9', supportsEffort: false },
      { value: 'claude-opus-8', resolvedModel: 'claude-opus-8', overflow: true },
    ]
    const response = { subtype: 'success', request_id: request.request_id, response: { models } }
    process.stdout.write(JSON.stringify({ type: 'control_response', response }) + '\\n')
  })
}
`

/**
 * `copilot --acp`, as Copilot CLI 1.0 answers `session/new`: the login's picker models, `auto` first, each flagged by
 * whether the plan enables it. It answers only a session opened in the profile `COPILOT_HOME` names.
 */
const copilotAcp = `
if (process.argv.at(-1) !== '--acp') {
  process.stderr.write('fake copilot: unexpected args\\n')
  process.exitCode = 2
} else {
  const home = process.env.COPILOT_HOME ?? ''
  const model = (modelId, copilotEnablement = 'enabled') => ({ modelId, name: modelId, _meta: { copilotUsage: '1x', copilotEnablement } })
  const answer = message => {
    if (message.method === 'initialize') return { jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentInfo: { name: 'Copilot' } } }
    if (message.method !== 'session/new' || message.params.cwd !== home) return { jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'unavailable' } }
    const availableModels = [{ modelId: 'auto', name: 'Auto' }, model('claude-sonnet-9'), model('mai-code-next'), model('gpt-blocked', 'disabled')]
    return { jsonrpc: '2.0', id: message.id, result: { sessionId: 's-1', models: { availableModels, currentModelId: 'claude-sonnet-9' } } }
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
      if (line.trim() !== '') process.stdout.write(JSON.stringify(answer(JSON.parse(line))) + '\\n')
    }
  })
}
`

const catalogKernel = (options: { readonly models?: ReadonlyArray<string>; readonly extraModels?: ReadonlyArray<string> } = {}) => {
  // The codex stand-in answers model/list; a kind this test does not configure keeps the harness's unstartable binary.
  const codex = { binary: process.execPath, args: ['-e', codexAppServer] }
  const configured = {
    ...codex,
    ...(options.models === undefined ? {} : { models: [...options.models] }),
    ...(options.extraModels === undefined ? {} : { extraModels: [...options.extraModels] }),
  }
  return accountsKernel({ accounts: { cli: { codex: configured }, cliTimeoutMs: 10_000, probeOnSelect: false } })
}

/**
 * `opencode models`, as OpenCode prints it: one `<provider>/<model>` per line, among lines that are not ids. Beside it,
 * `opencode acp` as 2.4 answers it: a session's options name the levels of the model it is set to, `default` among them,
 * and it refuses a model it does not know. `acp` breaks off after its first model when `breaksOff`.
 */
const opencodeCli = (breaksOff = false) => `
if (process.argv.at(-1) === 'acp') {
  const levels = { 'opencode-go/kimi-k3': ['none', 'high', 'thinking', 'default'], 'opencode/deepseek-v4.1-flash-free': [], 'opencode-go/glm-5.4': ['minimal', 'default'] }
  const options = model => [
    { id: 'model', category: 'model', type: 'select', currentValue: model, options: Object.keys(levels).map(value => ({ value, name: value })) },
    ...(levels[model].length === 0 ? [] : [{ id: 'effort', category: 'thought_level', type: 'select', currentValue: 'default', options: levels[model].map(value => ({ value, name: value })) }]),
  ]
  const answer = ({ id, method, params }) => {
    const refused = { jsonrpc: '2.0', id, error: { code: -32602, message: 'unavailable' } }
    if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: 1 } }
    if (method === 'session/new') return { jsonrpc: '2.0', id, result: { sessionId: 'ses-1', configOptions: options('opencode-go/kimi-k3') } }
    if (params.sessionId !== 'ses-1') return refused
    if (method === 'session/delete') return { jsonrpc: '2.0', id, result: {} }
    if (method !== 'session/set_config_option' || levels[params.value] === undefined) return refused
    return { jsonrpc: '2.0', id, result: { configOptions: options(params.value) } }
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
      const request = JSON.parse(line)
      if (${breaksOff} && request.params?.value === 'opencode/deepseek-v4.1-flash-free') process.exit(1)
      process.stdout.write(JSON.stringify(answer(request)) + '\\n')
    }
  })
} else if (process.argv.at(-2) !== 'models' || process.argv.at(-1) !== '--standalone') {
  process.stderr.write('fake opencode: unexpected args\\n')
  process.exitCode = 2
} else process.stdout.write(['Models:', 'opencode-go/kimi-k3', 'opencode/deepseek-v4.1-flash-free', 'opencode-go/glm-5.4', '{"json":true}', ''].join('\\n'))
`

const idsOf = (catalog: { readonly choices: ReadonlyArray<{ readonly id: string; readonly source: string }> }) =>
  [...catalog.choices].map(choice => [choice.id, choice.source])

const effortsById = (catalog: { readonly choices: ReadonlyArray<{ readonly id: string; readonly efforts: ReadonlyArray<string> }> }) =>
  Object.fromEntries(catalog.choices.map(choice => [choice.id, choice.efforts]))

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
        assert.deepStrictEqual(
          effortsById(catalog),
          { 'gpt-5-codex': ['low', 'medium', 'xhigh', 'max'], 'gpt-5': ['low', 'medium', 'high'], 'o4-mini': ['low', 'medium', 'high'] },
          'each model takes what either login lists for it; one listed without levels takes the common ones',
        )
        // Nothing the read learned may leave as a path or a credential.
        const shown = JSON.stringify(catalog)
        assert.notInclude(shown, profilesRoot)
        assert.notInclude(shown, 'token')
        assert.notInclude(shown, 'sk-')
      }),
    20_000,
  )

  it.live(
    'a Copilot CLI that does not answer falls back to the exact ids the installation lists, labelled configured',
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
    'a Copilot CLI that does not answer and no configured ids offer the ids AI accounts keeps for it, labelled configured',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({ accounts: { cli: { copilot: { binary: '/nonexistent/copilot' } }, probeOnSelect: false } })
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
        assert.deepStrictEqual(effortsById(recorded)['gpt-5-codex'], ['low', 'xhigh', 'max'], 'the efforts the CLI listed are recorded with its ids')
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
            { slug: 'gpt-next-astra', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }, { effort: 'persistent' }] },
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
        assert.deepStrictEqual(effortsById(catalog), { 'gpt-next-astra': ['low', 'ultra', 'persistent'], 'gpt-next-sol': ['low', 'medium', 'high'] })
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
        const model = (id: string, chat = true, reasoning: ReadonlyArray<string> | null = null) => ({
          id,
          label: id,
          aliases: [],
          capabilities: { completion_chat: chat, function_calling: chat },
          parameters: { reasoning },
        })
        // As Vibe 3.2 writes it: one entry per login it fetched for, keyed by a hash, stamped in seconds. The newest wins.
        const cache = {
          older: { stored_at_timestamp: 1_700_000_000, payload: { models: [model('mistral-old')] } },
          newer: {
            stored_at_timestamp: 1_800_000_000,
            payload: { models: [model('mistral-next-flash', true, ['none', 'high', 'max']), model('mistral-large-4-0'), model('mistral-embed-next', false)] },
          },
        }
        yield* fs.writeFileString(path.join(added.profileDir ?? '', 'model_catalog_cache.json'), JSON.stringify(cache))
        for (const read of [false, true]) {
          const catalog = yield* Effect.provideService(kernel.invoke(agentExternalModels, { agent: 'vibe', read }), Tracer.Tracer, tracer)
          assert.deepStrictEqual(idsOf(catalog), [
            ['mistral-next-flash', 'discovered'],
            ['mistral-large-4-0', 'discovered'],
          ])
          assert.deepStrictEqual(
            effortsById(catalog),
            { 'mistral-next-flash': ['off', 'high', 'max'], 'mistral-large-4-0': ['low', 'medium', 'high'] },
            'each model takes what the cache names, else what AI accounts keeps for it',
          )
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
        const efforts = effortsById(catalog)
        assert.deepStrictEqual(
          [efforts['opus'], efforts['claude-opus-9']],
          [
            ['low', 'high', 'xhigh', 'max'],
            ['low', 'high', 'xhigh', 'max'],
          ],
        )
        assert.deepStrictEqual(efforts['haiku'], [], 'a model Claude Code says takes no effort offers none')
        assert.strictEqual(catalog.state, 'discovered')
      }),
    20_000,
  )

  it.live(
    'a plugin reload keeps the models a read discovered, and never drops a profile for a model that older list lacks',
    () =>
      Effect.gen(function* () {
        const { kernel, rebuild } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: process.execPath, args: ['-e', claudeStreamJson, '--'] } }, cliTimeoutMs: 10_000, probeOnSelect: false },
        })
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        const read = yield* kernel.invoke(agentExternalModels, { agent: 'claude-code', read: true })
        assert.strictEqual(read.state, 'discovered')

        const reloaded = yield* rebuild
        assert.deepStrictEqual(yield* reloaded.invoke(agentExternalModels, { agent: 'claude-code' }), read, 'the same list, with no new read')
        const lease = yield* reloaded.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [], model: 'claude-opus-10' })
        assert.strictEqual(lease.account, 'claude-1', 'a model released since that read still reaches the profile')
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
    'OpenCode answers its own `opencode models` list and the levels each model takes, and falls back to the kept ones when it cannot',
    () =>
      Effect.gen(function* () {
        const readFrom = (cli: string) =>
          Effect.gen(function* () {
            const { kernel } = yield* accountsKernel({
              accounts: { cli: { opencode: { binary: process.execPath, args: ['-e', cli] } }, cliTimeoutMs: 10_000, probeOnSelect: false },
            })
            yield* kernel.invoke(accountsAdd, { id: 'opencode-1', kind: 'opencode' })
            return yield* Effect.provideService(kernel.invoke(agentExternalModels, { agent: 'opencode', read: true }), Tracer.Tracer, tracer)
          })
        const { spans, tracer } = recordingTracer()
        const catalog = yield* readFrom(opencodeCli())
        // Never both at once: two OpenCode processes setting up one new profile make one of them fail.
        const [list, levels] = ['account catalog run', 'account efforts run'].map(name => spans.find(span => span.name === name)?.status)
        assert.isTrue(list?._tag === 'Ended' && levels?._tag === 'Ended' && levels.startTime >= list.endTime, 'the levels are asked after the list')
        assert.deepStrictEqual(idsOf(catalog), [
          ['opencode-go/kimi-k3', 'discovered'],
          ['opencode/deepseek-v4.1-flash-free', 'discovered'],
          ['opencode-go/glm-5.4', 'discovered'],
        ])
        assert.strictEqual(catalog.state, 'discovered')
        assert.deepStrictEqual(effortsById(catalog), {
          'opencode-go/kimi-k3': ['off', 'high'],
          'opencode/deepseek-v4.1-flash-free': [],
          'opencode-go/glm-5.4': ['minimal'],
        })

        // Levels it broke off before answering are the kept ones; the ones it answered stay, and so does the list.
        const broken = yield* readFrom(opencodeCli(true))
        assert.strictEqual(broken.state, 'discovered')
        assert.deepStrictEqual(effortsById(broken), {
          'opencode-go/kimi-k3': ['off', 'high'],
          'opencode/deepseek-v4.1-flash-free': [],
          'opencode-go/glm-5.4': ['low', 'high', 'max'],
        })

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
    'Copilot answers the models its picker enables for the login when an ACP session opens in the profile, with no prompt',
    () =>
      Effect.gen(function* () {
        const { kernel, profilesRoot } = yield* accountsKernel({
          accounts: { cli: { copilot: { binary: process.execPath, args: ['-e', copilotAcp, '--'] } }, cliTimeoutMs: 10_000, probeOnSelect: false },
        })
        yield* kernel.invoke(accountsAdd, { id: 'copilot-1', kind: 'copilot' })
        const catalog = yield* kernel.invoke(agentExternalModels, { agent: 'copilot', read: true })
        // `auto` is the CLI's own choice, and a model the plan does not enable is not one a turn can run.
        assert.deepStrictEqual(idsOf(catalog), [
          ['claude-sonnet-9', 'discovered'],
          ['mai-code-next', 'discovered'],
        ])
        assert.strictEqual(catalog.state, 'discovered')
        assert.notInclude(JSON.stringify(catalog), profilesRoot)
      }),
    20_000,
  )

  it.live(
    'extraModels adds ids after what the CLI listed, each labelled configured, and a turn naming one keeps its profile',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* catalogKernel({ extraModels: ['gpt-next', 'gpt-5', 'gpt-next'] })
        yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })
        const catalog = yield* kernel.invoke(agentExternalModels, { agent: 'codex', read: true })
        assert.deepStrictEqual(idsOf(catalog), [
          ['gpt-5-codex', 'discovered'],
          ['gpt-5', 'discovered'],
          ['gpt-next', 'configured'],
        ])
        assert.strictEqual(catalog.state, 'discovered', 'what the CLI listed still reads as discovered')
        assert.match(catalog.detail, /1 added by cli\.codex\.extraModels/)
        // The read recorded what the CLI listed: an added id is not in it, yet a turn asking for one keeps the profile.
        const added = yield* kernel.invoke(agentExternalAccount, { agent: 'codex', threadId: 't1', exclude: [], model: 'gpt-next' })
        assert.strictEqual(added.account, 'codex-1')
        const unknown = yield* Effect.exit(kernel.invoke(agentExternalAccount, { agent: 'codex', threadId: 't1', exclude: [], model: 'gpt-unknown' }))
        assert.isFalse(Exit.isSuccess(unknown) && unknown.value.account === 'codex-1', 'an id nobody listed or added still drops the profile')
      }),
    20_000,
  )

  it.live(
    'extraModels adds to the kept list, and to a replacing models list, without retyping it',
    () =>
      Effect.gen(function* () {
        const kept = yield* accountsKernel({
          accounts: { cli: { copilot: { binary: '/nonexistent/copilot', extraModels: ['mai-code-next'] } }, probeOnSelect: false },
        })
        yield* kept.kernel.invoke(accountsAdd, { id: 'copilot-1', kind: 'copilot' })
        const keptCatalog = yield* kept.kernel.invoke(agentExternalModels, { agent: 'copilot', read: true })
        assert.deepStrictEqual(
          idsOf(keptCatalog),
          [...maintainedModelIds.copilot, 'mai-code-next'].map(id => [id, 'configured']),
        )
        // Before any read, the plain ask lists the addition too.
        const unread = yield* kept.kernel.invoke(agentExternalModels, { agent: 'copilot' })
        assert.include(
          unread.choices.map(choice => choice.id),
          'mai-code-next',
        )

        const replaced = yield* accountsKernel({
          accounts: { cli: { vibe: { models: ['mistral-a'], extraModels: ['mistral-b', 'mistral-a'] } }, probeOnSelect: false },
        })
        yield* replaced.kernel.invoke(accountsAdd, { id: 'vibe-1', kind: 'vibe' })
        const replacedCatalog = yield* replaced.kernel.invoke(agentExternalModels, { agent: 'vibe', read: true })
        assert.deepStrictEqual(idsOf(replacedCatalog), [
          ['mistral-a', 'configured'],
          ['mistral-b', 'configured'],
        ])
        assert.strictEqual(replacedCatalog.state, 'configured')
      }),
    20_000,
  )

  it('cli.<kind> settings decode: a model list alone is valid, an empty or non-string extra id is refused', () => {
    const decode = Schema.decodeUnknownExit(AiAccountsOptions)
    for (const valid of [
      { cli: { copilot: { extraModels: ['mai-code-next'] } } },
      { cli: { copilot: { extraModels: [] } } },
      { cli: { vibe: { models: ['mistral-a'], extraModels: ['mistral-b'] } } },
      { cli: { codex: { binary: 'codex', args: ['--x'], extraModels: ['gpt-next'] } } },
    ])
      assert.isTrue(Exit.isSuccess(decode(valid)), JSON.stringify(valid))
    for (const invalid of [
      { cli: { copilot: { extraModels: [''] } } },
      { cli: { copilot: { extraModels: 'mai-code-next' } } },
      { cli: { copilot: { extraModels: [42] } } },
      { cli: { copilot: { binary: 42 } } },
    ])
      assert.isTrue(Exit.isFailure(decode(invalid)), JSON.stringify(invalid))
  })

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
