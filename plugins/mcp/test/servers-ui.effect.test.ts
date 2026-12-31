import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import type { ServerStatus } from '../src/contracts/servers.ts'
import { Effect } from 'effect'
import {
  AskRemoveServer,
  AwaitSignIn,
  LoadAliases,
  LoadConfig,
  LoadServers,
  McpServersMessage,
  McpServersNoDeps,
  OpenSignInPage,
  ReadAnchor,
  ReconnectServer,
  RefreshServers,
  RemoveServer,
  RevealDetails,
  SaveServer,
  StartSignIn,
  SwitchServer,
} from '../src/ui/servers.ts'
import Island, { McpServers } from '../src/ui/servers.ts'
import { mcpServersCommand, mcpServersPopover, mcpServersSettingsSection } from '../src/ui-metadata.ts'

/**
 * MCP servers as dshfiles' quick panel draws them (owner round 35 item 7, `plugins/mcp/README.md`):
 * the servers failed first with one status line and the fix that matches, ⋯ for the details with Edit and Remove, and a
 * footer with Refresh and Add server; Add and Edit push a form whose credentials are `secret:` references and whose Save
 * and connect answers with the connection's result. The same component hangs above the composer (the slot's `anchor`)
 * and sits in Settings › MCP servers. Fixed data here, a real server pool in `islands.system.test.ts`.
 */

const server = (name: string, over: Partial<ServerStatus> = {}): ServerStatus => ({
  name,
  source: 'configured',
  transport: 'stdio',
  target: 'npx -y @modelcontextprotocol/server-filesystem /work',
  state: 'connected',
  error: null,
  problem: null,
  operations: [`mcp.${name}.read_file`, `mcp.${name}.write_file`],
  serverInfo: { name: 'filesystem', version: '1.2.0' },
  enabled: true,
  ...over,
})

