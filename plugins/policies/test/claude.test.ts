import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent as agentCaller } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { approvalsPlugin } from '../../tools-core/src/approvals.ts'
import { ClaudePermissions } from '../src/claude.ts'
import type { PoliciesOptions } from '../src/contracts.ts'
import { policiesCheck, policiesList, policiesPlugin } from '../src/index.ts'

const agent = agentCaller('agent:coder', { scope: { thread: 't1' }, correlationId: 'c1' })

/** Real fixture tools whose ids are the NOTREcode tool ids Claude rules map onto. */
const shellRun = defineOperation({
  id: 'shell.run',
  kind: 'mutation',
  input: Schema.Struct({ command: Schema.String }),
  output: Schema.Struct({ ran: Schema.String }),
})
const fsRead = defineOperation({
  id: 'fs.read',
  kind: 'query',
  input: Schema.Struct({ path: Schema.String }),
  output: Schema.Struct({ content: Schema.String }),
})
const fsEdit = defineOperation({
  id: 'fs.edit',
  kind: 'mutation',
  changesFiles: 'path',
  input: Schema.Struct({ path: Schema.String, edits: Schema.Array(Schema.Struct({ old: Schema.String, new: Schema.String })) }),
  output: Schema.Struct({ path: Schema.String }),
})
const webFetch = defineOperation({
  id: 'web.fetch',
  kind: 'query',
  input: Schema.Struct({ url: Schema.String }),
  output: Schema.Struct({ url: Schema.String }),
})
const mcpSearch = defineOperation({
  id: 'mcp.search.query',
  kind: 'query',
  input: Schema.Struct({ query: Schema.String }),
  output: Schema.Struct({ query: Schema.String }),
})
const fixtureTools = definePlugin({
  id: 'fixture-tools',
  version: '1.0.0',
  operations: [shellRun, fsRead, fsEdit, webFetch, mcpSearch],
  setup: Effect.succeed([
    contribute(shellRun).impl({ name: 'run', run: input => Effect.succeed({ ran: input.command }) }),
    contribute(fsRead).impl({ name: 'read', run: input => Effect.succeed({ content: `content of ${input.path}` }) }),
    contribute(fsEdit).impl({ name: 'edit', run: input => Effect.succeed({ path: input.path }) }),
    contribute(webFetch).impl({ name: 'fetch', run: input => Effect.succeed({ url: input.url }) }),
    contribute(mcpSearch).impl({ name: 'search', run: input => Effect.succeed(input) }),
  ]),
})

interface BootOptions {
  readonly home?: Readonly<Record<string, Schema.Json>>
  readonly project?: Readonly<Record<string, Schema.Json>>
  readonly claudeSettings?: boolean
  readonly trusted?: boolean
  readonly mode?: 'ask' | 'auto-edit' | 'full-access'
  readonly rules?: PoliciesOptions['rules']
}

interface Booted {
  readonly kernel: KernelShape
  readonly home: string
  readonly project: string
}

