import { assert, describe, it } from '@effect/vitest'
import { browserLauncher } from '@notrecode/agent-browser/ui-metadata'
import * as agentLoop from '@notrecode/agent-loop/ui-metadata'
import * as agentPlan from '@notrecode/agent-plan/ui-metadata'
import * as aiAccounts from '@notrecode/ai-accounts/ui-metadata'
import * as annotations from '@notrecode/annotations/ui-metadata'
import { boardLauncher } from '@notrecode/backlog/ui-metadata'
import { bestOfPanel } from '@notrecode/best-of/ui-metadata'
import * as bubblify from '@notrecode/bubblify/ui-metadata'
import * as codeViewer from '@notrecode/code-viewer/ui-metadata'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { dropsPanel } from '@notrecode/drop/ui-metadata'
import * as goals from '@notrecode/goals/ui-metadata'
import { emailSettingsSection, notificationsLauncher, pushSettingsSection } from '@notrecode/inbox/ui-metadata'
import { leftoversPanel, leftoversSettingsSection, threadCleanupCard } from '@notrecode/leftovers/ui-metadata'
import { poolsPanel } from '@notrecode/pools/ui-metadata'
import * as processes from '@notrecode/processes/ui-metadata'
import { promptsPanel } from '@notrecode/prompt-stash/ui-metadata'
import { usagePhonePlace } from '@notrecode/usage/ui-metadata'
import * as reviews from '@notrecode/reviews/ui-metadata'
import * as threads from '@notrecode/threads/ui-metadata'
import { pairLauncher } from '@notrecode/webmcp/ui-metadata'
import * as triggers from '@notrecode/triggers/ui-metadata'
import * as workstream from '@notrecode/workstream/ui-metadata'
import { pullRequestsPhonePlace } from '@notrecode/workspace/ui-metadata'
import * as workspace from '@notrecode/workspace/ui-metadata'
import { Schema } from 'effect'

/**
 * `satisfies UiContribution` where both packages are visible, for the two entries that cannot say it at home:
 * `plugins/inbox` and `plugins/leftovers` are inside the layout package's own cycle (docklayout → mcp → tools-core →
 * inbox → … → leftovers → docklayout), so neither can depend on `@notrecode/docklayout`. A field the contract gains or
 * renames fails this assignment, in the same typecheck that fails the six entries' own `satisfies`.
 */
const againstContract = <Entry extends UiContribution>(entry: Entry): Entry => entry

/**
 * Every hand-written `ui-metadata` entry is data the layout decodes with its own Schema when the page registers it, and
 * the palette, the TUI and an agent read it without loading the view. An entry the contract does not accept is a panel
 * the person cannot open, and the failure surfaces as a panel that silently draws nothing.
 *
 * Each of these modules types its entry with the contract's own encoded type (`satisfies UiContribution`), so a field
 * the contract gains or renames is a type error in every one of them. This test is the runtime half of that guard: the
 * entries the packages ship decode to themselves, so the two halves cannot drift apart.
 */

/** The hand-written entries, by the plugin whose folder they point the shell at. */
const entries = [
  ['best-of', bestOfPanel],
  ['drop', dropsPanel],
  ['inbox', againstContract(pushSettingsSection)],
  ['inbox', againstContract(emailSettingsSection)],
  ['leftovers', againstContract(leftoversPanel)],
  ['leftovers', againstContract(leftoversSettingsSection)],
  ['leftovers', againstContract(threadCleanupCard)],
  ['pools', poolsPanel],
  ['prompt-stash', promptsPanel],
  ['workspace', workspace.pullRequestPanel],
  // The bell draws its own pill and opens the inbox as a popover (owner round 11): an island, no longer a command item.
  ['inbox', notificationsLauncher],
] as const

/** The left rail foot's plugin launchers (owner round 6, item 2): command items the page draws, with no view to load. */
const launchers = [
  ['agent-browser', browserLauncher],
  ['backlog', boardLauncher],
  ['webmcp', pairLauncher],
] as const

/** What plugins put in a phone's bottom bar. */
const phonePlaces = [usagePhonePlace, pullRequestsPhonePlace]

