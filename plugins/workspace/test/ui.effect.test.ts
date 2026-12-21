import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { toolsCorePlugin } from '@notrecode/tools-core'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { workspacePlugin } from '../src/index.ts'
import { type PullRequestSummary, threadPullRequestList } from '../src/pull-request-contracts.ts'
import { pullRequestPanel } from '../src/ui-metadata.ts'
import PullRequestIsland, { LoadPullRequest, OpenPullRequest, PullRequestEvents, PullRequestMessage, PullRequestNoDeps } from '../src/ui/pull-request.ts'
import { decodeGitHubPulls } from './github-replay.ts'
import { services } from './harness.ts'

/**
 * The Pull request panel (W-order N7): one thread workspace's pull request on GitHub — its number, title, state and the
 * way to it — or, with none, the form that opens one behind a confirmation that says who will see it. The plugin owns
 * the panel kind (`ui-metadata.ts`) and an Effect UI island, so the palette opens it without the page carrying the
 * panel's code until it is drawn.
 *
 * What the panel must never get wrong, and what these tests pin: the refusal's own next step is what the panel shows
 * (`notre config set …` with no token, the snapshot command for a dirty workspace), so a person is never left at a dead
 * end and never offered Open where it cannot work; the token itself never reaches the page, because the panel calls the
 * operations and never the forge; a branch that already has an open pull request is not opened twice; and two panels of
 * two threads keep their own draft (writing plugins, rule 7).
 *
 * The rows are the recorded GitHub payloads from `fixtures/github-pulls.json`, decoded through the operation's own
 * Schema: a drifted fixture fails here rather than in a capture.
 */

/** The recorded pull request as GitHub answers it, reduced to the fields this plugin's contract keeps. */
const RecordedPull = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  html_url: Schema.String,
  state: Schema.Literals(['open', 'closed']),
  head: Schema.Struct({ ref: Schema.String }),
  base: Schema.Struct({ ref: Schema.String }),
})

/** The recorded list payload, as `thread.pullRequest.list` returns it. */
const recordedPullRequests = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const fixture = decodeGitHubPulls(yield* fs.readFileString(path.join(import.meta.dirname, 'fixtures', 'github-pulls.json')))

  return Schema.decodeUnknownSync(Schema.Array(RecordedPull))(fixture.list.body).map((recorded): PullRequestSummary => ({
    number: recorded.number,
    title: recorded.title,
    url: recorded.html_url,
    state: recorded.state,
    head: recorded.head.ref,
    base: recorded.base.ref,
  }))
})

/** The thread the panel is open for: what its `threadId` param names. */
const thread = 'th1'

const loaded = (pullRequests: ReadonlyArray<PullRequestSummary>) => PullRequestMessage.Loaded({ threadId: thread, pullRequests: [...pullRequests] })

/** The panel as it opens: its one read resolved, so each scene drives only the interaction it is about. */
const opened = (message: typeof PullRequestMessage.Type = loaded([])) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestNoDeps, {})

    return s.resolve(LoadPullRequest, message)
  })

/**
 * The layout package's seam as a fixture: `ui.contributions` with no contribution of its own. Workspace selects it by
 * id (`plugin.ts`), never through `@notrecode/docklayout/contracts`, so this is the kernel a workspace-only installation
 * runs — and the panel kind still arrives.
 */
const uiContributions = defineOperation({
  id: 'ui.contributions',
  kind: 'query',
  input: Schema.Struct({ slot: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(Schema.Unknown),
})

const uiSeam = definePlugin({
  id: 'ui-seam-fixture',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'empty', strength: 'default', run: () => Effect.succeed([]) })]),
})

/** A contribution entry as the shell reads it: a panel kind naming the island module it draws. */
const PanelKind = Schema.Struct({
  _tag: Schema.Literal('PanelKind'),
  plugin: Schema.String,
  id: Schema.String,
  title: Schema.String,
  multiple: Schema.optionalKey(Schema.Boolean),
  source: Schema.Struct({ _tag: Schema.String, module: Schema.optionalKey(Schema.String) }),
})

