import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import type { CommandEntry } from '../src/command-table.ts'
import { exposedPlan } from '../src/exposed/plan.ts'
import type { ExposedOperation } from '../src/exposed/manifest.ts'
import { helpTiers, renderEveryday, tiersOf } from '../src/help-tiers.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * The tiered `notre --help` (QA 2026-11-28): a hand-written tree plus 321 generated commands listed on one page is not a
 * help screen, it is an inventory. `notre --help` prints the everyday commands, then names the groups; `notre help <group>`
 * and `notre --help --all` reach the rest without a person scrolling 136 lines they did not ask for.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout = 60_000) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const notre = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

/** The names listed under one help heading, in printed order (`EVERYDAY`, `GROUPS`, `SUBCOMMANDS`). */
const section = (help: string, heading: string): ReadonlyArray<string> => {
  const lines = help.split('\n')
  const start = lines.findIndex(line => line.trim() === heading)
  if (start === -1) return []
  const names: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') continue
    const name = /^ {2}([a-z0-9][a-z0-9-]*)/u.exec(line)?.[1]
    if (name === undefined) break
    names.push(name)
  }
  return names
}

/** `EVERYDAY` is one entry per line with a summary; `GROUPS` wraps names, so every line starts with a name too. */
const everyday = (help: string) => section(help, 'EVERYDAY')

const exposed = (operation: string, extra: Partial<ExposedOperation> = {}): ExposedOperation => ({
  operation,
  kind: 'query',
  description: `${operation} does one thing. It reads only.`,
  readOnly: true,
  destructive: false,
  inputSchema: { type: 'object', properties: {} },
  ...extra,
})

const entry = (path: string, extra: Partial<CommandEntry> = {}): CommandEntry => ({
  path,
  summary: `${path} summary.`,
  target: { kind: 'local', action: path },
  json: 'Json',
  ...extra,
})

describe('the tier a command belongs to is declared where the command is declared', () => {
  it('an exposure marked `cli.featured` puts its group in the everyday list, not a list in core', () => {
    const tiers = tiersOf({
      entries: [entry('setup', { featured: true }), entry('threads list')],
      groups: { threads: 'Threads and their messages.' },
      everydayGroups: [],
      generated: { commands: exposedPlan.commands({ operations: [exposed('accounts.list', { cli: { featured: true } })] }) },
    })
    assert.deepStrictEqual(
      tiers.everyday.map(each => each.name),
      ['accounts', 'setup'],
    )
    // `accounts.list` is featured; the everyday line names the group a person types, not the leaf.
    assert.include(tiers.everyday[0]?.summary, 'accounts.list does one thing.')
    // Nothing featured it, so `threads` is a group only.
    assert.deepStrictEqual(tiers.groups, ['threads'])
  })

  it('a plugin manifest command row marked `featured` puts its own path in the everyday list', () => {
    const tiers = tiersOf({
      entries: [entry('config get', { featured: true, plugin: 'config' }), entry('skills show')],
      groups: { skills: 'Skills: SKILL.md folders.' },
      everydayGroups: [],
      generated: { commands: [] },
    })
    assert.deepStrictEqual(
      tiers.everyday.map(each => each.name),
      ['config'],
    )
    assert.deepStrictEqual(tiers.groups, ['skills'])
  })

  it('nothing featured leaves every served group in the GROUPS block, sorted, with no duplicates, and no dead word', () => {
    const tiers = tiersOf({
      entries: [entry('status'), entry('ops'), entry('threads list')],
      // `runs` is a summary with no command behind it (`traces` while its plugin is off): the help does not name it.
      groups: { threads: 'Threads and their messages.', runs: 'Durable runs.' },
      everydayGroups: [],
      generated: { commands: exposedPlan.commands({ operations: [exposed('accounts.list'), exposed('threads.tail')] }) },
    })
    assert.deepStrictEqual(tiers.everyday, [])
    assert.deepStrictEqual(tiers.groups, ['accounts', 'ops', 'status', 'threads'])
  })

  it('a declared group summary names no word when no command answers to it', () => {
    const tiers = tiersOf({
      entries: [entry('threads list')],
      groups: { threads: 'Threads and their messages.', traces: 'Traces the tracing plugin kept locally.', spaces: 'Spaces.' },
      everydayGroups: [],
      generated: { commands: [] },
    })
    assert.deepStrictEqual(tiers.groups, ['threads'])
  })

  it('renders the everyday list with summaries, then the groups, then how to reach the rest', () => {
    const text = renderEveryday({
      everyday: [
        { name: 'setup', summary: 'Guided setup: trust, a model account, a first thread.\nSecond line dropped.' },
        { name: 'threads', summary: 'Threads and their messages.' },
      ],
      groups: ['accounts', 'approve', 'budgets', 'doctor'],
    })
    assert.include(text, 'EVERYDAY')
    assert.include(text, 'setup')
    assert.include(text, 'Guided setup: trust, a model account, a first thread.')
    assert.notInclude(text, 'Second line dropped')
    assert.include(text, 'GROUPS')
    assert.include(text, 'accounts approve budgets doctor')
    // The two ways out of the tiered screen, spelled out: one group, or everything.
    assert.include(text, 'notre help <group>')
    assert.include(text, 'notre --help --all')
    assert.include(text, 'notre ops list --json')
  })

  it('recognizes the root help requests it owns and leaves every other argv to the parser', () => {
    assert.deepStrictEqual(helpTiers.request(['--help']), { kind: 'everyday' })
    assert.deepStrictEqual(helpTiers.request(['-h']), { kind: 'everyday' })
    assert.deepStrictEqual(helpTiers.request(['--json', '--help']), { kind: 'everyday' })
    // `--all` asks for the whole tree, and a group's own help is the parser's.
    assert.deepStrictEqual(helpTiers.request(['--help', '--all']), { kind: 'all' })
    assert.strictEqual(helpTiers.request(['threads', '--help']), undefined)
    assert.strictEqual(helpTiers.request(['help', 'threads']), undefined)
    assert.strictEqual(helpTiers.request([]), undefined)
  })
})

