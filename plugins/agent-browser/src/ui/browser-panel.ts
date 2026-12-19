import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { KernelClient } from '@notrecode/web-plugin/client'
import { truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { Clock, Effect, Schema } from 'effect'
import { BrowserRefused, browserClose, browserOffMessage, browserScreenshot, browserSnapshot, browserStatus } from '../contracts.ts'

/**
 * The thread browser panel (work order Q33): the browser an agent drives for UI work, drawn beside the thread it
 * belongs to. Rebuilt after Browserbase's session view and Playwright's trace viewer (plugins/agent-browser/README.md):
 * the thread by its title as the panel's heading, the page as a browser window — its title as the tab, its URL in an
 * address bar, the last frame filling it — and who drives it as one chip. A browser that never opened a page, a browser
 * that is off, a closed one and a panel with no thread are empty states that name the next step, never a blank frame.
 *
 * One frame per read, never a timer: a screenshot is a browser round-trip, so the panel captures once when it is drawn,
 * once per Refresh, and once when a person gives the browser back. A CDP screencast is the honest always-live transport
 * and is recorded as the next step in `plugins/agent-browser/README.md` (chunk 2); this panel does not pretend to it.
 *
 * The hand-off is what a person does with a view-only panel: Take over stops the captures, names the URL to open and
 * lets them drive the page themselves; Give it back returns the input to the agent and captures the state it inherits.
 * Closing is the one write that leaves nothing behind: `browser.close` ends the Chromium and removes the profile, which
 * is what archiving or purging the thread does too, so the panel closes with its thread and says so.
 *
 * An Effect UI island (`apps/web/src/web/effect-ui/island.ts`): the shell gives it a palette row and a panel kind from
 * `ui-metadata.ts`, and every read and write goes through the page's own connection, where the kernel checks it.
 */

/** A page the browser shows before anything navigated it: there is nothing to look at, so the panel captures no frame. */
const blank = (url: string): boolean => url === '' || url === 'about:blank'

/** The thread's title, read by id through `threads.get` so the threads plugin stays an optional peer. */
const ThreadTitle = Schema.Struct({ title: Schema.String })

const titleOf = (client: KernelClient['Service']) => (threadId: string) =>
  client.invokeById('threads.get', { thread: threadId }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ThreadTitle)),
    Effect.map(thread => thread.title),
    Effect.orElseSucceed(() => ''),
  )

/**
 * One read of the page: the URL and title `browser.snapshot` answers, and the base64 PNG `browser.screenshot` does.
 * `browser.status` comes first: a snapshot of a thread with no browser would launch a Chromium just to show nothing.
 */
export const readFrame = (client: KernelClient['Service']) => (threadId: string) =>
  Effect.gen(function* () {
    const status = yield* client.invoke(browserStatus, { threadId })
    if (!status.open) return { url: '', title: '', shot: '', capturedAt: yield* Clock.currentTimeMillis }
    const page = yield* client.invoke(browserSnapshot, { threadId })
    const shot = blank(page.url) ? '' : (yield* client.invoke(browserScreenshot, { threadId })).base64

    return { url: page.url, title: page.title, shot, capturedAt: yield* Clock.currentTimeMillis }
  })

/** A failed read, and whether it is the plugin saying it is off: that is a state with a switch, not an error. */
const failure = (error: unknown) =>
  BrowserPanelMessage.Failed({ message: describeError(error), off: Schema.is(BrowserRefused)(error) && error.message === browserOffMessage })

export const BrowserPanelMessage = UiSchema.TaggedEnum({
  /** `threadTitle`: the thread's title from `threads.get`, `''` when that read could not answer. */
  Loaded: { threadId: Schema.String, threadTitle: Schema.String, url: Schema.String, title: Schema.String, shot: Schema.String, capturedAt: Schema.Int },
  Captured: { url: Schema.String, title: Schema.String, shot: Schema.String, capturedAt: Schema.Int },
  /** `browser.close` answered: the Chromium is gone and its profile removed. */
  Closed: {},
  /** The panel was mounted with no thread: a panel beside a thread is the only thing it can show. */
  Unattached: {},
  /** `off`: the plugin is turned off, which the panel draws as its off state with the switch. */
  Failed: { message: Schema.String, off: Schema.Boolean },
  Refreshed: {},
  ClickedTakeOver: {},
  ClickedGiveBack: {},
  ClickedClose: {},
  ClickedKeepOpen: {},
  ConfirmedClose: {},
})

/** The panel's thread, from the params the shell mounted it with; `''` when it was opened without one. */
const threadOf = (params: Readonly<Record<string, string>>): string => params['threadId'] ?? ''

