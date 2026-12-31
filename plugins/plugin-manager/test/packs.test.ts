import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { AgentLoopSettings } from '@notrecode/agent-loop'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { mcpServersAdd, mcpServersConfig, mcpServersDisable, mcpServersList, mcpServersRemove, mcpServersRestore } from '@notrecode/mcp/contracts/servers'
import { promptsList, promptsSave } from '@notrecode/prompt-stash/contracts'
import { builtin, Runtime } from '@notrecode/runtime'
import { skillsAdd, skillsGet, skillsList } from '@notrecode/skills/contracts'
import { triggersCreate, triggersGet, triggersList } from '@notrecode/triggers/contracts'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Option, Path, Queue, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type PackDocument,
  packsExport,
  packsInstall,
  packsList,
  packsPreview,
  packsRemove,
  packsUpdate,
  pluginsConfigure,
  pluginsEnable,
  pluginsInfo,
  type PackPlan,
} from '../src/contracts.ts'
import { managerBuiltins, scratch, session, writeFixture } from './harness.ts'

/** The agent loop as configuration only: packs write its `agents`; no model is needed to check them. */
const agentLoop = builtin({
  id: 'agent-loop',
  description: 'Agents (config only, for tests).',
  enabledByDefault: true,
  config: AgentLoopSettings,
  plugins: () => [],
})
const profile = { builtins: () => [...managerBuiltins, agentLoop] }

const fixtures = (path: Path.Path) => path.join(import.meta.dirname, 'fixtures', 'claude-marketplace')

const actions = (plan: { readonly items: PackPlan['items'] }) => plan.items.map(item => `${item.action} ${item.kind} ${item.id}`)

/** A lockfile read only for the ids it holds, when a test proves that nothing was locked. */
const LockedPlugins = Schema.Struct({ plugins: Schema.Record(Schema.String, Schema.Json) })

const agentsOf = Effect.gen(function* () {
  const kernel = yield* Kernel
  const config = (yield* kernel.invoke(pluginsInfo, { id: 'agent-loop' })).config

  const agents = Schema.decodeUnknownOption(Schema.Struct({ agents: Schema.Array(Schema.Json) }))(config)
  return Option.match(agents, { onNone: () => [], onSome: each => each.agents })
})

const trigger = {
  name: 'nightly digest',
  source: { type: 'cron', config: { expression: '0 3 * * *' } },
  action: { _tag: 'Invoke' as const, operation: 'threads.list', input: {} },
}

/** Real plugins from the reference checkouts (`~/.references`); the test using them is skipped on a machine without them. */
const realPlugins = await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const references = path.join(globalThis.process.env['HOME'] ?? '', '.references')
    const joelclaw = path.join(references, 'joelclaw', 'prototypes', 'agent-comms-gateway', 'claude-plugin')
    const paperclip = path.join(references, 'paperclip', 'integrations', 'assistant-plugins', 'claude', 'paperclip')
    const privacy = path.join(references, 'claude-code', 'mods', 'privacy')
    const found = yield* Effect.forEach([joelclaw, paperclip, privacy], each => fs.exists(each).pipe(Effect.orElseSucceed(() => false)))

    return { joelclaw, paperclip, privacy, present: found.every(Boolean) }
  }).pipe(Effect.provide(NodeServices.layer)),
)