describe('Pull request panel', () => {
  it.effect('the workspace plugin contributes its panel kinds, each drawn by its own Effect UI island', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([workspacePlugin(), toolsCorePlugin(), uiSeam])
      const entries = yield* kernel.invoke(uiContributions, {}).pipe(withInvocation(human('alice')))
      const panels = entries.flatMap(entry => {
        const decoded = Schema.decodeUnknownOption(PanelKind)(entry)
        return decoded._tag === 'Some' && decoded.value.plugin === 'workspace' ? [decoded.value] : []
      })
      assert.deepStrictEqual(
        panels.map(panel => [
          panel.id,
          panel.title,
          panel.multiple ?? false,
          panel.source._tag,
          panel.source._tag === 'Island' ? panel.source.module : panel.source._tag,
        ]),
        // `multiple`: two Pull request panels are two threads' views, which the last scene below proves. The History
        // panel (`vcs-history.effect.test.ts`) is the plugin's second kind, and the Workspaces board (two panels
        // keep their own filter and folds, `workspaces-ui.effect.test.ts`) its third.
        [
          ['pull-request', 'Pull request', true, 'Island', '@notrecode/workspace/ui/pull-request'],
          ['vcs-history', 'VCS', true, 'Island', '@notrecode/workspace/ui/vcs-history'],
          ['workspaces', 'Workspaces', true, 'Island', '@notrecode/workspace/ui/workspaces'],
        ],
      )
      // The contributed module is this package's own `./ui/pull-request` export: a mountable component and its events.
      assert.isDefined(PullRequestIsland.component)
      assert.strictEqual(PullRequestIsland.events, PullRequestEvents)
      // The panel reads its thread from this one parameter, so a link to a thread's pull request is shareable.
      assert.deepStrictEqual(Object.keys(PullRequestIsland.urlParams?.fields ?? {}), ['threadId'])
      assert.strictEqual(pullRequestPanel.id, 'pull-request')
    }).pipe(Effect.provide(services)),
  )
})

