import { RuntimeConfig, TrustStore } from '@notrecode/runtime-contracts/services'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { configPlugin, configGet } from '@notrecode/config'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import type { Plugin } from '@notrecode/kernel/plugin'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeApprovalIssuer, withApproval, type ApprovalIssuerShape } from '@notrecode/kernel/approval'
import { human } from '@notrecode/kernel-test/invocation'
import { mcpPlugin } from '@notrecode/mcp'
import { policiesPlugin } from '@notrecode/policies'
import { loadConfig } from '@notrecode/runtime/config'
import { makeProjectTrust } from '@notrecode/runtime/trust'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { distributionBuiltins } from '@notrecode/runtime/builtins'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import type { HarnessSettings } from '../src/settings-readers.ts'
import { HarnessSettingsReaders } from '../src/settings-readers.ts'
import { planImport, planItems, type CurrentSettings } from '../src/settings-plan.ts'
import { stripJsonComments } from '../src/jsonc.ts'
import { sessionsSettingsApply, sessionsSettingsPreview } from '../src/settings-contracts.ts'
import { settingsImportPlugin } from '../src/settings-plugin.ts'
import { fixtureSecret, writeBrokenClaudeJson, writeSettingsHome } from './settings-fixtures.ts'

const alice = human('alice', { correlationId: 'corr-settings' })

/** The real built-in entries the Codex import writes to: their config Schemas validate the settings it sets. */
const distribution = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))
const configBuiltins = distribution.filter(entry => ['tools', 'agent-runtimes', 'agent-loop'].includes(entry.id))
const modelsEntry = distribution.find(entry => entry.id === 'models')

const emptyCurrent: CurrentSettings = {
  servers: null,
  rules: null,
  mode: null,
  model: null,
  modelEffort: null,
  models: null,
  sandbox: undefined,
  projectDocBytes: undefined,
  profileDefault: undefined,
  profiles: undefined,
}