const button = (name: string) => HtmlLocator.role('button', { name })
const rowName = (index: number) => Locator.inside(Locator.attr('data-mcp-ref-row', String(index)), Locator.attr('data-mcp-ref-name', ''))
const rowReference = (index: number) => Locator.inside(Locator.attr('data-mcp-ref-row', String(index)), Locator.attr('data-secret-input', 'reference'))
const inRow = (name: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-mcp-server', name), locator)
/** An opened server's own part: on a phone it covers the row, so its fix comes along and the row's is a second match. */
const inDetails = (name: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-mcp-details', name), locator)
/** Drawn in Settings: no composer card to hang from. */
const settings = McpServersMessage.GotAnchor({ anchor: '' })
const loaded = (servers: ReadonlyArray<ServerStatus>) => McpServersMessage.Loaded({ servers: [...servers] })
const github = server('github', {
  transport: 'http',
  target: 'https://example.test/mcp',
  state: 'failed',
  error: 'connect ECONNREFUSED\n  at socket; check the command, URL and secrets, then run mcp.servers.refresh',
  problem: { summary: 'Can’t reach the server', fix: 'retry', detail: 'connect ECONNREFUSED\n  at socket' },
  operations: [],
  serverInfo: null,
})
/** The row's own button: its glyph, name and status line open what it is, in place. */
const opener = (name: string) => inRow(name, Locator.attr('data-mcp-action', 'details'))

describe('MCP servers on Effect UI', () => {
  it.effect('scene: with no server it offers Add server, and never sends a person to a terminal', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(McpServersNoDeps, {})
      s.resolve(ReadAnchor, settings)
        .resolve(LoadServers, loaded([]))
        .expect(Locator.attr('data-mcp-empty', ''))
        .toHaveText('No MCP server yetAdd one to give agents its tools.')
        .expect(button('Add server'))
        .toExist()
        .expect(Locator.attr('data-mcp-hint', ''))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a failed read shows why as an alert, and no empty state claims there is nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(McpServersNoDeps, {})
      s.resolve(ReadAnchor, settings)
        .resolve(LoadServers, McpServersMessage.Failed({ message: 'McpStorageFailure: the servers table could not be read — check the SQLite file' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('McpStorageFailure: the servers table could not be read — check the SQLite file')
        .expect(Locator.attr('data-mcp-empty', ''))
        .toBeAbsent()
    }),
  )

  it.effect(
    'scene: the failed server comes first, says what is wrong in plain words with the one fix beside it; opening it shows the raw error once, what it runs and its tools (owner round 38 item 8)',
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(McpServersNoDeps, {})
        s.resolve(ReadAnchor, settings)
          .resolve(LoadServers, loaded([server('fs'), github]))
          .expect(Locator.attr('data-mcp-list', ''))
          .toExist()
          .expect(inRow('github', Locator.attr('data-mcp-status', '')))
          .toHaveText('Can’t reach the server')
          .expect(inRow('fs', Locator.attr('data-mcp-status', '')))
          .toHaveText('Connected · 2 tools')
          // One fix, named for the problem; a working server carries none, and no row carries ⋯.
          .expect(inRow('github', Locator.attr('data-mcp-fix', 'retry')))
          .toHaveText('Retry')
          .expect(inRow('fs', Locator.attr('data-mcp-fix')))
          .toBeAbsent()
          .expect(button('More about github'))
          .toBeAbsent()
          .expect(Locator.text('1 of 2 connected · 2 tools'))
          .toExist()
          .expect(opener('github'))
          .toHaveAttribute('aria-expanded', 'false')
          .click(opener('github'))
          .expectMount(RevealDetails({}))
          .expect(opener('github'))
          .toHaveAttribute('aria-expanded', 'true')
          // The raw error is read once, folded under Technical details; no operation id reaches a person.
          .expect(inRow('github', Locator.attr('data-mcp-error', '')))
          .toHaveText(/connect ECONNREFUSED/u)
          .expect(Locator.text('mcp.servers.refresh', { exact: false }))
          .toBeAbsent()
          .expect(inRow('github', Locator.text('https://example.test/mcp')))
          .toExist()
          .expect(inRow('github', Locator.attr('data-mcp-tools', '')))
          .toHaveText('Unknown until it connects')
          .click(opener('fs'))
          .expectMount(RevealDetails({}))
          .expect(inRow('fs', Locator.attr('data-mcp-tools', '')))
          .toHaveText(/read_file.*write_file/u)
          .click(inRow('github', Locator.attr('data-mcp-fix', 'retry')))
          .expectExact(ReconnectServer.make({ name: 'github' }))
          .resolve(
            ReconnectServer,
            McpServersMessage.Refreshed({ servers: [server('fs'), server('github', { transport: 'http', operations: ['mcp.github.issue'] })] }),
          )
          .expect(inRow('github', Locator.attr('data-mcp-status', '')))
          .toHaveText('Connected · 1 tool')
          .expect(Locator.attr('id', 'mcp-servers-notice'))
          .toHaveText('github is connected: Connected · 1 tool.')
      }),
  )

  it.effect('scene: a server that needs a sign-in says so; Sign in starts it and one whose program is missing offers Edit', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(McpServersNoDeps, {})
      s.resolve(ReadAnchor, settings)
        .resolve(
          LoadServers,
          loaded([
            server('linear', {
              transport: 'http',
              state: 'failed',
              error: 'unauthorized',
              problem: { summary: 'Needs you to sign in', fix: 'sign-in', detail: 'The server answered 401 Unauthorized.' },
              operations: [],
            }),
            server('local', {
              state: 'failed',
              error: 'spawn npx ENOENT',
              problem: { summary: 'Can’t start npx: not found on the server', fix: 'edit', detail: 'spawn npx ENOENT' },
              operations: [],
            }),
          ]),
        )
        .click(opener('linear'))
        .expectMount(RevealDetails({}))
        .expect(inRow('linear', Locator.attr('data-mcp-signin', 'idle')))
        .toHaveText(/notre mcp sign-in linear/u)
        .click(inRow('local', Locator.attr('data-mcp-fix', 'edit')))
        .expectExact(LoadConfig.make({ name: 'local' }), LoadAliases.make())
        .resolve(LoadAliases, McpServersMessage.GotAliases({ aliases: [] }))
        .resolve(
          LoadConfig,
          McpServersMessage.LoadedConfig({
            report: { server: { name: 'local', transport: { _tag: 'Stdio', command: 'npx', args: ['(hidden)'] } }, redacted: [] },
          }),
        )
        .expect(Locator.attr('id', 'mcp-servers-notice'))
        .toHaveText(/Enter the hidden values again before saving/)
        .expect(Locator.attr('id', 'mcp-form-commandLine'))
        .toExist()
    }),
  )

  const linear = server('linear', {
    transport: 'http',
    target: 'https://mcp.linear.test/mcp',
    state: 'failed',
    error: 'unauthorized',
    problem: { summary: 'Needs you to sign in', fix: 'sign-in', detail: 'The server answered 401 Unauthorized.' },
    operations: [],
    serverInfo: null,
  })

  it.effect('scene: Sign in runs mcp.servers.signIn, opens the provider’s page, waits for it, then shows the row signed in', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(McpServersNoDeps, {})
      s.resolve(ReadAnchor, settings)
        .resolve(LoadServers, loaded([linear]))
        .click(inRow('linear', Locator.attr('data-mcp-fix', 'sign-in')))
        .expectExact(StartSignIn.make({ name: 'linear' }))
        .expectMount(RevealDetails({}))
        .expect(inRow('linear', Locator.attr('data-mcp-signin', 'starting')))
        .toHaveText('Starting the sign-in…')
        .expect(inDetails('linear', Locator.attr('data-mcp-fix', 'sign-in')))
        .toHaveText('Signing in…')
        .resolve(StartSignIn, McpServersMessage.SignInStarted({ name: 'linear', url: 'https://auth.linear.test/authorize?state=s1', state: 's1' }))
        .expectExact(OpenSignInPage.make({ url: 'https://auth.linear.test/authorize?state=s1' }), AwaitSignIn.make({ name: 'linear', state: 's1' }))
        .resolve(OpenSignInPage, McpServersMessage.SignInOpened())
        .expect(inRow('linear', Locator.attr('data-mcp-signin', 'waiting')))
        .toHaveText(/Finish the sign-in in the page that opened/u)
        .expect(inRow('linear', Locator.attr('data-mcp-signin-link', '')))
        .toHaveAttribute('href', 'https://auth.linear.test/authorize?state=s1')
        .resolve(AwaitSignIn, McpServersMessage.SignedIn({ name: 'linear', servers: [server('linear', { transport: 'http' })] }))
        .expect(inRow('linear', Locator.attr('data-mcp-status', '')))
        .toHaveText('Connected · 2 tools')
        .expect(Locator.attr('id', 'mcp-servers-notice'))
        .toHaveText('Signed in to linear: Connected · 2 tools.')
    }),
  )

  it.effect('scene: a sign-in that cannot start says why and the next step in the server, and Sign in tries again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(McpServersNoDeps, {})
      s.resolve(ReadAnchor, settings)
        .resolve(LoadServers, loaded([linear]))
        .click(inRow('linear', Locator.attr('data-mcp-fix', 'sign-in')))
        .expectExact(StartSignIn.make({ name: 'linear' }))
        .expectMount(RevealDetails({}))
        .resolve(
          StartSignIn,
          McpServersMessage.SignInFailed({
            name: 'linear',
            message: 'the authorization server of linear does not register clients itself — run notre mcp sign-in linear --client-id <id>',
          }),
        )
        .expect(inRow('linear', Locator.attr('data-mcp-signin', 'failed')))
        .toHaveText(/does not register clients itself/u)
        .expect(inDetails('linear', Locator.attr('data-mcp-fix', 'sign-in')))
        .toHaveText('Sign in')
        .click(inDetails('linear', Locator.attr('data-mcp-fix', 'sign-in')))
        .expectExact(StartSignIn.make({ name: 'linear' }))
        .expect(inRow('linear', Locator.attr('data-mcp-signin', 'starting')))
        .toExist()
        .resolve(StartSignIn, McpServersMessage.SignInStarted({ name: 'linear', url: 'https://auth.linear.test/authorize?state=s2', state: 's2' }))
        .expectExact(OpenSignInPage.make({ url: 'https://auth.linear.test/authorize?state=s2' }), AwaitSignIn.make({ name: 'linear', state: 's2' }))
        .resolve(OpenSignInPage, McpServersMessage.SignInOpened())
        // The provider refused in the tab: the page says why, and Sign in is offered again.
        .resolve(AwaitSignIn, McpServersMessage.SignInFailed({ name: 'linear', message: 'the provider refused the sign-in (access_denied).' }))
        .expect(inRow('linear', Locator.attr('data-mcp-signin', 'failed')))
        .toHaveText('the provider refused the sign-in (access_denied).')
    }),
  )

  it.effect('scene: Remove, at the foot of an open server, asks the page dialog, runs nothing on a no, and a yes removes the server from the list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(McpServersNoDeps, {})
      s.resolve(ReadAnchor, settings)
        .resolve(LoadServers, loaded([server('fs'), server('git')]))
        .click(opener('fs'))
        .expectMount(RevealDetails({}))
        .click(inRow('fs', button('Remove')))
        .expectExact(AskRemoveServer.make({ name: 'fs' }))
        .resolve(AskRemoveServer, McpServersMessage.CancelledRemove())
        .expectNone()
        .click(inRow('fs', button('Remove')))
        .resolve(AskRemoveServer, McpServersMessage.ConfirmedRemove({ name: 'fs' }))
        .expectExact(RemoveServer.make({ name: 'fs' }))
        .resolve(RemoveServer, McpServersMessage.Removed({ name: 'fs' }))
        .expect(Locator.attr('data-mcp-server', 'fs'))
        .toBeAbsent()
        .expect(Locator.attr('data-mcp-server', 'git'))
        .toExist()
        .expect(Locator.attr('id', 'mcp-servers-notice'))
        .toHaveText('Removed fs.')
    }),
  )

  it.effect('scene: Add pushes the form, names what to fix, says what it will run, and Save and connect answers with the result', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(McpServersNoDeps, {})
      s.resolve(ReadAnchor, settings)
        .resolve(LoadServers, loaded([server('fs')]))
        .click(button('Add server'))
        .expectExact(LoadAliases.make())
        .resolve(LoadAliases, McpServersMessage.GotAliases({ aliases: ['GITHUB'] }))
        .expect(Locator.attr('id', 'mcp-server-form'))
        .toExist()
        .click(button('Save and connect'))
        .expectNone()
        .expect(Locator.attr('data-mcp-issue', 'name'))
        .toExist()
        .click(Locator.attr('data-mcp-transport-choice', 'stdio'))
        .type(Locator.attr('id', 'mcp-form-name'), 'files')
        .type(Locator.attr('id', 'mcp-form-commandLine'), 'npx -y @modelcontextprotocol/server-filesystem /work')
        .click(button('Add a variable'))
        .type(rowName(0), 'GITHUB_TOKEN')
        .type(rowReference(0), 'ghp_rawvalue')
        .click(button('Save and connect'))
        .expectNone()
        .expect(Locator.attr('data-mcp-issue', 'rows'))
        .toHaveText('GITHUB_TOKEN needs a secret reference (secret:ALIAS), never the value itself.')
        .type(rowReference(0), 'secret:GITHUB')
        .expect(Locator.attr('data-mcp-runs', ''))
        .toHaveText('Runs npx -y @modelcontextprotocol/server-filesystem /work on the NOTREcode server')
        .click(button('Save and connect'))
        .expectExact(
          SaveServer.make({
            server: {
              name: 'files',
              transport: {
                _tag: 'Stdio',
                command: 'npx',
                args: ['-y', '@modelcontextprotocol/server-filesystem', '/work'],
                env: { GITHUB_TOKEN: 'secret:GITHUB' },
              },
            },
            replace: false,
          }),
        )
        .resolve(
          SaveServer,
          McpServersMessage.Saved({
            server: server('files', {
              state: 'failed',
              error: 'spawn npx ENOENT',
              problem: { summary: 'Can’t start npx: not found on the server', fix: 'edit', detail: 'spawn npx ENOENT' },
              operations: [],
            }),
          }),
        )
        .expect(Locator.attr('data-mcp-result', 'failed'))
        .toExist()
        .expect(Locator.text('Saved · it could not connect'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-mcp-result', 'failed'), Locator.attr('data-mcp-error', '')))
        .toHaveText('spawn npx ENOENT')
        .click(button('Retry'))
        .expectExact(ReconnectServer.make({ name: 'files' }))
        .resolve(ReconnectServer, McpServersMessage.Refreshed({ servers: [server('fs'), server('files')] }))
        .expect(Locator.attr('data-mcp-result', 'connected'))
        .toExist()
        .expect(Locator.text('read_file'))
        .toExist()
        .click(button('Done'))
        .expect(Locator.attr('data-mcp-server', 'files'))
        .toExist()
    }),
  )

  it.effect('scene: Edit starts from the stored server and asks for a reference where it held plain text', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(McpServersNoDeps, {})
      s.resolve(ReadAnchor, settings)
        .resolve(LoadServers, loaded([server('gh', { transport: 'http', target: 'https://api.githubcopilot.com/mcp' })]))
        .click(opener('gh'))
        .expectMount(RevealDetails({}))
        .click(inRow('gh', button('Edit')))
        .expectExact(LoadConfig.make({ name: 'gh' }), LoadAliases.make())
        .resolve(LoadAliases, McpServersMessage.GotAliases({ aliases: [] }))
        .resolve(
          LoadConfig,
          McpServersMessage.LoadedConfig({
            report: {
              server: { name: 'gh', transport: { _tag: 'Http', url: 'https://api.githubcopilot.com/mcp', headers: { Authorization: 'secret:AUTHORIZATION' } } },
              redacted: ['Authorization'],
            },
          }),
        )
        .expect(Locator.text('Edit gh'))
        .toExist()
        .click(button('Save and connect'))
        .expectNone()
        .expect(Locator.attr('data-mcp-issue', 'rows'))
        .toHaveText('Authorization was stored as plain text: pick a secret reference for it, or remove the row.')
        .type(rowReference(0), 'secret:GH')
        .click(button('Save and connect'))
        .expectExact(
          SaveServer.make({
            server: { name: 'gh', transport: { _tag: 'Http', url: 'https://api.githubcopilot.com/mcp', headers: { Authorization: 'secret:GH' } } },
            replace: true,
          }),
        )
        .resolve(SaveServer, McpServersMessage.Saved({ server: server('gh', { transport: 'http', target: 'https://api.githubcopilot.com/mcp' }) }))
        .expect(Locator.attr('data-mcp-result', 'connected'))
        .toExist()
    }),
  )

  it.effect('scene: the switch turns a server off: it says Off and offers no Reconnect; on again it connects', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(McpServersNoDeps, {})
      s.resolve(ReadAnchor, settings)
        .resolve(LoadServers, loaded([server('alpha'), server('beta')]))
        .expect(Locator.inside(Locator.attr('data-mcp-switch', 'alpha'), HtmlLocator.role('switch')))
        .toHaveAttribute('aria-checked', 'true')
        .expect(Locator.attr('data-mcp-switch', 'alpha'))
        .toHaveAttribute('data-tip', 'notre mcp disable alpha')
        .click(Locator.inside(Locator.attr('data-mcp-switch', 'alpha'), HtmlLocator.role('switch')))
        .expectExact(SwitchServer.make({ name: 'alpha', enabled: false }))
        .resolve(SwitchServer, McpServersMessage.Switched({ server: server('alpha', { state: 'disconnected', enabled: false, operations: [] }) }))
        .expect(inRow('alpha', Locator.attr('data-mcp-status', '')))
        .toHaveText('Off')
        .expect(inRow('alpha', Locator.attr('data-mcp-fix')))
        .toBeAbsent()
        .expect(Locator.attr('id', 'mcp-servers-notice'))
        .toHaveText('alpha is off: its tools are gone until you enable it.')
        .click(Locator.inside(Locator.attr('data-mcp-switch', 'alpha'), HtmlLocator.role('switch')))
        .expectExact(SwitchServer.make({ name: 'alpha', enabled: true }))
        .resolve(SwitchServer, McpServersMessage.Switched({ server: server('alpha') }))
        .expect(inRow('alpha', Locator.attr('data-mcp-status', '')))
        .toHaveText('Connected · 2 tools')
    }),
  )

  it.effect('story: Refresh all reconnects every server and reports what came back', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(McpServersNoDeps, {})
      s.resolve(ReadAnchor, settings).resolve(LoadServers, loaded([server('fs', { state: 'failed', error: 'timeout talking to the server', operations: [] })]))
      s.send(McpServersMessage.ClickedRefresh()).expectExact(RefreshServers.make({}))
      s.resolve(RefreshServers, McpServersMessage.Refreshed({ servers: [server('fs', { state: 'disconnected' })] }))
      assert.strictEqual(s.model.servers[0]?.state, 'disconnected')
      assert.strictEqual(s.model.notice, 'Reconnected: 0 of 1 connected.')
      assert.isFalse(s.model.busy)
    }),
  )

  it.effect('story: above the composer, ✕ or a press outside closes it through page.composer.popover, but not while a removal question waits', () =>
    Effect.gen(function* () {
      const closed = IslandEvents.RunCommand({ command: 'composer.popover', input: { item: '' } })
      const s = yield* Story.make(McpServersNoDeps, {})
      s.resolve(ReadAnchor, McpServersMessage.GotAnchor({ anchor: 'composer-card' }))
      s.resolve(LoadServers, loaded([server('fs')]))
      assert.strictEqual(s.model.anchor, 'composer-card')
      s.send(McpServersMessage.ClickedRemove({ name: 'fs' }))
        .expectExact(AskRemoveServer.make({ name: 'fs' }))
        .keepPending(AskRemoveServer)
      // An event it emitted here would fail the next step as unacknowledged: the popover stays open for the question.
      s.send(McpServersMessage.Dismissed())
      assert.isTrue(s.model.asking)
      s.resolve(AskRemoveServer, McpServersMessage.CancelledRemove())
      s.send(McpServersMessage.Dismissed()).emitted(closed)
      s.send(McpServersMessage.ClickedManage()).emitted(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:mcp-servers' } }))
    }),
  )
})

