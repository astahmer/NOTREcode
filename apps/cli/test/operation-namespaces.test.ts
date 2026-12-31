import * as NodeServices from '@effect/platform-node/NodeServices'
import { distributionBuiltins } from '@notrecode/runtime'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { runtimeContracts } from '../src/contracts.ts'
import { capabilities, cliBuiltins } from '../src/profile.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/** `agent-presets` → `agentPresets`: operation ids spell a plugin id in camel case. */
const camel = (id: string) => id.replace(/-([a-z0-9])/gu, (_, letter: string) => letter.toUpperCase())

const namespaceOf = (operationId: string) => operationId.split('.')[0] ?? operationId

/**
 * Namespaces several plugins define operations in on purpose, each with the entries allowed to and why. Any other
 * namespace two entries claim (one is named after it, defines operations in it or declares `<namespace>.*`) is a clash:
 * a generic id such as `tools.list` or `messages.send` that a second plugin would also want, so one of them takes its
 * own prefix or a narrower declared one. The renames are a row of plans/09-decisions.md.
 */
const sharedNamespaces: ReadonlyArray<{ readonly namespace: string; readonly entries: ReadonlyArray<string>; readonly reason: string }> = [
  {
    namespace: 'agent',
    entries: ['agent-loop', 'agent-runtimes', 'ai-accounts', 'delegation'],
    reason: 'the agent loop owns `agent.*`; delegation adds subagents, the runtimes and accounts the external-CLI seam (`agent.external.*`)',
  },
  {
    namespace: 'agents',
    entries: ['agent-loop', 'agent-mail', 'agents'],
    reason: 'agent definitions (loop and catalog) and the mailbox verbs agent mail adds',
  },
  {
    namespace: 'approvals',
    entries: ['runs', 'tools'],
    reason: 'what may run unasked: tools owns the mode (`approvals.getMode`), runs lists what a person allowed and takes it back',
  },
  {
    namespace: 'compute',
    entries: ['compute', 'compute-microvm'],
    reason: 'compute owns the pool; the microVM backend adds its image and probe verbs (`compute.microvm.*`)',
  },
  {
    namespace: 'harness',
    entries: ['ai-accounts', 'host-monitor'],
    reason: 'the harness CLIs: accounts installs and updates them, the host monitor lists their processes',
  },
  {
    namespace: 'installation',
    entries: ['backup', 'doctor', 'plugin-manager'],
    reason: 'the installation as a whole: backup and restore, the health report, versions and updates',
  },
  { namespace: 'machine', entries: ['host-monitor', 'host-open'], reason: 'this machine: what it runs (`machine.metrics`) and what it opens (`machine.open`)' },
  { namespace: 'notifications', entries: ['inbox', 'notification-routing'], reason: 'one notification center: the inbox delivers, routing decides where' },
  { namespace: 'notify', entries: ['inbox', 'notification-routing'], reason: 'the publish seam the inbox owns and routing extends with `notify.route`' },
  { namespace: 'operations', entries: ['compositions', 'runtime'], reason: 'the runtime describes the registry; compositions configures one operation of it' },
  {
    namespace: 'outside-sync',
    entries: ['backlog', 'workstream'],
    reason: 'one list of outside trackers (`outside-sync.sources`): the backlog and the workstream both register theirs and read all of them',
  },
  {
    namespace: 'peers',
    entries: ['federation', 'host-monitor'],
    reason: 'federation owns the peer verbs; the host monitor answers what a peer machine runs (`peers.host.metrics`, `peers.host.processes`)',
  },
  {
    namespace: 'prCockpit',
    entries: ['pr-cockpit', 'pr-cockpit-github'],
    reason: 'pr-cockpit-github implements the PR Cockpit forge host seam (`prCockpit.forge.*`) for GitHub on github.com',
  },
  { namespace: 'presence', entries: ['presence', 'threads'], reason: 'the threads store answers who is in a thread; the presence plugin streams it' },
  { namespace: 'processes', entries: ['processes', 'processes-supervisor'], reason: 'one process table, served in-process or by the supervisor daemon' },
  {
    namespace: 'projects',
    entries: ['projects', 'threads', 'workspace'],
    reason: 'projects are listed by the thread store; the workspace adds their VCS checkouts, and the projects plugin the page that sums one up',
  },
  { namespace: 'runs', entries: ['runs', 'tracing'], reason: 'tracing adds `runs.inspect`, the span view of one run' },
  {
    namespace: 'secrets',
    entries: ['runtime', 'secret-sharing', 'secret-stores', 'secrets'],
    reason: 'one credential noun: references, the stores that hold values, and sharing them',
  },
  {
    namespace: 'threads',
    entries: ['handoff', 'members', 'side-chat', 'thread-notify', 'thread-titles', 'threads'],
    reason: 'thread verbs other plugins add to the thread noun: share, mute, retitle, hand off, side chat',
  },
  {
    namespace: 'tools',
    entries: ['mcp', 'tools'],
    reason: 'the tools entry contributes file and shell tools; mcp serves the tool surface (`tools.list`, `tools.call`) over all of them',
  },
  { namespace: 'ui', entries: ['inspect', 'ui-host'], reason: 'the web shell surface: status items and the element inspector' },
  {
    namespace: 'web',
    entries: ['paired-servers', 'web', 'web-auth', 'web-tools'],
    reason: 'the web channel (open, sign in) and, for now, the agent web tools (`web.fetch`, `web.search`)',
  },
  {
    namespace: 'workspace',
    entries: ['tools', 'workspace'],
    reason:
      'tools defines `workspace.root`, the root the file and shell tools scope to, and `workspace.fileAt`, a file at a commit; the workspace plugin implements both and adds `workspace.readRoots`',
  },
  {
    namespace: 'workstream',
    entries: ['workstream', 'workstream-github'],
    reason: 'workstream-github implements the workstream tracker backend seam (`workstream.backend.*`) for GitHub Issues',
  },
]

