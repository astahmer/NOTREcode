import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { TextKit } from '@notrecode/runtime-contracts/text'
import type { ServerUptime } from '@notrecode/runtime-contracts/serve-restart'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Schema } from 'effect'
import { InstallationVersion, UpdateStatus, type IncomingRevision, type UpdateCheckout } from '../src/contracts.ts'
import { AskApply, CheckSummary, LoadBehind, LoadSummary, UpdateChipMessage, UpdateChipNoDeps } from '../src/ui/update-chip.ts'
import {
  ApplyUpdate,
  AskDrop,
  AskUpdate,
  DropChanges,
  FetchUpdates,
  KeepChanges,
  LoadStatus,
  LoadUptime,
  LoadVersion,
  RestartServer,
  UpdateNotrecodeNoDeps,
  UpdateMessage,
  uptimeFact,
} from '../src/ui/update.ts'
import { scratch, session } from './harness.ts'
import scenes from '../ui/scenes.ts'

/**
 * Update NOTREcode (owner round 9, dshfiles' Update DSH): the status bar's `Update · N` while the checkout is behind, and
 * the panel it opens — the revisions, Check for updates and Update… behind the page dialog.
 */

/** Booting the runtime loads every built-in and writes a fresh home; the default 10 s is for a unit of code, not a boot. */
const boots = 30_000

const revision = (short: string, subject: string, author: string, at: number): IncomingRevision => ({
  commit: `${short}${'0'.repeat(32)}`,
  short,
  subject,
  author,
  at,
})

const now = 1_764_800_000_000

/** The checkout the panel reads: a git clone that follows GitHub's `origin`, as a person's does. */
const checkout: UpdateCheckout = {
  directory: '/srv/notrecode',
  vcs: 'git',
  remote: 'origin',
  branch: 'main',
  head: 'a1b2c3d4',
  headAt: now - 5 * 60 * 60_000,
  repositoryUrl: 'https://github.com/astahmer/notrecode',
}

/** The page a revision's id links to (`checkout.repositoryUrl` plus the commit). */
const commitPage = (short: string) => `https://github.com/astahmer/notrecode/commit/${short}${'0'.repeat(32)}`

const status = (over: Partial<UpdateStatus> = {}): UpdateStatus => ({
  checkout,
  behind: 0,
  ahead: 0,
  restart: 0,
  notRunning: [],
  restartPlan: null,
  incoming: [],
  files: 0,
  installs: false,
  fetchedAt: now - 3 * 60 * 60_000,
  canApply: false,
  blocked: null,
  changed: [],
  commands: ['cd /srv/notrecode', 'git fetch origin main', 'git merge --ff-only origin/main', 'pnpm install', 'notre serve'],
  unavailable: null,
  ...over,
})

const behind = status({
  behind: 2,
  incoming: [
    revision('yxvllqnt', 'fix(ui): align the backdrop fade', 'neolectron', now - 3 * 60 * 60_000),
    revision('tnwrytty', 'feat(ui): add the Koi Pond theme', 'Josselin', now - 2 * 24 * 60 * 60_000),
  ],
  files: 14,
  installs: true,
  canApply: true,
})

const ageOf = (at: number) => TextKit.age({ now, at, style: 'row' })

const chip = Locator.attr('data-notrecode-update', 'chip')

const installed: InstallationVersion = {
  version: '0.3.0',
  commit: `a1b2c3d4${'0'.repeat(32)}`,
  commitUrl: `https://github.com/astahmer/notrecode/commit/a1b2c3d4${'0'.repeat(32)}`,
  releasedAt: '2025-12-01T10:00:00Z',
  source: 'checkout',
}

/** The panel as it opens: the version read answered, so a scene starts from what the installation runs. */
const panel = (options: { readonly uptime: ServerUptime | null } = { uptime: null }) =>
  Effect.map(HtmlScene.make(UpdateNotrecodeNoDeps, {}), s =>
    s.resolve(LoadVersion, UpdateMessage.LoadedVersion({ version: installed })).resolve(LoadUptime, UpdateMessage.LoadedUptime(options)),
  )