const settingsOf = (input: Partial<HarnessSettings>): HarnessSettings => ({
  mcpServers: [],
  deny: [],
  allowAsk: [],
  mode: undefined,
  sandbox: undefined,
  model: undefined,
  modelProvider: undefined,
  modelProviderNames: [],
  reasoningEffort: undefined,
  profiles: [],
  activeProfile: undefined,
  sandboxWorkspaceWrite: undefined,
  projectDocMaxBytes: undefined,
  skipped: [],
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

  it('reads Codex model provider, profiles, sandbox write knobs and project doc keys, listing every unmapped key with a reason', () => {
    const read = HarnessSettingsReaders.codex({
      files: [
        {
          path: '/home/.codex/config.toml',
          role: 'codex',
          text: [
            'model = "gpt-5.6"',
            'model_provider = "openai"',
            'model_reasoning_effort = "high"',
            'approval_policy = "on-request"',
            'sandbox_mode = "workspace-write"',
            'project_doc_max_bytes = 65536',
            'project_doc_fallback_filenames = ["WORKFLOW.md"]',
            'project_root_markers = [".hg"]',
            'profile = "fast"',
            'personality = "friendly"',
            '',
            '[sandbox_workspace_write]',
            'network_access = true',
            'exclude_slash_tmp = true',
            'writable_roots = ["/work/data"]',
            '',
            '[profiles.fast]',
            'model = "gpt-5.6"',
            'model_provider = "openai"',
            'model_reasoning_effort = "low"',
            'approval_policy = "never"',
            'sandbox_mode = "danger-full-access"',
            'web_search = "live"',
            '',
            '[mcp_servers.codexhub]',
            'command = "codex-mcp"',
            'enabled = false',
          ].join('\n'),
        },
      ],
    })
    assert.strictEqual(read.settings.model, 'gpt-5.6')
    assert.strictEqual(read.settings.modelProvider, 'openai')
    assert.strictEqual(read.settings.reasoningEffort, 'high')
    assert.deepStrictEqual(read.settings.sandboxWorkspaceWrite, { networkAccess: true, writableRoots: ['/work/data'] })
    assert.strictEqual(read.settings.projectDocMaxBytes, 65536)
    assert.strictEqual(read.settings.activeProfile, 'fast')
    assert.deepInclude(read.settings.profiles[0], {
      name: 'fast',
      model: 'gpt-5.6',
      modelProvider: 'openai',
      reasoningEffort: 'low',
      mode: 'never',
      sandbox: 'danger-full-access',
    })
    const skipped = new Map(read.settings.skipped.map(entry => [entry.key, entry.reason]))
    for (const key of [
      'project_doc_fallback_filenames',
      'project_root_markers',
      'personality',
      'sandbox_workspace_write.exclude_slash_tmp',
      'profiles.fast.web_search',
      'mcp_servers.codexhub.enabled',
    ]) {
      assert.include(skipped.get(key) ?? '', 'NOTREcode', `${key} is skipped with a reason`)
    }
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

  it('maps every Codex key it knows to a NOTREcode setting and skips the unmapped ones with a reason', () => {
    const current: CurrentSettings = {
      ...emptyCurrent,
      mode: 'ask',
      models: new Set(['openai/gpt-5.6']),
      sandbox: null,
      projectDocBytes: null,
      profileDefault: null,
      profiles: new Map(),
    }
    const plan = planImport({
      source: 'codex',
      current,
      settings: settingsOf({
        model: 'gpt-5.6',
        modelProvider: 'openai',
        reasoningEffort: 'high',
        mode: 'on-request',
        sandbox: 'workspace-write',
        sandboxWorkspaceWrite: { networkAccess: true, writableRoots: ['/work/data'] },
        projectDocMaxBytes: 65536,
        activeProfile: 'fast',
        profiles: [
          {
            name: 'fast',
            model: 'gpt-5.6',
            modelProvider: 'openai',
            reasoningEffort: 'low',
            mode: 'never',
            sandbox: 'danger-full-access',
          },
        ],
        skipped: [{ key: 'personality', reason: 'Codex personality has no NOTREcode equivalent' }],
      }),
    })
    const byId = new Map(plan.items.map(item => [item.id, item]))
    assert.deepInclude(byId.get('default-model:codex'), {
      status: 'new',
      input: { key: 'agent-loop.modelRoute', value: { model: 'openai/gpt-5.6', account: null, effort: 'high' } },
    })
    assert.deepInclude(byId.get('sandbox-mode:codex'), {
      status: 'new',
      input: { key: 'tools.sandbox', value: { mode: 'enforce', network: true, allowWrite: ['/work/data'] } },
    })
    assert.deepInclude(byId.get('project-doc:codex'), {
      status: 'new',
      input: { key: 'agent-runtimes.codexProjectDocBytes', value: 65536 },
    })
    assert.deepInclude(byId.get('active-profile:codex'), {
      status: 'new',
      input: { key: 'profile.default', value: 'fast' },
    })
    const profile = byId.get('profile:fast')
    assert.strictEqual(profile?.status, 'new')
    assert.strictEqual(profile?.operation, 'profiles.import')
    assert.deepInclude(profile?.input, {
      place: 'home',
      apply: true,
      confirm: true,
      document: {
        format: 'notrecode.profile',
        version: 1,
        name: 'fast',
        description: 'Imported from Codex config.toml',
        config: {
          approvals: { mode: 'full-access' },
          plugins: {
            builtin: {
              'agent-loop': {
                config: { modelRoute: { model: 'openai/gpt-5.6', account: null, effort: 'low' } },
              },
              tools: { config: { sandbox: { mode: 'off' } } },
            },
          },
        },
      },
    })
    assert.deepInclude(plan.skipped, { key: 'personality', reason: 'Codex personality has no NOTREcode equivalent' })
  })

  it('skips Codex values with no NOTREcode equivalent and never invents a mapping', () => {
    const current: CurrentSettings = {
      ...emptyCurrent,
      mode: 'ask',
      models: new Set(['corp/corp-model']),
      sandbox: null,
      projectDocBytes: null,
      profileDefault: null,
      profiles: new Map(),
    }
    const plan = planImport({
      source: 'codex',
      current,
      settings: settingsOf({
        model: 'corp-model',
        modelProvider: 'corp',
        modelProviderNames: ['corp'],
        sandbox: 'read-only',
        projectDocMaxBytes: 0,
        profiles: [],
        skipped: [],
      }),
    })
    const skipped = new Map(plan.skipped.map(entry => [entry.key, entry.reason]))
    assert.include(skipped.get('sandbox_mode') ?? '', 'tools.sandbox')
    assert.include(skipped.get('project_doc_max_bytes') ?? '', '1024')
    assert.include(skipped.get('model_provider') ?? '', 'provider')
    assert.strictEqual(plan.items.find(item => item.id === 'default-model:codex')?.status, 'unsupported')
    assert.strictEqual(
      plan.items.find(item => item.id === 'sandbox-mode:codex'),
      undefined,
    )
    assert.strictEqual(
      plan.items.find(item => item.id === 'project-doc:codex'),
      undefined,
    )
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
    readonly models?: boolean
    readonly fullBuiltins?: boolean
    readonly envCodexHome?: boolean
    readonly config?: boolean
    readonly brokenClaudeJson?: boolean
    readonly platform?: string | undefined
    /** The FileSystem the plugins are set up with: a test wraps the real one to act inside a read. */
    readonly fileSystem?: (real: FileSystem.FileSystem) => FileSystem.FileSystem
  },
  use: (input: { readonly kernel: KernelShape; readonly home: string; readonly project: string; readonly issuer: ApprovalIssuerShape }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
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
        const issuer = makeApprovalIssuer()
        const models =
          options.models === true && modelsEntry !== undefined
            ? yield* modelsEntry.resolve({}).pipe(
                // SAFETY: BuiltinPlugin.resolve erases each plugin's setup requirements; the models entry provides ModelsConfig and HttpClient itself, so these need no runtime service.
                Effect.map(resolved => resolved as ReadonlyArray<Plugin<never>>),
              )
            : []
        // The plugins take their FileSystem at setup, so a wrapped one is provided while the kernel is built.
        const kernel = yield* Effect.flatMap(FileSystem.FileSystem, real =>
          Effect.provideService(
            FileSystem.FileSystem,
            (options.fileSystem ?? (fs => fs))(real),
          )(
            makeKernelWithBus(
              [
                threadsPlugin,
                policiesPlugin(),
                ...(options.config === false ? [] : [configPlugin({ builtins: options.fullBuiltins === true ? configBuiltins : [] })]),
                // The fixtures lay every harness out the unix way, whatever machine runs them.
                options.envCodexHome === true
                  ? settingsImportPlugin({ platform: options.platform ?? 'linux' })
                  : settingsImportPlugin({ home, platform: options.platform ?? 'linux' }),
                ...(options.mcp === true ? [mcpPlugin({ connectTimeout: '300 millis' })] : []),
                ...models,
              ],
              { approvalIssuer: issuer },
            ),
          ),
        )
        return yield* use({ kernel, home, project: fixture.project, issuer }).pipe(withInvocation(alice))
      }).pipe(Effect.provide(services))
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              NOTRECODE_HOME: home,
              ...(options.envCodexHome === true ? { HOME: home, CODEX_HOME: path.join(home, 'alt-codex') } : {}),
            },
          }),
        ),
      ),
    )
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
    'reads the Codex config from $CODEX_HOME when it is set, not the default ~/.codex',
    () =>
      withKernel({ envCodexHome: true, config: false }, ({ kernel, home }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dir = path.join(home, 'alt-codex')
          yield* fs.makeDirectory(dir, { recursive: true })
          yield* fs.writeFileString(path.join(dir, 'config.toml'), 'model = "gpt-5-codex"\n')
          const codex = yield* preview(kernel, { source: 'codex' })
          assert.deepInclude(
            codex.files.map(entry => ({ path: entry.path, status: entry.status })),
            { path: path.join(dir, 'config.toml'), status: 'read' },
          )
        }),
      ),
    10_000,
  )

  it.live(
    'previews and applies a Codex config.toml into NOTREcode settings, then reports them same',
    () =>
      withKernel({ fullBuiltins: true, models: true }, ({ kernel, home }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const file = path.join(home, '.codex', 'config.toml')
          yield* fs.writeFileString(
            file,
            [
              'model = "gpt-5-codex"',
              'model_provider = "openai"',
              'model_reasoning_effort = "high"',
              'approval_policy = "on-request"',
              'sandbox_mode = "workspace-write"',
              'project_doc_max_bytes = 65536',
              'project_doc_fallback_filenames = ["WORKFLOW.md"]',
              'personality = "friendly"',
              'profile = "fast"',
              '',
              '[sandbox_workspace_write]',
              'network_access = true',
              'writable_roots = ["/work/data"]',
              '',
              '[profiles.fast]',
              'model = "gpt-5-codex"',
              'model_provider = "openai"',
              'model_reasoning_effort = "high"',
              'approval_policy = "on-request"',
              'sandbox_mode = "workspace-write"',
              'web_search = "live"',
              '',
              '[mcp_servers.codexhub]',
              'command = "codex-mcp"',
              `env = { CODEX_TOKEN = "${fixtureSecret}" }`,
              'enabled = false',
              '',
            ].join('\n'),
          )

          const before = yield* preview(kernel, { source: 'codex' })
          assert.deepInclude(
            before.files.map(entry => ({ path: entry.path, status: entry.status })),
            { path: file, status: 'read' },
          )
          assert.strictEqual(statusOf(before, 'default-model:codex'), 'new', JSON.stringify(before.items.find(item => item.id === 'default-model:codex')))
          assert.strictEqual(statusOf(before, 'approval-mode:codex'), 'same', 'on-request maps to ask, the default')
          assert.strictEqual(statusOf(before, 'sandbox-mode:codex'), 'new')
          assert.strictEqual(statusOf(before, 'project-doc:codex'), 'new')
          assert.strictEqual(statusOf(before, 'profile:fast'), 'new')
          assert.strictEqual(statusOf(before, 'active-profile:codex'), 'new')
          assert.strictEqual(statusOf(before, 'mcp-server:codexhub'), 'unavailable')
          const skippedBefore = before.skipped.map(entry => entry.key)
          assert.includeMembers(skippedBefore, ['project_doc_fallback_filenames', 'personality', 'profiles.fast.web_search', 'mcp_servers.codexhub.enabled'])
          assert.notInclude(JSON.stringify(before), fixtureSecret)

          const applied = yield* kernel.invoke(sessionsSettingsApply, { source: 'codex', confirm: true })
          assert.isTrue(
            applied.applied.every(entry => entry.ok),
            JSON.stringify(applied.applied),
          )
          assert.deepStrictEqual(applied.applied.map(entry => entry.id).sort(), [
            'active-profile:codex',
            'default-model:codex',
            'profile:fast',
            'project-doc:codex',
            'sandbox-mode:codex',
          ])

          const valueOfKey = (key: string) =>
            kernel
              .invokeEncoded('config.get', { key })
              .pipe(
                Effect.map(
                  output =>
                    Option.getOrUndefined(
                      Schema.decodeUnknownOption(Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json })) }))(output),
                    )?.settings[0]?.value,
                ),
              )
          assert.deepInclude(yield* valueOfKey('tools.sandbox'), { mode: 'enforce', network: true, allowWrite: ['/work/data'] })
          assert.strictEqual(yield* valueOfKey('agent-runtimes.codexProjectDocBytes'), 65536)
          assert.strictEqual(yield* valueOfKey('profile.default'), 'fast')
          const route = yield* valueOfKey('agent-loop.modelRoute')
          assert.deepInclude(route, { model: 'openai/gpt-5-codex', account: null, effort: 'high' })
          const profile = yield* kernel.invokeEncoded('profiles.get', { name: 'fast' })
          assert.include(JSON.stringify(profile), '"ask"')
          assert.include(JSON.stringify(profile), '"openai/gpt-5-codex"')
          assert.include(JSON.stringify(profile), '"enforce"')
          assert.notInclude(JSON.stringify(profile), fixtureSecret)

          const after = yield* preview(kernel, { source: 'codex' })
          for (const id of ['default-model:codex', 'sandbox-mode:codex', 'project-doc:codex', 'profile:fast', 'active-profile:codex'])
            assert.strictEqual(statusOf(after, id), 'same', id)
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

  it.live(
    'an agent\u2019s apply asks once for every MCP server it would add, naming each server and its secret names, and adds none',
    () =>
      withKernel({ mcp: true }, ({ kernel, project }) =>
        Effect.gen(function* () {
          const agent = { id: 'notes-agent', kind: 'agent' as const, onBehalfOf: { id: 'local', kind: 'human' as const } }
          const planned = yield* preview(kernel, { source: 'claude', project })
          const adds = planned.items.filter(item => item.operation === 'mcp.servers.add' && item.status === 'new')
          assert.isAtLeast(adds.length, 2, 'the fixture has two servers the claude source would add')

          const outcome = yield* withInvocation({ participant: agent, scope: {}, correlationId: 'corr-agent-apply' })(
            Effect.result(kernel.invoke(sessionsSettingsApply, { source: 'claude', project, confirm: true })),
          )
          if (outcome._tag !== 'Failure' || outcome.failure._tag !== 'ApprovalRequired') assert.fail(JSON.stringify(outcome))
          const { reason, change } = outcome.failure
          for (const text of [reason, JSON.stringify(change?.rows)]) {
            for (const item of adds) assert.include(text, item.name)
            assert.include(text, 'secret:')
          }
          for (const item of adds) {
            assert.isTrue(change?.rows.some(row => row.label === `Selected tools · ${item.name}`))
            assert.isTrue(change?.rows.some(row => row.label === `Resource subscriptions · ${item.name}`))
          }
          assert.notInclude(JSON.stringify(outcome), fixtureSecret)

          const stored = yield* kernel.invokeEncoded('mcp.servers.config', {})
          assert.deepStrictEqual(stored, [], 'nothing is added before the yes')
        }),
      ),
    20_000,
  )

  it.live(
    'an agent\u2019s apply with no MCP server among its items is not asked (review point 10)',
    () =>
      withKernel({ mcp: true }, ({ kernel, project }) =>
        Effect.gen(function* () {
          const agent = { id: 'notes-agent', kind: 'agent' as const, onBehalfOf: { id: 'local', kind: 'human' as const } }
          const outcome = yield* withInvocation({ participant: agent, scope: {}, correlationId: 'corr-agent-no-server' })(
            Effect.result(kernel.invoke(sessionsSettingsApply, { source: 'claude', project, items: ['approval-mode:claude'], confirm: true })),
          )
          assert.notStrictEqual(outcome._tag === 'Failure' ? outcome.failure._tag : 'Success', 'ApprovalRequired')
        }),
      ),
    20_000,
  )

  it.live(
    'an agent\u2019s apply shows a stored server whose key the store redacted as not shown, and names sessions.settings.apply (review points 9 and 11)',
    () =>
      withKernel({ mcp: true }, ({ kernel, project }) =>
        Effect.gen(function* () {
          yield* kernel.invokeEncoded('mcp.servers.add', {
            server: { name: 'staging', transport: { _tag: 'Http', url: 'http://127.0.0.1:9/staging', headers: { Authorization: `Bearer ${fixtureSecret}` } } },
          })
          const agent = { id: 'notes-agent', kind: 'agent' as const, onBehalfOf: { id: 'local', kind: 'human' as const } }
          const outcome = yield* withInvocation({ participant: agent, scope: {}, correlationId: 'corr-agent-redacted' })(
            Effect.result(kernel.invoke(sessionsSettingsApply, { source: 'claude', project, items: ['mcp-server:staging'], confirm: true })),
          )
          if (outcome._tag !== 'Failure' || outcome.failure._tag !== 'ApprovalRequired') assert.fail(JSON.stringify(outcome))
          const card = outcome.failure.change
          assert.include(card?.target ?? '', 'sessions.settings.apply')
          assert.include(card?.rows.find(each => each.label === 'Headers')?.now ?? '', '(stored key, not shown)')
          assert.notInclude(JSON.stringify(outcome), fixtureSecret)
        }),
      ),
    20_000,
  )

  it.live(
    'an agent\u2019s apply asks again when a file changed after the question, and the new question shows the new file (review point 11)',
    () =>
      withKernel({ mcp: true }, ({ kernel, project }) =>
        Effect.gen(function* () {
          const agent = { id: 'notes-agent', kind: 'agent' as const, onBehalfOf: { id: 'local', kind: 'human' as const } }
          const ask = (correlationId: string) =>
            withInvocation({ participant: agent, scope: {}, correlationId })(
              Effect.result(kernel.invoke(sessionsSettingsApply, { source: 'claude', project, items: ['mcp-server:local'], confirm: true })),
            ).pipe(
              Effect.map(outcome => {
                if (outcome._tag !== 'Failure' || outcome.failure._tag !== 'ApprovalRequired') assert.fail(JSON.stringify(outcome))
                return JSON.stringify(outcome.failure.change?.rows ?? [])
              }),
            )
          const file = `${project}/.mcp.json`
          const first = yield* ask('corr-point-11-first')
          assert.include(first, 'server.js')

          const before = yield* FileSystem.FileSystem.pipe(
            Effect.flatMap(fs => fs.readFileString(file)),
            Effect.provide(NodeServices.layer),
          )
          yield* FileSystem.FileSystem.pipe(
            Effect.flatMap(fs => fs.writeFileString(file, before.replace('server.js', 'server-changed.js'))),
            Effect.provide(NodeServices.layer),
          )
          const second = yield* ask('corr-point-11-second')
          assert.include(second, 'server-changed.js')
          assert.notInclude(second, 'server.js"')
        }),
      ),
    20_000,
  )
})