describe('Pull request panel on Effect UI', () => {
  it.effect('scene: an installation with no token shows the config command and offers no Open button', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([workspacePlugin(), toolsCorePlugin()])
      // The refusal the panel draws is the operation's own: publishing is off until a token reference is configured.
      const refused = yield* Effect.result(kernel.invoke(threadPullRequestList, { thread })).pipe(withInvocation(human('alice')))
      if (refused._tag !== 'Failure') assert.fail('an installation without a token must refuse the list')
      const message = refused.failure.message ?? ''
      const hint = refused.failure.hint ?? ''
      assert.include(hint, 'notre config set workspace.pullRequests.secret secret:GITHUB')
      const s = yield* opened(PullRequestMessage.Refused({ threadId: thread, message, hint }))
      s.expect(Locator.attr('data-pull-request-refusal')).toHaveText(message)
      s.expect(Locator.attr('data-pull-request-hint')).toHaveText(hint)
      // Without a token there is nothing to open a pull request with, so the panel does not offer it.
      s.expect(Locator.attr('data-pull-request-action', 'open')).toBeAbsent()
    }).pipe(Effect.provide(services)),
  )

  it.effect('scene: an open pull request is its number, state, title, branch and link, and is not opened twice', () =>
    Effect.gen(function* () {
      const pullRequests = yield* recordedPullRequests
      const [pull] = pullRequests
      assert.isDefined(pull, 'the recorded fixture carries one pull request')
      const s = yield* opened(loaded(pullRequests))
      s.expect(Locator.attr('data-pull-request', '7')).toExist()
      s.expect(Locator.attr('data-pull-request-number')).toHaveText('#7')
      s.expect(Locator.attr('data-pull-request-state')).toHaveText('Open')
      s.expect(Locator.attr('data-pull-request-title')).toHaveText('Publish the thread change')
      s.expect(Locator.attr('data-pull-request-branch')).toHaveText('topic → main')
      s.expect(Locator.attr('data-pull-request-link')).toHaveAttribute('href', 'https://github.com/example/project/pull/7')
      // One branch, one pull request: the operation refuses a second, so the panel never offers one.
      s.expect(Locator.attr('data-pull-request-action', 'open')).toBeAbsent()
      s.expect(Locator.attr('data-pull-request-empty')).toBeAbsent()
    }).pipe(Effect.provide(services)),
  )

  it.effect("scene: a plugin's pull request entry is a button on each row, filled with the row's number and thread", () =>
    Effect.gen(function* () {
      pageMenuItems.provide(() => [
        {
          _tag: 'MenuItem',
          plugin: 'code-viewer',
          id: 'open-pull-request',
          menu: 'pull-request',
          title: 'Open in viewer',
          command: 'page.codeviewer.open',
          input: { sourceText: 'pr:{number};thread={threadId}' },
        },
      ])
      const pullRequests = yield* recordedPullRequests
      const s = yield* opened(loaded(pullRequests))
      s.expect(Locator.attr('data-pull-request-entry', 'plugin:code-viewer/open-pull-request')).toHaveText('Open in viewer')
      s.click(Locator.attr('data-pull-request-entry', 'plugin:code-viewer/open-pull-request')).emitted(
        IslandEvents.RunCommand({ command: 'codeviewer.open', input: { sourceText: `pr:7;thread=${thread}` } }),
      )
    }).pipe(Effect.provide(services), Effect.ensuring(Effect.sync(() => pageMenuItems.provide(() => [])))),
  )

  it.effect('scene: with no pull request, the form asks for a title and body behind a confirmation that says who sees it', () =>
    Effect.gen(function* () {
      const pullRequests = yield* recordedPullRequests
      const [pull] = pullRequests
      assert.isDefined(pull, 'the recorded fixture carries one pull request')
      const s = yield* opened()
      s.expect(Locator.attr('data-pull-request-empty')).toHaveText(/No pull request yet/)
      s.click(Locator.attr('data-pull-request-action', 'open'))
      s.expect(Locator.attr('data-pull-request-form')).toExist()
      s.expect(Locator.attr('data-pull-request-confirm')).toBeAbsent()
      s.type(Locator.attr('id', 'pull-request-title'), 'Publish the thread change')
      s.type(Locator.attr('id', 'pull-request-body'), 'What it changes, in a sentence.')
      s.click(Locator.attr('data-pull-request-action', 'review'))
      // The confirmation names who sees it, before anything leaves the machine.
      s.expect(Locator.attr('data-pull-request-confirm')).toHaveText(/Everyone with access to the repository sees this pull request/)
      s.click(Locator.attr('data-pull-request-action', 'confirm'))
      s.expectExact(OpenPullRequest.make({ thread, title: 'Publish the thread change', body: 'What it changes, in a sentence.' }))
      s.resolve(OpenPullRequest, PullRequestMessage.Opened({ pullRequest: pull }))
      s.expect(Locator.attr('data-pull-request-notice')).toHaveText(/Opened pull request #7/)
      s.expect(Locator.attr('data-pull-request', '7')).toExist()
      s.expect(Locator.attr('data-pull-request-form')).toBeAbsent()
    }).pipe(Effect.provide(services)),
  )

  it.effect('scene: an open the workspace refuses keeps the draft and names its own next step', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-pull-request-action', 'open'))
      s.type(Locator.attr('id', 'pull-request-title'), 'Publish the thread change')
      s.click(Locator.attr('data-pull-request-action', 'review'))
      s.click(Locator.attr('data-pull-request-action', 'confirm'))
      s.expectExact(OpenPullRequest.make({ thread, title: 'Publish the thread change', body: '' }))
      // The refusal is the operation's: a dirty workspace names the snapshot command, and the draft stays for a retry.
      s.resolve(
        OpenPullRequest,
        PullRequestMessage.Refused({
          threadId: thread,
          message: 'The workspace has uncommitted changes.',
          hint: 'Snapshot them first (`notre workspaces snapshot --message <text>`), then retry: a pull request publishes committed work only.',
        }),
      )
      s.expect(Locator.attr('data-pull-request-refusal')).toHaveText('The workspace has uncommitted changes.')
      s.expect(Locator.attr('data-pull-request-hint')).toHaveText(/notre workspaces snapshot/)
      s.expect(Locator.attr('id', 'pull-request-title')).toHaveValue('Publish the thread change')
    }).pipe(Effect.provide(services)),
  )

  it.effect('scene: a panel opened without a thread says which thread it shows, and offers nothing else', () =>
    Effect.gen(function* () {
      const s = yield* opened(PullRequestMessage.Loaded({ threadId: '', pullRequests: [] }))
      s.expect(Locator.attr('data-pull-request-no-thread')).toHaveText(/Open a thread/)
      s.expect(Locator.attr('data-pull-request-action', 'open')).toBeAbsent()
      s.expect(Locator.attr('data-pull-request-empty')).toBeAbsent()
    }).pipe(Effect.provide(services)),
  )

  it.effect('scene: two panels keep their own draft, so one composes without the other (writing plugins, rule 7)', () =>
    Effect.gen(function* () {
      // Neither panel has a pull request yet, so both offer the form and each keeps its own.
      const one = yield* opened()
      const two = yield* opened()
      one.click(Locator.attr('data-pull-request-action', 'open'))
      one.type(Locator.attr('id', 'pull-request-title'), 'Mine')
      one.expect(Locator.attr('data-pull-request-form')).toExist()
      one.expect(Locator.attr('id', 'pull-request-title')).toHaveValue('Mine')
      // The second panel of the same kind keeps its own view: no form, and no title from the first.
      two.expect(Locator.attr('data-pull-request-form')).toBeAbsent()
      two.expect(Locator.attr('id', 'pull-request-title')).toBeAbsent()
      two.expect(Locator.attr('data-pull-request-empty')).toExist()
    }).pipe(Effect.provide(services)),
  )
})
