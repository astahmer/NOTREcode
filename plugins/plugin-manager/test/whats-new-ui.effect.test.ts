import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { type ChangeNote, type IncomingRevision, type NoteCursor } from '../src/contracts.ts'
import { Ack, LoadUnread, LoadUpdate, WhatsNewMessage, WhatsNewNoDeps } from '../src/ui/whats-new.ts'
import { scratch, session } from './harness.ts'

/**
 * The What's new panel (Discover G): the change notes of the plugins this installation runs, drawn from
 * `plugins.whatsNew`, and a person's own press for `plugins.whatsNewAck`. The panel is a plugin-owned Effect UI island
 * (`ui-metadata.ts`), so the layout lists its kind and the page fetches `@notrecode/plugin-manager/ui/whats-new` when it is
 * drawn.
 */

/** Booting the runtime loads every built-in and writes a fresh home; the default 10 s is for a unit of code, not a boot. */
const boots = 30_000

const note = (plugin: string, version: string, date: string, [first, ...rest]: [string, ...Array<string>]): ChangeNote => ({
  plugin,
  version,
  date,
  lines: [first, ...rest],
})

const manager = note('plugin-manager', '0.1.0', '2026-11-29', ['The Packs panel installs a pack from the web.'])
const watchtower = note('watchtower', '0.2.0', '2026-11-29', ['A panel lists the watched projects.', 'A chip draws while a report is behind.'])
const read = (...cursors: ReadonlyArray<NoteCursor>) => [...cursors]

/** What `plugins.whatsNew` answers when both notes are still unread. */
const reported = (...notes: ReadonlyArray<ChangeNote>) =>
  WhatsNewMessage.Reported({
    notes: [...notes],
    read: notes.map(each => ({ plugin: each.plugin, through: null })),
  })

/** `installation.updates` with nothing incoming: the panel shows no update section. */
const upToDate = WhatsNewMessage.UpdateReported({ behind: 0, incoming: [] })