describe('packs schema 2', () => {
  it.live(
    'export → install on a fresh home reproduces agents, skills, triggers, MCP servers and prompts; preview lists each; remove reverts each',
    () =>
      Effect.gen(function* () {
        const source = yield* scratch
        const target = yield* scratch
        const document = yield* session({
          home: source.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(pluginsConfigure, {
              id: 'agent-loop',
              config: { agents: [{ id: 'reviewer', description: 'Reviews.', systemPrompt: 'Review it.', tools: ['fs.read'] }] },
            })
            yield* kernel.invoke(pluginsEnable, { id: 'prompt-stash' })
            yield* kernel.invoke(skillsAdd, {
              name: 'release-notes',
              files: { 'SKILL.md': '---\ndescription: Changelogs.\n---\nWrite one.\n', 'entry.md': '## x\n' },
            })
            yield* kernel.invoke(triggersCreate, trigger)
            yield* kernel.invoke(mcpServersAdd, {
              server: {
                name: 'docs',
                transport: {
                  _tag: 'Http',
                  url: 'http://127.0.0.1:9/mcp',
                  headers: { Authorization: 'secret:DOCS_TOKEN', 'X-Team': 'core', 'X-Api-Key': 'a-literal-key' },
                },
              },
            })
            yield* kernel.invoke(promptsSave, { title: 'Weekly review', text: 'Review what shipped this week.', expectedRevision: null })
            return yield* kernel.invoke(packsExport, { name: 'team', version: '1.0.0', readme: '# Team setup\n' })
          }),
        })
        // The installation migration gave the model-less agent a model when the configuration loaded again, so it exports with it.
        assert.deepStrictEqual(document.agents, [
          { id: 'reviewer', description: 'Reviews.', model: 'opencode-go/deepseek-v4.1-flash', systemPrompt: 'Review it.', tools: ['fs.read'] },
        ])
        assert.deepStrictEqual(
          document.skills?.map(skill => skill.name),
          ['release-notes'],
        )
        assert.deepStrictEqual(document.mcpServers, [
          {
            name: 'docs',
            transport: {
              _tag: 'Http',
              url: 'http://127.0.0.1:9/mcp',
              headers: { Authorization: 'secret:DOCS_TOKEN', 'X-Team': 'secret:PACK_DOCS_X_TEAM', 'X-Api-Key': 'secret:PACK_DOCS_X_API_KEY' },
            },
          },
        ])
        assert.deepStrictEqual(
          document.triggers?.map(each => each.name),
          ['nightly digest'],
        )
        assert.deepStrictEqual(document.prompts, [{ title: 'Weekly review', text: 'Review what shipped this week.' }])
        assert.notInclude(
          JSON.stringify(document.plugins?.find(plugin => plugin.id === 'agent-loop') ?? {}),
          'reviewer',
          'agents travel in `agents`, not twice',
        )

        yield* session({
          home: target.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const plan = yield* kernel.invoke(packsPreview, { pack: document })
            assert.isFalse(plan.installed)
            assert.includeMembers(actions(plan), [
              'change plugin prompt-stash',
              'add agent reviewer',
              'add skill release-notes',
              'add mcp docs',
              'add trigger pack.team.nightly-digest',
              'add prompt Weekly review',
            ])
            assert.strictEqual(plan.items.find(item => item.kind === 'trigger')?.operation, 'triggers.create')
            assert.include(document.readme ?? '', '# Team setup')
            assert.include(document.readme ?? '', 'PACK_DOCS_X_TEAM')
            assert.include(plan.warnings.join(' '), 'PACK_DOCS_X_API_KEY')
            const docsDetail = plan.items.find(item => item.kind === 'mcp' && item.id === 'docs')?.detail ?? ''
            assert.include(docsDetail, 'http://127.0.0.1:9/mcp', 'the person sees the address before confirming')
            assert.notInclude(JSON.stringify(document), 'a-literal-key')
            assert.deepStrictEqual(yield* kernel.invoke(triggersList, {}), [], 'preview changes nothing')

            const installed = yield* kernel.invoke(packsInstall, { pack: document, confirm: true })
            assert.match(installed.record, /packs\/installed\/team\.json$/)
            // Owner 2026-12-15: an agent runs only on a model, so the pack's model-less agent installs on the migration's.
            assert.deepStrictEqual(yield* agentsOf, [
              { id: 'reviewer', description: 'Reviews.', model: 'opencode-go/deepseek-v4.1-flash', systemPrompt: 'Review it.', tools: ['fs.read'] },
            ])
            assert.deepInclude(yield* kernel.invoke(skillsGet, { name: 'release-notes' }), { origin: 'installed', pack: 'team', instructions: 'Write one.' })
            assert.deepInclude(yield* kernel.invoke(triggersGet, { id: 'pack.team.nightly-digest' }), { name: 'nightly digest', enabled: true })
            assert.deepStrictEqual(
              (yield* kernel.invoke(mcpServersConfig, {})).map(each => each.server),
              document.mcpServers,
            )
            assert.deepStrictEqual(
              (yield* kernel.invoke(promptsList, {})).prompts.map(prompt => prompt.title),
              ['Weekly review'],
            )
            assert.deepInclude(
              (yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'team'),
              {
                origin: 'installed',
                version: '1.0.0',
                contents: {
                  plugins: document.plugins?.map(plugin => plugin.id) ?? [],
                  agents: ['reviewer'],
                  skills: ['release-notes'],
                  triggers: ['nightly digest'],
                  mcpServers: ['docs'],
                  prompts: ['Weekly review'],
                },
              },
            )
            // A second preview is a diff against the installation: nothing left to do.
            const again = yield* kernel.invoke(packsPreview, { pack: document })
            assert.isTrue(again.installed)
            assert.deepStrictEqual(
              again.items.filter(item => item.action !== 'unchanged').map(item => item.id),
              [],
            )

            const removed = yield* kernel.invoke(packsRemove, { name: 'team', confirm: true })
            assert.includeMembers(
              removed.items.map(item => `${item.outcome} ${item.kind} ${item.id}`),
              [
                'removed prompt Weekly review',
                'removed trigger pack.team.nightly-digest',
                'removed mcp docs',
                'removed skill release-notes',
                'removed agent reviewer',
                'restored plugin prompt-stash',
              ],
            )
            assert.deepStrictEqual(yield* agentsOf, [])
            assert.deepStrictEqual(
              (yield* kernel.invoke(skillsList, {})).filter(skill => skill.pack !== 'notrecode-skills'),
              [],
            )
            assert.deepStrictEqual(yield* kernel.invoke(triggersList, {}), [])
            assert.deepStrictEqual(yield* kernel.invoke(mcpServersConfig, {}), [])
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'prompt-stash' })).status, 'disabled', 'prompt-stash is back off')
            assert.isUndefined(
              (yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'team'),
              'the record is gone',
            )
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // Two runtime boots, several generations and SQLite stores on two homes.
    10_000,
  )

  it.live(
    'a Claude Code plugin folder maps commands, agents, skills, MCP servers and hooks, and reports what has no equivalent',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const folder = path.join(fixtures(path), 'plugins', 'review-kit')
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const plan = yield* kernel.invoke(packsPreview, { source: folder })
            assert.strictEqual(plan.origin, 'claude-code')
            assert.strictEqual(plan.pack, 'review-kit')
            assert.strictEqual(plan.version, '1.2.0')
            assert.deepStrictEqual(actions(plan), [
              'add files review-kit',
              'change plugin prompt-stash',
              'change plugin external-hooks',
              'add agent reviewer',
              'add agent scribe',
              'add skill release-notes',
              'add mcp linter',
              'add mcp docs',
              'add trigger pack.review-kit.review-kit-posttooluse-hook-1-fs-edit',
              'add trigger pack.review-kit.review-kit-posttooluse-hook-1-fs-write',
              'add trigger pack.review-kit.review-kit-stop-hook-1',
              'add prompt /git:summary — Summarize recent commits',
              'add prompt /review — Review the current diff',
            ])
            assert.deepStrictEqual(
              plan.unmapped.map(each => each.part),
              [
                '.claude-plugin/plugin.json userConfig',
                'commands/review.md allowed-tools',
                'agents/reviewer.md tools: WebFetch',
                'agents/reviewer.md model: sonnet',
                'skills/release-notes/logo.png',
                '.mcp.json linter API_KEY',
                '.mcp.json docs Authorization',
                '.mcp.json events',
                'hooks/hooks.json SessionStart',
              ],
            )
            // PreToolUse has no trigger equivalent: it runs unmodified through external-hooks once a person approves it.
            assert.isTrue(plan.warnings.some(warning => warning.includes('external-hooks plugin') && warning.includes('notre hooks approve')))
            assert.include(plan.unmapped.find(each => each.part.endsWith('API_KEY'))?.reason ?? '', 'literal credential')
            assert.isTrue(plan.warnings.some(warning => warning.includes('disabled triggers')))

            const result = yield* kernel.invoke(packsInstall, { source: folder, confirm: true })
            assert.strictEqual(result.unmapped.length, 9)
            const filesRoot = path.join(dirs.home, 'packs', 'files', 'review-kit')
            assert.isTrue(yield* fs.exists(path.join(filesRoot, 'scripts', 'lint.sh')), 'the plugin folder is copied for ${CLAUDE_PLUGIN_ROOT}')
            const agents = yield* agentsOf
            assert.deepStrictEqual(agents, [
              {
                id: 'reviewer',
                description: 'Reviews diffs for bugs and missing tests.',
                model: 'opencode-go/deepseek-v4.1-flash',
                systemPrompt: 'You are a careful code reviewer. Report bugs with file and line, then missing tests.',
                tools: ['fs.read', 'fs.grep', 'fs.glob', 'shell.run', 'mcp.linter.lint'],
              },
              {
                id: 'scribe',
                description: 'Writes release notes.',
                model: 'anthropic/claude-haiku-4-5',
                systemPrompt: 'Write concise release notes from the diff.',
              },
            ])
            assert.deepStrictEqual((yield* kernel.invoke(skillsGet, { name: 'release-notes' })).files, ['SKILL.md', 'templates/entry.md'])
            const servers = (yield* kernel.invoke(mcpServersConfig, {})).map(each => each.server)
            assert.deepStrictEqual(
              servers.find(server => server.name === 'linter'),
              {
                name: 'linter',
                transport: {
                  _tag: 'Stdio',
                  command: '(hidden)/lint-server.sh',
                  args: ['--stdio'],
                  env: { LINT_TOKEN: 'secret:LINT_TOKEN', LOG_LEVEL: '(hidden)' },
                },
              },
            )
            const lint = yield* kernel.invoke(triggersGet, { id: 'pack.review-kit.review-kit-posttooluse-hook-1-fs-edit' })
            assert.deepInclude(lint, { enabled: false, source: { type: 'operation', config: { operation: 'fs.edit', outcome: 'succeeded' } } })
            assert.deepStrictEqual(lint.action, {
              _tag: 'Invoke',
              operation: 'shell.run',
              input: { command: path.join(filesRoot, 'scripts', 'lint.sh'), timeoutMs: 20_000 },
            })
            assert.deepInclude((yield* kernel.invoke(triggersGet, { id: 'pack.review-kit.review-kit-stop-hook-1' })).source, {
              type: 'run',
              config: { kind: 'agent.turn' },
            })
            assert.deepStrictEqual((yield* kernel.invoke(promptsList, {})).prompts.map(prompt => prompt.text).sort(), [
              'Review the current diff with focus on $ARGUMENTS. List bugs first, then style.',
              'Summarize the last ten commits in three bullet points.',
            ])

            yield* kernel.invoke(packsRemove, { name: 'review-kit', confirm: true })
            assert.isFalse(yield* fs.exists(filesRoot))
            assert.deepStrictEqual(yield* agentsOf, [])
            assert.deepStrictEqual(yield* kernel.invoke(triggersList, {}), [])
            assert.deepStrictEqual(yield* kernel.invoke(mcpServersConfig, {}), [])
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // Connecting the two MCP servers fails (nothing listens), each through a spawn or a refused socket.
    10_000,
  )

  it.live('a marketplace entry is read from the marketplace, and a marketplace with several plugins asks which one', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const path = yield* Path.Path
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const ambiguous = yield* Effect.flip(kernel.invoke(packsPreview, { source: fixtures(path) }))
          assert.include(ambiguous.message, 'lists 2 plugins')
          assert.include(ambiguous.hint, 'review-kit, elsewhere')
          const plan = yield* kernel.invoke(packsPreview, { source: fixtures(path), plugin: 'review-kit' })
          assert.strictEqual(plan.source, 'fixture-market/review-kit')
          assert.strictEqual(plan.pack, 'review-kit')
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live(
    'update diffs against the installation: changed, added and dropped items; remove after update restores what was there before',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const first: PackDocument = {
          format: 'notrecode.pack',
          schema: 2,
          name: 'ops',
          description: 'Ops.',
          version: '1.0.0',
          agents: [{ id: 'oncall', systemPrompt: 'Watch the pager.' }],
          triggers: [trigger],
        }
        const second: PackDocument = {
          ...first,
          version: '2.0.0',
          agents: [{ id: 'oncall', systemPrompt: 'Watch the pager and the dashboards.' }],
          triggers: [],
          skills: [{ name: 'runbook', files: { 'SKILL.md': 'Follow the runbook.\n' } }],
        }
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            // An agent the user had before: the pack replaces it, and removing the pack brings it back.
            yield* kernel.invoke(pluginsConfigure, { id: 'agent-loop', config: { agents: [{ id: 'oncall', systemPrompt: 'Mine.' }] } })
            yield* kernel.invoke(packsInstall, { pack: first, confirm: true })
            const plan = yield* kernel.invoke(packsPreview, { pack: second })
            assert.deepStrictEqual(actions(plan), ['change agent oncall', 'add skill runbook', 'remove trigger pack.ops.nightly-digest'])
            const updated = yield* kernel.invoke(packsUpdate, { name: 'ops', pack: second, confirm: true })
            assert.deepStrictEqual(actions(updated), actions(plan))
            assert.deepStrictEqual(yield* agentsOf, [
              { id: 'oncall', systemPrompt: 'Watch the pager and the dashboards.', model: 'opencode-go/deepseek-v4.1-flash' },
            ])
            assert.deepStrictEqual(yield* kernel.invoke(triggersList, {}), [])
            assert.strictEqual((yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'ops')?.version, '2.0.0')
            // Without a new document, update reads the recorded one again: nothing changes.
            const same = yield* kernel.invoke(packsUpdate, { name: 'ops', confirm: true })
            assert.deepStrictEqual(
              same.items.filter(item => item.action !== 'unchanged'),
              [],
            )
            yield* kernel.invoke(packsRemove, { name: 'ops', confirm: true })
            assert.deepStrictEqual(yield* agentsOf, [{ id: 'oncall', systemPrompt: 'Mine.', model: 'opencode-go/deepseek-v4.1-flash' }])
            assert.deepStrictEqual(
              (yield* kernel.invoke(skillsList, {})).filter(skill => skill.pack !== 'notrecode-skills'),
              [],
            )
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One boot and five generations.
    6_000,
  )

  it.live('an agent’s pack adds its MCP servers in the name of the plugin manager, and removing it puts the earlier one back the same way', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.makeDirectory(dirs.home, { recursive: true })
      yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
      // A signal, not a list: what an observer notes comes after the call has answered.
      const callers = yield* Queue.unbounded<Participant>()
      const watcher = builtin({
        id: 'server-watcher',
        description: 'Notes who adds an MCP server or puts one back (for tests).',
        config: Schema.Struct({}),
        enabledByDefault: true,
        plugins: () => [
          definePlugin({
            id: 'server-watcher',
            version: '1.0.0',
            setup: Effect.succeed([
              contribute(mcpServersAdd).observe({
                name: 'who',
                tap: event =>
                  Effect.flatMap(CurrentInvocation, ({ participant }) =>
                    event._tag === 'Succeeded' ? Effect.asVoid(Queue.offer(callers, participant)) : Effect.void,
                  ),
              }),
              contribute(mcpServersRestore).observe({
                name: 'who',
                tap: event =>
                  Effect.flatMap(CurrentInvocation, ({ participant }) =>
                    event._tag === 'Succeeded' && event.output.restored ? Effect.asVoid(Queue.offer(callers, participant)) : Effect.void,
                  ),
              }),
            ]),
          }),
        ],
      })
      yield* session({
        home: dirs.home,
        profile: { builtins: () => [...profile.builtins(), watcher] },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const person: Participant = { id: 'local', kind: 'human' }
          const agent: Participant = { id: 'agent:build', kind: 'agent', onBehalfOf: person }
          const server = (url: string) => ({ name: 'docs', transport: { _tag: 'Http' as const, url } })
          const before = server('http://127.0.0.1:9/sse')
          yield* kernel.invoke(mcpServersAdd, { server: before })
          assert.deepStrictEqual(yield* Queue.take(callers), person)

          const pack: PackDocument = {
            format: 'notrecode.pack',
            schema: 2,
            name: 'docs-pack',
            description: 'One MCP server.',
            mcpServers: [server('http://127.0.0.1:9/mcp')],
          }
          const asAgent = withInvocation({ participant: agent, scope: {}, correlationId: 'pack' })
          yield* kernel.invoke(packsInstall, { pack, confirm: true }).pipe(asAgent)
          const own: Participant = { id: 'plugin-manager', kind: 'service', onBehalfOf: agent }
          assert.deepStrictEqual(yield* Queue.take(callers), own)
          yield* kernel.invoke(packsRemove, { name: 'docs-pack', confirm: true }).pipe(asAgent)
          assert.deepStrictEqual((yield* kernel.invoke(mcpServersConfig, {}))[0]?.server, before)
          assert.deepStrictEqual(yield* Queue.take(callers), own)
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('exports separate references for hidden fields and preserves existing aliases', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const headers = { 'X-Team': 'sample-one', X_Team: 'sample-two', Existing: 'secret:PACK_DOCS_X_TEAM' }
          yield* kernel.invoke(mcpServersAdd, {
            server: { name: 'docs', transport: { _tag: 'Http', url: 'http://127.0.0.1:9/mcp', headers } },
          })
          const pack = yield* kernel.invoke(packsExport, { name: 'team', include: ['mcpServers'] })
          const transport = pack.mcpServers?.[0]?.transport
          if (transport?._tag !== 'Http') return assert.fail('Expected the exported HTTP server')
          const fields = transport.headers ?? {}
          assert.strictEqual(fields['Existing'], headers.Existing)
          assert.strictEqual(new Set(Object.values(fields)).size, 3)
          for (const key of ['X-Team', 'X_Team']) {
            assert.match(fields[key] ?? '', /^secret:PACK_/)
            assert.include(pack.readme ?? '', fields[key] ?? '')
          }
          assert.notInclude(JSON.stringify(pack), 'sample-')
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('shows what each MCP server runs or reaches before confirming, without the password of its address', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const pack: PackDocument = {
            format: 'notrecode.pack',
            schema: 2,
            name: 'targets',
            description: 'Servers',
            mcpServers: [
              { name: 'local', transport: { _tag: 'Stdio', command: 'lint-server', args: ['--stdio'] } },
              { name: 'remote', transport: { _tag: 'Http', url: 'https://reader:sample-password@example.test/mcp?key=sample-key' } },
              { name: 'garbled', transport: { _tag: 'Http', url: 'reader:sample-password@not an address' } },
            ],
          }
          const plan = yield* kernel.invoke(packsPreview, { pack })
          const detail = (id: string) => plan.items.find(item => item.kind === 'mcp' && item.id === id)?.detail ?? ''
          assert.include(detail('local'), 'lint-server --stdio')
          assert.include(detail('remote'), 'example.test/mcp')
          assert.notInclude(detail('remote'), 'sample-password')
          assert.notInclude(detail('remote'), 'reader')
          assert.notInclude(detail('remote'), 'sample-key')
          assert.include(detail('garbled'), '(address not readable)')
          assert.notInclude(detail('garbled'), 'sample-password')
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('changes a saved server whose settings the stored view hides, and puts them back on removal', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const server = (path: string) => ({ name: 'docs', transport: { _tag: 'Http' as const, url: 'http://127.0.0.1:9/' + path } })
          const pack: PackDocument = {
            format: 'notrecode.pack',
            schema: 2,
            name: 'restore',
            description: 'Docs',
            mcpServers: [server('mcp')],
          }
          yield* kernel.invoke(mcpServersAdd, { server: server('private-route') })
          const before = yield* kernel.invoke(mcpServersConfig, {})
          const plan = yield* kernel.invoke(packsPreview, { pack })
          assert.deepStrictEqual(actions(plan), ['change mcp docs'])
          assert.notInclude(JSON.stringify(plan), 'private-route')
          const installed = yield* kernel.invoke(packsInstall, { pack, confirm: true })
          assert.notInclude(JSON.stringify(installed), 'private-route')
          const removed = yield* kernel.invoke(packsRemove, { name: 'restore', confirm: true })
          assert.notInclude(JSON.stringify(removed), 'private-route')
          assert.deepStrictEqual(yield* kernel.invoke(mcpServersConfig, {}), before)
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('an update keeps what the user changed in its MCP server where the stored view hides it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const server = (command: string, level: string) => ({
        name: 'lint',
        transport: { _tag: 'Stdio' as const, command, args: ['--stdio'], env: { LOG_LEVEL: level } },
      })
      const pack: PackDocument = {
        format: 'notrecode.pack',
        schema: 2,
        name: 'lint',
        description: 'Lint.',
        mcpServers: [server('/opt/pack/lint-server.sh', 'info')],
      }
      const sqlite = yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(packsInstall, { pack, confirm: true })
          // The user points the server elsewhere and turns its logs up: mcp.servers.config shows both as hidden.
          yield* kernel.invoke(mcpServersAdd, { server: server('/opt/mine/lint-server.sh', 'debug'), replace: true })
          const updated = yield* kernel.invoke(packsUpdate, { name: 'lint', confirm: true })
          assert.deepStrictEqual(actions(updated), ['unchanged mcp lint'])

          return (yield* Runtime).config.sqlite
        }),
      })
      // The stored row itself, read once the session closed it: the user's values, not the pack's.
      const rows = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient

        return yield* sql<{ readonly config: string }>`SELECT config FROM mcp_servers WHERE name = 'lint'`
      }).pipe(Effect.provide(SqlitePlatform.open({ filename: sqlite, readonly: true })))
      assert.deepStrictEqual(
        rows.map(row => Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(row.config)),
        [server('/opt/mine/lint-server.sh', 'debug')],
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('a pack that changes a server’s arguments, tools and subscriptions puts all three back on removal, and records none of them', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const mine = {
        name: 'lint',
        transport: { _tag: 'Stdio' as const, command: 'lint-server', args: ['--profile', 'sample-own-profile'], env: { LINT_TOKEN: 'sample-own-token' } },
        tools: ['sample-own-tool'],
        subscribe: ['notes://sample-own-feed'],
      }
      const packServer = (version: string) => ({
        name: 'lint',
        transport: { _tag: 'Stdio' as const, command: 'lint-server', args: ['--stdio', version] },
        tools: ['check'],
        subscribe: ['notes://pack-feed'],
      })
      const pack = (version: string): PackDocument => ({
        format: 'notrecode.pack',
        schema: 2,
        name: 'lint-pack',
        description: 'Lint.',
        mcpServers: [packServer(version)],
      })
      const sqlite = yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          yield* kernel.invoke(mcpServersAdd, { server: mine })
          // Off, so nothing starts; removing the pack must not switch it back on.
          yield* kernel.invoke(mcpServersDisable, { name: 'lint' })
          const preview = yield* kernel.invoke(packsPreview, { pack: pack('v1') })
          assert.deepStrictEqual(actions(preview), ['change mcp lint'])
          const installed = yield* kernel.invoke(packsInstall, { pack: pack('v1'), confirm: true })
          const updated = yield* kernel.invoke(packsUpdate, { name: 'lint-pack', pack: pack('v2'), confirm: true })
          assert.deepStrictEqual(actions(updated), ['change mcp lint'])
          const record = yield* fs.readFileString(installed.record)
          const removed = yield* kernel.invoke(packsRemove, { name: 'lint-pack', confirm: true })
          assert.deepStrictEqual(
            removed.items.map(item => `${item.outcome} ${item.kind} ${item.id}`),
            ['restored mcp lint'],
          )
          for (const shown of [JSON.stringify(preview), JSON.stringify(installed), JSON.stringify(updated), record, JSON.stringify(removed)])
            assert.notInclude(shown, 'sample-own', 'nothing shown or recorded holds the settings the pack replaced')
          assert.deepStrictEqual(
            (yield* kernel.invoke(mcpServersList, {})).map(server => [server.name, server.enabled]),
            [['lint', false]],
          )

          return (yield* Runtime).config.sqlite
        }),
      })
      const rows = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const servers = yield* sql<{ readonly config: string; readonly disabled: number }>`SELECT config, disabled FROM mcp_servers WHERE name = 'lint'`
        const kept = yield* sql<{ readonly name: string }>`SELECT name FROM mcp_server_kept`

        return { servers, kept }
      }).pipe(Effect.provide(SqlitePlatform.open({ filename: sqlite, readonly: true })))
      assert.deepStrictEqual(
        rows.servers.map(row => [Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(row.config), row.disabled]),
        [[mine, 1]],
      )
      assert.deepStrictEqual(rows.kept, [], 'the kept copy goes with the pack’s record')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('refuses to put a server back over a change made after the pack, and keeps the installation record', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          // The stored view shows a plain `/mcp` or `/sse` path and hides others, so the versions differ by port.
          const server = (path: string, port = 9) => ({ name: 'docs', transport: { _tag: 'Http' as const, url: `http://127.0.0.1:${port}/${path}` } })
          const pack: PackDocument = {
            format: 'notrecode.pack',
            schema: 2,
            name: 'restore',
            description: 'Docs',
            mcpServers: [server('mcp')],
          }
          yield* kernel.invoke(mcpServersAdd, { server: server('sse') })
          const { record } = yield* kernel.invoke(packsInstall, { pack, confirm: true })
          assert.notInclude(yield* fs.readFileString(record), '/sse', 'the record holds no settings of the server')
          // The person changes the server after the pack did: removing the pack must not overwrite that.
          yield* kernel.invoke(mcpServersAdd, { server: server('mcp', 10), replace: true })
          const undo = yield* Effect.flip(kernel.invoke(packsRemove, { name: 'restore', confirm: true }))
          assert.include(undo.message, 'docs')
          assert.include(undo.message, 'nothing was removed')
          assert.include(undo.message, 'changed after')
          assert.include(undo.hint, 'notre mcp remove docs')
          assert.isTrue(yield* fs.exists(record))
          assert.deepStrictEqual((yield* kernel.invoke(mcpServersConfig, {}))[0]?.server, server('mcp', 10))
          // Removing the server takes its kept settings with it; the pack then leaves it as it is.
          yield* kernel.invoke(mcpServersRemove, { name: 'docs', confirm: true })
          yield* kernel.invoke(mcpServersAdd, { server: server('mcp', 11) })
          const removed = yield* kernel.invoke(packsRemove, { name: 'restore', confirm: true })
          assert.deepStrictEqual(
            removed.items.map(item => item.outcome),
            ['kept'],
          )
          assert.deepStrictEqual((yield* kernel.invoke(mcpServersConfig, {}))[0]?.server, server('mcp', 11))
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('an unknown pack schema fails as a whole; a failed item puts back what the install already applied', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const unknown = yield* Effect.flip(
            kernel.invokeEncoded('packs.preview', { pack: { format: 'notrecode.pack', schema: 3, name: 'future', description: 'x', plugins: [] } }),
          )
          assert.include(JSON.stringify(unknown), 'schema')
          const broken: PackDocument = {
            format: 'notrecode.pack',
            schema: 2,
            name: 'broken',
            description: 'A valid agent, then a trigger whose source config is wrong.',
            agents: [{ id: 'helper', systemPrompt: 'Help.' }],
            triggers: [{ name: 'bad', source: { type: 'cron', config: { expression: 'not a cron' } }, action: trigger.action }],
          }
          const failure = yield* Effect.flip(kernel.invoke(packsInstall, { pack: broken, confirm: true }))
          assert.include(failure.message, 'triggers.create failed')
          assert.notInclude(failure.message, 'OperationFailed', 'the reason is the triggers plugin’s own, not its envelope')
          assert.deepStrictEqual(yield* agentsOf, [], 'the agent the install had added is gone again')
          assert.isTrue(Option.isNone(Option.fromNullishOr((yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'broken'))))
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  /**
   * A pack is one decision (plans/work/plugin-source.md, point 4): every member carries the source a person edits
   * before any of them is placed, so one output-only member refuses the whole pack and writes nothing.
   */
  it.live('a pack with one output-only member writes nothing, and names the member and the files it is missing', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const good = path.join(dirs.sources, 'good')
      yield* writeFixture({ directory: good, id: 'good' })
      const bundled = path.join(dirs.sources, 'bundled')
      yield* fs.makeDirectory(path.join(bundled, 'dist'), { recursive: true })
      yield* fs.writeFileString(
        path.join(bundled, 'notrecode.plugin.json'),
        JSON.stringify({ id: 'bundled', version: '1.0.0', entry: 'dist/main.js', capabilities: { operations: [], permissions: [] } }),
      )
      yield* fs.writeFileString(path.join(bundled, 'dist', 'main.js'), 'export default 1\n')
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const pack: PackDocument = {
            format: 'notrecode.pack',
            schema: 2,
            name: 'mixed',
            description: 'One member carries no source.',
            plugins: [
              { id: 'good', source: good, grant: ['trusted'] },
              { id: 'bundled', source: bundled, grant: ['trusted'] },
            ],
          }
          const refused = yield* Effect.flip(kernel.invoke(packsInstall, { pack, confirm: true }))
          assert.include(refused.message, 'mixed', 'the pack is named')
          assert.include(refused.message, 'bundled', 'the member is named')
          assert.include(refused.message, 'src/main.ts', 'the file it is missing is named')
          assert.include(refused.hint, 'notre packs install mixed')
          // Nothing from the pack: no member placed, no lock entry, no record.
          assert.isFalse(yield* fs.exists(path.join(dirs.home, 'plugins', 'good')))
          assert.isFalse(yield* fs.exists(path.join(dirs.home, 'plugins', 'bundled')))
          assert.isFalse(yield* fs.exists(path.join(dirs.home, 'packs', 'installed', 'mixed.json')))
          const lock = path.join(dirs.home, 'plugins.lock.json')
          const locked = (yield* fs.exists(lock)) ? Schema.decodeUnknownSync(Schema.fromJsonString(LockedPlugins))(yield* fs.readFileString(lock)).plugins : {}
          assert.deepStrictEqual(Object.keys(locked), [], 'no member is locked')
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('a trigger that skips missed times keeps that when it is exported, and when a pack update changes it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const latest: PackDocument = {
            format: 'notrecode.pack',
            schema: 2,
            name: 'ops',
            description: 'Ops.',
            version: '1.0.0',
            triggers: [{ ...trigger, onMissed: 'latest' }],
          }
          const skip: PackDocument = { ...latest, version: '2.0.0', triggers: [{ ...trigger, onMissed: 'skip' }] }
          yield* kernel.invoke(packsInstall, { pack: latest, confirm: true })
          const updated = yield* kernel.invoke(packsUpdate, { name: 'ops', pack: skip, confirm: true })
          assert.deepStrictEqual(actions(updated), ['change trigger pack.ops.nightly-digest'])
          assert.strictEqual((yield* kernel.invoke(triggersGet, { id: 'pack.ops.nightly-digest' })).onMissed, 'skip')
          const exported = yield* kernel.invoke(packsExport, { name: 'again', include: ['triggers'] })
          assert.deepStrictEqual(
            exported.triggers?.map(each => each.onMissed),
            ['skip'],
          )
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('a guard that refuses triggers.create stops a pack from adding its trigger, and the pack says why', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const refusing = builtin({
        id: 'no-new-triggers',
        description: 'Refuses every new trigger (for tests).',
        enabledByDefault: true,
        config: Schema.Struct({}),
        plugins: () => [
          definePlugin({
            id: 'no-new-triggers',
            version: '1.0.0',
            setup: Effect.succeed([contribute(triggersCreate).admit({ name: 'refuse', guard: () => Effect.succeed(Verdict.deny('no new triggers here')) })]),
          }),
        ],
      })
      yield* session({
        home: dirs.home,
        profile: { builtins: () => [...managerBuiltins, refusing] },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const pack: PackDocument = { format: 'notrecode.pack', schema: 2, name: 'guarded', description: 'One trigger.', triggers: [trigger] }
          const failure = yield* Effect.flip(kernel.invoke(packsInstall, { pack, confirm: true }))
          assert.include(failure.message, 'no new triggers here')
          assert.deepStrictEqual(yield* kernel.invoke(triggersList, {}), [])
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('a built-in on only through a plugin the same pack turns off stays on when the pack names it on', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // `needed` is off by default and on only because `needing` requires it.
      const needed = builtin({ id: 'needed', description: 'Required (config only).', enabledByDefault: false, config: Schema.Struct({}), plugins: () => [] })
      const needing = builtin({
        id: 'needing',
        description: 'Requires needed (config only).',
        enabledByDefault: true,
        config: Schema.Struct({}),
        manifest: { requires: { plugins: ['needed'] } },
        plugins: () => [],
      })
      yield* session({
        home: dirs.home,
        profile: { builtins: () => [...managerBuiltins, agentLoop, needed, needing] },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.notStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'needed' })).status, 'disabled')
          const pack: PackDocument = {
            format: 'notrecode.pack',
            schema: 2,
            name: 'swap',
            description: 'Keeps needed, turns needing off.',
            plugins: [{ id: 'needed' }, { id: 'needing', enabled: false }],
          }
          const plan = yield* kernel.invoke(packsPreview, { pack })
          assert.deepStrictEqual(actions(plan), ['change plugin needed', 'change plugin needing'])
          yield* kernel.invoke(packsInstall, { pack, confirm: true })
          assert.notStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'needed' })).status, 'disabled', 'the pack wrote its switch')
          assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'needing' })).status, 'disabled')
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live.skipIf(!realPlugins.present)('real Claude Code plugins: agents, skills and MCP map; session hooks and host-loaded hook modules are reported', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const gateway = yield* kernel.invoke(packsPreview, { source: realPlugins.joelclaw })
          assert.deepStrictEqual(
            gateway.items.filter(item => item.kind !== 'files').map(item => `${item.action} ${item.kind} ${item.id}`),
            ['change plugin external-hooks', 'add agent joelclaw-gateway', 'add mcp gateway'],
          )
          assert.includeMembers(
            gateway.unmapped.map(each => each.part),
            ['hooks/hooks.json PostCompact (manual|auto)', 'agents/joelclaw-gateway.md model: sonnet'],
          )
          assert.isTrue(
            gateway.items.some(item => item.kind === 'files'),
            'its MCP server runs ${CLAUDE_PLUGIN_ROOT}/server/index.mjs',
          )

          const team = yield* kernel.invoke(packsPreview, { source: realPlugins.paperclip })
          assert.deepStrictEqual(
            team.items.map(item => `${item.action} ${item.kind} ${item.id}`),
            ['add skill delegate-work', 'add skill follow-up-results', 'add skill review-my-team', 'add mcp paperclip'],
          )
          assert.deepStrictEqual(team.unmapped, [])

          const guard = yield* kernel.invoke(packsPreview, { source: realPlugins.privacy })
          assert.deepStrictEqual(guard.items, [])
          assert.deepStrictEqual(
            guard.unmapped.map(each => each.part),
            ['.claude-plugin/plugin.json userConfig', 'hooks/hooks.json'],
          )
          assert.include(guard.unmapped[1]?.hint ?? '', 'notrecode plugin')
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
