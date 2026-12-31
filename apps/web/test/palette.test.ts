import { assert, describe, it } from '@effect/vitest'
import { approveCommand, interruptCommand, rejectCommand, rememberCommand } from '@notrecode/agent-loop/ui-metadata'
import { profileSettingsSection } from '@notrecode/config/ui-metadata'
import { profileSection } from '@notrecode/participants/ui-metadata'
import type { PaletteScope } from '@notrecode/runtime-contracts/ui'
import { copyFolderCommand } from '@notrecode/host-open/ui-metadata'
import { landCommand } from '@notrecode/workspace/ui-metadata'
import { pluginsSettingsSection } from '@notrecode/plugin-manager/ui-metadata'
import { pageActions, shellActions } from '../src/web/shell-actions.ts'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import type { PaletteContext } from '../src/web/views/palette.ts'
import { commandsOnly, PaletteRows, type ScopedRows } from '../src/web/views/palette-rows.ts'
import { ToolCatalog } from '../src/web/views/palette-tool-catalog.ts'
import type { PaletteTool } from '../src/web/views/palette-tools.ts'
import { PaletteTools } from '../src/web/views/palette-tools-body.ts'

/** A plugin's palette tab, as the threads plugin contributes it: recent threads at rest, a search for a query. */
const threadsScope: PaletteScope = {
  _tag: 'PaletteScope',
  plugin: 'threads',
  id: 'threads.threads',
  title: 'Threads',
  prefix: 't',
  rank: 10,
  icon: 'chat',
  kind: 'Thread',
  tone: 'thread',
  rowKind: 'thread',
  search: { operation: 'threads.search', input: { query: '{query}' }, list: 'hits', target: 'thread.id', label: ['{thread.title}'] },
  recent: { title: 'Recent threads', operation: 'threads.list', input: {}, list: 'threads', target: 'id', label: ['{title}'] },
  open: { command: 'page.thread.open', input: { threadId: '{target}' } },
}

/** What the scopes' read answered: one thread row, in the given state. */
const threadRow = (id: string, title: string, state = 'idle'): ScopedRows => ({
  scopes: [threadsScope],
  rows: { [threadsScope.id]: [{ target: id, label: title, detail: `${state} · 4h`, state }] },
})

const context: PaletteContext = {
  threadId: 't1',
  followedThreadId: 't1',
  runId: 'run-1',
  busy: true,
  runFailed: false,
  pendingApproval: { runId: 'run-1', approval: 'approval-1' },
  composerOpen: true,
  canSend: false,
  canAttach: false,
  enabledPlugins: [],
  pluginsLoaded: false,
}

/** A plugin's command row that wears a tone, as the backlog's Add to backlog does. */
const addToBacklogCommand = {
  _tag: 'PageCommand' as const,
  plugin: 'backlog',
  id: 'page.backlog.compose',
  title: 'New backlog item',
  description: "Open the board with its composer, to write a backlog item that lands in the board's first column.",
  input: { type: 'object' as const, properties: {} },
  authority: 'any' as const,
  run: { _tag: 'OpenPanel' as const, kind: 'backlog.board', params: { capture: 'inbox' } },
  palette: [{ label: 'Add to backlog', icon: 'kanban' as const, tone: 'backlog', keywords: 'add create new backlog item task todo inbox board', input: {} }],
}

/** The palette's rows with the shell actions loaded, as the page has them from right after boot. */
// The run's decisions are agent-loop's page commands, registered on every page that runs it.
for (const command of [approveCommand, rememberCommand, rejectCommand, interruptCommand]) pageRegistry.registerPageCommand(command)

const rowsOf = (input: Omit<Parameters<typeof PaletteRows.rows>[0], 'actions'>) =>
  PaletteRows.rows({
    ...input,
    actions: [...shellActions, ...pageActions().filter(action => action.name.startsWith('agentloop.'))],
  })

/** A command whose label only starts the word a thread's title names: the loose hit a title keeps its place above. */
const plannerCommand = {
  _tag: 'PageCommand' as const,
  plugin: 'fixture',
  id: 'page.fixture.planner',
  title: 'Planner',
  description: 'Opens the planner.',
  input: { type: 'object' as const, properties: {}, required: [] },
  authority: 'any' as const,
  run: { _tag: 'OpenPanel' as const, kind: 'fixture.planner', params: {} },
  palette: [{ label: 'Planner', keywords: 'planner week schedule', input: {} }],
}