describe('notre --help on a fresh home', () => {
  live('prints the everyday commands and the groups, not the whole inventory', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const help = yield* notre(dirs, ['--help'])
      assert.isTrue(help.success, help.output)
      // The twelve entry points the lead decision names, less `help` (a word, not a command) and plus `status`.
      assert.deepStrictEqual(everyday(help.stdout), [
        'accounts',
        'approve',
        'chat',
        'config',
        'doctor',
        'plugins',
        'repl',
        'serve',
        'setup',
        'status',
        'threads',
        'tui',
      ])
      // One line per command group can still be 100 lines: the names wrap instead, so the screen stays readable.
      assert.include(help.stdout, 'GROUPS')
      for (const group of ['budgets', 'harness', 'webmcp']) assert.include(help.stdout, group)
      assert.isBelow(help.stdout.split('\n').length, 56, 'the tiered screen is a screen, not an inventory')
      // One copied example per way in, and no line past 80 cells: help is piped into editors and read on a phone.
      assert.include(help.stdout, 'TRY')
      assert.include(help.stdout, 'notre setup')
      assert.include(help.stdout, 'notre serve')
      for (const line of help.stdout.split('\n')) assert.isFalse(isWide(line), `notre --help reads at 80 cells: ${line}`)
      assert.include(help.stdout, 'notre help <group>')
      assert.include(help.stdout, 'notre --help --all')
      assert.include(help.stdout, 'notre ops list --json')
      yield* recordOutput({ directory: 'apps/cli/artifacts', name: 'help-tiers', command: 'notre --help', text: help.stdout, replace: [] })
    }),
  )

  live('notre help <group> lists that group, exactly as <group> --help does', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const helped = yield* notre(dirs, ['help', 'budgets'])
      const flagged = yield* notre(dirs, ['budgets', '--help'])
      assert.isTrue(helped.success, helped.output)
      assert.strictEqual(helped.stdout, flagged.stdout)
      assert.include(helped.stdout, 'USAGE')
      assert.include(helped.stdout, 'notre budgets')
      assert.include(helped.stdout, 'set')
      yield* recordOutput({ directory: 'apps/cli/artifacts', name: 'help-tiers-group', command: 'notre help budgets', text: helped.stdout, replace: [] })
    }),
  )

  live('notre --help --all lists every command, group and generated verb', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const all = yield* notre(dirs, ['--help', '--all'])
      assert.isTrue(all.success, all.output)
      assert.include(all.stdout, 'SUBCOMMANDS')
      assert.include(all.stdout, 'GENERATED (exposed operations)')
      // What the tiered screen leaves out and an agent still needs: the long tail is printed in full.
      assert.include(all.stdout, 'docklayout')
      assert.include(all.stdout, 'webmcp')
      assert.isAbove(all.stdout.split('\n').length, 100)
      assert.notInclude(all.stdout, 'EVERYDAY')
    }),
  )

  live('the help screens all stay boot-free, an alias included: the home is never written', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // `t --help` is the aliased group: expansion is a lookup over declared data, so it must not boot either.
      for (const args of [['--help'], ['--help', '--all'], ['help', 'threads'], ['t', '--help']]) {
        const helped = yield* notre(dirs, args)
        assert.isTrue(helped.success, helped.output)
        assert.notInclude(helped.stderr, 'not loaded', `notre ${args.join(' ')} boots nothing`)
      }
    }),
  )
})