describe('Update NOTREcode', () => {
  it.effect(
    'ui.contributions lists the Update NOTREcode panel, its rail count and its status chip for plugin-manager',
    () =>
      Effect.gen(function* () {
        const { home } = yield* scratch
        const entries = yield* session({
          home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            return yield* kernel.invoke(uiContributions, {})
          }),
        })
        const panel = entries.find(entry => entry._tag === 'PanelKind' && entry.id === 'notrecode-update')
        assert.deepInclude(panel, {
          plugin: 'plugin-manager',
          title: 'Update NOTREcode',
          source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/update' },
        })
        // The rail item counts the revisions waiting, as every badged panel's does: `installation.updates`'s `behind`.
        assert.deepInclude(panel, {
          badge: {
            operation: 'installation.updates',
            field: 'behind',
            otherwise: { field: 'restart', tone: 'success' },
            watch: 'installation.watch',
            watchSnapshot: false,
          },
        })
        const item = entries.find(entry => entry._tag === 'SlotItem' && entry.id === 'notrecode-update.chip')
        assert.deepInclude(item, { slot: 'statusbar.items', source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/update-chip' } })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.effect('chip: draws nothing while the checkout is up to date, and "Update · N" while behind', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(UpdateChipNoDeps, {})
      s.expectHas(LoadBehind.make())
      s.resolve(LoadBehind, UpdateChipMessage.Loaded({ behind: 0 }))
        .expect(chip)
        .toBeAbsent()
      const waiting = yield* HtmlScene.make(UpdateChipNoDeps, {})
      waiting
        .resolve(LoadBehind, UpdateChipMessage.Loaded({ behind: 14 }))
        .expect(chip)
        .toHaveText('Update · 14')
    }),
  )

  /**
   * Owner round 18 (img1): the chip opens a popover against the status bar, as DSH's status items do: what is new, Check
   * for updates and Update… in place, and Open details for the Update NOTREcode panel, which stays.
   */
  it.effect('chip: a press opens the summary popover with Check, Update and Open details', () =>
    Effect.gen(function* () {
      const popover = (part: string) => Locator.attr('data-update-popover', part)
      const s = yield* HtmlScene.make(UpdateChipNoDeps, {})
      s.resolve(LoadBehind, UpdateChipMessage.Loaded({ behind: 2 }))
        .click(chip)
        .expectExact(LoadSummary.make())
        .resolve(LoadSummary, UpdateChipMessage.Summary({ status: behind, now }))
        .expect(popover('headline'))
        .toHaveText('2 new revisions')
        .expect(Locator.inside(popover('incoming'), Locator.tag('li')))
        .toHaveCount(2)
        // The popover's list carries the same dates the panel's does.
        .expect(Locator.inside(popover('incoming'), Locator.text(ageOf(now - 3 * 60 * 60_000), { exact: true })))
        .toExist()
        .click(popover('check'))
        .expectExact(CheckSummary.make())
        .resolve(CheckSummary, UpdateChipMessage.Summary({ status: behind, now }))
        .click(popover('apply'))
        .expectExact(AskApply.make({ behind: 2, branch: 'origin/main' }))
        .resolve(AskApply, UpdateChipMessage.CancelledApply())
        .click(popover('details'))
        .emitted(IslandEvents.OpenPanel({ kind: 'notrecode-update', params: {} }))
    }),
  )

  it.effect('chip: a failed first read says why, and nothing still says the checkout is being read', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(UpdateChipNoDeps, {})
      s.resolve(LoadBehind, UpdateChipMessage.Loaded({ behind: 2 })).click(chip)
      s.expect(Locator.text('Reading the NOTREcode checkout…')).toExist()
      s.resolve(LoadSummary, UpdateChipMessage.Failed({ message: 'boom' }))
      s.expect(Locator.attr('role', 'alert')).toHaveText(/^Couldn’t read the NOTREcode checkout\. Nothing was updated\.\s*Boom\.\s*Retry$/u)
      s.expect(Locator.text('Reading the NOTREcode checkout…')).toBeAbsent()
      s.click(Locator.text('Retry')).expectExact(LoadSummary.make())
      s.expect(Locator.text('Reading the NOTREcode checkout…')).toExist()
      s.resolve(LoadSummary, UpdateChipMessage.Failed({ message: 'boom' }))
    }),
  )

  it.effect('shows the latest fetched commit and its age beside the running build, or unknown without a ref', () =>
    Effect.gen(function* () {
      const latest = Locator.attr('id', 'update-latest')
      const s = yield* panel()
      s.resolve(LoadStatus, UpdateMessage.Loaded({ status: behind, now }))
        .expect(Locator.inside(latest, HtmlLocator.role('link', { name: 'yxvllqnt' })))
        .toHaveAttribute('href', commitPage('yxvllqnt'))
        .expect(latest)
        .toHaveText(`Latest fetched yxvllqnt ${TextKit.age({ now, at: now - 3 * 60 * 60_000, style: 'detail' })}`)
      const unknown = yield* panel()
      unknown
        .resolve(LoadStatus, UpdateMessage.Loaded({ status: status({ unavailable: 'Not fetched' }), now }))
        .expect(latest)
        .toHaveText('Latest fetched unknown')
    }),
  )

  it.effect('panel: lists the waiting revisions with what they change, and Update asks the page dialog before it runs', () =>
    Effect.gen(function* () {
      const s = yield* panel()
      s.resolve(LoadStatus, UpdateMessage.Loaded({ status: behind, now }))
        .expect(Locator.attr('id', 'update-headline'))
        .toHaveText('2 new revisions for notrecode: review them, then Update')
        .expect(Locator.attr('id', 'update-facts'))
        .toHaveText('/srv/notrecode· origin/main · at a1b2c3d4 5h ago· fetched 3h ago')
        .expect(Locator.attr('data-revision', 'yxvllqnt'))
        .toHaveText(`yxvllqntfix(ui): align the backdrop fadeneolectron${ageOf(now - 3 * 60 * 60_000)}`)
        // The age counts from the answer's clock; its tooltip is the whole local stamp.
        .expect(Locator.inside(Locator.attr('data-revision', 'yxvllqnt'), Locator.attr('data-part', 'revision-age')))
        .toHaveText(ageOf(now - 3 * 60 * 60_000))
        .expect(Locator.inside(Locator.attr('data-revision', 'yxvllqnt'), Locator.attr('data-part', 'revision-age')))
        .toHaveAttribute('data-tip', TextKit.fullDate({ at: now - 3 * 60 * 60_000 }))
        .expect(Locator.inside(Locator.attr('data-revision', 'tnwrytty'), Locator.attr('data-part', 'revision-age')))
        .toHaveText(ageOf(now - 2 * 24 * 60 * 60_000))
        // The id is the way to the revision itself, on the remote this checkout follows.
        .expect(Locator.inside(Locator.attr('data-revision', 'yxvllqnt'), HtmlLocator.role('link', { name: 'yxvllqnt' })))
        .toHaveAttribute('href', commitPage('yxvllqnt'))
        .expect(Locator.text('dependencies changed: pnpm install'))
        .toExist()
        .expect(Locator.attr('id', 'update-by-hand'))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Update…' }))
        .expectExact(AskUpdate.make({ behind: 2, branch: 'origin/main' }))
        .resolve(AskUpdate, UpdateMessage.ConfirmedUpdate())
        .expectExact(ApplyUpdate.make())
        .resolve(
          ApplyUpdate,
          UpdateMessage.Applied({
            applied: {
              from: 'a1b2c3d4',
              to: 'yxvllqnt',
              count: 2,
              files: [],
              ran: ['pnpm install --frozen-lockfile', 'node apps/cli/build.ts --no-binaries'],
              problem: null,
              next: ['notre serve'],
              status: status(),
            },
            now,
          }),
        )
        .expect(Locator.attr('id', 'update-applied'))
        .toExist()
        // Owner r70 #1: the update installs and builds itself; only the restart is left, one press away.
        .expect(Locator.text('Updated a1b2c3d4 → yxvllqnt: 2 revisions, ran pnpm install --frozen-lockfile, then node apps/cli/build.ts --no-binaries'))
        .toExist()
        .expect(Locator.attr('id', 'update-next'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'update-headline'))
        .toHaveText('notrecode is up to date with origin/main')
        // The restart the update needs is one press: serve.restart hands the port to the new build.
        .click(HtmlLocator.role('button', { name: 'Restart server' }))
        .expectExact(RestartServer.make())
        .expect(HtmlLocator.role('button', { name: 'Restarting…' }))
        .toHaveAttribute('disabled')
        .resolve(
          RestartServer,
          UpdateMessage.Restarted({ restarted: { previousPid: 4100, nextPid: 4200, url: 'http://127.0.0.1:7340', log: '/srv/home/logs/serve.log' } }),
        )
        .expect(Locator.attr('id', 'update-restarted'))
        .toHaveText('The new server took over; turns in progress finish on the old one, and this page reconnects on its own.')
        .expect(Locator.attr('data-update-action', 'restart'))
        .toBeAbsent()
    }),
  )

  /**
   * Owner report: the ids in What's new were text, so nothing let a person read a revision where it lives. Off GitHub
   * there is no page to open, and the id stays text rather than a link to nowhere.
   */
  it.effect('panel: a build that fails after the update names the failure and the steps left to run by hand', () =>
    Effect.gen(function* () {
      const s = yield* panel()
      s.resolve(LoadStatus, UpdateMessage.Loaded({ status: behind, now }))
        .click(HtmlLocator.role('button', { name: 'Update…' }))
        .resolve(AskUpdate, UpdateMessage.ConfirmedUpdate())
        .resolve(
          ApplyUpdate,
          UpdateMessage.Applied({
            applied: {
              from: 'a1b2c3d4',
              to: 'yxvllqnt',
              count: 2,
              files: [],
              ran: [],
              problem: 'node apps/cli/build.ts --no-binaries exited with 1: out of memory',
              next: ['cd /srv/notrecode && node apps/cli/build.ts --no-binaries', 'notre serve'],
              status: status(),
            },
            now,
          }),
        )
        .expect(Locator.attr('id', 'update-problem'))
        .toExist()
        .expect(Locator.attr('id', 'update-next'))
        .toExist()
    }),
  )

  // Owner 2026-12-11: the rail badge said 6 while the open panel said "up to date": a fetch made elsewhere moved the
  // badge's 30 s reads, and the panel had read once when it opened.
  it.effect('panel: follows the answers the badge reads, and a press in flight keeps its own answer', () =>
    Effect.gen(function* () {
      const s = yield* panel()
      s.resolve(LoadStatus, UpdateMessage.Loaded({ status: status(), now }))
        .expect(Locator.attr('id', 'update-headline'))
        .toHaveText('notrecode is up to date with origin/main')
        .subscription('status', UpdateMessage.Refreshed({ status: behind, now }))
        .expect(Locator.attr('id', 'update-headline'))
        .toHaveText('2 new revisions for notrecode: review them, then Update')
        .click(HtmlLocator.role('button', { name: 'Check for updates' }))
        .expectExact(FetchUpdates.make())
        .subscription('status', UpdateMessage.Refreshed({ status: status(), now }))
        .expect(Locator.attr('id', 'update-headline'))
        .toHaveText('2 new revisions for notrecode: review them, then Update')
        .resolve(FetchUpdates, UpdateMessage.Loaded({ status: status(), now }))
        .expect(Locator.attr('id', 'update-headline'))
        .toHaveText('notrecode is up to date with origin/main')
    }),
  )

  it.effect('panel: a revision id opens its commit page, and stays text when the remote is not GitHub', () =>
    Effect.gen(function* () {
      const s = yield* panel()
      s.resolve(LoadStatus, UpdateMessage.Loaded({ status: behind, now }))
        .expect(Locator.inside(Locator.attr('id', 'update-facts'), HtmlLocator.role('link', { name: 'a1b2c3d4' })))
        .toHaveAttribute('href', 'https://github.com/astahmer/notrecode/commit/a1b2c3d4')
        .expect(Locator.inside(Locator.attr('data-revision', 'tnwrytty'), HtmlLocator.role('link', { name: 'tnwrytty' })))
        .toHaveAttribute('href', commitPage('tnwrytty'))
        .expect(Locator.inside(Locator.attr('data-revision', 'tnwrytty'), HtmlLocator.role('link', { name: 'tnwrytty' })))
        .toHaveAttribute('target', '_blank')
      const elsewhere = yield* panel()
      elsewhere
        .resolve(LoadStatus, UpdateMessage.Loaded({ status: { ...behind, checkout: { ...checkout, repositoryUrl: null } }, now }))
        .expect(Locator.inside(Locator.attr('data-revision', 'yxvllqnt'), HtmlLocator.role('link')))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('id', 'update-facts'), HtmlLocator.role('link')))
        .toBeAbsent()
        .expect(Locator.attr('data-revision', 'yxvllqnt'))
        .toHaveText(`yxvllqntfix(ui): align the backdrop fadeneolectron${ageOf(now - 3 * 60 * 60_000)}`)
    }),
  )

  it.effect('panel: Check for updates fetches on the press; a cancelled Update and a blocked checkout change nothing', () =>
    Effect.gen(function* () {
      const s = yield* panel()
      s.resolve(LoadStatus, UpdateMessage.Loaded({ status: status({ fetchedAt: null }), now }))
        .expect(Locator.attr('id', 'update-facts'))
        .toHaveText('/srv/notrecode· origin/main · at a1b2c3d4 5h ago· never fetched here')
        .click(HtmlLocator.role('button', { name: 'Check for updates' }))
        .expectExact(FetchUpdates.make())
        .resolve(FetchUpdates, UpdateMessage.Loaded({ status: behind, now }))
        .click(HtmlLocator.role('button', { name: 'Update…' }))
        .resolve(AskUpdate, UpdateMessage.CancelledUpdate())
        .expect(Locator.attr('id', 'update-applied'))
        .toBeAbsent()
        .click(HtmlLocator.role('button', { name: 'Check for updates' }))
        .resolve(
          FetchUpdates,
          UpdateMessage.Loaded({
            status: { ...behind, canApply: false, blocked: 'The checkout has uncommitted edits: commit or stash them (`git stash`), then Update.' },
            now,
          }),
        )
        .expect(Locator.attr('id', 'update-blocked'))
        .toHaveText('The checkout has uncommitted edits: commit or stash them (`git stash`), then Update.')
        .expect(HtmlLocator.role('button', { name: 'Update…' }))
        .toHaveAttribute('disabled')
    }),
  )

  /**
   * Owner 2026-12-18: local changes in the installed checkout greyed Update and said to run jj commit or jj restore. The
   * panel offers both: Keep in a revision sets them aside, Drop… asks first and drops only on the confirmation.
   */
  it.effect('panel: local changes offer Keep in a revision, and Drop… drops them only once the dialog confirms', () =>
    Effect.gen(function* () {
      const dirty = { ...behind, canApply: false, changed: ['README.md', 'local.txt'], blocked: 'The checkout has local changes' }
      const s = yield* panel()
      s.resolve(LoadStatus, UpdateMessage.Loaded({ status: dirty, now }))
        .expect(Locator.attr('id', 'update-blocked'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'update-local-changes'))
        .toHaveText('Local changes in README.md, local.txtKeep in a revisionDrop…')
        .expect(Locator.attr('id', 'update-headline'))
        .toHaveText('2 new revisions for notrecode: review them, then Update')
        .click(HtmlLocator.role('button', { name: 'Keep in a revision' }))
        .expectExact(KeepChanges.make())
        .expect(HtmlLocator.role('button', { name: 'Keeping…' }))
        .toBeDisabled()
        .resolve(KeepChanges, UpdateMessage.Loaded({ status: behind, now }))
        .expect(Locator.attr('id', 'update-local-changes'))
        .toBeAbsent()
        .expect(HtmlLocator.role('button', { name: 'Update…' }))
        .toBeDisabled(false)
      const dropping = yield* panel()
      dropping
        .resolve(LoadStatus, UpdateMessage.Loaded({ status: dirty, now }))
        .click(HtmlLocator.role('button', { name: 'Drop…' }))
        .expectExact(AskDrop.make({ files: ['README.md', 'local.txt'] }))
        .resolve(AskDrop, UpdateMessage.CancelledDrop())
        .expect(Locator.attr('id', 'update-local-changes'))
        .toHaveText('Local changes in README.md, local.txtKeep in a revisionDrop…')
        .click(HtmlLocator.role('button', { name: 'Drop…' }))
        .resolve(AskDrop, UpdateMessage.ConfirmedDrop())
        .expectExact(DropChanges.make())
        .resolve(DropChanges, UpdateMessage.Loaded({ status: behind, now }))
        .expect(Locator.attr('id', 'update-local-changes'))
        .toBeAbsent()
    }),
  )

  /**
   * Owner report: the panel's Update… was greyed while nobody had clicked it. A check in flight is no reason to hold an
   * update back (the press asks first, and `installation.update` re-reads the checkout before it moves anything), and a
   * checkout the update cannot fast-forward names why in one line instead of leaving a dead grey button.
   */
  it.effect('panel: a check in flight leaves Update… ready, and an update that cannot run says why in one line', () =>
    Effect.gen(function* () {
      const s = yield* panel()
      s.resolve(LoadStatus, UpdateMessage.Loaded({ status: behind, now }))
        .expect(HtmlLocator.role('button', { name: 'Update…' }))
        .toBeDisabled(false)
        .click(HtmlLocator.role('button', { name: 'Check for updates' }))
        .expectExact(FetchUpdates.make())
        // Checking greys the check itself, never the update it will make possible.
        .expect(HtmlLocator.role('button', { name: 'Checking…' }))
        .toBeDisabled()
        .expect(HtmlLocator.role('button', { name: 'Update…' }))
        .toBeDisabled(false)
        .resolve(FetchUpdates, UpdateMessage.Loaded({ status: { ...behind, canApply: false, blocked: null }, now }))
        .expect(Locator.attr('id', 'update-headline'))
        .toHaveText('2 new revisions for notrecode: review them, then update by hand')
        .expect(HtmlLocator.role('button', { name: 'Update…' }))
        .toBeDisabled()
        .expect(Locator.attr('id', 'update-blocked'))
        .toHaveText('This checkout cannot be fast-forwarded from here: update it by hand with the commands below.')
    }),
  )

  /**
   * Dogfood 2026-12-04 #19: a jj checkout the update cannot move said "review them, then Update" under a disabled
   * Update button. The title names the step this panel cannot take: update it by hand.
   */
  it.effect('panel: a checkout it cannot update by itself says update by hand in the title, not then Update', () =>
    Effect.gen(function* () {
      const s = yield* panel()
      s.resolve(
        LoadStatus,
        UpdateMessage.Loaded({
          status: {
            ...behind,
            checkout: { ...checkout, vcs: 'jj' },
            canApply: false,
            blocked: 'This jj checkout carries local revisions: update it by hand with the commands below.',
            commands: ['cd /srv/notrecode', 'jj git fetch', 'jj new main@origin', 'pnpm install', 'notre serve'],
          },
          now,
        }),
      )
        .expect(Locator.attr('id', 'update-headline'))
        .toHaveText('2 new revisions for notrecode: review them, then update by hand')
        .expect(HtmlLocator.role('button', { name: 'Update…' }))
        .toBeDisabled()
        .expect(Locator.attr('id', 'update-blocked'))
        .toHaveText('This jj checkout carries local revisions: update it by hand with the commands below.')
    }),
  )

  it.effect('panel: an installation that runs from no checkout says what updates it, and offers nothing to press', () =>
    Effect.gen(function* () {
      const s = yield* panel()
      s.resolve(
        LoadStatus,
        UpdateMessage.Loaded({
          status: {
            ...status(),
            checkout: null,
            commands: [],
            fetchedAt: null,
            unavailable: 'This notrecode does not run from a checkout: `notre upgrade` updates it.',
          },
          now,
        }),
      )
        .expect(Locator.attr('id', 'update-headline'))
        .toHaveText('No checkout to update')
        .expect(Locator.attr('id', 'update-unavailable'))
        .toExist()
        .expect(Locator.attr('id', 'update-facts'))
        .toBeAbsent()
    }),
  )

  it.effect('panel: the installed version leads, and a checkout it cannot read is one line under it with Retry, not a raw error headline', () =>
    Effect.gen(function* () {
      const s = yield* panel()
      s.resolve(
        LoadStatus,
        UpdateMessage.Failed({ message: 'PluginOperationFailed: git rev-parse --short=8 HEAD exited with 128: fatal: not a git repository' }),
      )
        .expect(Locator.attr('id', 'update-version'))
        .toHaveText(/^Running NOTREcode 0\.3\.0/)
        .expect(Locator.inside(Locator.attr('id', 'update-version'), HtmlLocator.role('link', { name: 'a1b2c3d4' })))
        .toHaveAttribute('href', installed.commitUrl ?? '')
        .expect(Locator.attr('id', 'update-unreadable'))
        .toExist()
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(Locator.text('Reading the NOTREcode checkout'))
        .toBeAbsent()
        // The raw failure stays one disclosure away: what a bug report needs, never what the panel leads with.
        .expect(Locator.inside(Locator.attr('id', 'update-unreadable-detail'), Locator.text('not a git repository', { exact: false })))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Retry' }))
        .expectExact(LoadStatus.make())
        .resolve(LoadStatus, UpdateMessage.Loaded({ status: status(), now }))
        .expect(Locator.attr('id', 'update-unreadable'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'update-headline'))
        .toHaveText('notrecode is up to date with origin/main')
    }),
  )

  // Owner 2026-12-11: after an update the card still named the commit the server started from, 3 h old, and read as a
  // stale answer next to newer revisions.
  it.effect('panel: a server running an older build than the checkout says so, with Restart server', () =>
    Effect.gen(function* () {
      const s = yield* panel()
      s.resolve(LoadStatus, UpdateMessage.Loaded({ status: status(), now }))
        .expect(Locator.attr('id', 'update-restart-needed'))
        .toBeAbsent()
      const movedRevision = revision('f00dcafe', 'fix(ui): move the update ahead', 'pat', now - 5 * 60 * 60_000)
      const moved = yield* panel()
      moved
        .resolve(
          LoadStatus,
          UpdateMessage.Loaded({
            status: status({
              checkout: { ...checkout, head: 'f00dcafe' },
              restart: 1,
              notRunning: [movedRevision],
              restartPlan: { by: null, whenIdle: true },
            }),
            now,
          }),
        )
        .expect(Locator.attr('id', 'update-restart-needed'))
        .toHaveText(/restarts by itself when no agent is working/)
        .expect(Locator.attr('id', 'update-not-running'))
        .toExist()
        .expect(Locator.inside(Locator.attr('id', 'update-not-running'), Locator.attr('data-revision', 'f00dcafe')))
        .toHaveText(`f00dcafe${movedRevision.subject}${movedRevision.author}${ageOf(movedRevision.at)}`)
        .expect(Locator.inside(Locator.attr('id', 'update-not-running'), HtmlLocator.role('link', { name: 'f00dcafe' })))
        .toHaveAttribute('href', commitPage('f00dcafe'))
        .expect(Locator.inside(Locator.attr('id', 'update-restart-needed'), HtmlLocator.role('button', { name: 'Restart server' })))
        .toExist()
    }),
  )

  it.effect('panel: lists the commits the checkout holds that the server does not run yet, and when it restarts by itself', () =>
    Effect.gen(function* () {
      const at = new Date(now)
      at.setHours(0, 29, 0, 0)
      const waitingRevision = revision('c0ffee42', 'fix(plugin-manager): restart a land the hot watchers do not cover', 'pat', now - 120_000)
      const s = yield* panel()
      s.resolve(
        LoadStatus,
        UpdateMessage.Loaded({
          status: status({
            checkout: { ...checkout, head: 'c0ffee42' },
            restart: 2,
            notRunning: [waitingRevision],
            restartPlan: { by: at.getTime(), whenIdle: false },
          }),
          now,
        }),
      )
        .expect(Locator.attr('id', 'update-not-running'))
        .toExist()
        .expect(Locator.inside(Locator.attr('id', 'update-not-running'), Locator.attr('data-revision', 'c0ffee42')))
        .toHaveText(`c0ffee42${waitingRevision.subject}${waitingRevision.author}${ageOf(now - 120_000)}`)
        .expect(Locator.inside(Locator.attr('id', 'update-not-running'), HtmlLocator.role('link', { name: 'c0ffee42' })))
        .toHaveAttribute('href', commitPage('c0ffee42'))
        .expect(Locator.text('and 1 more'))
        .toExist()
        .expect(Locator.attr('id', 'update-restart-needed'))
        .toHaveText(/restarts by itself by 00:29/)
        .expect(Locator.inside(Locator.attr('id', 'update-restart-needed'), HtmlLocator.role('button', { name: 'Restart server' })))
        .toExist()
        .expect(Locator.text('The checkout is at'))
        .toBeAbsent()
    }),
  )

  // Owner 2026-12-14: Update then restart left the old build serving (the new one refused the config), and the panel kept
  // saying "restart the server to run it" with no sign anything failed.
  it.effect('panel: a restart whose next server stopped says so with its reason and hint, and Retry restarts again', () =>
    Effect.gen(function* () {
      const s = yield* panel()
      s.resolve(LoadStatus, UpdateMessage.Loaded({ status: status({ checkout: { ...checkout, head: '1fc0f793' } }), now }))
        .subscription(
          'restart-failure',
          UpdateMessage.LoadedRestartFailure({
            failure: {
              at: now - 60_000,
              nextPid: 50757,
              target: null,
              error: '/home/.notrecode/config.json: Expected no excess property — at ["fleet"].',
              hint: 'Fix or remove the reported keys. Then run `notre serve --restart` (full output: /home/.notrecode/logs/serve.log).',
              log: '/home/.notrecode/logs/serve.log',
            },
          }),
        )
        .expect(Locator.attr('id', 'update-restart-failed'))
        .toHaveText(/Restart to 1fc0f793 failed: \/home\/\.notrecode\/config\.json: Expected no excess property — at \["fleet"\]\./)
        .expect(Locator.attr('id', 'update-restart-failed'))
        .toHaveText(/Fix or remove the reported keys\./)
        // Retry replaces the plain Restart server beside the note.
        .expect(Locator.attr('data-update-action', 'restart-running'))
        .toBeAbsent()
        .click(HtmlLocator.role('button', { name: 'Retry restart' }))
        .expectExact(RestartServer.make())
        .resolve(
          RestartServer,
          UpdateMessage.Restarted({ restarted: { previousPid: 30047, nextPid: 50801, url: 'http://127.0.0.1:7340', log: '/home/.notrecode/logs/serve.log' } }),
        )
        .expect(Locator.attr('id', 'update-restart-failed'))
        .toBeAbsent()
    }),
  )

  it.effect('version line: how long the server has served and the restarts and reloads since its cold start', () =>
    Effect.gen(function* () {
      const uptime = { since: now - (3 * 60 + 5) * 60_000, restarts: 1, reloads: 12 }
      const s = yield* panel({ uptime })
      s.resolve(LoadStatus, UpdateMessage.Loaded({ status: status(), now }))
        .expect(Locator.attr('id', 'update-uptime'))
        .toHaveText('up 3h 05m · 1 restart · 12 reloads')
      const unknown = yield* panel()
      unknown
        .resolve(LoadStatus, UpdateMessage.Loaded({ status: status(), now }))
        .expect(Locator.attr('id', 'update-uptime'))
        .toBeAbsent()
      assert.strictEqual(uptimeFact({ uptime: { since: now - 42_000, restarts: 0, reloads: 0 }, now }), 'up 42s')
    }),
  )

  it.effect('panel: re-reads version and uptime when the page reconnects to a new server', () =>
    Effect.gen(function* () {
      const newer: InstallationVersion = {
        ...installed,
        commit: `b4d5e6f7${'0'.repeat(32)}`,
        commitUrl: `https://github.com/astahmer/notrecode/commit/b4d5e6f7${'0'.repeat(32)}`,
      }
      const s = yield* panel({ uptime: { since: now - 42_000, restarts: 0, reloads: 0 } })
      s.resolve(LoadStatus, UpdateMessage.Loaded({ status: status(), now }))
        .subscription('reconnect', UpdateMessage.Reconnected())
        .expectExact(LoadVersion.make(), LoadUptime.make())
        .resolve(LoadVersion, UpdateMessage.LoadedVersion({ version: newer }))
        .resolve(LoadUptime, UpdateMessage.LoadedUptime({ uptime: { since: now - 42_000, restarts: 2, reloads: 0 } }))
        .expect(Locator.attr('id', 'update-version'))
        .toHaveText(/b4d5e6f7/)
        .expect(Locator.attr('id', 'update-uptime'))
        .toHaveText('up 42s · 2 restarts')
    }),
  )

  it.effect('panel: a notre command older than the checkout says how far and what builds it, and nothing once it matches', () =>
    Effect.gen(function* () {
      const next = 'It is built again by itself once updates pause and memory is free. To build it now: cd /notre && node apps/cli/build.ts --no-binaries'
      const s = yield* panel()
      s.resolve(LoadStatus, UpdateMessage.Loaded({ status: status(), now }))
        .expect(Locator.attr('id', 'update-command-older'))
        .toBeAbsent()
        .subscription('reconnect', UpdateMessage.Reconnected())
        .resolve(LoadVersion, UpdateMessage.LoadedVersion({ version: { ...installed, command: { commit: 'c'.repeat(40), behind: 3, next } } }))
        .resolve(LoadUptime, UpdateMessage.LoadedUptime({ uptime: null }))
        .expect(Locator.attr('id', 'update-command-older'))
        .toHaveText(`The built notre command is 3 changes behind this checkout. ${next}`)
        .subscription('reconnect', UpdateMessage.Reconnected())
        .resolve(LoadVersion, UpdateMessage.LoadedVersion({ version: { ...installed, command: { commit: null, behind: null, next } } }))
        .resolve(LoadUptime, UpdateMessage.LoadedUptime({ uptime: null }))
        .expect(Locator.attr('id', 'update-command-older'))
        .toHaveText(/^The built notre command is older than this checkout\. /)
        .subscription('reconnect', UpdateMessage.Reconnected())
        .resolve(LoadVersion, UpdateMessage.LoadedVersion({ version: installed }))
        .resolve(LoadUptime, UpdateMessage.LoadedUptime({ uptime: null }))
        .expect(Locator.attr('id', 'update-command-older'))
        .toBeAbsent()
    }),
  )

  /** The scenes the viewer photographs decode as the operations' own outputs and draw through the panel's messages. */
  it.effect('scene fixtures: the populated scene leads with its version and lists its four revisions', () =>
    Effect.gen(function* () {
      const output = (operation: string) => {
        const reply = scenes.scenes.find(each => each.id === 'plugin-manager-update-populated')?.fixtures.find(each => each.operation === operation)?.reply
        assert.isTrue(reply?.ok === true, `${operation} answers in the populated scene`)
        return reply?.ok === true ? reply.output : undefined
      }
      const version = Schema.decodeUnknownSync(InstallationVersion)(output('installation.version'))
      const waiting = Schema.decodeUnknownSync(UpdateStatus)(output('installation.updates'))
      const s = yield* HtmlScene.make(UpdateNotrecodeNoDeps, {})
      s.resolve(LoadVersion, UpdateMessage.LoadedVersion({ version }))
        .resolve(LoadUptime, UpdateMessage.LoadedUptime({ uptime: null }))
        .resolve(LoadStatus, UpdateMessage.Loaded({ status: waiting, now }))
        .expect(Locator.attr('id', 'update-version'))
        .toHaveText(/^Running NOTREcode 0\.3\.0/)
        .expect(Locator.inside(Locator.attr('id', 'update-incoming'), Locator.tag('li')))
        .toHaveCount(4)
    }),
  )
})