describe('command palette rows', () => {
  it('lists the page actions at rest, adding the pending and running ones', () => {
    const rows = rowsOf({ query: '', scoped: threadRow('t2', 'Other thread'), context })
    // Linear's order: what the focused thread can do now, then DSH's recent threads, then the other actions.
    assert.deepStrictEqual(
      rows.map(row => [row.group, row.key]),
      [
        // At rest the scopes' recent rows lead under Recent, then every verb under Commands (council 2026-12-14).
        ['Recent', 'scope:threads.threads:t2'],
        ['This thread', 'action:agentloop.approve:0'],
        ['This thread', 'action:agentloop.remember:0'],
        ['This thread', 'action:agentloop.reject:0'],
        ['This thread', 'action:agentloop.interrupt:0'],
        ['Actions', 'action:thread.new'],
        ['Actions', 'action:picker.open'],
        ['Actions', 'action:settings.open'],
        ['Actions', 'action:thread.replay'],
        ['Actions', 'action:thread.find'],
        ['Actions', 'action:thread.side.focus'],
        ['Actions', 'action:thread.turns.filter:page'],
        ['Actions', 'action:thread.messages'],
        ['Actions', 'action:thread.width:page'],
        // Two ways into the theme quick pick share one page (owner round 41): Change theme… and Appearance.
        ['Actions', 'action:theme.choose:page:pick'],
        ['Actions', 'action:theme.choose:page:appearance'],
        ['Actions', 'action:shortcuts.open'],
      ],
    )
    assert.deepStrictEqual(rows[5]?.action, { _tag: 'Page', name: 'thread.new', input: {} })
  })

  it('only offers Processes while its contributed panel is registered, from the generic opener', () => {
    const labels = () => PaletteRows.rows({ query: 'Open Processes', context, actions: pageActions() }).map(row => row.label)
    assert.notInclude(labels(), 'Open Processes')
    const remove = pageRegistry.registerKind({ id: 'processes', title: 'Processes', plugin: 'processes', multiple: false })
    try {
      assert.include(labels(), 'Open Processes')
    } finally {
      remove()
    }
    assert.notInclude(labels(), 'Open Processes')
  })

  it('lists a This thread row for a query only when the query’s words start its own (owner round 28 #8)', () => {
    const groupsOf = (query: string) =>
      PaletteRows.rows({ query, context, actions: pageActions() }).flatMap(row => (row.group === 'This thread' ? [row.label] : []))
    const remove = pageRegistry.registerPageCommand(landCommand)
    try {
      assert.include(groupsOf(''), 'Land this thread into its base', 'at rest the thread’s commands lead')
      // "settings" spells s…e…t…t…i…n…g…s across "this thread into its … integrate … ship": letters, not words.
      assert.deepStrictEqual(groupsOf('settings'), [])
      assert.deepStrictEqual(groupsOf('land'), ['Land this thread into its base'])
      assert.strictEqual(PaletteRows.rows({ query: 'settings', context, actions: pageActions() })[0]?.label, 'Open settings')
    } finally {
      remove()
    }
  })

  it('finds a panel by the words its kind declares, not only its title (dogfood 2026-12-04 #10)', () => {
    const keys = (query: string) => PaletteRows.rows({ query, context, actions: pageActions() }).map(row => row.key)
    const remove = pageRegistry.registerKind({ id: 'test.graph', title: 'VCS graph', plugin: 'test', keywords: 'jj git revisions commits' })
    try {
      for (const query of ['graph', 'revisions', 'commits', 'git']) assert.include(keys(query), 'action:panel.open:test.graph', query)
    } finally {
      remove()
    }
  })

  // Two Settings sections were both called Profile: your own identity (participants) and the configuration profiles
  // (config). Yours is You, theirs Profiles, so the rail and the palette never offer the same row twice.
  const registerProfiles = () => {
    const register = (section: typeof profileSection | typeof profileSettingsSection) =>
      pageRegistry.registerSettingsSection({
        plugin: section.plugin,
        id: section.id,
        title: section.title,
        group: section.group,
        keywords: section.keywords,
      })
    return [register(profileSection), register(profileSettingsSection)]
  }

  it('gives your identity and the configuration profiles two different Settings rows', () => {
    const removals = registerProfiles()
    try {
      const labels = rowsOf({ query: 'Settings', context }).map(row => row.label)
      assert.include(labels, 'Settings: You')
      assert.include(labels, 'Settings: Profiles')
    } finally {
      for (const remove of removals.reverse()) remove()
    }
  })

  // A title alone is not enough to find a section: the words a person types name what a thing is, not what it is called.
  it('finds “You” by participant or user profile, and “Profiles” by config profile, from their keywords', () => {
    const removals = registerProfiles()
    try {
      const labels = (query: string) => rowsOf({ query, context }).map(row => row.label)
      assert.include(labels('participant'), 'Settings: You')
      assert.include(labels('user profile'), 'Settings: You')
      assert.include(labels('config profile'), 'Settings: Profiles')
    } finally {
      for (const remove of removals.reverse()) remove()
    }
  })

  // Owner 2026-12-08: typing “work” led with “Land this thread into its base” and “Copy the thread’s folder path” (their
  // keywords say “workspace”) above “Open Work”, because the This thread group was listed whole above the Actions one.
  // Raycast and Linear rank by how well a row matches, across groups: an exact label word beats a keyword prefix, and a
  // group heading never outranks a better match under it.
  it('ranks a thread title that starts the query above a command that only holds it inside a word (council r4)', () => {
    // The council typed “plan”: “Open Plans” and commands whose keywords hold it led the thread “Plan the palette
    // redesign”, because a scope's rows were listed after every command without being ranked (council 2026-12-14).
    const removeKind = pageRegistry.registerPageCommand(plannerCommand)
    try {
      const labels = PaletteRows.rows({ query: 'plan', context, actions: pageActions(), scoped: threadRow('th-1', 'Plan the palette redesign') }).map(
        row => row.label,
      )
      assert.strictEqual(labels[0], 'Plan the palette redesign', 'the title whose word is the query leads')
      // The command whose label only starts the word keeps its place under the exact title hit, not above it.
      assert.isAbove(labels.indexOf('Planner'), 0, 'the prefix command follows the exact title hit')
    } finally {
      removeKind()
    }
  })

  it('ranks an exact label word above a keyword match in another group (owner 2026-12-08)', () => {
    const removes = [
      pageRegistry.registerPageCommand(landCommand),
      pageRegistry.registerPageCommand(copyFolderCommand),
      pageRegistry.registerKind({ id: 'workstream.work', title: 'Work', plugin: 'workstream', keywords: 'workstream asks changelog landed queued board' }),
      pageRegistry.registerKind({ id: 'workspaces', title: 'Workspaces', plugin: 'workspace' }),
    ]
    try {
      const top = (query: string) => PaletteRows.rows({ query, context, actions: pageActions() }).map(row => row.label)[0]
      assert.strictEqual(top('work'), 'Open Work', 'the label’s word beats a thread command whose keyword starts with it')
      assert.strictEqual(top('settings'), 'Open settings')
      assert.strictEqual(top('theme'), 'Theme: dark')
      assert.strictEqual(top('land'), 'Land this thread into its base')
      // A keyword match is still a match: it is listed, under the rows whose label names the query.
      const work = PaletteRows.rows({ query: 'work', context, actions: pageActions() }).map(row => row.label)
      assert.include(work, 'Land this thread into its base')
      assert.include(work, "Copy the thread's folder path")
      assert.isTrue(work.indexOf('Open Work') < work.indexOf('Land this thread into its base'))
      assert.isTrue(work.indexOf('Open Work') < work.indexOf("Copy the thread's folder path"))
    } finally {
      for (const remove of removes.reverse()) remove()
    }
  })

  it('ranks the row whose label names the query above one whose keywords do (dogfood 2026-12-05 evening #6)', () => {
    const removeKind = pageRegistry.registerKind({ id: 'fleet.machines', title: 'Fleet', plugin: 'fleet' })
    const removeSection = pageRegistry.registerSettingsSection({
      plugin: 'ai-accounts',
      id: 'ai-accounts.harnesses',
      title: 'Harnesses',
      group: 'harness',
      keywords: 'cli update version fleet claude codex opencode',
    })
    try {
      const labels = PaletteRows.rows({ query: 'fleet', context, actions: pageActions() }).map(row => row.label)
      assert.deepStrictEqual(labels.slice(0, 2), ['Open Fleet', 'Settings: Harnesses'])
    } finally {
      removeSection()
      removeKind()
    }
  })

  it('leaves out a plugin’s Settings section while plugins.list reports its plugin off, and lists it before plugins.list answers', () => {
    const labels = (query: string, over: Partial<PaletteContext>) => rowsOf({ query, context: { ...context, ...over } }).map(row => row.label)
    const remove = pageRegistry.registerSettingsSection({ plugin: 'memory', id: 'memory', title: 'Memory', group: 'harness' })
    try {
      assert.notInclude(labels('Settings: Memory', { pluginsLoaded: true, enabledPlugins: [] }), 'Settings: Memory')
      assert.include(labels('Settings: Memory', { pluginsLoaded: true, enabledPlugins: ['memory'] }), 'Settings: Memory')
      // A slow plugins.list must not blank the palette: until it answers, every row is listed.
      assert.include(labels('Settings: Memory', { pluginsLoaded: false, enabledPlugins: [] }), 'Settings: Memory')
    } finally {
      remove()
    }
    // A view the core always answers carries no plugin, so the switch never hides it.
    assert.include(labels('Settings: General', { pluginsLoaded: true, enabledPlugins: [] }), 'Settings: General')
  })

  it('wears the tone a command declares, and runs the command itself (council r4; owner 2026-12-15: no create form)', () => {
    const remove = pageRegistry.registerPageCommand(addToBacklogCommand)
    try {
      const rows = PaletteRows.rows({ query: '', context, actions: pageActions() })
      const row = rows.find(candidate => candidate.label === 'Add to backlog')
      assert.isDefined(row, 'listed at rest, among the commands')
      assert.strictEqual(row?.tone, 'backlog', 'the plate takes the backlog tone, on desktop and phone alike')
      assert.deepStrictEqual(row?.action, { _tag: 'Page', name: 'backlog.compose', input: {} }, 'the row opens the board’s composer')
      // Its words find it too, so it is searchable and not only visible.
      assert.isTrue(PaletteRows.rows({ query: 'add backlog', context, actions: pageActions() }).some(candidate => candidate.label === 'Add to backlog'))
    } finally {
      remove()
    }
  })

  it('lists nothing before the shell actions arrive, and every row runs a declared page action', () => {
    assert.deepStrictEqual(PaletteRows.rows({ query: '', context }), [])
    const names = new Set(shellActions.map(action => action.name))
    for (const row of rowsOf({ query: 'theme', context })) {
      assert.strictEqual(row.action._tag, 'Page')
      if (row.action._tag === 'Page') assert.isTrue(names.has(row.action.name), row.action.name)
    }
  })

  it('offers sending and attaching only while the message box can take them', () => {
    const keys = (over: Partial<typeof context>, query = '') =>
      rowsOf({ query, context: { ...context, busy: false, pendingApproval: null, ...over } }).map(row => row.key)
    assert.notInclude(keys({}), 'action:composer.send')
    assert.include(keys({ canSend: true }), 'action:composer.send')
    assert.notInclude(keys({ canAttach: true }), 'action:composer.pickfiles', 'attaching is listed for a query only')
    assert.include(keys({ canAttach: true }, 'attach'), 'action:composer.pickfiles')
    assert.notInclude(keys({ canAttach: false }, 'attach'), 'action:composer.pickfiles')
  })

  it('leaves out approval and interrupt when no run waits on them', () => {
    const rows = rowsOf({ query: '', context: { ...context, busy: false, pendingApproval: null } })
    assert.notInclude(
      rows.map(row => row.key),
      'action:agentloop.approve:0',
    )
    assert.notInclude(
      rows.map(row => row.key),
      'action:agentloop.interrupt:0',
    )
  })

  it('offers Retry only while the thread’s last turn failed (dogfood 2026-12-04 #5)', () => {
    const keys = (runFailed: boolean) => rowsOf({ query: '', context: { ...context, busy: false, pendingApproval: null, runFailed } }).map(row => row.key)
    assert.notInclude(keys(false), 'action:run.retry')
    assert.include(keys(true), 'action:run.retry')
  })

  it('filters actions by the words their label or keywords name, best match first', () => {
    const rows = rowsOf({ query: 'stop', context })
    assert.deepStrictEqual(
      rows.map(row => row.key),
      ['action:agentloop.interrupt:0'],
    )
    // A query names whole words (or their start): "sett" no longer lists "Replay this thread" for the letters it scatters.
    const settings = rowsOf({ query: 'sett', context })
    assert.deepStrictEqual(
      settings.map(row => row.key),
      ['action:settings.open', 'action:settings.section:general', 'action:settings.tab'],
    )
    assert.deepStrictEqual(rowsOf({ query: 'dark', context }).map(row => row.key)[0], 'action:theme.choose:dark')
  })

  // Owner round 35 #8: ⌘K "plugin" listed Open settings, Open Packs and files, never Settings › Plugins. Each scenario is a
  // query a person types and the row Raycast's or VS Code's ranking would put first for it.
  describe('ranking scenarios', () => {
    const on = { ...context, pluginsLoaded: true, enabledPlugins: ['plugin-manager', 'members', 'ai-accounts', 'usage', 'backup'] }
    const first = (query: string) => rowsOf({ query, context: on }).find(row => row.group !== 'This thread')?.label
    // Settings › Plugins is the plugin manager's own section now, contributed as its metadata declares it.
    const registerPlugins = () =>
      pageRegistry.registerSettingsSection({
        plugin: pluginsSettingsSection.plugin,
        id: pluginsSettingsSection.id,
        title: pluginsSettingsSection.title,
        group: pluginsSettingsSection.group,
        keywords: pluginsSettingsSection.keywords,
      })
    const scenarios: ReadonlyArray<readonly [query: string, label: string]> = [
      ['plugin', 'Settings: Plugins'],
      ['plugins', 'Settings: Plugins'],
      ['Plugins', 'Settings: Plugins'],
      ['settings plugins', 'Settings: Plugins'],
      ['extensions', 'Settings: Plugins'],
      ['add-ons', 'Settings: Plugins'],
      ['marketplace', 'Settings: Plugins'],
      ['install', 'Settings: Plugins'],
      ['general', 'Settings: General'],
      ['backup', 'Settings: Backup'],
      ['members', 'Settings: Members'],
      ['invite', 'Settings: Members'],
      ['harnesses', 'Settings: Harnesses'],
      ['ai-accounts', 'Settings: Harnesses'],
      ['usage', 'Settings: Usage'],
      ['settings', 'Open settings'],
      ['dark', 'Theme: dark'],
    ]
    for (const [query, label] of scenarios)
      it(`“${query}” puts ${label} first`, () => {
        const removes = [
          registerPlugins(),
          pageRegistry.registerSettingsSection({ plugin: 'members', id: 'members', title: 'Members', group: 'harness', keywords: 'roles invite' }),
          // The backup plugin's own section, as `plugins/backup` contributes it.
          pageRegistry.registerSettingsSection({
            plugin: 'backup',
            id: 'backup.settings',
            title: 'Backup',
            group: 'harness',
            keywords: 'restore archive installation',
          }),
          pageRegistry.registerSettingsSection({
            plugin: 'ai-accounts',
            id: 'harnesses',
            title: 'Harnesses',
            group: 'harness',
            keywords: 'cli update version',
          }),
          pageRegistry.registerSettingsSection({ plugin: 'usage', id: 'usage', title: 'Usage', group: 'harness', keywords: 'tokens cost' }),
          // As short as "Open settings", with the typed word first: the participants plugin's section led "settings".
          pageRegistry.registerSettingsSection({ plugin: 'usage', id: 'you', title: 'You', group: 'harness', keywords: 'name picture' }),
        ]
        try {
          assert.strictEqual(first(query), label)
        } finally {
          for (const remove of removes) remove()
        }
      })

    it('lists Settings: Plugins for a query only, never at rest', () => {
      const remove = registerPlugins()
      try {
        assert.notInclude(
          rowsOf({ query: '', context: on }).map(row => row.label),
          'Settings: Plugins',
        )
        assert.deepStrictEqual(rowsOf({ query: 'plugin', context: on }).find(row => row.label === 'Settings: Plugins')?.action, {
          _tag: 'Page',
          name: 'settings.section',
          input: { section: 'plugin:plugins' },
        })
      } finally {
        remove()
      }
    })
  })

  it('finds a plugin’s own Settings section by name while its plugin is on, never at rest', () => {
    const remove = pageRegistry.registerSettingsSection({ plugin: 'members', id: 'members', title: 'Members', group: 'harness', keywords: 'roles invite' })
    try {
      assert.deepStrictEqual(
        rowsOf({ query: 'members', context }).map(row => [row.key, row.label, row.action]),
        [['action:settings.section:plugin:members', 'Settings: Members', { _tag: 'Page', name: 'settings.section', input: { section: 'plugin:members' } }]],
      )
      assert.notInclude(
        rowsOf({ query: '', context }).map(row => row.key),
        'action:settings.section:plugin:members',
      )
      const off = { ...context, pluginsLoaded: true, enabledPlugins: ['threads'] }
      assert.deepStrictEqual(
        rowsOf({ query: 'members', context: off }).map(row => row.key),
        [],
      )
    } finally {
      remove()
    }
  })

  it('lists what a plugin’s scope found under its title, each row running the page command the scope names', () => {
    const rows = rowsOf({ query: 'other thread', scoped: threadRow('t2', 'Other thread', 'working'), context: { ...context, composerOpen: false } })
    assert.deepStrictEqual(
      rows.map(row => [row.group, row.key, row.state]),
      [['Threads', 'scope:threads.threads:t2', 'working']],
    )
    assert.deepStrictEqual(rows[0]?.action, { _tag: 'Page', name: 'thread.open', input: { threadId: 't2' } })
  })

  it('adds what the row itself fills to the command’s input: a found message opens its thread there', () => {
    const scoped = {
      scopes: [threadsScope],
      rows: { [threadsScope.id]: [{ target: 't2', label: 'the login section', detail: '4h', state: '', open: { message: 'm7' } }] },
    }
    assert.deepStrictEqual(rowsOf({ query: 'login', scoped, context })[0]?.action, {
      _tag: 'Page',
      name: 'thread.open',
      input: { threadId: 't2', message: 'm7' },
    })
  })

  // Council 2026-12-14: the row's noun, glyph and plate tone are the contributing scope's, and a command's are the command's
  // own; the page draws them without knowing which plugin is which.
  it('draws each row with the identity its contributor declares: a scope’s noun, glyph and tone, a command’s neutral plate', () => {
    const scoped = rowsOf({ query: 'other thread', scoped: threadRow('t2', 'Other thread'), context })
    const thread = scoped.find(row => row.key === 'scope:threads.threads:t2')
    assert.deepStrictEqual([thread?.kind, thread?.icon, thread?.tone], ['Thread', 'chat', 'thread'])
    const command = rowsOf({ query: '', context }).find(row => row.key === 'action:thread.new')
    assert.deepStrictEqual([command?.kind, command?.icon, command?.tone], ['Command', 'pen', ''], 'a verb has no identity, but it names its glyph')
    // A page command that declares its own glyph and noun reaches the row with them.
    const remove = pageRegistry.registerPageCommand({
      _tag: 'PageCommand',
      plugin: 'threads',
      id: 'page.threads.checkpoint',
      title: 'Checkpoint',
      description: 'Records a checkpoint of the focused thread.',
      input: { type: 'object', properties: {} },
      authority: 'any',
      needsThread: true,
      run: { _tag: 'OpenPanel', kind: 'threads.holds', params: { threadId: '{threadId}' } },
      palette: [{ label: 'Checkpoint', keywords: 'checkpoint save', input: {}, icon: 'bookmark', kind: 'Setting' }],
    })
    try {
      const declared = PaletteRows.rows({ query: 'checkpoint', context, actions: pageActions() }).find(row => row.label === 'Checkpoint')
      assert.deepStrictEqual([declared?.kind, declared?.icon], ['Setting', 'bookmark'])
    } finally {
      remove()
    }
  })

  it('puts the row a pasted id or link names first, as Linear’s ⌘K jumps to a pasted issue (watchtower gap 8)', () => {
    // An id that also spells Approve pending tool call: the named thread still leads, ready for Enter.
    const byId = rowsOf({ query: 'approve', scoped: threadRow('approve', 'Fix login'), context })
    assert.strictEqual(byId[0]?.key, 'scope:threads.threads:approve')
    assert.include(
      byId.map(row => row.key),
      'action:agentloop.approve:0',
    )
    // The Messages tab reads the same search: its hit for the named thread would open it twice.
    const messagesScope: PaletteScope = { ...threadsScope, id: 'threads.messages', title: 'Messages', prefix: 'm', rank: 20 }
    const both: ScopedRows = {
      scopes: [threadsScope, messagesScope],
      rows: {
        [threadsScope.id]: [{ target: 't2', label: 'Other thread', detail: '', state: '' }],
        [messagesScope.id]: [
          { target: 't2', label: 'Other thread', detail: '', state: '' },
          { target: 't3', label: 'mentions t2', detail: '', state: '' },
        ],
      },
    }
    const byLink = rowsOf({ query: 'http://127.0.0.1:7340/?thread=t2&panel=p1', scoped: both, context })
    assert.strictEqual(byLink[0]?.key, 'scope:threads.threads:t2')
    assert.deepStrictEqual(
      byLink.filter(row => row.key.startsWith('scope:')).map(row => row.key),
      ['scope:threads.threads:t2', 'scope:threads.messages:t3'],
    )
    // A title that starts the typed word now leads (council 2026-12-14, the council r4 verdict): a text match used to
    // keep its place under every action, so a thread named by the query fell below commands that only held it.
    assert.strictEqual(
      rowsOf({ query: 'approve', scoped: threadRow('t2', 'approve the plan'), context })[0]?.key,
      'scope:threads.threads:t2',
      'a word-start title hit leads the actions',
    )
  })

  it('lists a thread once when its title and its messages both match, and keeps the message hit on its own tab', () => {
    const messagesScope: PaletteScope = { ...threadsScope, id: 'threads.messages', title: 'Messages', prefix: 'm', rank: 20 }
    const scoped: ScopedRows = {
      scopes: [threadsScope, messagesScope],
      rows: {
        [threadsScope.id]: [{ target: 't2', label: 'cart total', detail: '', state: '' }],
        [messagesScope.id]: [
          { target: 't2', label: 'the cart total is wrong', detail: '', state: '' },
          { target: 't3', label: 'a cart total elsewhere', detail: '', state: '' },
        ],
      },
    }
    const found = (scope?: string) =>
      rowsOf({ query: 'cart total', scoped, context, ...(scope === undefined ? {} : { scope }) })
        .map(row => row.key)
        .filter(key => key.startsWith('scope:'))
    assert.deepStrictEqual(found(), ['scope:threads.threads:t2', 'scope:threads.messages:t3'])
    assert.deepStrictEqual(found(messagesScope.id), ['scope:threads.messages:t2', 'scope:threads.messages:t3'])
  })

  it('copies the focused thread’s ID or link from the palette, as Linear’s ⌘K copies an issue ID or URL', () => {
    const copies = (query: string, threadId: string) =>
      rowsOf({ query, context: { ...context, threadId } })
        .filter(row => row.key.startsWith('action:thread.copy'))
        .map(row => [row.label, row.group, row.action])
    assert.deepStrictEqual(copies('copy link', 't1'), [
      ['Copy thread link', 'This thread', { _tag: 'Page', name: 'thread.copy', input: { threadId: 't1', what: 'link' } }],
    ])
    assert.deepStrictEqual(copies('copy id', 't1'), [
      ['Copy thread ID', 'This thread', { _tag: 'Page', name: 'thread.copy', input: { threadId: 't1', what: 'id' } }],
    ])
    assert.deepStrictEqual(copies('', 't1'), [], 'asked for, never at rest')
    assert.deepStrictEqual(copies('copy link', ''), [], 'no thread focused: nothing to copy')
  })

  it('lists one scope alone in its tab, and the commands alone for `>`', () => {
    const scoped = threadRow('t2', 'Other thread')
    assert.deepStrictEqual(
      rowsOf({ query: '', scoped, scope: threadsScope.id, context }).map(row => row.key),
      ['scope:threads.threads:t2'],
      'the tab at rest lists its recent rows, no command',
    )
    const commands = rowsOf({ query: 'stop', scoped, scope: commandsOnly, context }).map(row => row.key)
    assert.deepStrictEqual(commands, ['action:agentloop.interrupt:0'])
    assert.deepStrictEqual(
      rowsOf({ query: '', scoped: { scopes: [], rows: {} }, scope: threadsScope.id, context })
        .map(row => row.key)
        .slice(0, 1),
      ['action:agentloop.approve:0'],
      'a tab whose plugin is off is no tab: Everything lists',
    )
  })

  it('keys every row it lists apart, so a query that names several rows of one action draws them all', () => {
    // `t` names the four Effort rows by "thinking": one shared key made the list throw and the palette vanish.
    for (const query of ['', 'effort', 'theme', ...'abcdefghijklmnopqrstuvwxyz']) {
      for (const over of [context, { ...context, threadId: '', runId: '', busy: false, pendingApproval: null }]) {
        const keys = rowsOf({ query, context: over }).map(row => row.key)
        assert.deepStrictEqual(keys, [...new Set(keys)], `${query} in ${over.threadId === '' ? 'a new thread' : 'a thread'}`)
      }
    }
  })

  it('keeps a family of rows behind one row that opens their page, as Linear nests Change theme…', () => {
    const resting = rowsOf({ query: '', context })
    const parent = resting.find(row => row.key === 'action:theme.choose:page:pick')
    assert.strictEqual(parent?.label, 'Change theme…')
    assert.strictEqual(parent?.opens, 'page:theme.choose')
    // A second way in, as Raycast's Appearance names the same picker.
    const alias = resting.find(row => row.key === 'action:theme.choose:page:appearance')
    assert.strictEqual(alias?.label, 'Appearance')
    assert.strictEqual(alias?.opens, 'page:theme.choose')
    assert.notInclude(
      resting.map(row => row.key),
      'action:theme.choose:dark',
    )
    const page = rowsOf({ query: '', scope: 'page:theme.choose', context })
    assert.include(
      page.map(row => row.key),
      'action:theme.choose:dark',
    )
    assert.isTrue(
      page.every(row => row.group === 'Change theme…' && row.key.startsWith('action:theme.choose:') && row.opens === undefined),
      'the page lists its own rows alone',
    )
    assert.deepStrictEqual(rowsOf({ query: 'dark', scope: 'page:theme.choose', context }).map(row => row.key)[0], 'action:theme.choose:dark')
    // A query in Everything still finds a nested row directly, as Linear's search reaches into its pages.
    assert.strictEqual(rowsOf({ query: 'dark', context }).map(row => row.key)[0], 'action:theme.choose:dark')
  })

  it('wraps the highlight through every row', () => {
    const rows = rowsOf({ query: '', context: { ...context, busy: false, pendingApproval: null } })
    assert.strictEqual(PaletteRows.nextKey(rows, '', 1), 'action:thread.new')
    assert.strictEqual(PaletteRows.nextKey(rows, 'action:thread.new', 1), 'action:picker.open')
    assert.strictEqual(PaletteRows.nextKey(rows, 'action:theme.choose:page:appearance', 1), 'action:shortcuts.open')
    assert.strictEqual(PaletteRows.nextKey(rows, 'action:shortcuts.open', 1), 'action:thread.new')
    assert.strictEqual(PaletteRows.nextKey(rows, 'action:thread.new', -1), 'action:shortcuts.open')
  })
})