describe('the mcp plugin’s MCP servers view', () => {
  it('is Settings › MCP servers and the composer’s /mcp-servers quick panel, one island in both', () => {
    assert.deepInclude(mcpServersSettingsSection, { plugin: 'mcp', id: 'mcp-servers', group: 'harness' })
    assert.deepStrictEqual(mcpServersSettingsSection.source, { _tag: 'Island', module: '@notrecode/mcp/ui/servers' })
    assert.deepStrictEqual(mcpServersPopover.source, mcpServersSettingsSection.source)
    assert.deepStrictEqual(mcpServersPopover.when, [{ param: 'popover', equals: mcpServersPopover.id }])
    assert.deepStrictEqual(mcpServersCommand.run, { _tag: 'Page', command: 'page.composer.popover', input: { item: 'mcp.servers' } })
    assert.strictEqual(Island.component, McpServers)
  })

  // Writing-plugins rule 7: the Settings dialog and a Settings tab are two instances; each keeps its own read.
  it.effect('two instances keep their own state: a failed read in one leaves the other’s answer alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(McpServersNoDeps, {})
      const second = yield* HtmlScene.make(McpServersNoDeps, {})
      first.resolve(ReadAnchor, settings).resolve(LoadServers, McpServersMessage.Failed({ message: 'boom' }))
      second.resolve(ReadAnchor, settings).resolve(LoadServers, McpServersMessage.Loaded({ servers: [] }))
      first.expect(HtmlLocator.role('alert')).toExist().expect(Locator.attr('data-mcp-empty', '')).toBeAbsent()
      second.expect(Locator.attr('data-mcp-empty', '')).toExist().expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )
})