/** The words under the `GROUPS` heading: the block wraps, so one line can carry several names. */
const groupNames = (help: string): ReadonlyArray<string> => {
  const lines = help.split('\n')
  const start = lines.findIndex(line => line.trim().startsWith('GROUPS'))
  if (start === -1) return []
  const names: Array<string> = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') break
    names.push(
      ...line
        .trim()
        .split(/\s+/u)
        .map(word => word.replace(/\([a-z]\)$/u, ''))
        .filter(word => word !== ''),
    )
  }
  return names
}

/**
 * QA M4 (web #3): the root help named 99 group words, five of which no command answered — `traces`, `hooks`, `spaces`,
 * `discovery` and `layout`. Each is a declared group summary whose commands exist only while its plugin is loaded, so
 * every one of them was a dead end: `notre help traces` printed the root REPL help. A group summary describes a command
 * that exists; it is no evidence that one does.
 */
describe('notre --help names only the groups a command serves', () => {
  live('offers no group word no command answers, and keeps the ones that are served', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const help = yield* notre(dirs, ['--help'])
      assert.isTrue(help.success, help.output)
      const named = groupNames(help.stdout)
      for (const word of ['traces', 'hooks', 'spaces', 'discovery', 'layout']) {
        assert.isFalse(named.includes(word), `notre --help does not offer ${word}`)
      }
      for (const word of ['budgets', 'harness', 'runs', 'webmcp']) {
        assert.isTrue(named.includes(word), `notre --help still offers ${word}`)
      }
    }),
  )

  live(
    'enabling the plugin puts its group back, with the help it has',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const off = yield* notre(dirs, ['traces', 'list'])
        assert.isFalse(off.success, off.output)
        assert.include(off.failure?.hint ?? '', 'notre plugins enable tracing')
        const enabled = yield* notre(dirs, ['plugins', 'enable', 'tracing'])
        assert.isTrue(enabled.success, enabled.output)
        // One command rebuilds the table (the switch made it stale); the help then reads a table that serves the group.
        yield* notre(dirs, ['traces', 'list', '--json'])
        const helped = yield* notre(dirs, ['help', 'traces'])
        assert.isTrue(helped.success, helped.output)
        assert.include(helped.stdout, 'notre traces')
        yield* notre(dirs, ['plugins', 'disable', 'tracing'])
      }),
    120_000,
  )
})

/** The paths one block names: `  <path>  <summary>`, the path being the words before the first wide gap. */
const pathsIn = (help: string, heading: string): ReadonlyArray<string> => {
  const lines = help.split('\n')
  const start = lines.findIndex(line => line.trim().startsWith(heading))
  if (start === -1) return []
  const paths: Array<string> = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') break
    if (!line.startsWith('  ')) break
    paths.push(line.trim().split(/ {2,}/u)[0] ?? '')
  }
  return paths
}

/** Word-wise order, the way the tree nests: a group sits before its verbs (`threads list` before `threads side ask`). */
const byPath = (left: string, right: string): number =>
  left.split(' ').reduce<number>((order, word, index) => (order === 0 ? word.localeCompare(right.split(' ')[index] ?? '') : order), 0)

/** The narrowest terminal the help has to read in: 80 cells, so `notre --help | less` on a phone does not wrap. */
const isWide = (line: string) => line.length > 80