interface Declaration {
  readonly entry: string
  /** Its own ids (entry and plugins, camel-cased): the namespaces it owns by name. */
  readonly names: ReadonlySet<string>
  /** The `prefix.*` its manifest declares. */
  readonly declared: ReadonlyArray<string>
  readonly operations: ReadonlyArray<string>
}

/**
 * Every entry the CLI can boot (the runtime's built-ins, the plugin manager, each capability and `config`), plus the
 * operations the CLI serves itself, which no manifest declares: the registry, trust and the secret references.
 */
const declarations = Effect.map(
  Effect.forEach(cliBuiltins({ enabled: new Set(capabilities), scripted: undefined, autoWorkspace: false })(builtinPlugins), entry =>
    Effect.map(Effect.orDie(entry.resolve({})), (plugins): Declaration => ({
      entry: entry.id,
      names: new Set([camel(entry.id), ...plugins.map(plugin => camel(plugin.id))]),
      declared: (entry.manifest?.capabilities?.operations ?? []).filter(pattern => pattern.endsWith('.*')).map(pattern => pattern.slice(0, -2)),
      operations: [...new Set(plugins.flatMap(plugin => (plugin.operations ?? []).map(operation => operation.id)))],
    })),
  ),
  (entries): ReadonlyArray<Declaration> => [
    ...entries,
    { entry: 'runtime', names: new Set(['runtime']), declared: ['operations', 'trust'], operations: runtimeContracts.map(operation => operation.id) },
  ],
)

describe('operation ids are namespaced by the plugin that owns them', () => {
  it.effect(
    "every operation id starts with its plugin's id or a namespace that plugin declares, unless the namespace is an allowed shared one",
    () =>
      Effect.gen(function* () {
        const shared = new Map(sharedNamespaces.map(each => [each.namespace, new Set(each.entries)] as const))
        const offenders = (yield* declarations).flatMap(each =>
          each.operations
            .filter(id => ![...each.names, ...each.declared].some(prefix => id.startsWith(`${prefix}.`)) && !shared.get(namespaceOf(id))?.has(each.entry))
            .map(id => `${id} (${each.entry})`),
        )
        assert.deepStrictEqual(
          offenders.toSorted(),
          [],
          "name the operation after its plugin (`<plugin>.<verb>`), or declare its namespace as `<namespace>.*` in the entry's manifest `capabilities.operations`",
        )
      }),
    // Imports every built-in's contracts once, without running a setup: past 30 s on a lander under load.
    60_000,
  )

  it.effect(
    'a namespace two entries claim is listed as shared, with exactly those entries',
    () =>
      Effect.gen(function* () {
        const claims = new Map<string, Set<string>>()
        const claim = (namespace: string, entry: string) => claims.set(namespace, (claims.get(namespace) ?? new Set()).add(entry))
        for (const each of yield* declarations) {
          for (const name of each.names) claim(name, each.entry)
          for (const prefix of each.declared) claim(namespaceOf(prefix), each.entry)
          for (const id of each.operations) claim(namespaceOf(id), each.entry)
        }
        const clashing = [...claims]
          .filter(([, by]) => by.size > 1)
          .map(([namespace, by]) => ({ namespace, entries: [...by].toSorted() }))
          .toSorted((left, right) => left.namespace.localeCompare(right.namespace))
        assert.deepStrictEqual(
          clashing,
          sharedNamespaces.map(each => ({ namespace: each.namespace, entries: [...each.entries] })),
          'a namespace several plugins claim is a clash unless `sharedNamespaces` lists it with a reason; a listed one nobody shares any more is removed',
        )
      }),
    60_000,
  )
})