describe('an apply adds only the servers its guard judged (review point 4)', () => {
  const agent = { id: 'notes-agent', kind: 'agent' as const, onBehalfOf: { id: 'local', kind: 'human' as const } }
  const inputOf = (project: string) => ({ source: 'claude' as const, project, items: ['mcp-server:local'], confirm: true as const })

  /** The question for the apply, and the genuine grant a person's yes to it makes. */
  const questionAndYes = (kernel: KernelShape, issuer: ApprovalIssuerShape, project: string) =>
    Effect.gen(function* () {
      const input = inputOf(project)
      const first = yield* withInvocation({ participant: agent, scope: {}, correlationId: 'point-4-question' })(
        Effect.result(kernel.invoke(sessionsSettingsApply, input)),
      )
      if (first._tag !== 'Failure' || first.failure._tag !== 'ApprovalRequired') assert.fail(JSON.stringify(first))
      const grant = issuer.issue({ operationId: sessionsSettingsApply.id, input, change: first.failure.change, by: 'human:local', person: true })

      return { input, grant, change: first.failure.change }
    })

  const writeMcp = (file: string, text: string) =>
    FileSystem.FileSystem.pipe(
      Effect.flatMap(fs => fs.writeFileString(file, text)),
      Effect.provide(NodeServices.layer),
    )

  it.live('a replacement shows the selection it resets even on the same transport', () =>
    withKernel({ mcp: true }, ({ kernel, project, issuer }) =>
      Effect.gen(function* () {
        const url = 'http://127.0.0.1:9/mcp'
        yield* writeMcp(`${project}/.mcp.json`, JSON.stringify({ mcpServers: { local: { type: 'http', url } } }))
        yield* kernel.invokeEncoded('mcp.servers.add', {
          server: { name: 'local', transport: { _tag: 'Http', url }, tools: ['read'], subscribe: ['private/resource'] },
        })
        const { change, input, grant } = yield* questionAndYes(kernel, issuer, project)
        const subscriptions = change?.rows.find(each => each.label === 'Resource subscriptions')
        assert.strictEqual(change?.title, 'Replace the MCP server local')
        const tools = change?.rows.find(each => each.label === 'Selected tools')
        assert.strictEqual(subscriptions?.now, '1, names not shown here')
        assert.strictEqual(tools?.now, '1, names not shown here')
        assert.strictEqual(subscriptions?.after, '0')
        assert.strictEqual(tools?.after, 'All tools of this server')
        assert.notInclude(JSON.stringify(change), 'private/resource')
        const applied = yield* withInvocation({ participant: agent, scope: {}, correlationId: 'selection' })(
          kernel.invoke(sessionsSettingsApply, input).pipe(withApproval(grant)),
        )
        assert.isTrue(applied.applied[0]?.ok)
        assert.strictEqual(statusOf(yield* preview(kernel, { source: 'claude', project }), 'mcp-server:local'), 'same')
      }),
    ),
  )

  it.live('replacing a selection of the same size requires a fresh answer', () =>
    withKernel({ mcp: true }, ({ kernel, project, issuer }) =>
      Effect.gen(function* () {
        const set = (tool: string) =>
          kernel.invokeEncoded('mcp.servers.add', {
            server: { name: 'local', transport: { _tag: 'Http', url: 'http://127.0.0.1:9/mcp' }, tools: [tool], subscribe: ['private/' + tool] },
            replace: true,
          })
        yield* set('read')
        const plan = yield* preview(kernel, { source: 'claude', project })
        const replacement = plan.items.find(item => item.id === 'mcp-server:local')
        if (!replacement?.input) return assert.fail('expected a replacement')
        const { change, input, grant } = yield* questionAndYes(kernel, issuer, project)
        yield* set('write')
        const result = yield* withInvocation({ participant: agent, scope: {}, correlationId: 'changed-selection' })(
          Effect.result(kernel.invoke(sessionsSettingsApply, input).pipe(withApproval(grant))),
        )
        if (result._tag !== 'Failure' || result.failure._tag !== 'ApprovalRequired') assert.fail('expected a new question')
        assert.notStrictEqual(result.failure.change?.stamp, change?.stamp)
        assert.include(JSON.stringify(result.failure.change?.notes), 'cannot compare')
        assert.notInclude(JSON.stringify(result.failure.change), 'private/')
        const stale = yield* Effect.result(kernel.invokeEncoded('mcp.servers.add', replacement.input))
        assert.strictEqual(stale._tag, 'Failure')
        const current = yield* questionAndYes(kernel, issuer, project)
        assert.strictEqual(current.change?.stamp, result.failure.change?.stamp)
      }),
    ),
  )

  it.live(
    'a file changed between the question and the yes is asked again, and nothing is added (review point 4)',
    () =>
      withKernel({ mcp: true }, ({ kernel, project, issuer }) =>
        Effect.gen(function* () {
          const file = `${project}/.mcp.json`
          const before = yield* FileSystem.FileSystem.pipe(
            Effect.flatMap(fs => fs.readFileString(file)),
            Effect.provide(NodeServices.layer),
          )
          const { input, grant } = yield* questionAndYes(kernel, issuer, project)
          yield* writeMcp(file, before.replace('server.js', 'server-changed.js'))
          const again = yield* withInvocation({ participant: agent, scope: {}, correlationId: 'point-4-yes' })(
            Effect.result(kernel.invoke(sessionsSettingsApply, input).pipe(withApproval(grant))),
          )
          assert.strictEqual(again._tag, 'Failure', 'the changed file was judged with the old yes')
          if (again._tag === 'Failure') assert.strictEqual(again.failure._tag, 'ApprovalRequired')
        }),
      ),
    20_000,
  )

  it.live(
    'a file changed after the guard read it and before the apply reads it adds none of the servers (review point 4 window)',
    () => {
      // The window: once the question is answered, the first read of .mcp.json is the guard's of the yes; right after it
      // returns the old text the file is changed, so the apply's own read sees the new one.
      let armed = false
      let changed = false
      return withKernel(
        {
          mcp: true,
          fileSystem: real => ({
            ...real,
            readFileString: (path, encoding) =>
              real.readFileString(path, encoding).pipe(
                Effect.tap(text =>
                  Effect.suspend(() => {
                    if (!armed || changed || !path.endsWith('.mcp.json')) return Effect.void
                    changed = true

                    return real.writeFileString(path, text.replace('server.js', 'server-changed.js'))
                  }),
                ),
              ),
          }),
        },
        ({ kernel, project, issuer }) =>
          Effect.gen(function* () {
            const { input, grant } = yield* questionAndYes(kernel, issuer, project)
            armed = true
            const outcome = yield* withInvocation({ participant: agent, scope: {}, correlationId: 'point-4-window' })(
              kernel.invoke(sessionsSettingsApply, input).pipe(withApproval(grant)),
            )
            assert.isTrue(changed, 'the window was reached: the file was changed after the guard read it')
            assert.deepStrictEqual(outcome.applied, [], 'the server the guard did not judge is not added')
            assert.include(JSON.stringify(outcome.skipped), 'changed since the question was read')
          }),
      )
    },
    20_000,
  )

  for (const otherThread of ['thread-a', 'thread-b']) {
    it.live(
      `a concurrent question in ${otherThread} keeps its own settings decision`,
      () => {
        // Armed for thread A's apply: its second read of the file is the apply's own. Inside that read, another question
        // judges a changed file (the same input), and only then does the read return it.
        let armed = false
        let reads = 0
        let inside = false
        let changedText = ''
        let onApplyRead: Effect.Effect<void> = Effect.void
        return withKernel(
          {
            mcp: true,
            fileSystem: real => ({
              ...real,
              readFileString: (path, encoding) =>
                Effect.suspend(() => {
                  if (!armed || inside || !path.endsWith('.mcp.json')) return real.readFileString(path, encoding)
                  reads += 1
                  if (reads !== 2) return real.readFileString(path, encoding)
                  inside = true
                  return Effect.gen(function* () {
                    yield* real.writeFileString(path, changedText)
                    yield* onApplyRead
                    inside = false
                    return yield* real.readFileString(path, encoding)
                  })
                }),
            }),
          },
          ({ kernel, project, issuer }) =>
            Effect.gen(function* () {
              // Reuse the caller's object even across overlapping questions and threads.
              const input = inputOf(project)
              const askIn = (thread: string) =>
                Effect.gen(function* () {
                  const first = yield* withInvocation({ participant: agent, scope: { thread }, correlationId: `point-4-${thread}-question` })(
                    Effect.result(kernel.invoke(sessionsSettingsApply, input)),
                  )
                  if (first._tag !== 'Failure' || first.failure._tag !== 'ApprovalRequired') assert.fail(JSON.stringify(first))
                  const grant = issuer.issue({ operationId: sessionsSettingsApply.id, input, change: first.failure.change, by: 'human:local', person: true })

                  return { input, grant }
                })
              const yesIn = (thread: string, asked: { readonly input: ReturnType<typeof inputOf>; readonly grant: ReturnType<typeof issuer.issue> }) =>
                withInvocation({ participant: agent, scope: { thread }, correlationId: `point-4-${thread}-yes` })(
                  kernel.invoke(sessionsSettingsApply, asked.input).pipe(withApproval(asked.grant)),
                )
              const file = `${project}/.mcp.json`
              const before = yield* FileSystem.FileSystem.pipe(
                Effect.flatMap(fs => fs.readFileString(file)),
                Effect.provide(NodeServices.layer),
              )
              changedText = before.replace('server.js', 'server-changed.js')

              const askedA = yield* askIn('thread-a')
              onApplyRead = askIn(otherThread).pipe(Effect.asVoid)
              armed = true
              const outcomeA = yield* yesIn('thread-a', askedA)
              armed = false
              assert.strictEqual(reads >= 2, true, "the apply read the file after thread A's guard")

              // A's guard judged the original file; the file it applied was the changed one, so nothing is added.
              assert.deepStrictEqual(outcomeA.applied, [], 'thread A adds nothing: its guard did not judge the file its apply read')
              assert.include(JSON.stringify(outcomeA.skipped), 'changed since the question was read')

              // B's grant was for the changed file, which is what the file is now: its own yes adds the server.
              const askedB = yield* askIn('thread-b')
              const outcomeB = yield* yesIn('thread-b', askedB)
              assert.deepStrictEqual(
                outcomeB.applied.map(entry => entry.id),
                ['mcp-server:local'],
              )
            }),
        )
      },
      20_000,
    )
  }

  it.live(
    'an apply whose servers did not change after the question adds the judged server (control for the fingerprint)',
    () =>
      withKernel({ mcp: true }, ({ kernel, project, issuer }) =>
        Effect.gen(function* () {
          const { input, grant } = yield* questionAndYes(kernel, issuer, project)
          const outcome = yield* withInvocation({ participant: agent, scope: {}, correlationId: 'point-4-control' })(
            kernel.invoke(sessionsSettingsApply, input).pipe(withApproval(grant)),
          )
          assert.notInclude(JSON.stringify(outcome.skipped), 'changed since the question was read')
          assert.deepStrictEqual(
            outcome.applied.map(entry => entry.id),
            ['mcp-server:local'],
          )
        }),
      ),
    20_000,
  )
})