describe('What’s new panel', () => {
  it.effect(
    'ui.contributions lists the what’s new panel for plugin-manager, as a bundled island',
    () =>
      Effect.gen(function* () {
        const { home } = yield* scratch
        const panels = yield* session({
          home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const entries = yield* kernel.invoke(uiContributions, {})

            return entries.flatMap(entry => (entry._tag === 'PanelKind' ? [entry] : []))
          }),
        })
        const panel = panels.find(entry => entry.id === 'whats-new')
        assert.isDefined(panel, 'the plugin manager offers a What’s new panel: the note has no view without it')
        assert.strictEqual(panel.plugin, 'plugin-manager')
        assert.strictEqual(panel.title, "What's new")
        assert.deepStrictEqual(panel.source, { _tag: 'Island', module: '@notrecode/plugin-manager/ui/whats-new' })
        // The packs kind stays: a second kind, not a replacement.
        assert.isDefined(panels.find(entry => entry.id === 'packs'))
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.effect('scene: each unread note names its plugin, version, day and changes', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WhatsNewNoDeps, {})
      s.resolve(LoadUnread, reported(manager, watchtower))
        .resolve(LoadUpdate, upToDate)
        .expect(Locator.attr('data-note', 'plugin-manager@0.1.0'))
        .toExist()
        .expect(Locator.attr('data-note', 'watchtower@0.2.0'))
        .toExist()
        .expect(Locator.text('watchtower 0.2.0'))
        .toExist()
        .expect(Locator.text('A chip draws while a report is behind.'))
        .toExist()
        .expect(Locator.attr('data-note-date', '2026-11-29'))
        .toExist()
        // No empty state next to real notes.
        .expect(Locator.attr('id', 'whats-new-empty'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Mark read on one note acknowledges that release alone', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WhatsNewNoDeps, {})
      s.resolve(LoadUnread, reported(manager, watchtower))
        .resolve(LoadUpdate, upToDate)
        .click(Locator.inside(Locator.attr('data-note', 'watchtower@0.2.0'), HtmlLocator.role('button', { name: 'Mark read' })))
        .expectExact(Ack.make({ through: '0.2.0' }))
        .resolve(
          Ack,
          WhatsNewMessage.Marked({ notes: [manager], read: read({ plugin: 'plugin-manager', through: null }, { plugin: 'watchtower', through: '0.2.0' }) }),
        )
        .expect(Locator.attr('data-note', 'watchtower@0.2.0'))
        .toBeAbsent()
        .expect(Locator.text('Marked read through 0.2.0.'))
        .toExist()
        // Where reading stands is a statement, not a blank panel.
        .expect(Locator.attr('data-cursor', 'watchtower'))
        .toHaveText('watchtower: read through 0.2.0')
    }),
  )

  it.effect('scene: Mark all read acknowledges the newest note, which covers every older one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WhatsNewNoDeps, {})
      s.resolve(LoadUnread, reported(watchtower, manager))
        .resolve(LoadUpdate, upToDate)
        .click(HtmlLocator.role('button', { name: 'Mark all read' }))
        // Newest first: the first note's release is what the single press reads through.
        .expectExact(Ack.make({ through: '0.2.0' }))
        .resolve(
          Ack,
          WhatsNewMessage.Marked({ notes: [], read: read({ plugin: 'plugin-manager', through: '0.2.0' }, { plugin: 'watchtower', through: '0.2.0' }) }),
        )
        .expect(Locator.attr('id', 'whats-new-empty'))
        .toHaveText(/Nothing new.*Every change note of the plugins here is read\./)
        .expect(Locator.attr('data-note', 'watchtower@0.2.0'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: two instances keep their own notes and their own notice', () =>
    Effect.gen(function* () {
      const one = yield* HtmlScene.make(WhatsNewNoDeps, {})
      const two = yield* HtmlScene.make(WhatsNewNoDeps, {})
      two.resolve(LoadUnread, reported(manager)).resolve(LoadUpdate, upToDate)
      one
        .resolve(LoadUnread, reported(manager, watchtower))
        .resolve(LoadUpdate, upToDate)
        .click(Locator.inside(Locator.attr('data-note', 'watchtower@0.2.0'), HtmlLocator.role('button', { name: 'Mark read' })))
        .resolve(Ack, WhatsNewMessage.Marked({ notes: [manager], read: read({ plugin: 'plugin-manager', through: null }) }))
        .expect(Locator.text('Marked read through 0.2.0.'))
        .toExist()
      // Rule 7: the second panel drew neither the mark nor the notice, and kept the one note it was given.
      two
        .expect(Locator.attr('data-note', 'watchtower@0.2.0'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'whats-new-notice'))
        .toBeAbsent()
        .expect(Locator.attr('data-note', 'plugin-manager@0.1.0'))
        .toExist()
    }),
  )

  it.effect('scene: a failed read shows why, and no empty state claims the notes are read', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WhatsNewNoDeps, {})
      s.resolve(LoadUnread, WhatsNewMessage.Failed({ message: 'PluginOperationFailed: docs/catalog/changes/greeter.md: has no `---` front matter' }))
        .resolve(LoadUpdate, upToDate)
        .expect(HtmlLocator.role('alert'))
        .toHaveText('PluginOperationFailed: docs/catalog/changes/greeter.md: has no `---` front matter')
        .expect(Locator.attr('id', 'whats-new-empty'))
        .toBeAbsent()
    }),
  )

  // Owner 2026-12-18: the Update chip said 4 new revisions while this panel said "Nothing new".
  it.effect('scene: the revisions the Update chip counts fill the panel with their changelog lines', () =>
    Effect.gen(function* () {
      const incoming = (short: string, subject: string, changelog?: string): IncomingRevision => ({
        commit: `${short}${'0'.repeat(32)}`,
        short,
        subject,
        author: 'Ada',
        at: 1_797_000_000_000,
        ...(changelog === undefined ? {} : { changelog }),
      })
      const s = yield* HtmlScene.make(WhatsNewNoDeps, {})
      s.resolve(LoadUnread, reported())
        .resolve(
          LoadUpdate,
          WhatsNewMessage.UpdateReported({
            behind: 3,
            incoming: [
              incoming('aaaaaaaa', 'feat(threads): hover the at-work count', 'Hover “at work” to see those threads.'),
              incoming('bbbbbbbb', 'chore(derived): regenerate', 'none'),
              incoming('cccccccc', 'fix(rail): one icon per panel'),
            ],
          }),
        )
        .expect(Locator.attr('data-update-change', 'aaaaaaaa'))
        .toHaveText(/Hover “at work” to see those threads\./)
        // `Changelog: none` decided there is nothing to tell a person.
        .expect(Locator.attr('data-update-change', 'bbbbbbbb'))
        .toBeAbsent()
        // No trailer: the subject stands in, as workstream.changelog does.
        .expect(Locator.attr('data-update-change', 'cccccccc'))
        .toHaveText(/fix\(rail\): one icon per panel/)
        .expect(Locator.attr('id', 'whats-new-empty'))
        .toBeAbsent()
        .click(HtmlLocator.role('button', { name: 'Update NOTREcode' }))
        .emitted(IslandEvents.OpenPanel({ kind: 'notrecode-update', params: {} }))
    }),
  )
})
