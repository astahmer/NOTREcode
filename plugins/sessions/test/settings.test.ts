import { RuntimeConfig, TrustStore } from '@notrecode/runtime-contracts/services'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { configPlugin, configGet } from '@notrecode/config'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { withInvocation } from '@notrecode/kernel/invocation'
import { human } from '@notrecode/kernel-test/invocation'
import { mcpPlugin } from '@notrecode/mcp'
import { policiesPlugin } from '@notrecode/policies'
import { loadConfig } from '@notrecode/runtime/config'
import { makeProjectTrust } from '@notrecode/runtime/trust'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import type { HarnessSettings } from '../src/settings-readers.ts'
import { HarnessSettingsReaders } from '../src/settings-readers.ts'
import { planItems, type CurrentSettings } from '../src/settings-plan.ts'
import { stripJsonComments } from '../src/jsonc.ts'
import { sessionsSettingsApply, sessionsSettingsPreview } from '../src/settings-contracts.ts'
import { settingsImportPlugin } from '../src/settings-plugin.ts'
import { fixtureSecret, writeBrokenClaudeJson, writeSettingsHome } from './settings-fixtures.ts'

const alice = human('alice', { correlationId: 'corr-settings' })

const emptyCurrent: CurrentSettings = { servers: null, rules: null, mode: null, model: null, models: null }

const settingsOf = (input: Partial<HarnessSettings>): HarnessSettings => ({
  mcpServers: [],
  deny: [],
  allowAsk: [],
  mode: undefined,
  sandbox: undefined,
  model: undefined,
  ...input,
})

const itemsOf = (settings: HarnessSettings, current: CurrentSettings = emptyCurrent, source: 'claude' | 'codex' | 'opencode' | 'pi' = 'claude') =>
  planItems({ source, settings, current })

/** One field of an item's encoded input, decoded rather than cast. */
const inputField = (item: { readonly input: Schema.Json | null }, key: string): Schema.Json | undefined => {
  const record = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))(item.input))
  return record?.[key]
}

const parseJson = (text: string) => Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(stripJsonComments(text))