/** A scratch home and project, real files, real SQLite, approvals and policies: no mocks. */
const withBoot = <A, E>(
  options: BootOptions,
  body: (booted: Booted) => Effect.Effect<A, E>,
): Effect.Effect<A, E | unknown, never> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'policies-claude-' })
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    yield* fs.makeDirectory(home, { recursive: true })
    yield* fs.makeDirectory(project, { recursive: true })
    const writeAll = (base: string, files: Readonly<Record<string, Schema.Json>> | undefined) =>
      Effect.forEach(
        Object.entries(files ?? {}),
        ([relative, content]) =>
          Effect.gen(function* () {
            const target = path.join(base, relative)
            yield* fs.makeDirectory(path.dirname(target), { recursive: true })
            yield* fs.writeFileString(target, typeof content === 'string' ? content : JSON.stringify(content))
          }),
        { concurrency: 1, discard: true },
      )
    yield* writeAll(home, options.home)
    yield* writeAll(project, options.project)
    const database = path.join(root, 'policies.db')
    return yield* Effect.gen(function* () {
      const kernel = yield* makeKernel([
        fixtureTools,
        approvalsPlugin({ defaultMode: options.mode ?? 'ask' }),
        policiesPlugin(
          { claudeSettings: options.claudeSettings ?? true, ...(options.rules === undefined ? {} : { rules: options.rules }) },
          { home, project, projectTrusted: Effect.succeed(options.trusted ?? true) },
        ),
      ])
      return yield* body({ kernel, home, project })
    }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('Claude Code permission rules in policies', () => {
  it.live('setting off ignores ~/.claude/settings.json and the approval mode still asks', () =>
    withBoot(
      {
        claudeSettings: false,
        home: { '.claude/settings.json': { permissions: { allow: ['Bash(npm test *)'] } } },
      },
      ({ kernel }) =>
        Effect.gen(function* () {
          const asked = yield* Effect.flip(kernel.invoke(shellRun, { command: 'npm test' }).pipe(withInvocation(agent)))
          assert.strictEqual(asked._tag, 'ApprovalRequired')
          const listed = yield* kernel.invoke(policiesList, {})
          assert.isUndefined(listed.claude)
          assert.isUndefined(listed.unmapped)
        }),
    ),
  )

  it.live('allow skips the prompt, ask prompts, deny refuses with a recovery hint', () =>
    withBoot(
      {
        home: {
          '.claude/settings.json': {
            permissions: {
              allow: ['Bash(npm test *)'],
              ask: ['Bash(git push *)'],
              deny: ['Bash(rm -rf *)'],
            },
          },
        },
      },
      ({ kernel, home }) =>
        Effect.gen(function* () {
          // The approval mode is ask: without a rule this call would park.
          assert.deepStrictEqual(yield* kernel.invoke(shellRun, { command: 'npm test' }).pipe(withInvocation(agent)), {
            ran: 'npm test',
          })
          assert.deepStrictEqual(yield* kernel.invoke(shellRun, { command: 'npm test --watch' }).pipe(withInvocation(agent)), {
            ran: 'npm test --watch',
          })
          const asked = yield* Effect.flip(kernel.invoke(shellRun, { command: 'npm run build' }).pipe(withInvocation(agent)))
          assert.strictEqual(asked._tag, 'ApprovalRequired')
          const askRule = yield* Effect.flip(kernel.invoke(shellRun, { command: 'git push origin main' }).pipe(withInvocation(agent)))
          assert.strictEqual(askRule._tag, 'ApprovalRequired')
          assert.include(askRule._tag === 'ApprovalRequired' ? askRule.reason : '', 'Policy “claude user: Bash(git push *) → shell.run” requires approval')
          const denied = yield* Effect.flip(kernel.invoke(shellRun, { command: 'rm -rf build' }).pipe(withInvocation(agent)))
          assert.strictEqual(denied._tag, 'OperationDenied')
          assert.include(denied._tag === 'OperationDenied' ? denied.reason : '', 'Denied by policy “claude user: Bash(rm -rf *) → shell.run”')
          assert.include(denied._tag === 'OperationDenied' ? denied.reason : '', 'notre policies list')
          assert.include(denied._tag === 'OperationDenied' ? denied.reason : '', `Claude Code rule in ${home}/.claude/settings.json`)
          const listed = yield* kernel.invoke(policiesList, {})
          assert.deepStrictEqual(
            listed.rules.map(rule => [rule.effect, rule.source, rule.tool]),
            [
              ['deny', 'claude-user', 'shell.run'],
              ['ask', 'claude-user', 'shell.run'],
              ['allow', 'claude-user', 'shell.run'],
            ],
          )
          assert.deepStrictEqual(listed.claude?.files, [`${home}/.claude/settings.json`])
          assert.deepStrictEqual(listed.claude?.defaultMode, null)
        }),
    ),
  )

  it.live('evaluates deny > ask > allow across all matching rules regardless of specificity or order', () =>
    withBoot(
      {
        home: {
          '.claude/settings.json': {
            permissions: {
              allow: ['Bash(git push *)', 'Bash(git status)'],
              ask: ['Bash(git *)'],
              deny: ['Bash(* --force)', 'Bash(git *)'],
            },
          },
        },
      },
      ({ kernel }) =>
        Effect.gen(function* () {
          // A broad deny beats every narrower allow or ask.
          const denied = yield* Effect.flip(kernel.invoke(shellRun, { command: 'git status' }).pipe(withInvocation(agent)))
          assert.strictEqual(denied._tag, 'OperationDenied')
          assert.include(denied._tag === 'OperationDenied' ? denied.reason : '', 'claude user: Bash(git *) → shell.run')
          const force = yield* Effect.flip(kernel.invoke(shellRun, { command: 'git push origin main --force' }).pipe(withInvocation(agent)))
          assert.strictEqual(force._tag, 'OperationDenied')
        }),
    ),
  )

  it.live('ask beats allow when both match a call', () =>
    withBoot(
      {
        home: {
          '.claude/settings.json': {
            permissions: {
              allow: ['Bash(git push *)'],
              ask: ['Bash(git *)'],
            },
          },
        },
      },
      ({ kernel }) =>
        Effect.gen(function* () {
          const asked = yield* Effect.flip(kernel.invoke(shellRun, { command: 'git push origin main' }).pipe(withInvocation(agent)))
          assert.strictEqual(asked._tag, 'ApprovalRequired')
          assert.include(asked._tag === 'ApprovalRequired' ? asked.reason : '', 'Policy “claude user: Bash(git *) → shell.run” requires approval')
        }),
    ),
  )

  it.live('ignores an untrusted project’s .claude settings and reports it, then applies them when trusted', () =>
    withBoot(
      {
        project: {
          '.claude/settings.json': { permissions: { allow: ['Bash(npm test *)'] } },
          '.claude/settings.local.json': { permissions: { deny: ['Read(./.env)'] } },
        },
        trusted: false,
      },
      ({ kernel, project }) =>
        Effect.gen(function* () {
          const asked = yield* Effect.flip(kernel.invoke(shellRun, { command: 'npm test' }).pipe(withInvocation(agent)))
          assert.strictEqual(asked._tag, 'ApprovalRequired')
          const read = yield* kernel.invoke(fsRead, { path: '.env' }).pipe(withInvocation(agent))
          assert.include(read.content, '.env')
          const listed = yield* kernel.invoke(policiesList, {})
          assert.deepStrictEqual(listed.rules, [])
          assert.include(listed.claude?.skipped.map(skip => skip.reason).join('\n') ?? '', 'notre trust')
          assert.include(listed.claude?.skipped.map(skip => skip.path).join('\n') ?? '', `${project}/.claude/settings.json`)
        }),
    ),
  )

  it.live('applies a trusted project’s .claude/settings.json and settings.local.json', () =>
    withBoot(
      {
        project: {
          '.claude/settings.json': { permissions: { allow: ['Bash(npm test *)'] } },
          '.claude/settings.local.json': { permissions: { deny: ['Read(./.env)'] } },
        },
        trusted: true,
      },
      ({ kernel }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* kernel.invoke(shellRun, { command: 'npm test' }).pipe(withInvocation(agent)), { ran: 'npm test' })
          const denied = yield* Effect.flip(kernel.invoke(fsRead, { path: '.env' }).pipe(withInvocation(agent)))
          assert.strictEqual(denied._tag, 'OperationDenied')
          const read = yield* kernel.invoke(fsRead, { path: 'src/app.ts' }).pipe(withInvocation(agent))
          assert.include(read.content, 'src/app.ts')
          const listed = yield* kernel.invoke(policiesList, {})
          assert.deepStrictEqual(
            listed.rules.map(rule => [rule.source, rule.effect, rule.tool]),
            [
              ['claude-project', 'allow', 'shell.run'],
              ['claude-local', 'deny', 'fs.read'],
            ],
          )
        }),
    ),
  )

  it.live('maps Claude rule syntax onto NOTREcode tool ids and reports a rule naming a tool NOTREcode lacks', () =>
    withBoot(
      {
        home: {
          '.claude/settings.json': {
            permissions: {
              allow: [
                'Bash(npm run test:*)',
                'Bash(npm run build)',
                'Read(./src/**)',
                'Edit',
                'WebFetch(domain:example.com)',
                'WebFetch(domain:*.example.org)',
                'TodoWrite',
              ],
              deny: ['mcp__search__query', 'Write(src/generated/**)'],
            },
          },
        },
      },
      ({ kernel }) =>
        Effect.gen(function* () {
          const check = (tool: string, args: Schema.Json) => kernel.invoke(policiesCheck, { tool, arguments: args })
          // Bash: `:*` is a trailing wildcard, an exact rule matches only itself.
          assert.deepInclude(yield* check('shell.run', { command: 'npm run test' }), { verdict: 'allow', rule: 'claude user: Bash(npm run test:*) → shell.run' })
          assert.deepInclude(yield* check('shell.run', { command: 'npm run test --watch' }), {
            verdict: 'allow',
            rule: 'claude user: Bash(npm run test:*) → shell.run',
          })
          assert.deepInclude(yield* check('shell.run', { command: 'npm run build' }), { verdict: 'allow', rule: 'claude user: Bash(npm run build) → shell.run' })
          assert.deepInclude(yield* check('shell.run', { command: 'npm run build --watch' }), { verdict: 'allow', rule: null })
          // Read: a relative path anchored at the project root.
          assert.deepInclude(yield* check('fs.read', { path: 'src/app.ts' }), { verdict: 'allow', rule: 'claude user: Read(./src/**) → fs.read' })
          assert.deepInclude(yield* check('fs.read', { path: 'test/app.ts' }), { verdict: 'allow', rule: null })
          // Edit bare covers every file editor.
          assert.deepInclude(yield* check('fs.edit', { path: 'anything.ts', edits: [] }), { verdict: 'allow', rule: 'claude user: Edit → fs.edit' })
          assert.deepInclude(yield* check('fs.write', { path: 'anything.ts', content: '' }), {
            verdict: 'allow',
            rule: 'claude user: Edit → fs.write',
          })
          assert.deepInclude(yield* check('fs.applyPatch', { patch: '' }), { verdict: 'allow', rule: 'claude user: Edit → fs.applyPatch' })
          // Write with a path matches the path, and does not cover applyPatch.
          assert.deepInclude(yield* check('fs.write', { path: 'src/generated/a.ts', content: '' }), {
            verdict: 'deny',
            rule: 'claude user: Write(src/generated/**) → fs.write',
          })
          assert.deepInclude(yield* check('fs.edit', { path: 'src/generated/a.ts', edits: [] }), {
            verdict: 'deny',
            rule: 'claude user: Write(src/generated/**) → fs.edit',
          })
          // WebFetch: exact domain, wildcard subdomains, case-insensitive hostname.
          assert.deepInclude(yield* check('web.fetch', { url: 'https://example.com/page' }), {
            verdict: 'allow',
            rule: 'claude user: WebFetch(domain:example.com) → web.fetch',
          })
          assert.deepInclude(yield* check('web.fetch', { url: 'https://api.example.com/page' }), { verdict: 'allow', rule: null })
          assert.deepInclude(yield* check('web.fetch', { url: 'https://API.Example.ORG/page' }), {
            verdict: 'allow',
            rule: 'claude user: WebFetch(domain:*.example.org) → web.fetch',
          })
          assert.deepInclude(yield* check('web.fetch', { url: 'https://example.org/page' }), { verdict: 'allow', rule: null })
          // MCP tool ids are mcp.<server>.<tool>.
          assert.deepInclude(yield* check('mcp.search.query', { query: 'x' }), {
            verdict: 'deny',
            rule: 'claude user: mcp__search__query → mcp.search.query',
          })
          const listed = yield* kernel.invoke(policiesList, {})
          assert.deepStrictEqual(
            listed.unmapped?.map(rule => [rule.rule, rule.reason]),
            [['TodoWrite', 'NOTREcode has no tool named `TodoWrite`']],
          )
        }),
    ),
  )

  it.live('dontAsk denies calls that would ask unless an allow rule matches, and leaves reads alone', () =>
    withBoot(
      {
        home: {
          '.claude/settings.json': {
            permissions: {
              defaultMode: 'dontAsk',
              allow: ['Bash(npm test *)'],
              ask: ['Bash(git push *)'],
            },
          },
        },
      },
      ({ kernel }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* kernel.invoke(shellRun, { command: 'npm test' }).pipe(withInvocation(agent)), { ran: 'npm test' })
          const denied = yield* Effect.flip(kernel.invoke(shellRun, { command: 'npm run build' }).pipe(withInvocation(agent)))
          assert.strictEqual(denied._tag, 'OperationDenied')
          assert.include(denied._tag === 'OperationDenied' ? denied.reason : '', 'permissions.defaultMode is dontAsk')
          assert.include(denied._tag === 'OperationDenied' ? denied.reason : '', 'Add an allow rule to .claude/settings.json')
          const askDenied = yield* Effect.flip(kernel.invoke(shellRun, { command: 'git push origin main' }).pipe(withInvocation(agent)))
          assert.strictEqual(askDenied._tag, 'OperationDenied')
          assert.include(askDenied._tag === 'OperationDenied' ? askDenied.reason : '', 'the ask rule “claude user: Bash(git push *) → shell.run”')
          // Reads are not calls that would prompt: they still run.
          const read = yield* kernel.invoke(fsRead, { path: 'src/app.ts' }).pipe(withInvocation(agent))
          assert.include(read.content, 'src/app.ts')
          const listed = yield* kernel.invoke(policiesList, {})
          assert.deepInclude(listed.claude, {
            defaultMode: 'dontAsk',
            mode: 'ask',
            dontAsk: true,
            pending: null,
          })
        }),
    ),
  )

  it('maps defaultMode onto the modes on main now and reports the ones that wait on NOTREcodex', () => {
    assert.deepStrictEqual(ClaudePermissions.mode('default'), { mode: 'ask', dontAsk: false, pending: null })
    assert.deepStrictEqual(ClaudePermissions.mode('manual'), { mode: 'ask', dontAsk: false, pending: null })
    assert.deepStrictEqual(ClaudePermissions.mode('acceptEdits'), { mode: 'auto-edit', dontAsk: false, pending: null })
    assert.deepStrictEqual(ClaudePermissions.mode('bypassPermissions'), { mode: 'full-access', dontAsk: false, pending: null })
    assert.deepStrictEqual(ClaudePermissions.mode('dontAsk'), { mode: 'ask', dontAsk: true, pending: null })
    const plan = ClaudePermissions.mode('plan')
    assert.isNull(plan.mode)
    assert.include(plan.pending ?? '', 'wait')
    assert.include(plan.pending ?? '', 'NOTREcodex')
    const auto = ClaudePermissions.mode('auto')
    assert.isNull(auto.mode)
    assert.include(auto.pending ?? '', 'auto-review')
    assert.include(auto.pending ?? '', 'NOTREcodex')
  })
})