describe('notre --help --all names every path, the ones below a group included', () => {
  it('lists one path per line below a group, in word-wise order, and never repeats a hand-written one', () => {
    const text = helpTiers.all({
      entries: [entry('status'), entry('threads list'), entry('threads steer')],
      generated: {
        commands: exposedPlan.commands({ operations: [exposed('threads.side.promote'), exposed('threads.side.ask'), exposed('threads.list')] }),
      },
      gated: [],
    })
    // A top-level word is the root help doc's own business: this block is the paths it cannot show.
    assert.notInclude(pathsIn(text, 'EVERY PATH'), 'status')
    // `threads.list` is hand-written too: one line, not one per declaration that spells it.
    assert.deepStrictEqual(pathsIn(text, 'EVERY PATH'), ['threads list', 'threads side ask', 'threads side promote', 'threads steer'])
    for (const line of text.split('\n')) assert.isFalse(isWide(line), `not 80 cells wide: ${line}`)
  })

  it('names a group this installation has off with the one command that turns it on', () => {
    const text = helpTiers.all({
      entries: [entry('threads list')],
      generated: { commands: [] },
      gated: [
        { word: 'traces', plugin: 'tracing' },
        { word: 'layout', plugin: undefined },
      ],
    })
    const gated = pathsIn(text, 'GATED')
    assert.deepStrictEqual(gated, ['traces', 'layout'])
    assert.include(text, 'notre plugins enable tracing')
    // A word no declaration owns still gets a next step, never a dead end.
    assert.match(text, /layout +notre plugins list names the plugin/u)
  })
})

describe('notre --help --all reaches the commands the root help doc cannot', () => {
  live('names the verbs below a group, keeps them inside 80 cells, and says which group is gated', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const all = yield* notre(dirs, ['--help', '--all'])
      assert.isTrue(all.success, all.output)
      const paths = pathsIn(all.stdout, 'EVERY PATH')
      // The bug this covers: the root help doc lists one line per top-level word, so a verb three words down was
      // unreachable from the screen that promises every command a build has.
      for (const path of ['threads list', 'threads side ask', 'threads side promote', 'ops describe', 'docklayout presets list']) {
        assert.include(paths, path, `notre --help --all names ${path}`)
      }
      // Nested, not reshuffled: a group's verbs sit together, in word order, and no path is printed twice.
      assert.deepStrictEqual(paths, [...paths].sort(byPath))
      assert.deepStrictEqual(paths, [...new Set(paths)])
      for (const line of all.stdout.split('\n')) {
        if (!line.startsWith('  ')) continue
        // The root help doc above carries long flag descriptions; the block this change owns reads at 80 cells.
        if (pathsIn(all.stdout, 'EVERY PATH').some(path => line.trim().startsWith(path))) assert.isFalse(isWide(line), `not 80 cells: ${line}`)
      }
      // A word the tables declare and no command here answers is gated: named with the command that turns its plugin on,
      // never advertised as a command (`notre traces list` refuses until tracing is on).
      const gated = pathsIn(all.stdout, 'GATED')
      assert.include(gated, 'traces')
      assert.notInclude(paths, 'traces list')
      assert.match(all.stdout, /GATED[\s\S]*notre plugins enable tracing/u)
    }),
  )

  live('names every nested path `notre guide commands` prints, under the groups it prints them for', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const all = yield* notre(dirs, ['--help', '--all'])
      const guide = yield* notre(dirs, ['guide', 'commands'])
      assert.isTrue(all.success, all.output)
      assert.isTrue(guide.success, guide.output)
      const paths = pathsIn(all.stdout, 'EVERY PATH')
      const nested = guide.stdout
        .split('\n')
        .filter(line => line.startsWith('notre ') || line.startsWith('  notre '))
        .map(line => line.trim().slice('notre '.length).split(/ {2,}/u)[0] ?? '')
        .filter(path => path.split(' ').length > 1)
      // The two screens read one tree: a verb the guide lists is a path `--help --all` names.
      for (const path of nested) assert.include(paths, path, `notre --help --all names ${path}`)
      assert.isAbove(nested.length, 300)
    }),
  )

  /**
   * A flag description that names the wrong command is a dead end the reader cannot see coming (QA 2026-12-01): `--detach`
   * sends the turn to the shared server, whose slot only `notre server restart` (or a `notre` in a project) publishes, while
   * `notre serve` writes `servers/served.json` for the web transport. Following the old text landed on the same refusal.
   */
  live('sends --detach at `notre server restart`, the command that publishes a shared-server slot', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const all = yield* notre(dirs, ['--help', '--all'])
      assert.isTrue(all.success, all.output)
      const line = all.stdout.split('\n').find(each => each.trim().startsWith('--detach')) ?? ''
      assert.include(line, 'notre server restart')
      assert.notInclude(line, 'notre serve` starts one')
    }),
  )
})