/** `browser.status`, then `browser.snapshot` and `browser.screenshot` for this panel's thread, at mount and on each Refresh. */
export class LoadFrame extends Command.Service<LoadFrame>()('browser-panel/LoadFrame', {
  args: {},
  success: BrowserPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = threadOf(yield* IslandParams)

      return () =>
        threadId === ''
          ? Effect.succeed(BrowserPanelMessage.Unattached())
          : Effect.all({ frame: readFrame(client)(threadId), threadTitle: titleOf(client)(threadId) }, { concurrency: 'unbounded' }).pipe(
              Effect.match({
                onSuccess: ({ frame, threadTitle }) => BrowserPanelMessage.Loaded({ threadId, threadTitle, ...frame }),
                onFailure: failure,
              }),
            )
    }),
  )
}

/** The frame the person hands back: one capture of the state the agent inherits. */
export class CaptureScreen extends Command.Service<CaptureScreen>()('browser-panel/CaptureScreen', {
  args: {},
  success: BrowserPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = threadOf(yield* IslandParams)

      return () =>
        threadId === ''
          ? Effect.succeed(BrowserPanelMessage.Unattached())
          : readFrame(client)(threadId).pipe(
              Effect.match({
                onSuccess: frame => BrowserPanelMessage.Captured(frame),
                onFailure: failure,
              }),
            )
    }),
  )
}

/** `browser.close`: the person confirmed, so this is the one call that ends the browser and its profile. */
export class CloseBrowser extends Command.Service<CloseBrowser>()('browser-panel/CloseBrowser', {
  args: {},
  success: BrowserPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = threadOf(yield* IslandParams)

      return () =>
        threadId === ''
          ? Effect.succeed(BrowserPanelMessage.Unattached())
          : client.invoke(browserClose, { threadId }).pipe(
              Effect.match({
                onSuccess: () => BrowserPanelMessage.Closed(),
                onFailure: failure,
              }),
            )
    }),
  )
}

const BrowserPanelModel = Schema.Struct({
  threadId: Schema.String,
  threadTitle: Schema.String,
  url: Schema.String,
  title: Schema.String,
  /** The frame as base64 PNG; `''` until one is captured, and after the browser closed. */
  shot: Schema.String,
  /** When the frame was captured; `0` when there is none, so the caption never claims a time it does not have. */
  capturedAt: Schema.Int,
  /** Who holds the thread browser's input: the agent, or the person who took it over. */
  holder: Schema.Literals(['agent', 'person']),
  closed: Schema.Boolean,
  /** The plugin answered that it is off: the panel shows the switch instead of a frame. */
  off: Schema.Boolean,
  unattached: Schema.Boolean,
  confirmingClose: Schema.Boolean,
  busy: Schema.Boolean,
  notice: Schema.String,
  error: Schema.String,
})

type BrowserPanelModel = typeof BrowserPanelModel.Type

/** `14:32:05` in UTC, the moment every reader reads the same way: a capture time, not a place. */
const clock = (at: number): string => new Date(at).toISOString().slice(11, 19)