describe('settings import readers', () => {
  it('strips JSONC comments and trailing commas without touching a URL inside a string', () => {
    assert.deepStrictEqual(parseJson('{"url":"https://x.dev/a", // a comment\n "b":[1,],}'), { url: 'https://x.dev/a', b: [1] })
    assert.deepStrictEqual(parseJson('{ /* block */ "a": "/* not a comment */" }'), { a: '/* not a comment */' })
    assert.deepStrictEqual(parseJson('{"a":"escaped \\" // still a string","b":2,}'), { a: 'escaped " // still a string', b: 2 })
  })

  it('reads Claude Code deny rules and allow/ask entries from settings.json, servers from .claude.json and the project files', () => {
    const read = HarnessSettingsReaders.claude({
      project: '/work/app',
      files: [
        {
          path: '/home/.claude.json',
          role: 'claude',
          text: JSON.stringify({
            mcpServers: { github: { type: 'stdio', command: 'npx', args: ['-y', 'srv'], env: { GITHUB_TOKEN: fixtureSecret } } },
            projects: {
              '/work/app': { mcpServers: { staging: { type: 'sse', url: 'https://mcp.example.test/sse', headers: { Authorization: fixtureSecret } } } },
            },
          }),
        },
        {
          path: '/home/.claude/settings.json',
          role: 'claude-permissions',
          text: JSON.stringify({
            permissions: { defaultMode: 'acceptEdits', deny: ['Bash(git push:*)'], allow: ['Bash(npm test)'], ask: ['Edit(**)'] },
            model: 'claude-sonnet-4-5',
          }),
        },
      ],
    })
    assert.deepStrictEqual(
      read.settings.mcpServers.map(server => `${server.name}:${server.transport.kind}`),
      ['github:stdio', 'staging:http'],
    )
    assert.deepStrictEqual(read.settings.deny, ['Bash(git push:*)'])
    assert.deepStrictEqual(read.settings.allowAsk, ['Bash(npm test)', 'Edit(**)'])
    assert.strictEqual(read.settings.mode, 'acceptEdits')
    assert.strictEqual(read.settings.model, 'claude-sonnet-4-5')
    const github = read.settings.mcpServers[0]
    assert.deepStrictEqual(github?.transport.kind === 'stdio' ? github.transport.envKeys : undefined, ['GITHUB_TOKEN'], 'environment names only')
    assert.notInclude(JSON.stringify(read), fixtureSecret, 'no value is kept')
  })

  it('reads Codex config.toml through smol-toml, keeping header and environment names only', () => {
    const read = HarnessSettingsReaders.codex({
      files: [
        {
          path: '/home/.codex/config.toml',
          role: 'codex',
          text: [
            'model = "gpt-5-codex"',
            'approval_policy = "on-request"',
            'sandbox_mode = "workspace-write"',
            '[mcp_servers.remote]',
            'url = "https://mcp.remote.example.test/mcp"',
            `http_headers = { "X-Api-Key" = "${fixtureSecret}" }`,
            'bearer_token_env_var = "REMOTE_TOKEN"',
          ].join('\n'),
        },
      ],
    })
    assert.deepStrictEqual(read.settings.mode, 'on-request')
    assert.deepStrictEqual(read.settings.sandbox, 'workspace-write')
    assert.strictEqual(read.settings.model, 'gpt-5-codex')
    assert.deepStrictEqual(
      read.settings.mcpServers.map(server => server.transport.kind),
      ['http'],
    )
    const remote = read.settings.mcpServers[0]
    assert.deepStrictEqual(remote?.transport.kind === 'http' ? remote.transport.headerKeys : undefined, ['X-Api-Key'])
    assert.deepStrictEqual(remote?.transport.kind === 'http' ? remote.transport.bearerEnv : undefined, 'REMOTE_TOKEN')
    assert.notInclude(JSON.stringify(read), fixtureSecret)
  })

  it('reads opencode JSONC (servers, permission matrix, model) and pi settings.json', () => {
    const opencode = HarnessSettingsReaders.opencode({
      files: [
        {
          path: '/home/.config/opencode/opencode.jsonc',
          role: 'opencode',
          text: [
            '{',
            '  // local',
            '  "mcp": {',
            `    "local": { "type": "local", "command": ["uvx", "srv"], "environment": { "LOCAL_TOKEN": "${fixtureSecret}" } },`,
            '    "remote": { "type": "remote", "url": "https://mcp.example.test/mcp", "headers": { "Authorization": "x" } },',
            '  },',
            '  "permission": { "edit": "allow", "bash": { "git push": "deny" }, "webfetch": "deny" },',
            '  "model": "opencode/gpt-5",',
            '}',
          ].join('\n'),
        },
      ],
    })
    assert.deepStrictEqual(
      opencode.settings.mcpServers.map(server => server.name),
      ['local', 'remote'],
    )
    assert.deepStrictEqual(opencode.settings.deny, ['bash: git push', 'webfetch'])
    assert.strictEqual(opencode.settings.mode, 'allow-edit')
    assert.strictEqual(opencode.settings.model, 'opencode/gpt-5')
    assert.notInclude(JSON.stringify(opencode), fixtureSecret)

    const pi = HarnessSettingsReaders.pi({
      files: [{ path: '/home/.pi/agent/settings.json', role: 'pi', text: JSON.stringify({ defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-5' }) }],
    })
    assert.strictEqual(pi.settings.model, 'anthropic/claude-sonnet-4-5')
    assert.deepStrictEqual(pi.settings.mcpServers, [])
  })

  it('reports an undecodable file by path, never by content', () => {
    const read = HarnessSettingsReaders.claude({
      project: undefined,
      files: [{ path: '/home/.claude.json', role: 'claude', text: `{"mcpServers": {"github": {"env": {"GITHUB_TOKEN": "${fixtureSecret}"}}}` }],
    })
    assert.deepStrictEqual(read.settings.mcpServers, [])
    assert.deepStrictEqual(
      read.invalid.map(entry => entry.path),
      ['/home/.claude.json'],
    )
    assert.notInclude(JSON.stringify(read.invalid), fixtureSecret)
  })
})

describe('settings plan', () => {
  it('maps every Claude Code deny form, and reports a form with no equivalent as unsupported', () => {
    const settings = settingsOf({
      deny: [
        'Bash(git push:*)',
        'Bash(git push)',
        'Read(secrets/**)',
        'Edit(**/*.test.ts)',
        'WebFetch(domain:evil.example)',
        'mcp__search__query',
        'NotARule(x)',
      ],
    })
    const rules = itemsOf(settings, { ...emptyCurrent, rules: new Map() })
      .filter(item => item.kind === 'deny-rule')
      .map(item => `${item.name} = ${String(inputField(item, 'match') ?? '')}`)
    assert.deepStrictEqual(rules, [
      'claude: Bash(git push:*) → shell.run = "command":"git push',
      'claude: Bash(git push) → shell.run = "command":"git push"',
      'claude: Read(secrets/**) → fs.read = "path":"[^"]*secrets/.*',
      'claude: Edit(**/*.test.ts) → fs.write = "path":"[^"]*.*/[^/"]*\\.test\\.ts',
      'claude: Edit(**/*.test.ts) → fs.edit = "path":"[^"]*.*/[^/"]*\\.test\\.ts',
      'claude: WebFetch(domain:evil.example) → web.fetch = evil\\.example',
      'claude: mcp__search__query → mcp.search.query = ',
      'claude: NotARule(x) = ',
    ])
    const unsupported = itemsOf(settings, { ...emptyCurrent, rules: new Map() }).find(item => item.name === 'claude: NotARule(x)')
    assert.deepInclude(unsupported, { status: 'unsupported', operation: null, input: null })
    assert.include(unsupported?.reason ?? '', 'notre policies save')
  })

  it('reports allow and ask entries unsupported: notrecode has no allowlist', () => {
    const items = itemsOf(settingsOf({ allowAsk: ['Bash(npm test)', 'Edit(**)'] }))
    assert.deepStrictEqual(
      items.map(item => `${item.status}:${item.name}:${item.reason}`),
      [
        'unsupported:claude: Bash(npm test):notrecode has no allowlist; approvals.mode decides',
        'unsupported:claude: Edit(**):notrecode has no allowlist; approvals.mode decides',
      ],
    )
  })

  it('maps each approval mode and marks a looser one loosens, a stricter one differs, an unknown one unsupported', () => {
    const modeOf = (settings: Partial<HarnessSettings>, current: string | null): string =>
      itemsOf(settingsOf(settings), { ...emptyCurrent, mode: current })
        .map(item => `${item.status}:${String(inputField(item, 'value') ?? '')}`)
        .join('') || 'none'
    assert.strictEqual(modeOf({ mode: 'default' }, 'ask'), 'same:ask')
    assert.strictEqual(modeOf({ mode: 'acceptEdits' }, 'ask'), 'loosens:auto-edit')
    assert.strictEqual(modeOf({ mode: 'bypassPermissions' }, 'full-access'), 'same:full-access')
    assert.strictEqual(modeOf({ mode: 'bypassPermissions' }, 'ask'), 'loosens:full-access')
    assert.strictEqual(modeOf({ mode: 'plan' }, 'ask'), 'unsupported:')
    assert.strictEqual(itemsOf(settingsOf({ mode: 'on-request' }), { ...emptyCurrent, mode: 'ask' }, 'codex')[0]?.status, 'same')
    assert.strictEqual(itemsOf(settingsOf({ mode: 'on-request' }), { ...emptyCurrent, mode: 'full-access' }, 'codex')[0]?.status, 'differs')
    assert.strictEqual(itemsOf(settingsOf({ mode: 'never', sandbox: 'danger-full-access' }), { ...emptyCurrent, mode: 'ask' }, 'codex')[0]?.status, 'loosens')
    assert.strictEqual(
      inputField(
        itemsOf(settingsOf({ mode: 'never', sandbox: 'danger-full-access' }), { ...emptyCurrent, mode: 'ask' }, 'codex')[0] ?? { input: null },
        'value',
      ),
      'full-access',
    )
    assert.strictEqual(
      inputField(itemsOf(settingsOf({ mode: 'never', sandbox: 'workspace-write' }), { ...emptyCurrent, mode: 'ask' }, 'codex')[0] ?? { input: null }, 'value'),
      'auto-edit',
    )
    assert.strictEqual(
      inputField(itemsOf(settingsOf({ mode: 'allow-edit-and-bash' }), { ...emptyCurrent, mode: 'ask' }, 'opencode')[0] ?? { input: null }, 'value'),
      'full-access',
    )
    assert.strictEqual(itemsOf(settingsOf({ mode: 'allow-edit' }), { ...emptyCurrent, mode: 'ask' }, 'opencode')[0]?.status, 'loosens')
    assert.strictEqual(itemsOf(settingsOf({ mode: 'ask' }), { ...emptyCurrent, mode: 'auto-edit' }, 'opencode')[0]?.status, 'differs')
    assert.strictEqual(itemsOf(settingsOf({ mode: 'acceptEdits' }), emptyCurrent)[0]?.status, 'unavailable', 'no config plugin')
  })

  it('maps model ids to provider/model, keeps a known one new or same, and refuses one models.list does not offer', () => {
    const models = new Set(['anthropic/claude-sonnet-4-5', 'openai/gpt-5', 'opencode/gpt-5'])
    const modelOf = (settings: Partial<HarnessSettings>, current: Partial<CurrentSettings>, source: 'claude' | 'codex' | 'opencode' | 'pi') =>
      itemsOf(settingsOf(settings), { ...emptyCurrent, models, ...current }, source)
        // The import picks Use for new threads (agent-loop.modelRoute): the model alone, no account or effort of its own.
        .map(item => `${item.status}:${String(inputField({ input: inputField(item, 'value') ?? null }, 'model') ?? '')}`)
        .join('')
    assert.strictEqual(modelOf({ model: 'claude-sonnet-4-5' }, {}, 'claude'), 'new:anthropic/claude-sonnet-4-5')
    assert.strictEqual(modelOf({ model: 'claude-sonnet-4-5' }, { model: 'anthropic/claude-sonnet-4-5' }, 'claude'), 'same:anthropic/claude-sonnet-4-5')
    assert.strictEqual(modelOf({ model: 'gpt-5' }, {}, 'codex'), 'new:openai/gpt-5')
    assert.strictEqual(modelOf({ model: 'opencode/gpt-5' }, {}, 'opencode'), 'new:opencode/gpt-5')
    assert.strictEqual(modelOf({ model: 'anthropic/claude-sonnet-4-5' }, {}, 'pi'), 'new:anthropic/claude-sonnet-4-5')
    assert.strictEqual(modelOf({ model: 'gpt-5-mini' }, {}, 'codex'), 'unsupported:')
    assert.strictEqual(modelOf({ model: 'gpt-5' }, { models: null }, 'codex'), 'unavailable:')
  })

  it('turns every MCP environment and header value into a secret reference named after the server', () => {
    const settings = settingsOf({
      mcpServers: [
        { name: 'GitHub Server', transport: { kind: 'stdio', command: 'npx', args: ['-y', 'srv'], envKeys: ['GITHUB_TOKEN'], cwd: undefined } },
        { name: 'remote', transport: { kind: 'http', url: 'https://mcp.example.test/mcp', headerKeys: ['X-Api-Key'], bearerEnv: 'REMOTE_TOKEN' } },
        { name: 'searchy', transport: { kind: 'http', url: 'https://mcp.example.test/sse?token=abc', headerKeys: [], bearerEnv: undefined } },
        { name: '***', transport: { kind: 'stdio', command: 'srv', args: [], envKeys: [], cwd: undefined } },
      ],
    })
    const items = itemsOf(settings, { ...emptyCurrent, servers: new Map() })
    const github = items[0]
    assert.deepStrictEqual(github?.secrets, ['GITHUB_SERVER_GITHUB_TOKEN'])
    assert.deepStrictEqual(github?.input, {
      server: {
        name: 'github-server',
        transport: { _tag: 'Stdio', command: 'npx', args: ['-y', 'srv'], env: { GITHUB_TOKEN: 'secret:GITHUB_SERVER_GITHUB_TOKEN' } },
      },
    })
    const remote = items[1]
    assert.deepStrictEqual(remote?.secrets, ['REMOTE_X_API_KEY', 'REMOTE_AUTHORIZATION'])
    assert.deepStrictEqual(remote?.input, {
      server: {
        name: 'remote',
        transport: {
          _tag: 'Http',
          url: 'https://mcp.example.test/mcp',
          headers: { 'X-Api-Key': 'secret:REMOTE_X_API_KEY', Authorization: 'secret:REMOTE_AUTHORIZATION' },
        },
      },
    })
    assert.include(remote?.reason ?? '', 'Bearer <token>', 'a bearer token reference says what to store')
    assert.deepInclude(items[2], { status: 'unsupported', operation: null })
    assert.include(items[2]?.reason ?? '', 'query string')
    assert.deepInclude(items[3], { status: 'unsupported' })
    assert.notInclude(JSON.stringify(items), fixtureSecret)
    assert.notInclude(JSON.stringify(items), 'secret:secret-value', 'only references leave the plugin')
  })
})

/** A fake home and project with every harness's files, and a kernel with threads, policies, config and the import. */
const withKernel = <A, E>(
  options: {
    readonly mcp?: boolean
    readonly config?: boolean
    readonly brokenClaudeJson?: boolean
    readonly platform?: string | undefined
  },
  use: (input: { readonly kernel: KernelShape; readonly home: string; readonly project: string }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'sessions-settings-' })
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    yield* fs.makeDirectory(home, { recursive: true })
    yield* fs.makeDirectory(project, { recursive: true })
    const fixture = yield* writeSettingsHome({ home, project })
    if (options.brokenClaudeJson === true) yield* writeBrokenClaudeJson({ home })
    // One layer, alive for the kernel's setup and every call: closing the connection after setup would break the policies.
    return yield* Effect.gen(function* () {
      const config = yield* loadConfig({ project: null })
      const trust = yield* makeProjectTrust({ home, policy: { default: 'ask', reaskOnChange: true } }).pipe(Effect.provide(Digest.layerWebCrypto))
      const services = Layer.mergeAll(
        SqlitePlatform.node({ filename: path.join(root, 'notre.db') }),
        NodeServices.layer,
        layerEnvSecrets(),
        Layer.succeed(RuntimeConfig, config),
        Layer.succeed(TrustStore, trust),
      )
      return yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([
          threadsPlugin,
          policiesPlugin(),
          ...(options.config === false ? [] : [configPlugin({ builtins: [] })]),
          // The fixtures lay every harness out the unix way, whatever machine runs them.
          settingsImportPlugin({ home, platform: options.platform ?? 'linux' }),
          ...(options.mcp === true ? [mcpPlugin({ connectTimeout: '300 millis' })] : []),
        ])
        return yield* use({ kernel, home, project: fixture.project }).pipe(withInvocation(alice))
      }).pipe(Effect.provide(services))
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } }))))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const preview = (kernel: KernelShape, input: typeof sessionsSettingsPreview.input.Type) => kernel.invoke(sessionsSettingsPreview, input)

