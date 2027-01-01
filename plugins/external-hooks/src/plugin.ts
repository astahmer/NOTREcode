import { contribute, contributeEach, type EachContribution } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import { type Migration, migrate } from '@notrecode/storage'
import { Clock, Effect, FileSystem, Path, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { type ExternalHooksSettings, HooksFailure, hooksApprove, hooksHistory, hooksList, hooksRevoke, operations } from './contracts.ts'
import { ClaudeHooks, HooksFile, unsupportedEvents } from './format.ts'
import { type ActiveHook, approvalWaitOperations, HookContributions, type HistoryEntry, type HookRuntime } from './hooks.ts'
import { runHook } from './runner.ts'

export interface ExternalHooksPluginOptions {
  readonly home: string
  /** The project whose hook files load while it is trusted; also the hooks' working directory. `null`: the home. */
  readonly project: string | null
  readonly projectTrusted?: Effect.Effect<boolean>
  readonly settings?: ExternalHooksSettings
  /** Claude Code's home (`~/.claude`, or `$CLAUDE_CONFIG_DIR`). Default: resolved from the environment. `null`: no user file. */
  readonly claudeHome?: string | null
}

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-hook-approvals',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE external_hook_approvals (id TEXT PRIMARY KEY, approved_by TEXT NOT NULL, approved_at INTEGER NOT NULL)`),
    ),
  },
]

interface FileSpec {
  readonly path: string
  /** Handlers already decoded (the `hooks` setting) instead of a file to read. */
  readonly inline?: HooksFile
  readonly scope: 'installation' | 'project' | 'user'
  /** The installation's own `hooks.json` is written by the person who runs notrecode: its handlers need no approval. */
  readonly preapproved: boolean
}

interface Listed {
  readonly id: string
  readonly event: string
  readonly matcher: string
  readonly command: string
  readonly timeoutSeconds: number
  readonly async: boolean
  readonly onFailure: 'continue' | 'block'
  readonly source: string
  readonly scope: 'installation' | 'project' | 'user'
  readonly status: 'active' | 'pending' | 'unsupported' | 'untrusted'
  readonly why?: string
}

const decodeHooks = Schema.decodeUnknownEffect(Schema.fromJsonString(HooksFile))

const failure = (message: string, hint: string) => new HooksFailure({ message, hint })