const styles = {
  // Browserbase's and Chrome's window: a tab strip, an address bar, then the page.
  window: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    overflow: 'hidden',
  }),
  bar: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, minHeight: '36px', paddingInline: 1.25, paddingTop: 0.75 }),
  tab: css.class({ flex: '1 1 auto', minWidth: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  address: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    height: '28px',
    marginInline: 1.25,
    marginBlock: 0.75,
    paddingInline: 1.25,
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    phone: { height: '36px' },
  }),
  url: css.class({ flex: '1 1 auto', minWidth: 0, fontFamily: 'mono', fontSize: 'xs', color: 'fg-muted' }),
  link: css.class({ flex: 'none', fontSize: 'xs', color: 'accent-ink', phone: { display: 'inline-flex', alignItems: 'center', minHeight: '44px' } }),
  // The frame is bounded, not scaled to the panel: a screenshot keeps the page's own proportions and a phone gets a
  // short viewport instead of a 3000 px column.
  shot: css.class({
    boxSizing: 'border-box',
    display: 'block',
    width: '100%',
    height: 'auto',
    maxHeight: '62vh',
    objectFit: 'contain',
    objectPosition: 'top',
    backgroundColor: 'bg-muted',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  confirm: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  figure: css.class({ margin: 0 }),
}

const BrowserPanelDef = Html.component({ name: 'BrowserPanel', model: BrowserPanelModel, message: BrowserPanelMessage, events: IslandEvents })

/** Who holds the input, as one chip: the agent driving, or the person who took it over. */
const holderChip = BrowserPanelDef.fragment((h, model: BrowserPanelModel) =>
  h.span
    .attr('data-browser-holder', model.holder)
    .class(model.holder === 'person' ? panelClasses.chipWarning : panelClasses.chipAccent)
    .children(model.holder === 'person' ? 'You are driving' : 'Agent driving'),
)

/** The page as a browser window: its title as the tab, its URL in the address bar, the frame it was captured in. */
const windowView = BrowserPanelDef.fragment((h, model: BrowserPanelModel) =>
  h.figure
    .attr('id', 'browser-panel-frame')
    .class(`${panelClasses.section} ${styles.figure}`)
    .children(
      h.div.class(styles.window).children(
        h.div.class(styles.bar).children(
          h.span
            .attr('data-browser-title', '')
            .attr('data-tip', model.title)
            .attr('data-tip-when', 'cut')
            .class(`${styles.tab} ${truncate}`)
            .children(model.title === '' ? model.url : model.title),
          holderChip(h, model),
        ),
        h.div.class(styles.address).children(
          h.span.attr('data-browser-url', '').attr('data-tip', model.url).attr('data-tip-when', 'cut').class(`${styles.url} ${truncate}`).children(model.url),
          // The hand-off's other half: the person's own way in, named as a link they press, not a URL they copy.
          model.holder === 'person'
            ? h.a
                .attr('data-browser-open', model.url)
                .attr('href', model.url)
                .attr('target', '_blank')
                .attr('rel', 'noreferrer noopener')
                .class(styles.link)
                .children('Open in a tab')
            : [],
        ),
        model.shot === ''
          ? []
          : h.img
              .attr('data-browser-frame', model.url)
              .attr('src', `data:image/png;base64,${model.shot}`)
              .attr('alt', `The thread browser's page at ${model.url}`)
              .class(styles.shot),
      ),
      model.capturedAt === 0
        ? []
        : h.figcaption
            .attr('data-browser-captured', String(model.capturedAt))
            .class(panelClasses.note)
            .children(`Captured ${clock(model.capturedAt)}`),
    ),
)

/** The header's controls while the browser is live: Refresh, the hand-off, and Close. */
const controls = (h: Html.H<typeof BrowserPanelMessage.Type>, model: BrowserPanelModel) => {
  if (model.closed || model.unattached || model.off || model.confirmingClose) return []
  const refresh = Button(h, { props: { type: 'button', disabled: model.busy }, onPress: BrowserPanelMessage.Refreshed() })
    .attr('data-browser-action', 'refresh')
    .class(buttonClasses.secondarySm)
    .children('Refresh')
  const close = Button(h, { props: { type: 'button', disabled: model.busy }, onPress: BrowserPanelMessage.ClickedClose() })
    .attr('data-browser-action', 'close')
    .class(buttonClasses.dangerGhost)
    .children('Close')
  if (blank(model.url)) return [refresh, close]
  const handOff =
    model.holder === 'agent'
      ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: BrowserPanelMessage.ClickedTakeOver() })
          .attr('data-browser-action', 'take-over')
          .class(buttonClasses.primarySm)
          .children('Take over')
      : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: BrowserPanelMessage.ClickedGiveBack() })
          .attr('data-browser-action', 'give-back')
          .class(buttonClasses.primarySm)
          .children('Give it back')
  return [refresh, handOff, close]
}

/** Closing asks in place: the page it shows is lost and its profile removed. */
const confirmView = BrowserPanelDef.fragment((h, model: BrowserPanelModel) =>
  h.div
    .attr('data-browser-confirm', 'close')
    .attr('role', 'group')
    .attr('aria-label', 'Close this thread browser')
    .class(styles.confirm)
    .children(
      h.p.class(panelClasses.note).children('Close the browser? Its page and profile are removed.'),
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: BrowserPanelMessage.ConfirmedClose() })
        .attr('data-browser-action', 'confirm-close')
        .class(buttonClasses.danger)
        .children('Close the browser'),
      Button(h, { props: { type: 'button' }, onPress: BrowserPanelMessage.ClickedKeepOpen() })
        .attr('data-browser-action', 'keep-open')
        .class(buttonClasses.ghostSm)
        .children('Keep it open'),
    ),
)

/** One of the panel's empty states, marked by what it stands for so the shell and the tests find it. */
const emptyView = BrowserPanelDef.fragment((h, kind: 'blank' | 'off' | 'closed' | 'unattached', title: string, text: string) =>
  h.div.attr('data-browser-empty', kind).children(PanelParts.empty(h, { icon: panelIcons.box, title, text }), HintActions.buttons(h, text)),
)