const statusOf = (output: { readonly items: ReadonlyArray<{ readonly id: string; readonly status: string }> }, id: string) =>
  output.items.find(item => item.id === id)?.status

describe('settings import', () => {
  // Real file system and three plugin setups per boot; the plan's default 2 s is not enough on a loaded machine.
  for (const platform of ['linux', 'darwin', 'win32']) {
    it.live(
      `reads OpenCode settings from ~/.config/opencode on ${platform}, where OpenCode keeps them on every OS`,
      () =>
        withKernel({ config: false, platform }, ({ kernel, home }) =>
          Effect.gen(function* () {
            const opencode = yield* preview(kernel, { source: 'opencode' })
            assert.deepInclude(
              opencode.files.map(file => ({ path: file.path, status: file.status })),
              { path: `${home}/.config/opencode/opencode.jsonc`, status: 'read' },
            )
          }),
        ),
      10_000,
    )
  }

  it.live(
    'previews every source with per-item statuses and no secret value (mcp and config absent)',
    () =>
      withKernel({ config: false }, ({ kernel, project }) =>
        Effect.gen(function* () {
          const claude = yield* preview(kernel, { source: 'claude', project })
          assert.deepStrictEqual(
            claude.files.map(file => `${file.path.split('/').pop()}:${file.status}`),
            ['.claude.json:read', 'settings.json:read', '.mcp.json:read', 'settings.json:read'],
          )
          assert.strictEqual(statusOf(claude, 'mcp-server:github'), 'unavailable')
          assert.strictEqual(statusOf(claude, 'mcp-server:staging'), 'unavailable')
          assert.strictEqual(statusOf(claude, 'deny-rule:claude: Bash(git push:*) → shell.run'), 'new')
          assert.strictEqual(statusOf(claude, 'deny-rule:claude: NotARule(x)'), 'unsupported')
          assert.strictEqual(statusOf(claude, 'approval-mode:claude'), 'unavailable')
          assert.strictEqual(statusOf(claude, 'default-model:claude'), 'unavailable')
          assert.notInclude(JSON.stringify(claude), fixtureSecret, 'no preview ever carries a value')

          const codex = yield* preview(kernel, { source: 'codex' })
          assert.strictEqual(codex.files[0]?.status, 'read')
          assert.strictEqual(statusOf(codex, 'mcp-server:codexhub'), 'unavailable')
          assert.strictEqual(statusOf(codex, 'mcp-server:remote'), 'unavailable')
          assert.strictEqual(statusOf(codex, 'mcp-server:searchy'), 'unsupported', 'a URL with a query string')
          assert.notInclude(JSON.stringify(codex), fixtureSecret)

          const opencode = yield* preview(kernel, { source: 'opencode' })
          assert.deepStrictEqual(
            opencode.files.map(file => file.status),
            ['missing', 'read'],
            'opencode.json is missing, opencode.jsonc is read',
          )
          assert.strictEqual(statusOf(opencode, 'deny-rule:opencode: bash: git push → shell.run'), 'new')
          assert.strictEqual(statusOf(opencode, 'deny-rule:opencode: webfetch → web.fetch'), 'new')
          assert.notInclude(JSON.stringify(opencode), fixtureSecret)

          const pi = yield* preview(kernel, { source: 'pi' })
          assert.strictEqual(statusOf(pi, 'default-model:pi'), 'unavailable')
          assert.deepStrictEqual(
            pi.items,
            pi.items.filter(item => item.kind === 'default-model'),
            'pi has no servers or rules',
          )
        }),
      ),
    10_000,
  )

  it.live(
    'a broken file is reported invalid by path and message, never by its content',
    () =>
      withKernel({ brokenClaudeJson: true }, ({ kernel, home, project }) =>
        Effect.gen(function* () {
          const claude = yield* preview(kernel, { source: 'claude', project })
          const invalid = claude.files.find(file => file.path === `${home}/.claude.json`)
          assert.deepInclude(invalid, { status: 'invalid', reason: 'not valid JSON' })
          assert.strictEqual(statusOf(claude, 'mcp-server:github'), undefined, 'nothing is planned from an unreadable file')
          assert.strictEqual(statusOf(claude, 'mcp-server:local'), 'unavailable', 'the project .mcp.json still reads')
          assert.notInclude(JSON.stringify(claude), fixtureSecret)
        }),
      ),
    10_000,
  )

  it.live(
    'apply imports the new items by default, skips a mode that loosens, and a named looses item sets approvals.mode',
    () =>
      withKernel({}, ({ kernel }) =>
        Effect.gen(function* () {
          const claude = yield* preview(kernel, { source: 'claude' })
          assert.strictEqual(statusOf(claude, 'approval-mode:claude'), 'loosens', 'acceptEdits is looser than ask')

          const applied = yield* kernel.invoke(sessionsSettingsApply, { source: 'claude', confirm: true })
          assert.isTrue(
            applied.applied.every(entry => entry.ok),
            JSON.stringify(applied.applied),
          )
          assert.notInclude(
            applied.applied.map(entry => entry.id),
            'approval-mode:claude',
          )
          const skipped = applied.skipped.find(entry => entry.id === 'approval-mode:claude')
          assert.include(skipped?.reason ?? '', 'loosens')

          const named = yield* kernel.invoke(sessionsSettingsApply, { source: 'claude', items: ['approval-mode:claude'], confirm: true })
          assert.deepStrictEqual(named.applied, [{ id: 'approval-mode:claude', ok: true, error: null }])
          const mode = yield* kernel.invoke(configGet, { key: 'approvals.mode' })
          assert.strictEqual(Option.getOrUndefined(Schema.decodeUnknownOption(Schema.String)(mode.settings[0]?.value)), 'auto-edit')

          const again = yield* preview(kernel, { source: 'claude' })
          assert.strictEqual(statusOf(again, 'approval-mode:claude'), 'same')
          assert.strictEqual(statusOf(again, 'deny-rule:claude: Bash(git push:*) → shell.run'), 'same')

          const codex = yield* preview(kernel, { source: 'codex' })
          assert.strictEqual(statusOf(codex, 'approval-mode:codex'), 'differs', 'on-request is stricter than auto-edit')
        }),
      ),
    10_000,
  )

  it.live(
    'with the real mcp plugin, an HTTP server imports as secret references and the next preview says same',
    () =>
      withKernel({ mcp: true }, ({ kernel, project }) =>
        Effect.gen(function* () {
          const before = yield* preview(kernel, { source: 'claude', project })
          const staging = before.items.find(item => item.id === 'mcp-server:staging')
          assert.deepInclude(staging, { status: 'new', operation: 'mcp.servers.add' })
          assert.deepStrictEqual(staging?.secrets, ['STAGING_AUTHORIZATION'])
          assert.notInclude(JSON.stringify(before), fixtureSecret)

          const applied = yield* kernel.invoke(sessionsSettingsApply, { source: 'claude', project, items: ['mcp-server:staging'], confirm: true })
          assert.deepStrictEqual(
            applied.applied.map(entry => `${entry.id}:${entry.ok}`),
            ['mcp-server:staging:true'],
            applied.applied.map(entry => entry.error).join(','),
          )

          const after = yield* preview(kernel, { source: 'claude', project })
          assert.strictEqual(statusOf(after, 'mcp-server:staging'), 'same')
          assert.strictEqual(statusOf(after, 'mcp-server:github'), 'new')
          const stored = yield* kernel.invokeEncoded('mcp.servers.config', { name: 'staging' })
          assert.include(JSON.stringify(stored), 'Authorization')
          assert.include(JSON.stringify(stored), 'secret:STAGING_AUTHORIZATION')
          assert.notInclude(JSON.stringify(stored), fixtureSecret)
        }),
      ),
    10_000,
  )
})