const exposures = exposeTools({
  name: 'external-hooks',
  entries: [
    {
      _tag: 'Tool' as const,
      operation: hooksList.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: 'hooks',
            lines: [
              '{id}  {status|pad:11} {event} {matcher|default:*} → {operations|join:, |default:no loaded operation} ({phases|join:+|default:-})',
              '    {command}',
              '    on failure: {onFailure}',
              '    from {source}',
              '[[    {why}]]',
            ],
            empty:
              'No hooks: add them to <home>/hooks.json, or set plugins.builtin.external-hooks.config.sources to read .claude/settings.json or .codex/hooks.json.',
          },
          { each: 'sources', lines: ['[[{why|guard}{path}: {why}]]'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: hooksHistory.id,
      render: {
        _tag: 'Table' as const,
        rows: 'runs',
        columns: [
          { label: 'AT', value: '{at|time}' },
          { label: 'HOOK', value: '{hook}' },
          { label: 'EVENT', value: '{event}' },
          { label: 'OPERATION', value: '{operation}' },
          { label: 'EXIT', value: '{exitCode|default:-}' },
          { label: 'OUTCOME', value: '{outcome}' },
          { label: 'REASON', value: '{reason|default:}' },
        ],
        empty: 'No hook has run in this process yet.',
      },
    },
    {
      _tag: 'Tool' as const,
      operation: hooksApprove.id,
      destructive: true,
      cli: { positional: ['ids'] },
      render: { _tag: 'Text' as const, lines: ['approved {approved|join:, } · generation {generation}'] },
    },
    {
      _tag: 'Tool' as const,
      operation: hooksRevoke.id,
      cli: { positional: ['ids'] },
      render: { _tag: 'Text' as const, lines: ['revoked {revoked|join:, } · generation {generation}'] },
    },
  ],
})

/**
 * External hooks (plan 01 §External hooks): Claude Code / Codex `hooks.json` handlers become typed contributions, so
 * existing hooks run unmodified (same stdin JSON, exit code 2 blocks, the same JSON output) and still get ordering,
 * conflict errors and `operations.explain`. A handler runs a shell command, so every one outside the installation's own
 * `hooks.json` waits for a person's `hooks.approve`, pinned to its content.
 */
export const externalHooksPlugin = (options: ExternalHooksPluginOptions) => {
  // Kept across generations (the same plugin object is rebuilt on refresh), newest last.
  const history: Array<HistoryEntry> = []
  const rewrites = HookContributions.rewriteCache()
  return definePlugin({
    id: 'external-hooks',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      yield* migrate({ plugin: 'external-hooks', migrations })
      const settings = options.settings ?? {}
      const kinds = new Set(settings.sources ?? ['notrecode'])
      const defaultTimeout = settings.timeoutSeconds ?? 60
      const cwd = options.project ?? options.home
      const trusted = options.project === null ? true : yield* options.projectTrusted ?? Effect.succeed(true)

      const files: Array<FileSpec> = []
      if (kinds.has('notrecode')) {
        files.push({ path: path.join(options.home, 'hooks.json'), scope: 'installation', preapproved: true })
        const directory = path.join(options.home, 'hooks')
        const names = (yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))).filter(name => name.endsWith('.json')).sort()
        for (const name of names) files.push({ path: path.join(directory, name), scope: 'installation', preapproved: false })
      }
      if (kinds.has('claude')) {
        const claudeHome =
          options.claudeHome !== undefined
            ? options.claudeHome
            : yield* Effect.gen(function* () {
                const env = yield* InstallationDirectories.environment
                // Claude Code's home is `$CLAUDE_CONFIG_DIR`, else `$HOME/.claude` (`USERPROFILE` on Windows): the layout
                // family does not change it, so it is read without asking the host for its platform.

                return InstallationDirectories.harnessesOf({ env, platform: 'linux', path }).claude ?? null
              }).pipe(Effect.orElseSucceed(() => null))
        // Claude Code reads one user-level file, `~/.claude/settings.json`; `settings.local.json` is project-only.
        if (claudeHome !== null) files.push({ path: path.join(claudeHome, 'settings.json'), scope: 'user', preapproved: false })
      }
      if (options.project !== null) {
        if (kinds.has('notrecode')) files.push({ path: path.join(options.project, '.notrecode', 'hooks.json'), scope: 'project', preapproved: false })
        if (kinds.has('claude'))
          for (const name of ['settings.json', 'settings.local.json'])
            files.push({ path: path.join(options.project, '.claude', name), scope: 'project', preapproved: false })
        if (kinds.has('codex')) files.push({ path: path.join(options.project, '.codex', 'hooks.json'), scope: 'project', preapproved: false })
      }

      if (settings.hooks !== undefined)
        files.push({ path: 'config plugins.builtin.external-hooks.config.hooks', scope: 'installation', preapproved: false, inline: { hooks: settings.hooks } })

      const approvedIds = new Set((yield* sql<{ readonly id: string }>`SELECT id FROM external_hook_approvals`).map(row => row.id))
      const sources: Array<{ readonly path: string; readonly loaded: boolean; readonly why?: string }> = []
      const listed: Array<Listed> = []
      type Read =
        | { readonly file: FileSpec; readonly state: 'missing' }
        | { readonly file: FileSpec; readonly state: 'untrusted' }
        | { readonly file: FileSpec; readonly state: 'invalid'; readonly why: string }
        | { readonly file: FileSpec; readonly state: 'loaded'; readonly hooks: HooksFile }
      const readFile = (file: FileSpec) =>
        Effect.gen(function* () {
          if (file.inline !== undefined) return { file, state: 'loaded', hooks: file.inline } satisfies Read
          if (!(yield* fs.exists(file.path).pipe(Effect.orElseSucceed(() => false)))) return { file, state: 'missing' } satisfies Read
          if (file.scope === 'project' && !trusted) return { file, state: 'untrusted' } satisfies Read
          const decoded = yield* Effect.result(Effect.flatMap(fs.readFileString(file.path), decodeHooks))

          return decoded._tag === 'Failure'
            ? ({ file, state: 'invalid', why: decoded.failure.message } satisfies Read)
            : ({ file, state: 'loaded', hooks: decoded.success } satisfies Read)
        })
      const read: ReadonlyArray<Read> = yield* Effect.forEach(files, readFile)
      for (const entry of read) {
        const file = entry.file
        if (entry.state === 'missing') continue
        if (entry.state === 'untrusted') {
          sources.push({ path: file.path, loaded: false, why: 'the project is not trusted: notre trust grant loads its hooks' })
          continue
        }
        if (entry.state === 'invalid') {
          sources.push({
            path: file.path,
            loaded: false,
            why: `not a hooks file (an object with "hooks": { "<Event>": [{ "matcher", "hooks": [...] }] }): ${entry.why}`,
          })
          continue
        }
        sources.push({ path: file.path, loaded: true })
        for (const [event, groups] of Object.entries(entry.hooks.hooks ?? {})) {
          for (const group of groups) {
            for (const handler of group.hooks) {
              const matcher = group.matcher ?? ''
              const command = handler.command ?? ''
              const id = ClaudeHooks.hookIdOf({ source: file.path, event, matcher, command, timeout: handler.timeout })
              const base = {
                id,
                event,
                matcher,
                command,
                timeoutSeconds: handler.timeout ?? defaultTimeout,
                async: handler.async === true,
                onFailure: handler.onFailure ?? 'continue',
                source: file.path,
                scope: file.scope,
              }
              if (handler.type !== 'command') {
                listed.push({
                  ...base,
                  status: 'unsupported',
                  why: `a "${handler.type}" handler is not run: notrecode runs command handlers only (HTTP, MCP-tool, prompt and agent handlers stay unsupported)`,
                })
                continue
              }
              if (command === '') {
                listed.push({ ...base, status: 'unsupported', why: 'a command handler has no command' })
                continue
              }
              if (!ClaudeHooks.isHookEvent(event)) {
                listed.push({ ...base, status: 'unsupported', why: unsupportedEvents[event] ?? `notrecode has no ${event} seam` })
                continue
              }
              const approved = file.preapproved || approvedIds.has(id)
              listed.push(
                approved
                  ? { ...base, status: 'active' }
                  : { ...base, status: 'pending', why: `runs a command: a person approves it with notre hooks approve ${id}` },
              )
            }
          }
        }
      }

      const runtime: HookRuntime = {
        cwd,
        participants: settings.participants ?? 'agents',
        rewrites,
        run: (hook, payload) =>
          runHook({ spawner, command: hook.command, cwd, payload, timeoutMs: hook.timeoutMs }).pipe(
            Effect.withSpan('external hook run', { attributes: { hook: hook.id, event: hook.event } }),
          ),
        record: entry =>
          Effect.sync(() => {
            history.push(entry)
            if (history.length > 200) history.splice(0, history.length - 200)
          }),
      }
      const active: Array<ActiveHook> = listed.flatMap(each =>
        each.status === 'active' && ClaudeHooks.isHookEvent(each.event)
          ? [
              {
                id: each.id,
                event: each.event,
                matcher: each.matcher,
                command: each.command,
                timeoutMs: each.timeoutSeconds * 1000,
                async: each.async,
                onFailure: each.onFailure,
                source: each.source,
              },
            ]
          : [],
      )
      // The same handler listed by two files (a copied settings file) attaches once.
      const unique = active.filter((hook, index) => active.findIndex(other => other.id === hook.id) === index)
      const hookContributions: ReadonlyArray<EachContribution> = unique.flatMap(hook => HookContributions.of(hook, runtime))

      const operationsFor = (each: Listed, loaded: ReadonlyArray<string>) => {
        if (!ClaudeHooks.isHookEvent(each.event)) return []
        switch (each.event) {
          case 'PreToolUse':
          case 'PostToolUse':
            return loaded.filter(id => ClaudeHooks.matcherSelects(each.matcher, id))
          case 'UserPromptSubmit':
            return loaded.filter(id => id === 'messages.send')
          case 'SessionStart':
            return loaded.filter(id => id === 'threads.create')
          case 'SessionEnd':
            return loaded.filter(id => id === 'threads.archive')
          case 'Stop':
          case 'SubagentStop':
            return loaded.filter(id => id === 'agent.stopCheck')
          case 'PreCompact':
          case 'PostCompact':
            return loaded.filter(id => id === 'context.compact')
          case 'Notification':
            return loaded.filter(id => id === 'questions.ask' || approvalWaitOperations.includes(id))
        }
      }

      const refresh = Effect.flatMap(Kernel, kernel =>
        kernel.refresh({ strict: true }).pipe(
          Effect.map(info => info.id),
          Effect.mapError(error =>
            failure(
              `the hooks were saved but the new generation was rejected: ${error.errors.map(each => each.message).join('; ')}`,
              'notre hooks list shows each hook; revoke the one that conflicts.',
            ),
          ),
        ),
      )
      const storeFailure = (error: { readonly message: string }) =>
        failure(`the hook approvals could not be saved: ${error.message}`, 'Check the database (dataDir) is writable, then retry.')

      return [
        ...hookContributions,
        contribute(hooksList).impl({
          name: 'files',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const loaded = (yield* kernel.operations).map(operation => operation.id).sort()

              return {
                hooks: listed
                  .filter(each => input.status === undefined || each.status === input.status)
                  .map(each => ({
                    id: each.id,
                    event: each.event,
                    matcher: each.matcher,
                    command: each.command,
                    timeoutSeconds: each.timeoutSeconds,
                    onFailure: each.onFailure,
                    source: each.source,
                    scope: each.scope,
                    status: each.status,
                    phases: ClaudeHooks.isHookEvent(each.event) ? HookContributions.phasesOf({ event: each.event, async: each.async }) : [],
                    operations: operationsFor(each, loaded),
                    ...(each.why === undefined ? {} : { why: each.why }),
                  })),
                sources,
              }
            }),
        }),
        contribute(hooksApprove).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const unknown = input.ids.filter(id => !listed.some(each => each.id === id && each.status === 'pending'))
              if (unknown.length > 0)
                return yield* failure(`no pending hook ${unknown.join(', ')}`, 'notre hooks list --status pending lists the hooks waiting for approval.')
              const invocation = yield* CurrentInvocation
              const at = yield* Clock.currentTimeMillis
              const by = `${invocation.participant.kind}:${invocation.participant.id}`
              yield* Effect.forEach(
                input.ids,
                id => sql`INSERT INTO external_hook_approvals (id, approved_by, approved_at) VALUES (${id}, ${by}, ${at}) ON CONFLICT (id) DO NOTHING`,
                { discard: true },
              ).pipe(Effect.mapError(storeFailure))

              return { approved: input.ids, generation: yield* refresh }
            }),
        }),
        contribute(hooksRevoke).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              yield* Effect.forEach(input.ids, id => sql`DELETE FROM external_hook_approvals WHERE id = ${id}`, { discard: true }).pipe(
                Effect.mapError(storeFailure),
              )
              const preapproved = input.ids.filter(id =>
                listed.some(each => each.id === id && files.some(file => file.preapproved && file.path === each.source)),
              )
              if (preapproved.length > 0)
                yield* Effect.logWarning(
                  `hooks ${preapproved.join(', ')} come from the installation's hooks.json and keep running; remove them from that file to stop them`,
                )

              return { revoked: input.ids, generation: yield* refresh }
            }),
        }),
        contribute(hooksHistory).impl({
          name: 'memory',
          strength: 'default',
          run: input => Effect.succeed({ runs: history.slice(-(input.limit ?? 50)).reverse() }),
        }),
        contributeEach({ select: operation => operation.id === exposures.operationId, build: () => exposures.spec }),
      ]
    }),
  })
}