const tool = (operation: string, inputSchema: PaletteTool['inputSchema'], extra: Partial<PaletteTool> = {}): PaletteTool => ({
  operation,
  kind: 'mutation',
  description: `${operation} does it.`,
  readOnly: false,
  destructive: false,
  inputSchema,
  outputSchema: {},
  ...extra,
})

describe('the words a row reads as', () => {
  it('reads an operation id as a person’s verb: sentence case, an acronym kept (council r4)', () => {
    // The council's actions page read "Set Project", a title where a verb belongs.
    assert.strictEqual(ToolCatalog.verb('threads.setProject'), 'Set project')
    assert.strictEqual(ToolCatalog.verb('threads.archive'), 'Archive')
    assert.strictEqual(ToolCatalog.verb('threads.copyID'), 'Copy ID')
    assert.strictEqual(ToolCatalog.verb('backlog.dispatchOrder'), 'Dispatch order')
  })
})

describe('generated palette actions', () => {
  const tools = [
    tool('notes.add', {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string' },
        limit: { type: 'integer' },
        tags: { type: 'array', items: { type: 'string' } },
        due: { type: 'object', properties: { day: { type: 'integer' } } },
        extra: {},
        pinned: { type: 'boolean' },
      },
    }),
    tool('notes.remove', { type: 'object', required: ['id', 'confirm'], properties: { id: { type: 'string' }, confirm: { type: 'boolean', enum: [true] } } }),
  ]

  it('Everything opens no operation form and no count row: the `>` prefix lists them (owner round 28 #14, council r3)', () => {
    const notes = rowsOf({ query: 'notes', scoped: threadRow('t9', 'notes'), context, tools })
    assert.deepStrictEqual(
      notes.filter(row => !row.key.startsWith('action:')).map(row => [row.key, row.label]),
      [['scope:threads.threads:t9', 'notes']],
    )
    // The count was a selectable row that ran nothing: a query naming operations lists none of them in Everything.
    assert.notInclude(
      notes.map(row => row.key),
      'operations',
      'no count row, even when operations match',
    )
    const commands = rowsOf({ query: 'notes', context, tools, scope: commandsOnly })
    assert.deepStrictEqual(
      commands.filter(row => row.key.startsWith('tool:')).map(row => row.action),
      [
        { _tag: 'OpenTool', operation: 'notes.add' },
        { _tag: 'OpenTool', operation: 'notes.remove' },
      ],
    )
    assert.notInclude(
      rowsOf({ query: '', context, tools, scope: commandsOnly }).map(row => row.key),
      'tool:notes.add',
    )
  })

  it('builds each operation row once per tools.list answer, not once per keystroke', () => {
    const toolRow = (query: string) => rowsOf({ query, context, tools, scope: commandsOnly }).find(row => row.key === 'tool:notes.add')
    const typed = toolRow('no')
    assert.isDefined(typed)
    assert.strictEqual(toolRow('notes'), typed, 'the next keystroke ranks the same row')
    assert.notStrictEqual(
      rowsOf({ query: 'notes', context, tools: [...tools], scope: commandsOnly }).find(row => row.key === 'tool:notes.add'),
      typed,
    )
  })

  it('lists the operations a query names, not every operation whose text spells it out letter by letter', () => {
    const catalogue = [
      tool('usage.report', {}, { title: 'Usage: Report', description: 'Reports token usage for a window.' }),
      tool('runs.storage', {}, { title: 'Runs: Storage', description: 'Storage per run.' }),
      tool('reviews.requestChanges', {}, { title: 'Reviews: Request Changes', description: 'Sends a review back.' }),
      tool('accounts.quota', {}, { title: 'Accounts: Quota', description: 'The plan quota and the usage it counts.' }),
    ]
    const operations = (query: string, threadId = 't1') =>
      rowsOf({ query, context: { ...context, threadId }, tools: catalogue, scope: commandsOnly })
        .filter(row => row.key.startsWith('tool:'))
        .map(row => row.key)
    // "usage" is Usage: Report; the other three only spell u-s-a-g-e out across their labels.
    assert.deepStrictEqual(operations('usage'), ['tool:usage.report'])
    // A description is a fallback for a word no label starts, not a way in for every row.
    assert.deepStrictEqual(operations('window'), ['tool:usage.report'])
    // An exact dotted id stays searchable, and two words still select by label.
    assert.deepStrictEqual(operations('reviews.requestChanges'), ['tool:reviews.requestChanges'])
    assert.deepStrictEqual(operations('usage report'), ['tool:usage.report'])
    assert.deepStrictEqual(operations('quota'), ['tool:accounts.quota'])
    // A query of punctuation only (the `/` or `@` a slash-command reflex types) names no operation (dogfood 2026-12-05
    // d-web #5: `/` listed all 457).
    for (const query of ['/', '@', '#', '!', '/ @']) assert.deepStrictEqual(operations(query), [], query)
  })

  it('prefers thread actions for a focused thread, but keeps explicit operation ids searchable', () => {
    const rename = [
      tool('code.rename', {}, { title: 'Rename symbol', description: 'Rename a symbol. Runs only when the user asked.' }),
      tool('threads.rename', {}, { description: 'Rename a thread. Runs only when the user asked for it.' }),
    ]
    const operations = (query: string, threadId = 't1') =>
      rowsOf({ query, context: { ...context, threadId }, tools: rename, scope: commandsOnly }).filter(row => row.key.startsWith('tool:'))
    assert.deepInclude(operations('rename')[0], { key: 'tool:threads.rename', label: 'Threads: Rename', description: 'Rename a thread.' })
    assert.deepInclude(operations('code rename')[0], { key: 'tool:code.rename', label: 'Rename symbol', description: 'Rename a symbol.' })
    assert.strictEqual(operations('rename', '')[0]?.key, 'tool:code.rename')
    assert.strictEqual(operations('symbol')[0]?.key, 'tool:code.rename')
  })

  it('a form names each field for a person: a title, the description, the default as a placeholder, a picker for an id', () => {
    const complete = tool(
      'goals.complete',
      {
        type: 'object',
        required: ['evidence'],
        properties: {
          threadId: { type: 'string', description: 'Defaults to the calling thread.' },
          evidence: { type: 'string', description: 'Concrete `evidence` that every requirement is met.' },
          limit: { type: 'integer', description: 'How many to read. Default 20.' },
        },
      },
      // `tools.list` fills `threadId` from the list tool that declares it completes the field (`threads.list`).
      { title: 'Complete a goal', complete: { threadId: { list: 'threads.list', rows: 'threads', label: 'title' } } },
    )
    const form = PaletteTools.formOf(complete)
    assert.isTrue(form.stepped, 'three fields or fewer are asked one at a time')
    assert.deepStrictEqual(
      form.fields.map(field => ({
        name: field.name,
        label: field.label,
        description: field.description,
        placeholder: field.placeholder,
        picker: field.picker?.list,
      })),
      [
        { name: 'threadId', label: 'Thread', description: '', placeholder: 'the calling thread', picker: 'threads.list' },
        { name: 'evidence', label: 'Evidence', description: 'Concrete `evidence` that every requirement is met.', placeholder: '', picker: undefined },
        { name: 'limit', label: 'Limit', description: 'How many to read.', placeholder: '20', picker: undefined },
      ],
    )
    assert.isFalse(PaletteTools.formOf(tools[0] ?? complete).stepped, 'more fields are one form')
  })

  it('a picker lists the rows of its list: their id, and their title or name to read', () => {
    assert.deepStrictEqual(
      PaletteTools.pickOptions(
        { list: 'threads.list', rows: 'threads' },
        { threads: [{ id: 't1', title: 'Fix the login' }, { id: 't2', name: 'other' }, { nope: 1 }] },
      ),
      [
        { value: 't1', label: 'Fix the login' },
        { value: 't2', label: 'other' },
      ],
    )
    assert.deepStrictEqual(
      PaletteTools.pickOptions({ list: 'spaces.list', rows: 'spaces', value: 'slug', label: 'title' }, { spaces: [{ slug: 'docs', title: 'Docs' }] }),
      [{ value: 'docs', label: 'Docs' }],
    )
  })

  it('an empty picker asks for its noun with the article it takes', () => {
    assert.deepStrictEqual([ToolCatalog.pickPrompt('Account'), ToolCatalog.pickPrompt('Thread')], ['Pick an account', 'Pick a thread'])
  })

  it('a picker reads dotted paths and carries the mark that names each row’s provider', () => {
    assert.deepStrictEqual(
      PaletteTools.pickOptions(
        { list: 'accounts.list', value: 'account.id', label: 'account.displayName', mark: { kind: 'account.kind', provider: 'account.provider' } },
        [{ account: { id: 'a1', displayName: 'Work', kind: 'api', provider: 'deepseek' } }, { account: { id: 'a2', displayName: 'Home', kind: 'claude' } }],
      ),
      [
        { value: 'a1', label: 'Work', mark: { kind: 'api', provider: 'deepseek' } },
        { value: 'a2', label: 'Home', mark: { kind: 'claude' } },
      ],
    )
  })

  it('a filled form becomes the input its schema expects: typed text read by each field’s shape, set values kept, empty text left out', () => {
    const add = tools[0]
    assert.isDefined(add)
    if (add === undefined) return
    const form = {
      ...ToolCatalog.formFor('notes.add'),
      value: { tags: ['a', 'b'], pinned: true },
      drafts: { text: 'hi', limit: '3', 'due/day': '4', extra: '{"x":1}', unused: '' },
    }
    assert.deepStrictEqual(PaletteTools.inputOf(add, form), {
      input: { tags: ['a', 'b'], pinned: true, text: 'hi', limit: 3, due: { day: 4 }, extra: { x: 1 } },
    })
    assert.deepStrictEqual(PaletteTools.inputOf(add, ToolCatalog.formFor('notes.add')), { error: 'Fill in Text.' })
    assert.deepStrictEqual(PaletteTools.inputOf(add, { ...form, drafts: { text: 'hi', limit: 'many' } }), { error: 'Limit needs a number.' })
    assert.deepStrictEqual(PaletteTools.inputOf(add, { ...form, drafts: { text: 'hi', extra: '{' } }), { error: 'Extra is not JSON.' })
  })

  it('a destructive action runs only once confirmed, and the confirmation sets the opt-in field', () => {
    const remove = tools[1]
    assert.isDefined(remove)
    if (remove === undefined) return
    assert.isTrue(PaletteTools.isDestructive(remove))
    const form = { ...ToolCatalog.formFor('notes.remove'), drafts: { id: 'n1' } }
    assert.include(Object.values(PaletteTools.inputOf(remove, form)).join(''), 'Confirm first')
    assert.deepStrictEqual(PaletteTools.inputOf(remove, { ...form, confirmed: true }), { input: { id: 'n1', confirm: true } })
  })
})