describe('ui-metadata entries', () => {
  it('are every ui-metadata entry the hand-written plugins ship, decoded by the contract', () => {
    for (const [plugin, entry] of entries) {
      const decoded = Schema.decodeUnknownSync(UiContribution)(JSON.parse(JSON.stringify(entry)))
      assert.deepStrictEqual(decoded, entry, `${plugin}: ${entry.id} is not what the contract encodes`)
    }
  })

  // One entry the contract refuses fails the whole `ui.contributions` answer, and the page then draws no plugin at all.
  // `satisfies` cannot see it: an id's pattern is checked only at run time.
  it('are accepted by the contract, every one of a module, page command ids included', () => {
    const modules = { aiAccounts, annotations, bubblify, codeViewer, reviews, threads, workspace }
    const Declared = Schema.Struct({ _tag: Schema.String, plugin: Schema.String, id: Schema.String })
    for (const [name, module] of Object.entries(modules)) {
      const declared = Object.values<unknown>(module).filter(Schema.is(Declared))
      assert.isAbove(declared.length, 0, name)
      assert.deepStrictEqual(
        declared.filter(entry => !Schema.is(UiContribution)(entry)).map(entry => entry.id),
        [],
        `${name}: ids of the entries the contract refuses`,
      )
    }
  })

  it('name the panel kind, slot item or Settings section the shell looks them up by', () => {
    for (const [plugin, entry] of entries) {
      assert.include(['PanelKind', 'SlotItem', 'SettingsSection', 'ContextCard'], entry._tag, plugin)
      assert.isAbove(entry.id.length, 0, plugin)
      assert.isAbove(entry.title.length, 0, plugin)
      assert.strictEqual(entry.plugin.length > 0, true, plugin)
      // A context card is data alone: the shell draws it, so it names no view to load.
      if (entry._tag !== 'ContextCard') assert.strictEqual(entry.source._tag, 'Island', `${plugin} loads its view as an island`)
    }
  })

  it('decode the rail foot launchers as command items, each running a page command', () => {
    for (const [plugin, entry] of launchers) {
      const decoded = Schema.decodeUnknownSync(UiContribution)(JSON.parse(JSON.stringify(entry)))
      assert.deepStrictEqual(decoded, entry, `${plugin}: ${entry.id} is not what the contract encodes`)
      assert.strictEqual(entry.plugin, plugin)
      assert.strictEqual(entry.slot, 'shell.rail-foot')
      assert.match(entry.source.command, /^page\./u, `${plugin}'s launcher runs a page command`)
    }
  })

  it('decode the phone bar’s places as command items with one short word each', () => {
    for (const entry of phonePlaces) {
      const decoded = Schema.decodeUnknownSync(UiContribution)(JSON.parse(JSON.stringify(entry)))
      assert.deepStrictEqual(decoded, entry, entry.id)
      assert.strictEqual(entry.slot, 'shell.phone-bar')
      assert.isAtMost(entry.title.length, 8, 'a bar with every place added shares 360 px: a longer word is cut off')
      assert.isAbove(entry.requires.length, 0, 'a page it is refused to has no place for it')
    }
  })

  // Dogfood 2026-12-04 #18: Pair WebMCP drew the `tab` mask, a folder beside the Projects folder in the same rail foot.
  it('give each rail foot launcher an icon of its own, none a folder', () => {
    const icons = launchers.map(([, entry]) => entry.icon)
    assert.strictEqual(new Set(icons).size, icons.length, icons.join(' '))
    assert.notInclude(icons, 'tab')
  })

  // Owner round 9: a view of one thread that does not say so opens from the palette and the new tab's launcher with no
  // thread, and draws only "open it for a thread". Declaring the param makes the palette fill the focused thread.
  it('declare threadId on the panels that show one thread, so they open on the focused thread', () => {
    for (const entry of [workspace.pullRequestPanel]) assert.deepStrictEqual(entry.params, ['threadId'], entry.id)
  })

  // Owner 2026-12-22 (plans/work/web-thread-ux.md RM-8): a band that folds and declares no words for the thread's one line
  // would disappear without a trace.
  it('give each band that folds above the composer its words for the one line', () => {
    const declared = [agentLoop, agentPlan, goals, processes, triggers, workstream]
      .flatMap((module): ReadonlyArray<unknown> => Object.values(module))
      .filter(Schema.is(UiContribution))
    const folding = declared.flatMap(entry => (entry._tag === 'SlotItem' && entry.folds === true ? [entry] : []))
    const bands = declared.flatMap(entry => (entry._tag === 'ThreadBand' ? [entry.plugin] : []))
    // agent-loop folds two rows: its questions (with the reviews) and To answer, which says what waits in other threads.
    assert.sameMembers(
      folding.map(entry => entry.plugin),
      ['agent-loop', 'agent-loop', 'agent-plan', 'goals', 'processes', 'triggers', 'workstream'],
    )
    for (const entry of folding) {
      assert.strictEqual(entry.slot, 'thread.composer.dock', entry.id)
      assert.include(bands, entry.plugin, `${entry.id} folds and says nothing`)
    }
    // The questions fold, the visual reviews say their own number beside them, and To answer says the other threads'; the
    // queue's rows are the thread panel's own item (`core:queue`), so its band stands alone.
    assert.strictEqual(bands.filter(plugin => plugin === 'agent-loop').length, 4)
  })

  it('refuse a command on a panel kind and a command that is not a page command', () => {
    const command = { _tag: 'Command', command: 'page.panel.open', input: { kind: 'backlog.board' } }
    const panel = { _tag: 'PanelKind', plugin: 'demo', id: 'demo', title: 'Demo', source: command }
    assert.isTrue(Schema.is(UiContribution)({ ...boardLauncher, source: command }), 'a slot item may be a command')
    assert.isFalse(Schema.is(UiContribution)(panel), 'a panel has a view to load, never a command')
    assert.isFalse(Schema.is(UiContribution)({ ...boardLauncher, source: { ...command, command: 'backlog.add' } }), 'an operation is not a page command')
  })
})