/** What the panel's body is: an empty state that names the next step, or the page and what a person can do with it. */
const bodyView = BrowserPanelDef.fragment((h, model: BrowserPanelModel) => {
  if (model.unattached) return emptyView(h, 'unattached', 'Open this beside a thread', 'From a thread, ⌘K "Open Thread browser" shows that thread\'s browser.')
  if (model.off)
    return emptyView(
      h,
      'off',
      'The thread browser is off',
      'Turn it on with `notre plugins enable agent-browser`: it starts its own Chromium in a fresh profile.',
    )
  if (model.closed) return emptyView(h, 'closed', 'Browser closed', 'An agent opens a new one when it needs one.')
  if (model.error !== '' && model.url === '') return []
  if (model.capturedAt === 0) return PanelParts.loading(h, { label: 'Reading the thread browser' })
  if (blank(model.url)) return emptyView(h, 'blank', 'No page open yet', 'An agent opens one with the browser.navigate tool; Refresh shows it.')
  return windowView(h, model)
})

/** The panel's state as one word, for the shell and the tests: closed, unattached, off, or live. */
const stateOf = (model: BrowserPanelModel): string => {
  if (model.closed) return 'closed'
  if (model.unattached) return 'unattached'
  if (model.off) return 'off'
  return 'live'
}

export const BrowserPanelNoDeps = BrowserPanelDef.make({
  init: $ =>
    $.set({
      threadId: '',
      threadTitle: '',
      url: '',
      title: '',
      shot: '',
      capturedAt: 0,
      holder: 'agent',
      closed: false,
      off: false,
      unattached: false,
      confirmingClose: false,
      busy: true,
      notice: '',
      error: '',
    }).run(LoadFrame.make()),
  update: {
    Loaded: ($, { threadId, threadTitle, url, title, shot, capturedAt }) =>
      $.evolve({ threadId, threadTitle, url, title, shot, capturedAt, busy: false, unattached: false, off: false, error: '' }),
    Captured: ($, { url, title, shot, capturedAt }) => $.evolve({ url, title, shot, capturedAt, busy: false, error: '' }),
    Closed: $ => $.evolve({ closed: true, busy: false, confirmingClose: false, shot: '', capturedAt: 0, notice: '' }),
    Unattached: $ => $.evolve({ unattached: true, busy: false }),
    Failed: ($, { message, off }) => $.evolve({ busy: false, confirmingClose: false, off, error: off ? '' : message }),
    Refreshed: $ => $.evolve({ busy: true, notice: '', error: '' }).run(LoadFrame.make()),
    // Who holds the input is the whole hand-off: the agent stops capturing, and the person gets the URL as a link.
    ClickedTakeOver: $ => $.evolve({ holder: 'person', notice: 'The browser is yours: captures paused until you give it back.' }),
    ClickedGiveBack: $ => $.evolve({ holder: 'agent', busy: true, notice: '', error: '' }).run(CaptureScreen.make()),
    ClickedClose: $ => $.evolve({ confirmingClose: true, notice: '', error: '' }),
    ClickedKeepOpen: $ => $.evolve({ confirmingClose: false, notice: 'Kept open: the page and its profile are as they were.' }),
    ConfirmedClose: $ => $.evolve({ busy: true, confirmingClose: false, notice: '', error: '' }).run(CloseBrowser.make()),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'browser-panel')
      .attr('aria-busy', String(model.busy))
      .attr('data-browser-state', stateOf(model))
      .attr('data-panel-page', '')
      .class(panelClasses.page)
      .children(
        PanelParts.header(h, { title: model.threadTitle === '' ? 'Thread browser' : model.threadTitle, actions: controls(h, model) }),
        model.error === ''
          ? []
          : PanelParts.error(h, {
              message: model.error,
              id: 'browser-panel-error',
              recovery: 'Retry reads the page again; Close and let the agent reopen it if it stays stuck.',
              action: { label: 'Retry', onPress: BrowserPanelMessage.Refreshed() },
            }),
        model.notice === ''
          ? []
          : h.p.attr('id', 'browser-panel-notice').attr('data-browser-notice', '').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        model.confirmingClose ? confirmView(h, model) : [],
        bodyView(h, model),
      ),
})

/** The panel on Effect UI: its reads and its one write all run through the page's own connection. */
export const BrowserPanel = BrowserPanelNoDeps.pipe(Component.provide([LoadFrame.layer, CaptureScreen.layer, CloseBrowser.layer], { local: true }))

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const BrowserPanelEvents = IslandEvents

export default { component: BrowserPanel, events: BrowserPanelEvents } satisfies IslandModule
