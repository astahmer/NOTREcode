// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { BrowserHost } from '@effect/ui/html'
import { Locator, Scene } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Menu, MenuEvents, PreviewCard, PreviewCardEvents } from '@effect/ui-kit'
import { Effect, Option, Queue, Schema, Stream } from 'effect'
import { KernelClient } from '@notrecode/web-plugin/client'
import type { AuthorName, Item, SteerStatus, SteerWait } from '@notrecode/threads/timeline'
import type { MenuItem } from '@notrecode/runtime-contracts/ui'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { NearView, ReachEdge } from '@notrecode/web-plugin/reach-edge'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { CopiedMessages } from '@notrecode/web-plugin/copied-message'
import { commandPresses } from '@notrecode/web-plugin/command-presses'
import { CodeHighlight } from '@notrecode/web-plugin/markdown'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PageAddress } from '@notrecode/web-plugin/page-address'
import {
  CopyMessage,
  HistoryReserve,
  LaterReserve,
  TimelineRoot,
  RevealQuote,
  RunPageCommand,
  Timeline,
  TimelineEvents,
  TimelineMessage,
} from '@notrecode/threads/web/timeline-component'
import { type TimelineFacts, timelineChannels } from '@notrecode/threads/web/timeline-facts'
import type { Uploading } from '@notrecode/threads/web/uploading'
import { CodeBlockMenu, CodeBlockMenuEvents } from '../src/ui/code-block-menu.ts'
import { forkFromCommand, forkMessageMenuItem } from '../src/ui-metadata.ts'
import { registerCodeBlockAction, registerMenuItem, registerPathOpener, registerToolView } from './timeline-registry.ts'

/**
 * A thread tab's timeline as an Effect UI component (`plans/30-effect-ui.md`, phase 3): the rows the thread view
 * publishes on the tab's channel, drawn, and what the person does with them reported back. Each case uses a panel id
 * of its own, as two tabs do.
 */

const items: ReadonlyArray<Item> = [
  {
    _tag: 'User',
    key: 'm1:0',
    messageId: 'm1',
    author: undefined,
    authorName: undefined,
    text: 'Explain add',
    steer: { state: 'queued', mode: 'next-step' },
    files: [{ uri: 'artifact:notes', name: 'notes.txt', mediaType: 'text/plain', size: 2048 }],
    quotes: [],
    at: 0,
  },
  {
    _tag: 'Prose',
    key: 'm2:0',
    messageId: 'm2',
    author: 'reviewer',
    authorName: undefined,
    text: 'Here is a helper:\n\n```ts\nexport const add = (a: number, b: number) => a + b\n```\n\n| a | b |\n| - | -: |\n| 1 | 2 |\n\nSee [docs](https://example.com) and [the file](src/add.ts).',
    live: false,
    at: 0,
    media: {},
    unshown: {},
    sizes: {},
  },
  {
    _tag: 'Tool',
    key: 'call-1',
    callId: 'call-1',
    tool: 'fs.read',
    input: { path: 'notes.txt' },
    result: { output: 'hello', isError: false },
    status: 'done',
    at: 0,
  },
  { _tag: 'Notice', key: 'notice:1', text: 'The run was interrupted.' },
]

const facts = (seed: Partial<TimelineFacts> = {}): TimelineFacts => ({
  scope: '',
  threadId: 't1',
  items,
  earlier: false,
  later: null,
  landing: false,
  jumpedTo: '',
  newestAsked: false,
  opened: 1,
  late: null,
  above: 0,
  below: 0,
  expanded: [],
  thumbs: {},
  unreadable: {},
  files: {},
  ...seed,
})

const opened = (panel: string, seed: Partial<TimelineFacts> = {}) =>
  Effect.gen(function* () {
    timelineChannels.of(panel).publish(facts(seed))
    const s = yield* HtmlScene.make(Timeline, { panel })

    s.expectMount(TimelineRoot({}))
    s.expectMount(LaterReserve({ scroller: seed.scope ? `thread-scroll--${seed.scope}` : 'thread-scroll' }))
    // The answer's closed `ts` fence is coloured by the one highlighter (`@notrecode/web-plugin/highlight`).
    if (seed.items === undefined) s.expectMount(CodeHighlight({ code: 'export const add = (a: number, b: number) => a + b', language: 'ts' }))
    return s
  })

describe('the timeline draws the rows the thread view publishes', () => {
  it.effect('a user bubble with its file and steering note, an answer as Markdown, a tool row and a notice', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-rows')
      s.expect(Locator.attr('id', 'messages')).toHaveAttribute('role', 'log')
      s.expect(Locator.attr('data-turn', 'user')).toHaveText(/Explain addnotes\.txt2 KBSent, read at the next step/u)
      s.expect(Locator.attr('data-language', 'ts')).toHaveText('export const add = (a: number, b: number) => a + b')
      s.expect(Locator.attr('data-markdown-table', 'scroll')).toExist()
      s.expect(Locator.attr('data-align', 'right')).toExist()
      s.expect(HtmlLocator.role('link', { name: 'docs' })).toHaveAttribute('href', 'https://example.com')
      s.expect(Locator.attr('data-file-path', 'src/add.ts')).toHaveText('the file')
      s.expect(Locator.attr('data-part', 'tool')).toHaveAttribute('data-status', 'done')
      s.expect(Locator.text('The run was interrupted.')).toExist()
    }),
  )

  it.effect('a message on its way can be edited or deleted at once, and sent again once nobody confirmed it', () =>
    Effect.gen(function* () {
      const going = (unconfirmed: boolean, posted = false, uploading: Uploading | null = null): ReadonlyArray<Item> => [
        {
          _tag: 'User',
          key: 'sending',
          messageId: '',
          author: undefined,
          authorName: undefined,
          text: 'Fix the login',
          steer: undefined,
          pending: true,
          ...(posted ? { posted } : { press: { id: 'send-1', unconfirmed, uploading } }),
          files: [],
          quotes: [],
          at: 0,
        },
      ]
      const part = (name: string) => Locator.attr('data-part', name)
      const s = yield* opened('t-sending', { items: going(false) })
      s.expect(part('message-sending')).toHaveText('Sending…')
      s.expect(part('send-again')).toBeAbsent()
      s.click(part('take-back')).emitted(TimelineEvents.TakeBack({ id: 'send-1' }))
      s.click(part('discard')).emitted(TimelineEvents.Discard({ id: 'send-1' }))

      s.subscription('facts', TimelineMessage.Received({ facts: facts({ items: going(false, false, { done: 1, total: 4 }) }) }))
      s.expect(part('message-sending')).toHaveText('Uploading 2 of 4…')
      s.expect(part('send-again')).toBeAbsent()
      s.expect(part('discard')).toExist()
      s.subscription('facts', TimelineMessage.Received({ facts: facts({ items: going(false, false, { done: 0, total: 1 }) }) }))
      s.expect(part('message-sending')).toHaveText('Uploading…')
      s.subscription('facts', TimelineMessage.Received({ facts: facts({ items: going(false, false, { done: 1, total: 4, offline: true }) }) }))
      s.expect(part('message-sending')).toHaveText('Waiting for the connection…')
      s.expect(part('send-again')).toBeAbsent()

      s.subscription('facts', TimelineMessage.Received({ facts: facts({ items: going(true) }) }))
      s.expect(part('message-sending')).toHaveText(/Not confirmed/u)
      s.click(part('send-again')).emitted(TimelineEvents.SendAgain({ id: 'send-1' }))
      s.expect(part('take-back')).toHaveAttribute('aria-label', 'Edit in the composer: Fix the login')
      s.expect(part('discard')).toHaveAttribute('aria-label', 'Delete: Fix the login')

      s.subscription('facts', TimelineMessage.Received({ facts: facts({ items: going(false, true) }) }))
      for (const gone of ['message-sending', 'send-again', 'take-back', 'discard']) s.expect(part(gone)).toBeAbsent()
    }),
  )

  it.effect('a tool row reports its toggle and draws its input and result once the thread view opens it', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-tool')
      s.expect(Locator.attr('data-part', 'tool-body')).toBeAbsent()
      s.click(Locator.attr('data-part', 'tool-head')).emitted(TimelineEvents.ToggledTool({ callId: 'call-1' }))
      s.subscription('facts', TimelineMessage.Received({ facts: facts({ expanded: ['call-1'] }) }))
      s.expect(Locator.attr('data-part', 'tool-head')).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-part', 'tool-body')).toHaveText(/"path": "notes\.txt".*hello/u)
    }),
  )

  it.effect('a failed row leads with its plain status and a parked call says it is waiting once', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-status', {
        items: [
          {
            _tag: 'Tool',
            key: 'call-failed',
            callId: 'call-failed',
            tool: 'shell.run',
            input: { command: 'exit 1' },
            result: { output: 'boom', isError: true },
            status: 'failed',
            at: 0,
          },
          {
            _tag: 'Tool',
            key: 'call-interrupted',
            callId: 'call-interrupted',
            tool: 'shell.run',
            input: { command: 'sleep 30' },
            result: { output: { status: 'interrupted', error: 'interrupted: the user sent a message' }, isError: true },
            status: 'interrupted',
            at: 0,
          },
          {
            _tag: 'Tool',
            key: 'call-refused',
            callId: 'call-refused',
            tool: 'fs.write',
            input: { path: 'a.txt' },
            result: { output: { error: 'this thread only reads', refused: true }, isError: true },
            status: 'refused',
            at: 0,
          },
          {
            _tag: 'Tool',
            key: 'call-parked',
            callId: 'call-parked',
            tool: 'shell.run',
            input: { command: 'rm -rf build' },
            result: undefined,
            status: 'approval',
            at: 0,
          },
        ],
      })
      // The quiet dot alone told a person nothing: the states that need them say so in words.
      s.expect(Locator.attr('data-part', 'tool-status')).toHaveCount(4)
      s.expect(Locator.inside(Locator.attr('data-status', 'refused'), Locator.attr('data-part', 'tool-status'))).toHaveText('Refused')
      s.expect(Locator.inside(Locator.attr('data-status', 'failed'), Locator.attr('data-part', 'tool-status'))).toHaveText('Failed')
      s.expect(Locator.inside(Locator.attr('data-status', 'interrupted'), Locator.attr('data-part', 'tool-status'))).toHaveText('Interrupted')
      s.expect(Locator.inside(Locator.attr('data-status', 'approval'), Locator.attr('data-part', 'tool-status'))).toHaveText('Waiting for approval')
      // Once, and not a second time in screen-reader text beside it: the label a person reads is the only one.
      s.expect(Locator.text('Waiting for approval')).toHaveCount(1)
      s.expect(Locator.text('Failed')).toHaveCount(1)
      // A row still waiting or already failed folds its raw input and result until the person opens it, and offers no
      // Retry: nothing in this row can retry the call in place.
      s.expect(Locator.attr('data-part', 'tool-body')).toBeAbsent()
      s.expect(Locator.text('Retry')).toHaveCount(0)
      // Owner round 44, one home per fact: the approval card under a parked call names it ("Run rm -rf build"), so its row
      // keeps only its state while it waits; the failed row keeps what it ran. The head still names the call to a reader.
      s.expect(Locator.inside(Locator.attr('data-status', 'approval'), Locator.text('rm -rf build'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-status', 'failed'), Locator.text('exit 1'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-status', 'failed'), Locator.attr('data-part', 'tool-error'))).toHaveText('boom')
      s.expect(Locator.inside(Locator.attr('data-status', 'approval'), Locator.attr('data-part', 'tool-head'))).toHaveAttribute(
        'aria-label',
        /^Waiting for approval: .*rm -rf build/u,
      )
    }),
  )

  it.effect('a sent message draws its annotations as quotes inside its bubble; pressing one shows the passage in this tab', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-quotes', {
        items: [
          {
            _tag: 'User',
            key: 'm9',
            messageId: 'm9',
            author: undefined,
            authorName: undefined,
            text: 'See my notes',
            steer: undefined,
            files: [],
            quotes: [{ text: 'We retry three times.', comment: 'Make it configurable', messageId: 'm2' }],
            at: 0,
          },
        ],
      })
      s.expect(Locator.attr('data-message-id', 'm9')).toExist()
      s.expect(Locator.attr('data-part', 'message-quote')).toHaveText('“We retry three times.Make it configurable')
      s.expect(Locator.inside(Locator.attr('data-part', 'message-bubble'), Locator.attr('data-part', 'message-quote'))).toExist()
      s.click(Locator.attr('data-part', 'message-quote'))
      s.expectHas(RevealQuote.make({ root: 'thread-scroll', text: 'We retry three times.', messageId: 'm2' }))
      s.resolve(RevealQuote, TimelineMessage.QuoteShown())

      // A quoted message this page does not draw is loaded or unfolded by the thread view.
      s.click(Locator.attr('data-part', 'message-quote'))
      s.resolve(RevealQuote, TimelineMessage.QuoteNotDrawn({ root: 'thread-scroll', messageId: 'm2' })).emitted(
        TimelineEvents.SoughtMessage({ messageId: 'm2', root: 'thread-scroll' }),
      )
    }),
  )

  it.effect('older pages load with no button: an unseen read-ahead mark, under another tab’s own ids (owner round 52)', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-other', { scope: 't-other', earlier: true })
      s.expect(Locator.attr('id', 'messages--t-other')).toExist()
      s.expect(Locator.attr('id', 'messages')).toBeAbsent()
      s.expect(Locator.attr('id', 'timeline-earlier--t-other')).toHaveAttribute('aria-hidden', 'true')
      s.expect(Locator.text('Show earlier messages')).toBeAbsent()
      s.expectMount(HistoryReserve({ scroller: 'thread-scroll--t-other' }))
      s.expectMount(ReachEdge({ edge: 'start', screens: 4 }))
    }),
  )

  it.effect('nearing the top reads the page before, with no press', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-reach', { earlier: true, above: 40 })
      s.expectMount(HistoryReserve({ scroller: 'thread-scroll' }))
      // The draw itself says how much is above: the space has a height before the mount that measures it runs.
      s.expect(Locator.attr('data-part', 'timeline-history-reserve')).toHaveAttribute('style', '--messages-above:40')
      s.mounted(ReachEdge, undefined).emitted(TimelineEvents.ShowedEarlier())
    }),
  )

  it.effect('a single paragraph folds only while it wraps past twelve lines in this pane', () =>
    Effect.gen(function* () {
      const paragraph: Item = {
        _tag: 'User',
        key: 'wrap',
        messageId: 'wrap',
        author: undefined,
        authorName: undefined,
        text: 'Read this paragraph. '.repeat(100),
        steer: undefined,
        files: [],
        quotes: [],
        at: 0,
      }
      const s = yield* opened('t-wrap', { items: [paragraph] })
      const button = Locator.attr('data-part', 'message-lines')
      s.expect(button).toBeAbsent()
      s.mounted(TimelineRoot, TimelineMessage.WrappedLines({ counts: { wrap: 13 } }))
      s.expect(button).toHaveText('Show all 13 lines')
      s.click(button).emitted(TimelineEvents.ToggledTool({ callId: 'lines:wrap' }))
      s.subscription('facts', TimelineMessage.Received({ facts: facts({ items: [paragraph], expanded: ['lines:wrap'] }) }))
      s.expect(button).toHaveText('Show less')
      s.expect(Locator.attr('data-part', 'message-folded')).toBeAbsent()
      s.mounted(TimelineRoot, TimelineMessage.WrappedLines({ counts: {} }))
      s.expect(button).toBeAbsent()
    }),
  )

  it.effect('a long message folds to its first lines behind "Show all N lines", and opens to "Show less"', () =>
    Effect.gen(function* () {
      const long: Item = {
        _tag: 'User',
        key: 'm-long',
        messageId: 'm-long',
        author: undefined,
        authorName: undefined,
        text: Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n'),
        steer: undefined,
        files: [],
        quotes: [],
        at: 0,
      }
      const short: Item = { ...long, key: 'm-short', messageId: 'm-short', text: 'one\ntwo' }
      const s = yield* opened('t-lines', { items: [long, short] })
      // Only the long one folds: the short one draws no button.
      s.expect(Locator.attr('data-part', 'message-lines')).toHaveCount(1)
      s.expect(Locator.attr('data-part', 'message-lines')).toHaveText('Show all 20 lines')
      s.expect(Locator.attr('data-part', 'message-lines')).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.attr('data-part', 'message-lines')).toHaveAttribute('aria-controls', 'msg-m-long-text')
      s.expect(Locator.attr('data-part', 'message-folded')).toHaveText(/line 1.*line 20/su)
      s.click(Locator.attr('data-part', 'message-lines')).emitted(TimelineEvents.ToggledTool({ callId: 'lines:m-long' }))
      s.subscription('facts', TimelineMessage.Received({ facts: facts({ items: [long, short], expanded: ['lines:m-long'] }) }))
      s.expect(Locator.attr('data-part', 'message-folded')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'message-lines')).toHaveText('Show less')
      s.expect(Locator.attr('data-part', 'message-lines')).toHaveAttribute('aria-expanded', 'true')
    }),
  )
})

describe('the message chrome DSH draws around the rows', () => {
  it.effect('a time divider, Copy under an answer, a closed fold that opens on request and the working line', () =>
    Effect.gen(function* () {
      const at = new Date(2026, 11, 2, 21, 40).getTime()
      const s = yield* opened('t-chrome', {
        items: [
          { _tag: 'Divider', key: 'divider:m1', at },
          { _tag: 'User', key: 'm1', messageId: 'm1', author: undefined, authorName: undefined, text: 'Ship it', steer: undefined, files: [], quotes: [], at },
          { _tag: 'Fold', key: 'fold:r1', runId: 'r1', count: 2, failed: 1, refused: 0, tools: ['shell', 'read'], ms: 72_000, end: 0, open: false },
          {
            _tag: 'Prose',
            key: 'm2:0',
            messageId: 'm2',
            author: undefined,
            authorName: undefined,
            text: 'Shipped.',
            live: false,
            at,
            media: {},
            unshown: {},
            sizes: {},
          },
          { _tag: 'Working', key: 'working', since: 0, thought: 'Reading the tests', runId: '' },
        ],
      })
      s.expect(Locator.attr('data-part', 'divider')).toExist()
      s.expect(Locator.attr('data-part', 'fold')).toHaveText('Worked for 1m 12s · 2 tool calls1 failed')
      s.expect(Locator.attr('data-part', 'fold')).toHaveAttribute('aria-expanded', 'false')
      s.click(Locator.attr('data-part', 'fold')).emitted(TimelineEvents.ToggledTool({ callId: 'fold:r1' }))
      s.expect(Locator.attr('data-part', 'working')).toHaveText(/Working.*Reading the tests/u)
      // The newest answer keeps its actions in view; Copy puts that answer's text on the clipboard.
      s.expect(Locator.attr('data-last', 'true')).toExist()
      s.click(Locator.attr('data-copy', 'm2:0'))
      s.expectHas(CopyMessage.make({ key: 'm2:0', text: 'Shipped.', image: '', message: '' })).resolve(
        CopyMessage,
        TimelineMessage.CopyAnswered({ key: 'm2:0', copied: true }),
      )
      s.expect(Locator.attr('data-copy', 'm2:0')).toHaveAttribute('aria-label', 'Copied')
    }),
  )

  it.effect("a turn in line for a slot says its place, and the thread's one line stays under it once the turn works", () =>
    Effect.gen(function* () {
      const waiting: Item = { _tag: 'Working', key: 'working', since: 0, thought: '', runId: 'r1', inLine: 'Held back until 14:00' }
      timelineChannels.of('t-in-line').publish(facts({ items: [waiting] }))
      const s = yield* HtmlScene.make(Timeline, { panel: 't-in-line', line: { open: false, version: '0', id: 'line', controls: 'status' } })
      s.expectMount(TimelineRoot({}))
      s.expectMount(LaterReserve({ scroller: 'thread-scroll' }))
      s.expect(Locator.attr('data-part', 'in-line')).toHaveText('Held back until 14:00')
      s.expect(Locator.attr('data-part', 'thread-lane')).toExist()
      s.subscription('facts', TimelineMessage.Received({ facts: facts({ items: [{ _tag: 'Working', key: 'working', since: 1, thought: '', runId: 'r1' }] }) }))
      s.expect(Locator.attr('data-part', 'in-line')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'thread-lane')).toExist()
    }),
  )
})

describe('an expanded turn', () => {
  it.effect('a closed fold offers to expand all finished turns', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-fold-all', {
        items: [{ _tag: 'Fold', key: 'fold:r1', runId: 'r1', count: 1, failed: 0, refused: 0, tools: [], ms: 1000, end: 0, open: false }],
      })
      s.click(Locator.attr('data-part', 'fold-all')).emitted(TimelineEvents.SetWorkFolds({ open: true }))
    }),
  )

  it.effect('holds its work in one group under a sticky header, and Collapse after the work folds it back in one press', () =>
    Effect.gen(function* () {
      const at = new Date(2026, 11, 2, 21, 40).getTime()
      const s = yield* opened('t-fold-open', {
        items: [
          { _tag: 'User', key: 'm1', messageId: 'm1', author: undefined, authorName: undefined, text: 'Ship it', steer: undefined, files: [], quotes: [], at },
          { _tag: 'Fold', key: 'fold:r1', runId: 'r1', count: 0, failed: 0, refused: 0, tools: [], ms: 72_000, end: 0, open: true },
          { _tag: 'Thought', key: 'thought:m2', text: 'Reading the tests', open: false },
          {
            _tag: 'Prose',
            key: 'm2:0',
            messageId: 'm2',
            author: undefined,
            authorName: undefined,
            text: 'Looking around.',
            live: false,
            at,
            media: {},
            unshown: {},
            sizes: {},
          },
          { _tag: 'Thought', key: 'thought:m3', text: 'Checking the diff', open: false },
          {
            _tag: 'Prose',
            key: 'm3:0',
            messageId: 'm3',
            author: undefined,
            authorName: undefined,
            text: 'Shipped.',
            live: false,
            at,
            media: {},
            unshown: {},
            sizes: {},
          },
        ],
      })
      s.expect(Locator.attr('data-part', 'fold-group')).toHaveCount(1)
      // The header that sticks to the top names itself, so the row lookup leaves it out of the rows that land.
      s.expect(Locator.inside(Locator.attr('data-part', 'fold-group'), Locator.attr('data-part', 'fold-head'))).toHaveCount(1)
      // The work, with the text between its steps, is inside; the closing answer stays below the group, in view.
      s.expect(Locator.inside(Locator.attr('data-part', 'fold-group'), Locator.attr('data-part', 'thought'))).toHaveCount(2)
      s.expect(Locator.inside(Locator.attr('data-part', 'fold-group'), Locator.text('Looking around.'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-part', 'fold-group'), Locator.text('Shipped.'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-part', 'fold-group'), Locator.attr('data-part', 'fold'))).toHaveAttribute('aria-expanded', 'true')
      s.click(Locator.attr('data-part', 'fold-all')).emitted(TimelineEvents.SetWorkFolds({ open: false }))
      s.click(Locator.attr('data-part', 'fold-collapse')).emitted(TimelineEvents.ToggledTool({ callId: 'fold:r1' }))
    }),
  )
})

describe('a tool row drawn by the plugin that owns the tool', () => {
  it.effect('reads the label, the summary and the result line its ToolView declares; an undescribed tool keeps the generic row', () =>
    Effect.gen(function* () {
      const dispose = registerToolView({
        _tag: 'ToolView',
        plugin: 'tools-core',
        id: 'tools-core.view.shell.run',
        tool: 'shell.run',
        label: 'Run',
        summary: ['{input.command}'],
        result: ['exit {output.exitCode}'],
      })
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const s = yield* opened('t-tool-view', {
        items: [
          {
            _tag: 'Tool',
            key: 'c1',
            callId: 'c1',
            tool: 'shell.run',
            input: { command: 'pnpm test' },
            result: { output: { exitCode: 1 }, isError: false },
            status: 'done',
            at: 0,
          },
          { _tag: 'Tool', key: 'c2', callId: 'c2', tool: 'demo.write', input: { text: 'hi' }, result: undefined, status: 'running', at: 0 },
        ],
      })
      s.expect(Locator.text('Run')).toExist()
      s.expect(Locator.text('pnpm test')).toExist()
      s.expect(Locator.attr('data-part', 'tool-result')).toHaveText('exit 1')
      s.expect(Locator.text('Demo write')).toExist()
    }).pipe(Effect.scoped),
  )
})

describe("a tool Codex calls by NOTREcode's MCP spelling", () => {
  it.effect('nha0zz64: notrecode/agents.send reads the view and the card of agents.send', () =>
    Effect.gen(function* () {
      const dispose = registerToolView({
        _tag: 'ToolView',
        plugin: 'agent-mail',
        id: 'agent-mail.view.agents.send',
        tool: 'agents.send',
        label: 'Mail',
        row: 'hidden',
      })
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'timeline.card:agents.send' ? [{ id: 'agent-mail.mail-card' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* opened('t-codex-mail', {
        items: [
          {
            _tag: 'Tool',
            key: 'c1',
            callId: 'c1',
            tool: 'notrecode/agents.send',
            input: { to: 'agent:coder', body: 'hi' },
            result: { output: { to: 'agent:coder', body: 'hi', state: 'delivered' }, isError: false },
            status: 'done',
            at: 0,
          },
        ],
      })
      s.expect(Locator.attr('data-slot-item', 'agent-mail.mail-card')).toExist()
      s.expect(Locator.attr('data-part', 'tool-head')).toBeAbsent()
    }).pipe(Effect.scoped),
  )
})

/** dshfiles' subagent rows (owner 2026-12-14): a launch reads as its task, and its own meta says how it ended. */
describe('a tool whose view titles its row and leaves its outcome to its own meta', () => {
  const subagent = (callId: string, status: 'done' | 'failed'): Extract<Item, { _tag: 'Tool' }> => ({
    _tag: 'Tool',
    key: `tool:r1:1:${callId}`,
    callId,
    tool: 'Agent',
    input: { description: 'Watch system baseline on 4 shards', prompt: 'Watch it' },
    result: { output: { status: status === 'failed' ? 'failed' : 'completed' }, isError: status === 'failed' },
    status,
    at: 0,
  })

  it.effect('reads its summary as its title, without its label, and without a Failed word of its own', () =>
    Effect.gen(function* () {
      const dispose = registerToolView({
        _tag: 'ToolView',
        plugin: 'agent-runtimes-claude-code',
        id: 'agent-runtimes-claude-code.view.Agent',
        tool: 'Agent',
        label: 'Subagent',
        icon: 'bot',
        summary: ['{input.description}'],
        title: 'summary',
        outcome: 'meta',
      })
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const s = yield* opened('t-titled', { items: [subagent('w', 'failed')] })
      s.expect(Locator.attr('data-part', 'tool-title')).toHaveText('Watch system baseline on 4 shards')
      s.expect(Locator.attr('data-part', 'tool-status')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'tool-head')).toHaveAttribute('data-status', 'failed')
      s.expect(Locator.attr('data-part', 'tool-head')).toHaveText('FailedSubagentWatch system baseline on 4 shards')
      const lines = yield* opened('t-titled-lines', {
        scope: 'p3',
        items: [{ _tag: 'Calls', key: 'calls:tool:r1:1:w', open: true, calls: [subagent('w', 'failed'), subagent('v', 'done')], thoughts: [] }],
      })
      lines.expect(Locator.attr('data-call-line', 'w')).toHaveText('Watch system baseline on 4 shards')
      lines.expect(Locator.attr('data-call-line', 'w')).toHaveAttribute('data-status', 'failed')
    }).pipe(Effect.scoped),
  )
})

describe("a turn's work", () => {
  const user: Item = {
    _tag: 'User',
    key: 'm1',
    messageId: 'm1',
    author: undefined,
    authorName: undefined,
    text: 'Ship it',
    steer: undefined,
    files: [],
    quotes: [],
    at: 0,
  }
  const words = (key: string, text: string): Item => ({
    _tag: 'Prose',
    key,
    messageId: key,
    author: undefined,
    authorName: undefined,
    text,
    live: false,
    at: 0,
    media: {},
    unshown: {},
    sizes: {},
  })
  const call = (callId: string, status: 'done' | 'approval' | 'stopped'): Item => ({
    _tag: 'Tool',
    key: `tool:r1:1:${callId}`,
    callId,
    tool: 'fs.read',
    input: { path: 'a.ts' },
    result: status === 'done' ? { output: 'hello', isError: false } : undefined,
    status,
    at: 0,
  })
  const thought: Item = { _tag: 'Thought', key: 'thought:m2', text: 'Reading the tests', open: false }
  const work = Locator.attr('data-part', 'turn-work')

  it.effect('is in its box while the turn still runs, with the thoughts before its first call and without the text after the last one', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-work-running', {
        items: [user, thought, call('a', 'done'), words('m3', 'Now the next one.'), call('b', 'approval'), words('m4', 'Still writing.')],
      })
      s.expect(work).toHaveCount(1)
      s.expect(Locator.inside(work, Locator.attr('data-part', 'thought'))).toHaveCount(1)
      s.expect(Locator.inside(work, Locator.attr('data-part', 'tool'))).toHaveCount(2)
      s.expect(Locator.inside(work, Locator.text('Now the next one.'))).toExist()
      s.expect(Locator.inside(work, Locator.text('Still writing.'))).toBeAbsent()
      s.expect(Locator.attr('data-part', 'fold-collapse')).toBeAbsent()
    }).pipe(Effect.scoped),
  )

  it.effect('has one box per run: the calls after a steer stay rows of their own', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-work-steered', { items: [user, call('a', 'done'), { ...user, key: 'm5', messageId: 'm5' }, call('b', 'stopped')] })
      s.expect(work).toHaveCount(1)
      s.expect(Locator.inside(work, Locator.attr('data-call', 'a'))).toExist()
      s.expect(Locator.inside(work, Locator.attr('data-call', 'b'))).toBeAbsent()
      s.expect(Locator.attr('data-call', 'b')).toExist()
    }).pipe(Effect.scoped),
  )
})

describe('a group of tool calls (owner round 11, r11-img3)', () => {
  const call = (callId: string, tool: string, input: Record<string, string>, status: 'done' | 'failed' = 'done'): Extract<Item, { _tag: 'Tool' }> => ({
    _tag: 'Tool',
    key: `tool:r1:1:${callId}`,
    callId,
    tool,
    input,
    result: { output: {}, isError: status === 'failed' },
    status,
    at: 0,
  })
  const group = (open: boolean): Item => ({
    _tag: 'Calls',
    key: 'calls:tool:r1:1:a',
    open,
    calls: [
      call('a', 'shell.run', { command: 'pnpm test' }),
      call('b', 'shell.run', { command: 'pnpm lint' }, 'failed'),
      call('c', 'fs.read', { path: 'src/a.ts' }),
    ],
    thoughts: [{ key: 'thought:m1:0', text: '\nRead the config first\nthen run', open: false, before: 2 }],
  })
  const views = (): (() => void) => {
    const disposers = [
      registerToolView({
        _tag: 'ToolView',
        plugin: 'tools-core',
        id: 'v.run',
        tool: 'shell.run',
        label: 'Run',
        summary: ['{input.command}'],
        activity: { verb: 'Ran', one: 'command', many: 'commands' },
      }),
      registerToolView({
        _tag: 'ToolView',
        plugin: 'tools-core',
        id: 'v.read',
        tool: 'fs.read',
        label: 'Read',
        summary: ['{input.path}'],
        activity: { verb: 'Read', one: 'file', many: 'files' },
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  }

  it.effect('reads "Ran 2 commands, read 1 file" with its failed count, and its head asks to open it', () =>
    Effect.gen(function* () {
      const dispose = views()
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const s = yield* opened('t-calls', { items: [group(false)] })
      s.expect(Locator.attr('data-part', 'calls-head')).toHaveText('Ran 2 commands, read 1 file1 failed')
      s.expect(Locator.attr('data-part', 'calls-head')).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.attr('data-part', 'call-line')).toBeAbsent()
      s.click(Locator.attr('data-part', 'calls-head')).emitted(TimelineEvents.ToggledCalls({ callId: 'a' }))
    }).pipe(Effect.scoped),
  )

  // t3code's closed turn reads "Worked for 0s ⌄" over "Read 1 file and ran 1 command"; `web.workSummary` picks it in CSS.
  it.effect('a closed fold names what its turn did in one sentence under its head, and an open one does not', () =>
    Effect.gen(function* () {
      const dispose = views()
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const fold = (open: boolean): Item => ({
        _tag: 'Fold',
        key: 'fold:r1',
        runId: 'r1',
        count: 2,
        failed: 0,
        refused: 0,
        tools: ['fs.read', 'shell.run'],
        ms: 1000,
        end: 0,
        open,
      })
      const s = yield* opened('t-fold-actions', { items: [fold(false)] })
      s.expect(Locator.attr('data-part', 'fold')).toHaveText('Worked for 1s · 2 tool calls')
      s.expect(Locator.attr('data-part', 'fold-calls')).toHaveText(/· 2 tool calls/u)
      s.expect(Locator.attr('data-part', 'fold-actions')).toHaveText('Read 1 file and ran 1 command')
      s.subscription('facts', TimelineMessage.Received({ facts: facts({ items: [fold(true)] }) }))
      s.expect(Locator.attr('data-part', 'fold-actions')).toBeAbsent()
    }).pipe(Effect.scoped),
  )

  // Owner 2026-12-16: opening a turn whose only child is one group showed another closed "Ran 3 commands" line to
  // open before anything was readable. The sole group now draws its lines straight under the turn's header.
  it.effect('the only group under an open turn draws its lines straight away, with no second disclosure', () =>
    Effect.gen(function* () {
      const dispose = views()
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const turn = (rows: ReadonlyArray<Item>): ReadonlyArray<Item> => [
        { _tag: 'Fold', key: 'fold:r1', runId: 'r1', count: 3, failed: 1, refused: 0, tools: ['shell', 'shell', 'shell'], ms: 72_000, end: 0, open: true },
        ...rows,
      ]
      const s = yield* opened('t-sole', { items: turn([group(false)]) })
      s.expect(Locator.attr('data-part', 'fold')).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-part', 'calls-head')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'calls')).toHaveAttribute('data-sole', 'true')
      s.expect(Locator.attr('data-part', 'call-line')).toHaveCount(3)
      // With more than one child row the group keeps its own disclosure.
      const both = yield* opened('t-sole-two', {
        items: turn([group(false), { _tag: 'Thought', key: 'thought:x', text: 'After', open: false }]),
      })
      both.expect(Locator.attr('data-part', 'calls-head')).toExist()
      both.expect(Locator.attr('data-part', 'call-line')).toBeAbsent()
    }).pipe(Effect.scoped),
  )

  // Owner 2026-12-16: a failed call's line named nothing a person could act on; it names the failing command and the
  // short error inline.
  it.effect('a failed call names the failing command and its short error inline, without opening its row', () =>
    Effect.gen(function* () {
      const dispose = views()
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const failed: Extract<Item, { _tag: 'Tool' }> = {
        ...call('b', 'shell.run', { command: 'pnpm lint' }, 'failed'),
        result: { output: { stderr: 'Error: lint failed\nat src/a.ts:3' }, isError: true },
      }
      const s = yield* opened('t-calls-error', {
        scope: 'p4',
        items: [{ _tag: 'Calls', key: 'calls:tool:r1:1:a', open: true, calls: [call('a', 'shell.run', { command: 'pnpm test' }), failed], thoughts: [] }],
      })
      s.expect(Locator.attr('data-call-line', 'b')).toHaveText('Runpnpm lintFailed · Error: lint failed')
      s.expect(Locator.attr('data-call-line', 'b')).toHaveAttribute('data-status', 'failed')
      s.expect(Locator.attr('data-part', 'tool-body')).toBeAbsent()
    }).pipe(Effect.scoped),
  )

  it.effect('open, one line per call in mono with its state; a line reveals its call, which then draws its whole row there', () =>
    Effect.gen(function* () {
      const dispose = views()
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const s = yield* opened('t-calls-open', { scope: 'p2', items: [group(true)] })
      s.expect(Locator.attr('data-call-line', 'a')).toHaveText('Runpnpm test')
      s.expect(Locator.attr('data-call-line', 'b')).toHaveText('Runpnpm lintFailed')
      s.expect(Locator.attr('data-call-line', 'b')).toHaveAttribute('data-status', 'failed')
      s.expect(Locator.attr('data-call-line', 'c')).toHaveText('Readsrc/a.ts')
      // Owner round 52: the thought between the calls is a line of the group, its first line, before the call it preceded.
      s.expect(Locator.attr('data-part', 'call-thought')).toHaveText('ThoughtRead the config first')
      s.click(Locator.attr('data-part', 'call-thought')).emitted(TimelineEvents.ToggledTool({ callId: 'thought:m1:0' }))
      s.click(Locator.attr('data-call-line', 'b')).emitted(TimelineEvents.RevealedTool({ callId: 'b', root: 'thread-scroll--p2' }))
      s.subscription('facts', TimelineMessage.Received({ facts: facts({ scope: 'p2', items: [group(true)], expanded: ['b'] }) }))
      s.expect(Locator.attr('data-call-line', 'b')).toBeAbsent()
      s.expect(Locator.attr('data-call', 'b')).toHaveAttribute('data-status', 'failed')
      s.expect(Locator.attr('data-part', 'tool-body')).toExist()
    }).pipe(Effect.scoped),
  )
})

describe('an image a message names (owner round 5, r5-img2)', () => {
  const named = (text: string): Item => ({
    _tag: 'Prose',
    key: 'm9:0',
    messageId: 'm9',
    author: undefined,
    authorName: undefined,
    text,
    live: false,
    at: 0,
    media: {},
    unshown: {},
    sizes: {},
  })
  const ref = (uri: string) => Locator.attr('data-image-ref', uri)

  it.effect('previews in its card once read, with its name under it, and a press opens the gallery', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-image-ref', {
        items: [named('The picker now has two panes ([screenshot](shots/picker.png)).')],
        thumbs: { 'shots/picker.png': 'data:image/png;base64,iVBORw0KGgo=' },
      })
      // Coming within a screen of the reader is what has it read ahead.
      s.mounted(NearView, true).emitted(TimelineEvents.NearedImage({ uri: 'shots/picker.png', near: true }))
      s.expect(ref('shots/picker.png')).toHaveText('screenshot')
      s.expect(ref('shots/picker.png')).toHaveAttribute('aria-label', 'Open picker.png')
      // Focus (or a hover) names the image: the thread view reads one it has not read yet.
      s.focus(ref('shots/picker.png')).emitted(TimelineEvents.PreviewedImage({ uri: 'shots/picker.png' }))
      s.childEmit(PreviewCard, 'image-preview', PreviewCardEvents.RequestedOpen({ triggerId: 'image-ref-m9-0-1', reason: 'trigger-focus' }))
      s.expect(Locator.attr('data-image-preview', 'shots/picker.png')).toExist()
      s.expect(Locator.inside(Locator.attr('data-image-preview', 'shots/picker.png'), Locator.attr('alt', 'picker.png'))).toHaveAttribute(
        'src',
        'data:image/png;base64,iVBORw0KGgo=',
      )
      s.expect(Locator.attr('data-part', 'image-preview-name')).toHaveText('picker.png')
      // The picture sits in the box the read and the reason share, so the card keeps its size and its place as it decodes.
      s.expect(Locator.inside(Locator.attr('data-part', 'image-preview-frame'), Locator.attr('alt', 'picker.png'))).toExist()
      s.click(ref('shots/picker.png')).emitted(TimelineEvents.OpenedImage({ uri: 'shots/picker.png' }))
    }),
  )

  it.effect('an image that could not be read says why in its card, and a bare path is a ref too', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-image-unreadable', {
        items: [named('Saved to /etc/shot.png.')],
        thumbs: { '/etc/shot.png': '' },
        unreadable: { '/etc/shot.png': '/etc/shot.png is outside the workspace' },
      })
      s.expectMount(NearView({}))
      s.expect(ref('/etc/shot.png')).toHaveText('/etc/shot.png')
      // Broken before anyone hovers it: the link reads as one, its glyph a crossed-out picture.
      s.expect(ref('/etc/shot.png')).toHaveAttribute('data-broken', '')
      s.expect(Locator.inside(ref('/etc/shot.png'), Locator.attr('data-part', 'image-ref-icon'))).toHaveAttribute('class', iconMasks.imageOff)
      s.focus(ref('/etc/shot.png')).emitted(TimelineEvents.PreviewedImage({ uri: '/etc/shot.png' }))
      s.childEmit(PreviewCard, 'image-preview', PreviewCardEvents.RequestedOpen({ triggerId: 'image-ref-m9-0-1', reason: 'trigger-focus' }))
      s.expect(Locator.attr('data-part', 'image-preview-frame')).toHaveAttribute('role', 'alert')
      s.expect(Locator.inside(Locator.attr('data-image-preview', '/etc/shot.png'), Locator.attr('role', 'alert'))).toHaveText(/outside the workspace/u)
      s.click(HtmlLocator.role('button', { name: 'Retry' })).emitted(TimelineEvents.RetriedImage({ uri: '/etc/shot.png' }))
    }),
  )

  // Owner 2026-12-29: a link to an HTML page an agent stored said "The server did not send this picture".
  it.effect('a stored file that is not a picture is a file to open: a press shows it in File preview, never as a picture', () =>
    Effect.gen(function* () {
      const page = 'artifact:sha256:0123456789abcdef'
      const s = yield* opened('t-linked-page', {
        items: [named(`Here is the comparison [as a page](${page}).`)],
        thumbs: { [page]: '' },
        files: { [page]: { id: 'sha256:0123456789abcdef', mediaType: 'text/html', name: 'compare.html' } },
      })
      const file = Locator.attr('data-file-ref', page)
      s.expect(ref(page)).toBeAbsent()
      s.expect(file).toHaveText('as a page')
      s.expect(file).toHaveAttribute('aria-label', 'Open compare.html')
      s.expect(Locator.inside(file, Locator.attr('data-part', 'image-ref-icon'))).toHaveAttribute('class', iconMasks.file)
      s.click(file)
      s.expectHas(
        RunPageCommand.make({ command: 'artifacts.preview', input: { threadId: 't1', id: 'sha256:0123456789abcdef', name: 'compare.html' } }),
      ).resolve(RunPageCommand, TimelineMessage.SentCommand())
    }).pipe(Effect.scoped),
  )
})

/**
 * `![alt](path)` in an answer (owner, 2026-12-07: "I don't see the screenshots agents take"): the copy its message carries,
 * drawn in place from its HTTP address, a press opening the gallery on the copy; a video with its controls; a path that
 * was not copied says why, and a streaming answer loads nothing until its message is posted.
 */
describe('a picture an answer shows in place', () => {
  const shown = (input: {
    readonly text: string
    readonly media?: Record<string, string>
    readonly unshown?: Record<string, string>
    readonly live?: boolean
  }): Item => ({
    _tag: 'Prose',
    key: 'm10:0',
    messageId: 'm10',
    author: undefined,
    authorName: undefined,
    text: input.text,
    live: input.live ?? false,
    at: 0,
    media: input.media ?? {},
    unshown: input.unshown ?? {},
    sizes: {},
  })
  const copy = 'artifact:sha256:aaaa'
  const served = '/artifacts/sha256%3Aaaaa?token=t1'

  it.effect('draws the copy over HTTP where the text names the path, and a press opens the gallery on the copy', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-embed', {
        items: [shown({ text: 'Done: ![the desktop](/tmp/shots/desk.png)', media: { '/tmp/shots/desk.png': copy } })],
        thumbs: { [copy]: served },
      })
      s.expect(Locator.attr('data-part', 'embed-image')).toHaveAttribute('aria-label', 'Open the desktop')
      s.expect(Locator.inside(Locator.attr('data-part', 'embed-image'), Locator.attr('alt', 'the desktop'))).toHaveAttribute('src', served)
      s.expect(Locator.inside(Locator.attr('data-part', 'embed-image'), Locator.attr('alt', 'the desktop'))).toHaveAttribute('loading', 'lazy')
      s.expect(Locator.text('!', { exact: false })).toBeAbsent()
      s.click(Locator.attr('data-part', 'embed-image')).emitted(TimelineEvents.OpenedImage({ uri: copy }))
    }),
  )

  it.effect('a linked path its message carries a copy of previews the copy under the name the text wrote', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-embed-ref', {
        items: [shown({ text: 'Before: [screenshot](shots/before.png).', media: { 'shots/before.png': copy } })],
        thumbs: { [copy]: served },
      })
      s.expectMount(NearView({}))
      s.focus(Locator.attr('data-image-ref', 'shots/before.png')).emitted(TimelineEvents.PreviewedImage({ uri: copy }))
      s.childEmit(PreviewCard, 'image-preview', PreviewCardEvents.RequestedOpen({ triggerId: 'image-ref-m10-0-1', reason: 'trigger-focus' }))
      s.expect(Locator.inside(Locator.attr('data-image-preview', copy), Locator.attr('alt', 'before.png'))).toHaveAttribute('src', served)
      s.expect(Locator.attr('data-part', 'image-preview-name')).toHaveText('before.png')
    }),
  )

  it.effect('a picture of known size holds its box while it loads, and keeps it once drawn (no jump in the column)', () =>
    Effect.gen(function* () {
      const sized = { ...shown({ text: '![the desktop](/tmp/desk.png)', media: { '/tmp/desk.png': copy } }), sizes: { [copy]: { width: 1280, height: 720 } } }
      const loading = yield* opened('t-embed-sized', { items: [sized], thumbs: { [copy]: '' } })
      loading.expect(Locator.attr('data-part', 'embed-loading')).toHaveAttribute('style', 'aspect-ratio: 1280 / 720; width: min(100%, 746.67px); height: auto')
      const drawn = yield* opened('t-embed-sized-drawn', { items: [sized], thumbs: { [copy]: served } })
      const image = Locator.inside(Locator.attr('data-part', 'embed-image'), Locator.tag('img'))
      drawn.expect(image).toHaveAttribute('width', '1280')
      drawn.expect(image).toHaveAttribute('height', '720')
      drawn.expect(image).toHaveAttribute('style', 'aspect-ratio: 1280 / 720; width: 100%; height: auto')
      // The button holds the width: an image with no bytes yet has none of its own to give a fit-content parent.
      drawn.expect(Locator.attr('data-part', 'embed-image')).toHaveAttribute('style', 'width: min(100%, 746.67px)')
    }),
  )

  it.effect('a video plays in place with its controls', () =>
    Effect.gen(function* () {
      const video = 'artifact:sha256:bbbb'
      const s = yield* opened('t-embed-video', {
        items: [shown({ text: '![the run](out/run.webm)', media: { 'out/run.webm': video } })],
        thumbs: { [video]: '/artifacts/sha256%3Abbbb?token=t2' },
      })
      s.expect(Locator.attr('data-part', 'embed-video')).toHaveAttribute('src', '/artifacts/sha256%3Abbbb?token=t2')
      s.expect(Locator.attr('data-part', 'embed-video')).toHaveAttribute('controls', '')
      // A video's size is not known before its metadata: it holds a 16:9 box rather than growing from nothing.
      s.expect(Locator.attr('data-part', 'embed-video')).toHaveAttribute('style', 'aspect-ratio: 16 / 9; width: min(100%, 746.67px); height: auto')
    }),
  )

  it.effect('an opened tool row shows the picture the tool answered with (Claude Code’s Read on a PNG), over HTTP', () =>
    Effect.gen(function* () {
      const image = 'artifact:sha256:cccc'
      const read: Item = {
        _tag: 'Tool',
        key: 'call-r',
        callId: 'call-r',
        tool: 'Read',
        input: { file_path: '/tmp/shot.png' },
        result: { output: { content: [{ type: 'image', uri: image, mediaType: 'image/png', size: 70 }] }, isError: false },
        status: 'done',
        at: 0,
      }
      const s = yield* opened('t-tool-image', { items: [read], expanded: ['call-r'], thumbs: { [image]: '/artifacts/sha256%3Acccc?token=t3' } })
      s.expect(Locator.inside(Locator.attr('data-part', 'tool-body'), Locator.attr('data-part', 'embed-image'))).toHaveAttribute('data-embed', image)
      s.expect(Locator.inside(Locator.attr('data-part', 'tool-body'), Locator.tag('img'))).toHaveAttribute('src', '/artifacts/sha256%3Acccc?token=t3')
      s.click(Locator.attr('data-part', 'embed-image')).emitted(TimelineEvents.OpenedImage({ uri: image }))
    }),
  )

  it.effect('a name in prose the server found no file for stays plain words, while a copied one opens', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-ref-unresolved', {
        items: [
          shown({
            text: 'Saved as image.png, before in shots/before.png.',
            media: { 'shots/before.png': copy },
            unshown: { 'image.png': 'image.png does not exist on the server.' },
          }),
        ],
        thumbs: { [copy]: served },
      })
      s.expectMount(NearView({}))
      s.expect(Locator.attr('data-image-ref', 'image.png')).toBeAbsent()
      s.expect(Locator.attr('data-image-ref', 'shots/before.png')).toHaveCount(1)
    }),
  )

  it.effect('a path that was not copied says why and offers to try again, and a streaming answer waits for its message', () =>
    Effect.gen(function* () {
      const reason = '/root/x.png is outside this thread’s workspace.'
      const item = shown({ text: '![](/root/x.png)', unshown: { '/root/x.png': reason } })
      const refused = yield* opened('t-embed-refused', { items: [item] })
      refused.expect(Locator.attr('data-part', 'embed-problem')).toHaveText(`/root/x.png${reason}Retry`)
      refused.expect(Locator.tag('img')).toBeAbsent()
      refused.click(HtmlLocator.role('button', { name: 'Retry' })).emitted(TimelineEvents.RetriedImage({ uri: '/root/x.png' }))
      // It is tried again as the thread opens: the newer reason wins, and once it loads it is drawn.
      const still = yield* opened('t-embed-still', { items: [item], unreadable: { '/root/x.png': 'The file is gone.' } })
      still.expect(Locator.attr('data-part', 'embed-problem')).toHaveText('/root/x.pngThe file is gone.Retry')
      const now = yield* opened('t-embed-now', { items: [item], thumbs: { '/root/x.png': served } })
      now.expect(Locator.attr('data-part', 'embed-problem')).toBeAbsent()
      now.expect(Locator.tag('img')).toHaveAttribute('src', served)
      const streaming = yield* opened('t-embed-live', { items: [shown({ text: '![shot](/tmp/a.png)', live: true })], thumbs: { '/tmp/a.png': 'data:x' } })
      streaming.expect(Locator.attr('data-part', 'embed-loading')).toHaveText('shot')
      streaming.expect(Locator.tag('img')).toBeAbsent()
    }),
  )
})

describe("a sent message's parts in one bubble (owner round 12, r12-img1)", () => {
  it.effect('draws the annotation, the words with their chip, then a tidy row of files, in that order inside one bubble', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-parts', {
        items: [
          {
            _tag: 'User',
            key: 'm20',
            messageId: 'm20',
            author: undefined,
            authorName: undefined,
            text: 'we need proper @thread:t9 refs',
            steer: undefined,
            files: [
              { uri: 'artifact:shot', name: 'shot.png', mediaType: 'image/png', size: 4096 },
              { uri: 'artifact:notes', name: 'notes.txt', mediaType: 'text/plain', size: 2048 },
            ],
            quotes: [{ text: 'Rail folders, explained', comment: 'ok yes we want that', messageId: 'm2' }],
            at: 0,
          },
        ],
        thumbs: { 'artifact:shot': 'data:image/png;base64,iVBORw0KGgo=' },
      })
      const bubble = Locator.attr('data-part', 'message-bubble')
      // The quote, then the words around the chip, then the row: the image has no text, the file chip its name and size.
      s.expect(bubble).toHaveText(/^“Rail folders, explainedok yes we want thatwe need proper .+ refsnotes\.txt2 KB$/u)
      s.expect(Locator.inside(bubble, Locator.attr('data-mention-chip', 'thread'))).toHaveAttribute('data-mention-target', 't9')
      s.expect(Locator.inside(bubble, Locator.attr('data-part', 'file-image'))).toHaveAttribute('aria-label', 'Open shot.png')
      s.expect(Locator.inside(bubble, Locator.attr('data-part', 'file-chip'))).toHaveText('notes.txt2 KB')
    }),
  )

  // Owner 2026-12-11: the pictures a person named (`@Image2`) sat in a row under the words, far from what they explain.
  it.effect('draws each picture the words name where they name it, and keeps the others in the row under the words', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-inline-images', {
        items: [
          {
            _tag: 'User',
            key: 'm22',
            messageId: 'm22',
            author: undefined,
            authorName: undefined,
            text: 'the banner @Image2 shifts the page, and the error @Image1 flashes',
            steer: undefined,
            files: [
              { uri: 'artifact:one', name: 'image.png', mediaType: 'image/png', size: 4096, imageRef: '@Image1' },
              { uri: 'artifact:two', name: 'image.png', mediaType: 'image/png', size: 4096, imageRef: '@Image2' },
              { uri: 'artifact:three', name: 'image.png', mediaType: 'image/png', size: 4096, imageRef: '@Image3' },
            ],
            quotes: [],
            at: 0,
          },
        ],
        thumbs: { 'artifact:one': 'data:image/png;base64,AA==', 'artifact:two': 'data:image/png;base64,AA==', 'artifact:three': 'data:image/png;base64,AA==' },
      })
      const text = Locator.attr('data-part', 'message-text')
      s.expect(text).toHaveText('the banner shifts the page, and the error flashes')
      s.expect(Locator.inside(text, Locator.attr('data-image-ref', '@Image2'))).toHaveAttribute('aria-label', 'Open Image2')
      s.expect(Locator.inside(text, Locator.attr('data-image-ref', '@Image1'))).toExist()
      const row = Locator.attr('data-part', 'message-files')
      s.expect(Locator.inside(row, Locator.attr('data-image-ref', '@Image3'))).toExist()
      s.expect(Locator.inside(row, Locator.attr('data-image-ref', '@Image1'))).toBeAbsent()
      s.click(Locator.attr('data-image-ref', '@Image2')).emitted(TimelineEvents.OpenedImage({ uri: 'artifact:two' }))
    }),
  )

  it.effect('a message of only images keeps its row and draws no empty bubble', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-only-files', {
        items: [
          {
            _tag: 'User',
            key: 'm21',
            messageId: 'm21',
            author: undefined,
            authorName: undefined,
            text: '',
            steer: undefined,
            files: [{ uri: 'artifact:shot', name: 'shot.png', mediaType: 'image/png', size: 4096 }],
            quotes: [],
            at: 0,
          },
        ],
        thumbs: { 'artifact:shot': 'data:image/png;base64,iVBORw0KGgo=' },
      })
      s.expect(Locator.attr('data-part', 'message-bubble')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'file-image')).toExist()
    }),
  )

  it.effect('an answer that names a thread draws the same chip a person’s message does', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-agent-chip', {
        items: [
          {
            _tag: 'Prose',
            key: 'p1',
            messageId: 'p1',
            author: undefined,
            authorName: undefined,
            text: 'Picked up from @thread:t9 as asked.',
            live: false,
            at: 0,
            media: {},
            unshown: {},
            sizes: {},
          },
        ],
      })
      s.expect(Locator.inside(Locator.attr('data-turn', 'agent'), Locator.attr('data-mention-chip', 'thread'))).toHaveAttribute('data-mention-target', 't9')
      s.expect(Locator.text('@thread:t9')).toHaveCount(0)
    }),
  )

  // Owner 2026-12-16: a thread mirroring a CLI subagent runs no turn of its own (its Working row's `runId` is ''), yet its
  // processes and subagents are live: the turn live view draws under its Working line too, told what the thread waits on.
  it.effect('a thread mirroring a subagent draws the turn live view under its Working line', () =>
    Effect.gen(function* () {
      const before = slotSource()
      const seen: Array<Readonly<Record<string, string>>> = []
      pageSlots.provide({
        ordered: (slot, params) => {
          if (slot !== 'timeline.turn.live') return []
          seen.push(params)
          return [{ id: 'demo.work' }]
        },
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* opened('t-mirror', {
        items: [{ _tag: 'Working', key: 'working', since: 42, thought: '', runId: '' }],
      })
      s.expect(Locator.inside(Locator.attr('data-part', 'working'), Locator.attr('data-slot-item', 'demo.work'))).toExist()
      assert.deepInclude(seen, { threadId: 't1', panel: 't-mirror', runId: '', turn: 'running', since: '42' })
    }).pipe(Effect.scoped),
  )

  // Owner, 2026-12-15: an answer's `thread-<id>` in inline code was plain text. DSH reads a code span as a reference only
  // when it resolves (dshfiles chat `inline-references.tsx`): the thread's chip once its read found it, code before that
  // and when it found nothing; a span nobody resolves stays code.
  // Owner, 2026-12-15: run ids are bare UUIDs too. A UUID no thread answered goes on to the plugins' code items (the runs
  // plugin's run chip), never while the thread read is out, and never a `thread-<id>`.
  it.effect('a thread id an answer writes as inline code is the thread chip once its read finds it, and code until then', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide({
        ordered: (slot, params) => (slot === 'markdown.inline:code' ? [{ id: `code-item:${params['value'] ?? ''}` }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const id = '0b6c6f9e-1111-4222-8333-444455556666'
      const gone = 'ffffffff-1111-4222-8333-444455556666'
      const s = yield* opened('t-code-ref', {
        items: [
          {
            _tag: 'Prose',
            key: 'p1',
            messageId: 'p1',
            author: undefined,
            authorName: undefined,
            text: `Continued in \`thread-${id}\` (not \`${gone}\`), then \`cancelled\`.`,
            live: false,
            at: 0,
            media: {},
            unshown: {},
            sizes: {},
          },
        ],
      })
      const agent = Locator.attr('data-turn', 'agent')
      s.expect(Locator.inside(agent, Locator.attr('data-mention-chip'))).toBeAbsent()
      s.expect(Locator.inside(agent, Locator.text(`thread-${id}`))).toExist()
      s.expect(Locator.attr('data-slot-item', `code-item:${gone}`)).toBeAbsent()
      s.expect(Locator.attr('data-slot-item', 'code-item:cancelled')).toExist()
      const label = { chip: true, prefix: '', icon: 'chat', card: [], tone: null, open: null, actions: [] }
      s.subscription(
        `mention-labels::thread::${id} thread::${gone}`,
        TimelineMessage.LabeledMentions({
          labels: { [`thread:${id}`]: { ...label, found: true, label: 'Fix the login flow' }, [`thread:${gone}`]: { ...label, found: false, label: '' } },
        }),
      )
      s.expect(Locator.inside(agent, Locator.attr('data-mention-chip', 'thread'))).toHaveAttribute('data-mention-target', id)
      s.expect(Locator.inside(agent, Locator.attr('data-mention-chip', 'thread'))).toHaveText('Fix the login flow')
      s.expect(Locator.attr('data-slot-item', `code-item:${gone}`)).toExist()
      s.expect(Locator.attr('data-slot-item', `code-item:thread-${id}`)).toBeAbsent()
    }).pipe(Effect.scoped),
  )
})

/**
 * A message's ⋯ beside Copy lists the plugins' `message` entries (additions A1, VS Code's menus): drawn only while one
 * exists, each run with the message's thread, id, text and first line.
 */
describe("a message's ⋯ lists the plugins' entries", () => {
  const prose: Item = {
    _tag: 'Prose',
    key: 'm2:0',
    messageId: 'm2',
    author: undefined,
    authorName: undefined,
    text: 'Fix the login\n\nIt loops.',
    live: false,
    at: 1,
    media: {},
    unshown: {},
    sizes: {},
  }

  it.effect('no ⋯ while no plugin adds an entry: Copy is the icon, never a menu row', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-menu-none', { items: [prose] })
      s.expect(Locator.attr('data-message-menu', 'm2:0')).toBeAbsent()
    }),
  )

  it.effect('an entry draws under the ⋯ and runs its page command filled with the message', () =>
    Effect.gen(function* () {
      const dispose = registerMenuItem({
        _tag: 'MenuItem',
        plugin: 'backlog',
        id: 'add-message',
        menu: 'message',
        title: 'Add to backlog',
        command: 'page.backlog.add',
        input: { title: '{title}', body: '{text}', thread: '{threadId}' },
      })
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const s = yield* opened('t-menu-one', { items: [prose] })
      s.click(Locator.attr('data-message-menu', 'm2:0'))
      s.expect(Locator.attr('data-message-menu-item', 'plugin:backlog/add-message')).toHaveText('Add to backlog')
      s.childEmit(Menu, 'message-menu', MenuEvents.Picked({ value: 'plugin:backlog/add-message' }))
      s.expectHas(RunPageCommand.make({ command: 'backlog.add', input: { title: 'Fix the login', body: 'Fix the login\n\nIt loops.', thread: 't1' } })).resolve(
        RunPageCommand,
        TimelineMessage.SentCommand(),
      )
      s.expect(Locator.attr('data-message-menu-item', 'plugin:backlog/add-message')).toBeAbsent()
    }).pipe(Effect.scoped),
  )
})

/**
 * `web.answerActions` (t3code's answer row, Claude's copy, fork and time): the listed actions draw beside Copy in their
 * order, a plugin's action as its own icon; the ⋯ keeps the rest, and an action whose plugin is off leaves no gap.
 */
describe('an answer draws the actions web.answerActions lists', () => {
  // The page drops a MenuItem its contract refuses (a command id with a capital), so the shipped entry is decoded here.
  it('the shipped Fork entry decodes as a contribution and runs the fork page command', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(forkMessageMenuItem), forkMessageMenuItem)
    assert.strictEqual(forkMessageMenuItem.command, forkFromCommand.id)
  })

  const answer: Item = {
    _tag: 'Prose',
    key: 'm3:0',
    messageId: 'm3',
    seq: 7,
    author: undefined,
    authorName: undefined,
    text: 'Fixed the loop.',
    live: false,
    at: 1,
    media: {},
    unshown: {},
    sizes: {},
  }
  const items: ReadonlyArray<MenuItem> = [
    {
      _tag: 'MenuItem',
      plugin: 'threads',
      id: 'fork',
      menu: 'message',
      title: 'Fork from here',
      icon: 'fork',
      command: 'page.threads.fork',
      input: { threadId: '{threadId}', atSeq: '{seq}' },
    },
    {
      _tag: 'MenuItem',
      plugin: 'annotations',
      id: 'reply',
      menu: 'message',
      title: 'Reply',
      icon: 'reply',
      command: 'page.annotations.add',
      input: { text: '{text}', messageId: '{messageId}' },
    },
    {
      _tag: 'MenuItem',
      plugin: 'backlog',
      id: 'add-message',
      menu: 'message',
      title: 'Add to backlog',
      command: 'page.backlog.add',
      input: { title: '{title}' },
    },
  ]
  const listed = ['copy', 'threads/fork', 'annotations/reply', 'voice/read-aloud', 'more', 'time']

  it.effect('the listed icons run their commands, the seq as a number; the ⋯ holds only the rest', () =>
    Effect.gen(function* () {
      const disposers = items.map(registerMenuItem)
      yield* Effect.addFinalizer(() => Effect.sync(() => disposers.forEach(dispose => dispose())))
      const s = yield* opened('t-answer-row', { items: [answer] })
      s.expect(Locator.attr('data-action', 'threads/fork')).toBeAbsent()
      s.subscription('answer-actions', TimelineMessage.LoadedAnswerActions({ actions: listed }))
      s.expect(Locator.attr('data-answer-actions', '')).toExist()
      s.expect(Locator.attr('data-action', 'threads/fork')).toHaveAttribute('aria-label', 'Fork from here')
      s.expect(Locator.attr('data-action', 'annotations/reply')).toHaveAttribute('aria-label', 'Reply')
      // A plugin that is off has no entry: nothing is drawn for it.
      s.expect(Locator.attr('data-action', 'voice/read-aloud')).toBeAbsent()
      s.click(Locator.attr('data-action', 'threads/fork'))
      s.expectHas(RunPageCommand.make({ command: 'threads.fork', input: { threadId: 't1', atSeq: 7 } })).resolve(RunPageCommand, TimelineMessage.SentCommand())
      s.click(Locator.attr('data-action', 'annotations/reply'))
      s.expectHas(RunPageCommand.make({ command: 'annotations.add', input: { text: 'Fixed the loop.', messageId: 'm3' } })).resolve(
        RunPageCommand,
        TimelineMessage.SentCommand(),
      )
      s.click(Locator.attr('data-message-menu', 'm3:0'))
      s.expect(Locator.attr('data-message-menu-item', 'plugin:backlog/add-message')).toExist()
      s.expect(Locator.attr('data-message-menu-item', 'plugin:threads/fork')).toBeAbsent()
    }).pipe(Effect.scoped),
  )

  it.effect('an answer still streaming has no seq, so it offers no fork; an empty list draws Copy and the ⋯ again', () =>
    Effect.gen(function* () {
      const disposers = items.map(registerMenuItem)
      yield* Effect.addFinalizer(() => Effect.sync(() => disposers.forEach(dispose => dispose())))
      const { seq: _seq, ...unposted } = answer
      const s = yield* opened('t-answer-unposted', { items: [unposted] })
      s.subscription('answer-actions', TimelineMessage.LoadedAnswerActions({ actions: listed }))
      s.expect(Locator.attr('data-action', 'annotations/reply')).toExist()
      s.expect(Locator.attr('data-action', 'threads/fork')).toBeAbsent()
      s.subscription('answer-actions', TimelineMessage.LoadedAnswerActions({ actions: [] }))
      s.expect(Locator.attr('data-answer-actions', '')).toBeAbsent()
      s.expect(Locator.attr('data-action', 'annotations/reply')).toBeAbsent()
      s.expect(Locator.attr('data-message-menu', 'm3:0')).toExist()
    }).pipe(Effect.scoped),
  )
})

describe("a message's Copy carries its annotations and files", () => {
  const shot = 'data:image/png;base64,iVBORw0KGgo='
  const annotated: Item = {
    _tag: 'User',
    key: 'm1',
    messageId: 'm1',
    author: undefined,
    authorName: undefined,
    text: 'Ship it.',
    steer: undefined,
    files: [{ uri: 'artifact:shot', name: 'shot.png', mediaType: 'image/png', size: 2048 }],
    quotes: [{ text: 'The watcher misses a read.', comment: 'Why twice?', messageId: 'm0' }],
    at: 1,
  }
  const markdown = 'Ship it.\n\n> The watcher misses a read.\n>\n> Comment: Why twice?\n\n![shot.png](artifact:shot)'
  /** The message itself, for our own paste: its words, its file and its quoted passage, not the Markdown that draws them. */
  const message = CopiedMessages.encode({
    version: 1,
    text: 'Ship it.',
    files: [{ uri: 'artifact:shot', name: 'shot.png', mediaType: 'image/png', size: 2048 }],
    quotes: [{ text: 'The watcher misses a read.', comment: 'Why twice?', messageId: 'm0' }],
  })

  it.effect("the copy button copies the Markdown, the message's image beside it, and the message for our own paste", () =>
    Effect.gen(function* () {
      const s = yield* opened('t-copy-payload', { items: [annotated], thumbs: { 'artifact:shot': shot } })
      s.expect(Locator.attr('data-copy', 'm1')).toHaveAttribute('data-tip', 'Copy text, annotations and images')
      s.click(Locator.attr('data-copy', 'm1'))
      s.expectHas(CopyMessage.make({ key: 'm1', text: markdown, image: shot, message })).resolve(
        CopyMessage,
        TimelineMessage.CopyAnswered({ key: 'm1', copied: true }),
      )
      s.expect(Locator.attr('data-copy', 'm1')).toHaveAttribute('aria-label', 'Copied')
    }),
  )
})

/** A file an answer links to opens through the plugin whose `PathOpener` claims it (additions A2); with none it stays code. */
describe('a file an answer links to', () => {
  const prose: Item = {
    _tag: 'Prose',
    key: 'm3:0',
    messageId: 'm3',
    author: undefined,
    authorName: undefined,
    text: 'See [add](src/add.ts:42).',
    live: false,
    at: 0,
    media: {},
    unshown: {},
    sizes: {},
  }

  it.effect('stays code while no plugin opens files', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-path-none', { items: [prose] })
      s.expect(Locator.attr('data-file-path', 'src/add.ts')).toHaveText('add')
      s.expect(Locator.attr('data-path-open', 'src/add.ts')).toBeAbsent()
    }),
  )

  it.effect("is a button that runs the opener's page command with the path, the line and the thread", () =>
    Effect.gen(function* () {
      const dispose = registerPathOpener({
        _tag: 'PathOpener',
        plugin: 'host-open',
        id: 'editor',
        title: 'Open in editor',
        command: 'page.hostopen.path',
        input: { thread: '{threadId}', path: '{path}', line: '{line}' },
      })
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const s = yield* opened('t-path-one', { items: [prose] })
      s.expect(Locator.attr('data-path-open', 'src/add.ts')).toHaveAttribute('data-tip', 'Open in editor')
      s.click(Locator.attr('data-path-open', 'src/add.ts'))
      s.expectHas(RunPageCommand.make({ command: 'hostopen.path', input: { thread: 't1', path: 'src/add.ts', line: 42 } })).resolve(
        RunPageCommand,
        TimelineMessage.SentCommand(),
      )
    }).pipe(Effect.scoped),
  )
  it.effect('is a link when its opener names a page: a plain press runs the command, a modified one is the browser’s', () =>
    Effect.gen(function* () {
      const dispose = registerPathOpener({
        _tag: 'PathOpener',
        plugin: 'tools-core',
        id: 'files',
        title: 'Open in Files',
        command: 'page.toolscore.files.open',
        input: { path: '{path}' },
        address: { file: '{path}', thread: '{threadId}' },
      })
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const s = yield* opened('t-path-link', { items: [prose] })
      s.expect(Locator.attr('data-path-open', 'src/add.ts')).toHaveAttribute('href', '/?file=src%2Fadd.ts&thread=t1')
      s.expect(Locator.attr('data-path-copy')).toBeAbsent()
      s.click(Locator.attr('data-path-open', 'src/add.ts'))
      s.expectHas(RunPageCommand.make({ command: 'toolscore.files.open', input: { path: 'src/add.ts' } })).resolve(
        RunPageCommand,
        TimelineMessage.SentCommand(),
      )
    }).pipe(Effect.scoped),
  )
  it.effect('opens a page in a new tab, with Copy link beside it that says Copied', () =>
    Effect.gen(function* () {
      const dispose = registerPathOpener({
        _tag: 'PathOpener',
        plugin: 'tools-core',
        id: 'page',
        title: 'Open in a new tab',
        command: 'page.toolscore.files.open',
        input: { path: '{path}' },
        extensions: ['html'],
        address: { file: '{path}' },
        newTab: true,
      })
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      PageAddress.remember('https://notre.example')
      yield* Effect.addFinalizer(() => Effect.sync(() => PageAddress.remember(null)))
      const s = yield* opened('t-path-tab', { items: [{ ...prose, text: 'See `/w/.tmp/one.html`.' }] })
      const link = Locator.attr('data-path-open', '/w/.tmp/one.html')
      s.expect(link).toHaveAttribute('href', '/?file=%2Fw%2F.tmp%2Fone.html')
      s.expect(link).toHaveAttribute('target', '_blank')
      const copy = Locator.attr('data-path-copy', '/w/.tmp/one.html')
      s.expect(copy).toHaveAttribute('data-tip', 'Copy link')
      s.click(copy)
      const key = 'm3:0:path-1'
      s.expectHas(CopyMessage.make({ key, text: 'https://notre.example/?file=%2Fw%2F.tmp%2Fone.html', image: '', message: '' })).resolve(
        CopyMessage,
        TimelineMessage.CopyAnswered({ key, copied: true }),
      )
      s.expect(copy).toHaveAttribute('data-tip', 'Copied')
    }).pipe(Effect.scoped),
  )
  // Owner, 2026-12-15: a file an answer names opens as the answer saw it (a permalink), and a path that was no file at that
  // revision stays code, as a revision that resolves to nothing does.
  // A failed read retries once (the subscription waits a moment first), then the answer's links open the current files.
  it.effect("retries a failed read of an anchored answer's files once, then leaves its links on the current files", () =>
    Effect.gen(function* () {
      const dispose = registerPathOpener({
        _tag: 'PathOpener',
        plugin: 'tools-core',
        id: 'files',
        title: 'Open in Files',
        command: 'page.toolscore.files.open',
        input: { thread: '{threadId}', path: '{path}', line: '{line}', revision: '{revision}' },
      })
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const anchored: Item = { ...prose, key: 'm8:0', messageId: 'm8', text: 'See `src/add.ts:4`.', anchor: { key: 'k9' } }
      const s = yield* opened('t-path-retry', { items: [anchored] })
      const failed = (failures: number) => TimelineMessage.ReadAnchors({ reads: { m8: { commitId: null, present: [], failures } } })
      s.subscription('anchored-paths::m8', failed(1))
      s.expect(Locator.attr('data-path-open', 'src/add.ts')).toExist()
      s.expect(Locator.attr('data-path-revision')).toBeAbsent()
      s.subscription('anchored-paths::m8::retry', failed(2))
      s.expect(Locator.attr('data-path-open', 'src/add.ts')).toExist()
      s.expect(Locator.attr('data-path-revision')).toBeAbsent()
      assert.throws(() => s.subscription('anchored-paths::m8::retry', failed(3)), /inactive/u)
    }).pipe(Effect.scoped),
  )

  it.effect('in an anchored answer, opens a file at the commit the answer saw, and leaves a path that was no file then as code', () =>
    Effect.gen(function* () {
      const dispose = registerPathOpener({
        _tag: 'PathOpener',
        plugin: 'tools-core',
        id: 'files',
        title: 'Open in Files',
        command: 'page.toolscore.files.open',
        input: { thread: '{threadId}', path: '{path}', line: '{line}', revision: '{revision}' },
      })
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const anchored: Item = {
        ...prose,
        key: 'm9:0',
        messageId: 'm9',
        text: 'Changed [add](./src/add.ts:42), `src/later.ts` and `/tmp/out.log:3`.',
        anchor: { changeId: 'kxqpmzvw', commitId: 'c0ffee12' },
      }
      const s = yield* opened('t-path-anchored', { items: [anchored] })
      s.expect(Locator.attr('data-path-open', './src/add.ts')).toBeAbsent()
      s.subscription('anchored-paths::m9', TimelineMessage.ReadAnchors({ reads: { m9: { commitId: 'c0ffee1234', present: ['src/add.ts'], failures: 0 } } }))
      s.expect(Locator.attr('data-path-open', './src/add.ts')).toHaveAttribute('data-path-revision', 'c0ffee1234')
      s.expect(Locator.attr('data-path-open', 'src/later.ts')).toBeAbsent()
      s.expect(Locator.attr('data-path-open', '/tmp/out.log')).toExist()
      s.click(Locator.attr('data-path-open', './src/add.ts'))
      s.expectHas(
        RunPageCommand.make({ command: 'toolscore.files.open', input: { thread: 't1', path: 'src/add.ts', line: 42, revision: 'c0ffee1234' } }),
      ).resolve(RunPageCommand, TimelineMessage.SentCommand())
    }).pipe(Effect.scoped),
  )

  // A build output is ignored by version control, so no revision holds it: the archive an answer just made still downloads.
  it.effect('in an anchored answer, offers a file the revision did not hold to an opener that takes unversioned files', () =>
    Effect.gen(function* () {
      const dispose = registerPathOpener({
        _tag: 'PathOpener',
        plugin: 'tools-core',
        id: 'download',
        title: 'Download',
        command: 'page.toolscore.files.download',
        input: { path: '{path}' },
        extensions: ['zip'],
        unversioned: true,
      })
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const anchored: Item = {
        ...prose,
        key: 'm10:0',
        messageId: 'm10',
        text: 'Packed `dist/site.zip` from `src/later.ts`.',
        anchor: { changeId: 'kxqpmzvw', commitId: 'c0ffee12' },
      }
      const s = yield* opened('t-path-unversioned', { items: [anchored] })
      s.subscription('anchored-paths::m10', TimelineMessage.ReadAnchors({ reads: { m10: { commitId: 'c0ffee1234', present: [], failures: 0 } } }))
      s.expect(Locator.attr('data-path-open', 'src/later.ts')).toBeAbsent()
      s.expect(Locator.attr('data-path-revision')).toBeAbsent()
      s.click(Locator.attr('data-path-open', 'dist/site.zip'))
      s.expectHas(RunPageCommand.make({ command: 'toolscore.files.download', input: { path: 'dist/site.zip' } })).resolve(
        RunPageCommand,
        TimelineMessage.SentCommand(),
      )
    }).pipe(Effect.scoped),
  )
})

/** A fenced block's bar draws the buttons plugins declare for its language (additions A6); with none it has Copy only. */
/**
 * Owner 2026-12-13: three agent turns in a row, each started by a background task's report or another agent's message,
 * read as one continuous answer. Each such turn opens with a row naming what started it, and the row opens to what it
 * said.
 */
describe('a turn a person did not start', () => {
  const answer = (key: string, messageId: string, text: string): Item => ({
    _tag: 'Prose',
    key,
    messageId,
    author: 'agent',
    authorName: undefined,
    text,
    live: false,
    at: 0,
    media: {},
    unshown: {},
    sizes: {},
  })
  const triggered = (options: {
    readonly key: string
    readonly runId: string
    readonly label: string
    readonly text: string
    readonly open?: boolean
  }): Item => ({
    _tag: 'Trigger',
    key: options.key,
    runId: options.runId,
    label: options.label,
    text: options.text,
    at: 0,
    open: options.open ?? false,
  })
  const breadcrumb = triggered({
    key: 'trigger:m3:0',
    runId: 'wake-a',
    label: 'Background task finished',
    text: 'Breadcrumb follow-ups finished: landed as entry 813.',
  })
  const vcsPhone = triggered({
    key: 'trigger:m4:0',
    runId: 'wake-b',
    label: 'Message from another agent',
    text: 'vcs-phone: started. Going with (a) unless you say b.',
  })
  const items: ReadonlyArray<Item> = [
    breadcrumb,
    answer('m3:0', 'm3', 'The breadcrumb follow-ups landed.'),
    vcsPhone,
    answer('m4:0', 'm4', 'My call to vcs-phone: option (b).'),
  ]
  /** What the thread view publishes once the second row is opened: the same rows, that one open. */
  const withVcsPhoneOpen: ReadonlyArray<Item> = items.map(item => (item._tag === 'Trigger' && item.key === 'trigger:m4:0' ? { ...item, open: true } : item))

  it.effect('opens with one row naming what started it, before its answer, and opens to what it said', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-trigger', { items })
      s.expect(Locator.attr('data-part', 'trigger')).toHaveCount(2)
      assert.deepStrictEqual(
        Locator.all(s.root, Locator.attr('data-part', 'trigger')).map(row => row.attrs?.['data-turn-run']),
        ['wake-a', 'wake-b'],
      )
      // Drawn in the turn's order: each row names what started the turn that follows it, so the answers read apart.
      assert.match(
        Locator.textOf(s.get(Locator.attr('id', 'messages'))),
        /Background task finished.*The breadcrumb follow-ups landed\..*Message from another agent.*option \(b\)/su,
      )
      s.expect(Locator.inside(Locator.attr('data-turn-run', 'wake-a'), Locator.attr('data-part', 'trigger-head'))).toHaveText(/^Background task finished/u)
      s.expect(Locator.inside(Locator.attr('data-turn-run', 'wake-b'), Locator.attr('data-part', 'trigger-head'))).toHaveText(/^Message from another agent/u)
      s.expect(Locator.inside(Locator.attr('data-turn-run', 'wake-b'), Locator.attr('data-part', 'trigger-head'))).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.attr('data-part', 'trigger-body')).toBeAbsent()
      s.click(Locator.inside(Locator.attr('data-turn-run', 'wake-b'), Locator.attr('data-part', 'trigger-head'))).emitted(
        TimelineEvents.ToggledTool({ callId: 'trigger:m4:0' }),
      )
      s.subscription('facts', TimelineMessage.Received({ facts: facts({ items: withVcsPhoneOpen }) }))
      s.expect(Locator.attr('data-part', 'trigger')).toHaveCount(2)
      s.expect(Locator.attr('data-part', 'trigger-body')).toHaveCount(1)
      s.expect(Locator.inside(Locator.attr('data-turn-run', 'wake-b'), Locator.attr('data-part', 'trigger-body'))).toHaveText(
        /Going with \(a\) unless you say b\./u,
      )
      s.expect(Locator.inside(Locator.attr('data-turn-run', 'wake-a'), Locator.attr('data-part', 'trigger-body'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-turn-run', 'wake-b'), Locator.attr('data-part', 'trigger-head'))).toHaveAttribute('aria-expanded', 'true')
    }),
  )
})

describe('a fenced code block in an answer', () => {
  const prose: Item = {
    _tag: 'Prose',
    key: 'm4:0',
    messageId: 'm4',
    author: undefined,
    authorName: undefined,
    text: 'Run this:\n\n```bash\npnpm test\n```',
    live: false,
    at: 0,
    media: {},
    unshown: {},
    sizes: {},
  }

  it.effect('has Copy only while no plugin acts on its language', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-code-none', { items: [prose] })
      s.expectMount(CodeHighlight({ code: 'pnpm test', language: 'bash' }))
      s.expect(Locator.attr('data-copy-code')).toExist()
      s.expect(Locator.attr('data-code-action')).toBeAbsent()
    }),
  )

  const runInTerminal = {
    _tag: 'CodeBlockAction',
    plugin: 'terminal',
    id: 'run',
    title: 'Run in terminal',
    icon: 'terminal',
    languages: ['sh', 'bash'],
    command: 'page.terminal.run',
    input: { thread: '{threadId}', text: '{text}' },
  } as const

  it.effect("puts a plugin's action in the menu beside Copy, whose pick runs its page command with the code and the thread", () =>
    Effect.gen(function* () {
      const dispose = registerCodeBlockAction(runInTerminal)
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const s = yield* opened('t-code-one', { items: [prose] })
      s.expectMount(CodeHighlight({ code: 'pnpm test', language: 'bash' }))
      s.expect(Locator.attr('data-copy-code')).toExist()
      s.childEmit(CodeBlockMenu, 'm4:0:code-1', CodeBlockMenuEvents.Ran({ value: 'terminal/run' }))
      s.expectHas(RunPageCommand.make({ command: 'terminal.run', input: { thread: 't1', text: 'pnpm test' } })).resolve(
        RunPageCommand,
        TimelineMessage.SentCommand(),
      )
    }).pipe(Effect.scoped),
  )

  // Two children of one view never share a key: with the message's alone, an answer with two shell blocks did not draw.
  it.effect('gives each shell block of one answer a menu of its own, which runs that block', () =>
    Effect.gen(function* () {
      const dispose = registerCodeBlockAction(runInTerminal)
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const s = yield* opened('t-code-two', { items: [{ ...prose, text: '```bash\npnpm install\n```\n\n```bash\npnpm test\n```' }] })
      s.expectMount(CodeHighlight({ code: 'pnpm install', language: 'bash' }))
      s.expectMount(CodeHighlight({ code: 'pnpm test', language: 'bash' }))
      s.expect(Locator.attr('data-copy-code')).toHaveCount(2)
      s.childEmit(CodeBlockMenu, 'm4:0:code-1', CodeBlockMenuEvents.Ran({ value: 'terminal/run' }))
      s.expectHas(RunPageCommand.make({ command: 'terminal.run', input: { thread: 't1', text: 'pnpm test' } })).resolve(
        RunPageCommand,
        TimelineMessage.SentCommand(),
      )
    }).pipe(Effect.scoped),
  )

  const MenuProps = Schema.Struct({
    actions: Schema.Array(Schema.Struct({ value: Schema.String, title: Schema.String, icon: Schema.optional(Schema.String) })),
    busy: Schema.Boolean,
  })
  const menuBusyOf = (view: Parameters<typeof Scene.children>[0], key: string) => {
    const found = Scene.children(view, CodeBlockMenu).find(child => child.key === key)
    return found === undefined ? undefined : Schema.decodeUnknownSync(MenuProps)(found.props).busy
  }

  it.effect('says Starting… on the block whose press is under way, and leaves another block alone', () =>
    Effect.gen(function* () {
      const dispose = registerCodeBlockAction(runInTerminal)
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      yield* Effect.addFinalizer(() => Effect.sync(() => commandPresses.publish(new Set())))
      commandPresses.publish(new Set([commandPresses.of('page.terminal.run', { thread: 't1', text: 'pnpm test' })]))
      const s = yield* opened('t-code-press', { items: [{ ...prose, text: '```bash\npnpm install\n```\n\n```bash\npnpm test\n```' }] })
      s.expectMount(CodeHighlight({ code: 'pnpm install', language: 'bash' }))
      s.expectMount(CodeHighlight({ code: 'pnpm test', language: 'bash' }))
      assert.isFalse(menuBusyOf(s.view, 'm4:0:code-0'), 'the block with other code does not say it')
      assert.isTrue(menuBusyOf(s.view, 'm4:0:code-1'), 'the block whose code runs says it')

      commandPresses.publish(new Set())
      s.subscription('command-presses', TimelineMessage.ReceivedPresses({ presses: [] }))
      assert.isFalse(menuBusyOf(s.view, 'm4:0:code-0'))
      assert.isFalse(menuBusyOf(s.view, 'm4:0:code-1'))

      const mounted = (busy: boolean) =>
        Effect.gen(function* () {
          const element = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const created = document.createElement('div')
              document.body.append(created)
              return created
            }),
            created => Effect.sync(() => created.remove()),
          )
          yield* BrowserHost.mountEffect(CodeBlockMenu, { actions: [{ value: 'terminal/run', title: 'Run in terminal' }], busy }, element, { head: false })

          return element
        })
      const busy = yield* mounted(true)
      const trigger = busy.querySelector<HTMLButtonElement>('[data-code-menu]')
      assert.isNotNull(trigger)
      assert.strictEqual(trigger?.textContent, 'Starting…')
      assert.strictEqual(trigger?.getAttribute('aria-busy'), 'true')
      assert.strictEqual(trigger?.getAttribute('aria-label'), 'Starting: more actions for this block')
      assert.isFalse(trigger?.disabled ?? true)
      const ready = yield* mounted(false)
      const chevron = ready.querySelector<HTMLElement>('[data-code-menu]')
      assert.isNotNull(chevron)
      assert.strictEqual(chevron?.textContent, '')
      assert.isNull(chevron?.getAttribute('aria-busy'))
      assert.strictEqual(chevron?.getAttribute('aria-label'), 'More actions for this block')
    }).pipe(Effect.scoped),
  )

  const settled = Effect.repeat(Effect.yieldNow, { times: 50 })

  const waitFor = (element: Element, holds: () => boolean) =>
    Effect.callback<void>(resume => {
      if (holds()) {
        resume(Effect.void)
        return
      }
      const observer = new MutationObserver(() => {
        if (!holds()) return
        observer.disconnect()
        resume(Effect.void)
      })
      observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
      return Effect.sync(() => observer.disconnect())
    })

  const prepareAction = (id: string, prepares: string) => ({ ...runInTerminal, id, prepares }) as const

  /** A live timeline holding one shell block whose menu prepares `action.prepares`, with the calls its client got. */
  const mountedTimeline = (panel: string, action: Parameters<typeof registerCodeBlockAction>[0]) =>
    Effect.gen(function* () {
      const dispose = registerCodeBlockAction(action)
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      timelineChannels.of(panel).publish(facts({ items: [prose] }))
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const calls = yield* Queue.unbounded<string>()
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: operation => Effect.die(`no ${operation.id} in this test`),
        invokeById: (operation, input) =>
          Effect.sync(() => {
            Queue.offerUnsafe(calls, `${operation} ${JSON.stringify(input)}`)
            return {}
          }),
        stream: operation => Stream.die(`no ${operation.id} in this test`),
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      yield* BrowserHost.mountEffect(Timeline, { panel }, element, { head: false }).pipe(Effect.provideService(KernelClient, client))
      yield* waitFor(element, () => element.querySelector('[data-code-menu]') !== null)

      return { element, calls }
    })

  const reach = (element: Element, how: 'pointer' | 'focus' | 'touch') =>
    Effect.sync(() => {
      const chevron = element.querySelector<HTMLElement>('[data-code-menu]')
      assert.isNotNull(chevron, 'the block drew its menu chevron')
      if (how === 'pointer') chevron.dispatchEvent(new MouseEvent('mouseenter'))
      else if (how === 'focus') chevron.dispatchEvent(new FocusEvent('focus'))
      else chevron.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerType: 'touch' }))
    })

  const nextCall = (calls: Queue.Queue<string>) => Queue.take(calls).pipe(Effect.timeoutOption('2 seconds'), Effect.map(Option.getOrUndefined))

  it.live('calls each distinct prepares operation once when the pointer enters the chevron, and not again within the minute', () =>
    Effect.gen(function* () {
      const prepared = prepareAction('run-prepared', 'demo.prepare.pointer')
      const duplicate = registerCodeBlockAction(prepareAction('run-prepared-again', 'demo.prepare.pointer'))
      yield* Effect.addFinalizer(() => Effect.sync(duplicate))
      const { element, calls } = yield* mountedTimeline('t-prepare-pointer', prepared)
      yield* reach(element, 'pointer')
      assert.strictEqual(yield* nextCall(calls), 'demo.prepare.pointer {}')
      yield* reach(element, 'pointer')
      yield* settled
      assert.strictEqual(yield* Queue.size(calls), 0, 'a second reach within the minute called again')
    }).pipe(Effect.scoped),
  )

  it.live('calls the prepares operation when the chevron gets focus', () =>
    Effect.gen(function* () {
      const prepared = prepareAction('run-focus', 'demo.prepare.focus')
      const { element, calls } = yield* mountedTimeline('t-prepare-focus', prepared)
      yield* reach(element, 'focus')
      assert.strictEqual(yield* nextCall(calls), 'demo.prepare.focus {}')
    }).pipe(Effect.scoped),
  )

  it.live('calls the prepares operation when a touch starts on the chevron', () =>
    Effect.gen(function* () {
      const prepared = prepareAction('run-touch', 'demo.prepare.touch')
      const { element, calls } = yield* mountedTimeline('t-prepare-touch', prepared)
      yield* reach(element, 'touch')
      assert.strictEqual(yield* nextCall(calls), 'demo.prepare.touch {}')
    }).pipe(Effect.scoped),
  )

  it.live('calls no prepares operation for merely drawing the block', () =>
    Effect.gen(function* () {
      const prepared = prepareAction('run-draw', 'demo.prepare.draw')
      const { calls } = yield* mountedTimeline('t-prepare-draw', prepared)
      yield* settled
      assert.strictEqual(yield* Queue.size(calls), 0)
    }).pipe(Effect.scoped),
  )

  it.effect('still runs the block’s page command when a row of its menu is picked', () =>
    Effect.gen(function* () {
      const dispose = registerCodeBlockAction(prepareAction('run-press', 'processes.prepare'))
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const s = yield* opened('t-code-press-prepared', { items: [prose] })
      s.expectMount(CodeHighlight({ code: 'pnpm test', language: 'bash' }))
      s.childEmit(CodeBlockMenu, 'm4:0:code-1', CodeBlockMenuEvents.Ran({ value: 'terminal/run-press' }))
      s.expectHas(RunPageCommand.make({ command: 'terminal.run', input: { thread: 't1', text: 'pnpm test' } })).resolve(
        RunPageCommand,
        TimelineMessage.SentCommand(),
      )
    }).pipe(Effect.scoped),
  )

  // A step's blocks are counted from its own start, so the steps of a list need more than the place to tell them apart.
  it.effect('gives the block of each step of a list a menu of its own', () =>
    Effect.gen(function* () {
      const dispose = registerCodeBlockAction(runInTerminal)
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const text = '1. Install:\n\n   ```bash\n   pnpm install\n   ```\n\n2. Test:\n\n   ```bash\n   pnpm test\n   ```'
      const s = yield* opened('t-code-steps', { items: [{ ...prose, text }] })
      s.expectMount(CodeHighlight({ code: '   pnpm install', language: 'bash' }))
      s.expectMount(CodeHighlight({ code: '   pnpm test', language: 'bash' }))
      s.expect(Locator.attr('data-copy-code')).toHaveCount(2)
    }).pipe(Effect.scoped),
  )
})

describe('two calls of one thread with the same call id', () => {
  it.effect('both rows draw, each with its own slot items, and the thread stays readable', () =>
    Effect.gen(function* () {
      // Two runs of a scripted or replayed model can reuse a call id (`call-1-0` in each run): the rows are told apart by
      // their run-scoped key, and a slot item under each must be too, or the whole timeline fails to draw.
      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'timeline.tool.meta' ? [{ id: 'demo-meta' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const row = (run: string) =>
        ({
          _tag: 'Tool',
          key: `tool:${run}:1:call-1-0`,
          callId: 'call-1-0',
          tool: 'fs.read',
          input: { path: `${run}.txt` },
          result: { output: 'ok', isError: false },
          status: 'done',
          at: run === 'r1' ? 1 : 2,
        }) as const
      const s = yield* opened('t-duplicate-call', { items: [row('r1'), row('r2')] })
      s.expect(Locator.attr('data-part', 'tool')).toHaveCount(2)
      s.expect(Locator.attr('data-slot-item', 'demo-meta')).toHaveCount(2)
    }).pipe(Effect.scoped),
  )
})

describe('an agent wears one face wherever it speaks (M33)', () => {
  it.effect('an agent author draws its glyph on its tone in a square tile; a person keeps the round initial', () =>
    Effect.gen(function* () {
      const prose = (key: string, author: string, authorName: AuthorName): Item => ({
        _tag: 'Prose',
        key,
        messageId: key,
        author,
        authorName,
        text: `From ${author}`,
        live: false,
        at: 0,
        media: {},
        unshown: {},
        sizes: {},
      })
      const s = yield* opened('t-agent-face', {
        items: [
          prose('a1', 'Reviewer', {
            name: 'Reviewer',
            kind: 'agent',
            initials: 'R',
            color: 'ink',
            agent: { identity: 'agent:reviewer@did:key:zLocal', handle: 'reviewer', glyph: 'search', tone: 2 },
          }),
          prose('a2', 'Scout', {
            name: 'Scout',
            kind: 'agent',
            initials: 'S',
            color: 'ink',
            agent: { identity: 'agent:scout@did:key:zLocal', handle: 'scout', glyph: '', tone: null },
          }),
          prose('p1', 'Bea', { name: 'Bea', kind: 'human', initials: 'B', color: 'green' }),
        ],
      })
      const reviewer = Locator.attr('data-agent-identity', 'agent:reviewer@did:key:zLocal')
      s.expect(reviewer).toHaveAttribute('data-part', 'author-face')
      s.expect(reviewer).toHaveAttribute('data-agent-glyph', 'search')
      s.expect(reviewer).toHaveAttribute('data-agent-tone', '2')
      s.expect(Locator.inside(reviewer, Locator.attr('data-part', 'agent-glyph'))).toHaveCount(1)
      // No glyph: the name's letter, on the slot its handle hashes to, still in the square.
      const scout = Locator.attr('data-agent-identity', 'agent:scout@did:key:zLocal')
      s.expect(scout).toHaveAttribute('data-agent-glyph', 'letter')
      s.expect(scout).toHaveText('S')
      // A person is never drawn as an agent.
      s.expect(Locator.attr('data-agent-glyph', 'letter')).toHaveCount(1)
      s.expect(Locator.attr('data-part', 'author-face')).toHaveCount(3)
      s.expect(Locator.attr('data-agent-identity')).toHaveCount(2)
    }).pipe(Effect.scoped),
  )
})

/** A queued steering message and the call its turn is in: what its bubble says while it waits. */
const steering = (wait: SteerWait | null, at: number, steer: SteerStatus = { state: 'queued', mode: 'next-step' }): ReadonlyArray<Item> => [
  {
    _tag: 'User',
    key: 'm1:0',
    messageId: 'm1',
    author: undefined,
    authorName: undefined,
    text: 'also clean the bookmarks',
    steer,
    wait,
    files: [],
    quotes: [],
    at,
  },
]

/** A call that started long ago, so the line says it whatever the page's clock reads (its words are `SteerLines`'). */
const runningCall = (state: SteerWait['state'] = 'running'): SteerWait => ({ tool: 'bash', input: { command: 'Clean up bookmarks' }, since: 1, state })

describe('a queued steering message says what it waits for', () => {
  it.effect('it names the call and its clock, beside one press that takes it now', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-steer-long', { items: steering(runningCall(), 1) })
      s.expect(Locator.attr('data-part', 'steer-detail')).toHaveText(/^Waiting for: Clean up bookmarks, /u)
      s.expect(Locator.attr('data-part', 'steer-status')).toHaveText(/^Waiting for: .*Send now$/u)
      s.expect(Locator.attr('data-part', 'steer-send-now')).toHaveText('Send now')
      s.click(Locator.attr('data-part', 'steer-send-now')).emitted(TimelineEvents.DeliverSteer({ messageId: 'm1' }))
    }).pipe(Effect.scoped),
  )

  it.effect('a call whose start this page never saw keeps the words it always had', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-steer-unknown', { items: steering({ ...runningCall(), since: 0 }, 0) })
      s.expect(Locator.attr('data-part', 'steer-status')).toHaveText(/^Sent, read at the next step/u)
      s.expect(Locator.attr('data-part', 'steer-detail')).toHaveText('Sent, read at the next step')
    }).pipe(Effect.scoped),
  )

  it.effect('once pressed, the word takes the press’s place and the line names the command the turn leaves', () =>
    Effect.gen(function* () {
      const wait = { ...runningCall(), input: { command: 'cd /srv/app && CI=1 pnpm run test -- --grep "a long pattern"' } }
      const s = yield* opened('t-steer-sending', { items: steering(wait, 1, { state: 'queued', mode: 'next-step', taking: 'sending' }) })
      s.expect(Locator.attr('data-part', 'steer-send-now')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'steer-word')).toHaveText('Sending…')
      s.expect(Locator.attr('data-part', 'steer-detail')).toHaveText('Not waiting for: pnpm run test')
      s.expect(Locator.attr('data-part', 'steer-detail')).toHaveAttribute('data-tip', `Not waiting for: ${wait.input.command}`)
    }).pipe(Effect.scoped),
  )

  it.effect('without an answer it says why and what happens next, and a refusal brings the press back with its reason', () =>
    Effect.gen(function* () {
      const slow = yield* opened('t-steer-slow', { items: steering(runningCall(), 1, { state: 'queued', mode: 'next-step', taking: 'slow' }) })
      slow.expect(Locator.attr('data-part', 'steer-send-now')).toBeAbsent()
      slow.expect(Locator.attr('data-part', 'steer-status')).toHaveText('Waiting for the server.Sending…')
      const reason = 'Still queued: the connection closed'
      const refused = yield* opened('t-steer-refused', { items: steering(runningCall(), 1, { state: 'queued', mode: 'next-step', refused: reason }) })
      refused.expect(Locator.attr('data-part', 'steer-detail')).toHaveText(reason)
      refused.expect(Locator.attr('data-part', 'steer-detail')).toHaveAttribute('data-tip', reason)
      refused.expect(Locator.attr('data-part', 'steer-send-now')).toHaveText('Send now')
    }).pipe(Effect.scoped),
  )

  it.effect('a turn parked on a person says that instead of a clock', () =>
    Effect.gen(function* () {
      const permission = yield* opened('t-steer-approval', { items: steering(runningCall('approval'), 1) })
      permission.expect(Locator.attr('data-part', 'steer-detail')).toHaveAttribute('data-wait', 'approval')
      permission.expect(Locator.attr('data-part', 'steer-detail')).toHaveText('Waiting for your approval')
      const question = yield* opened('t-steer-question', { items: steering(runningCall('question'), 1) })
      question.expect(Locator.attr('data-part', 'steer-detail')).toHaveAttribute('data-wait', 'question')
      question.expect(Locator.attr('data-part', 'steer-detail')).toHaveText('Waiting for your answer')
    }).pipe(Effect.scoped),
  )

  it.effect('messages sent together say so once: one count, one press that starts at the first, none once only the turn’s end helps', () =>
    Effect.gen(function* () {
      const lineOf = (wait: SteerWait | null, steer?: SteerStatus) =>
        steering(wait, 1, steer).map(item => (item._tag === 'User' ? { ...item, messageId: 'm3', together: { count: 3, first: 'm1' } } : item))
      const s = yield* opened('t-steer-together', { items: lineOf(null) })
      s.expect(Locator.attr('data-part', 'steer-detail')).toHaveText('3 messages sent. The agent reads them at its next step.')
      s.click(Locator.attr('data-part', 'steer-send-now')).emitted(TimelineEvents.DeliverSteer({ messageId: 'm1', all: true }))
      const waits = yield* opened('t-steer-together-wait', { items: lineOf(runningCall()) })
      waits.expect(Locator.attr('data-part', 'steer-detail')).toHaveText(/^3 messages waiting for: Clean up bookmarks, /u)
      const steps = yield* opened('t-steer-together-step', { items: lineOf(runningCall(), { state: 'queued', mode: 'next-step', readAt: 'step-end' }) })
      steps.expect(Locator.attr('data-part', 'steer-status')).toHaveText('3 messages sent. The agent reads them at its next step.')
      steps.expect(Locator.attr('data-part', 'steer-send-now')).toBeAbsent()
      const ends = yield* opened('t-steer-together-end', { items: lineOf(runningCall(), { state: 'queued', mode: 'next-step', readAt: 'turn-end' }) })
      ends.expect(Locator.attr('data-part', 'steer-status')).toHaveText('3 messages sent. The agent reads them when this turn ends.')
      ends.expect(Locator.attr('data-part', 'steer-send-now')).toBeAbsent()
    }).pipe(Effect.scoped),
  )

  it.effect('a steer that already went carries no press and no wait', () =>
    Effect.gen(function* () {
      const delivered = steering(runningCall(), 1).map(item =>
        item._tag === 'User' ? { ...item, steer: { state: 'delivered' as const, mode: 'next-step' as const } } : item,
      )
      const s = yield* opened('t-steer-delivered', { items: delivered })
      s.expect(Locator.attr('data-part', 'steer-send-now')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'steer-status')).toHaveText('Delivered')
    }).pipe(Effect.scoped),
  )
})

describe('the running line names the call a long turn is in', () => {
  const working = (callSince: number): ReadonlyArray<Item> => [
    { _tag: 'Working', key: 'working', since: 1, thought: '', runId: 'r1', tool: { ...runningCall(), since: callSince } },
    {
      _tag: 'Tool',
      key: 'call-1',
      callId: 'call-1',
      tool: 'bash',
      input: { command: 'Clean up bookmarks' },
      result: undefined,
      status: 'running',
      at: callSince,
    },
  ]

  it.effect('a call that has run a minute is named beside the clock', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-working-tool', { items: working(1) })
      s.expect(Locator.attr('data-part', 'working-tool')).toHaveText('Clean up bookmarks')
    }).pipe(Effect.scoped),
  )

  it.effect('a call whose start is unknown leaves the line as it was', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-working-short', { items: working(0) })
      s.expect(Locator.attr('data-part', 'working-tool')).toBeAbsent()
    }).pipe(Effect.scoped),
  )
})

describe('a row whose message the page holds in part', () => {
  const mail = {
    _tag: 'User',
    key: 'm1',
    messageId: 'm1',
    author: 'reviewer',
    authorName: undefined,
    steer: undefined,
    files: [],
    quotes: [],
    at: 1,
  } as const
  const report: Item = { ...mail, text: 'First line', cut: 4_000, lines: 40 }
  const whole: Item = { ...mail, text: 'First line\nThe rest of the report' }

  it.effect('Copy reads the message first, says it is busy, and copies every word once it is whole', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-cut-copy', { items: [report] })
      s.click(Locator.attr('data-copy', 'm1')).emitted(TimelineEvents.NeededWhole({ messageId: 'm1' }))
      s.expect(Locator.attr('data-copy', 'm1')).toHaveAttribute('aria-busy', 'true')
      // Facts that still hold the first line copy nothing.
      s.subscription('facts', TimelineMessage.Received({ facts: facts({ items: [report], failedWhole: { 'lines:m1': 'm1' } }) }))
      s.expect(Locator.attr('data-part', 'retry-rest')).toHaveText("Couldn't load the rest. Retry")
      s.click(Locator.attr('data-part', 'retry-rest')).emitted(TimelineEvents.NeededWhole({ messageId: 'm1' }))
      s.subscription('facts', TimelineMessage.Received({ facts: facts({ items: [report] }) }))
      s.expect(Locator.attr('data-copy', 'm1')).toHaveAttribute('aria-busy', 'true')
      s.subscription('facts', TimelineMessage.Received({ facts: facts({ items: [whole] }) }))
      s.expectHas(CopyMessage.make({ key: 'm1', text: 'First line\nThe rest of the report', image: '', message: '' })).resolve(
        CopyMessage,
        TimelineMessage.CopyAnswered({ key: 'm1', copied: true }),
      )
      s.expect(Locator.attr('data-copy', 'm1')).toHaveAttribute('aria-label', 'Copied')
    }),
  )

  it.effect('an opened tool row says how much is still being read, never its first line as the whole', () =>
    Effect.gen(function* () {
      const row = {
        _tag: 'Tool',
        key: 'call-1',
        callId: 'call-1',
        tool: 'example.read',
        input: { path: 'notes.txt' },
        status: 'done',
        at: 0,
      } as const
      const s = yield* opened('t-cut-tool', { items: [{ ...row, result: { output: 'hel…', isError: false }, cut: 2_048 }], expanded: ['call-1'] })
      s.expect(Locator.attr('data-part', 'loading-rest')).toHaveText('Loading 2.0 KiB…')
      s.expect(Locator.attr('data-part', 'tool-body')).toHaveText('Loading 2.0 KiB…')
      s.subscription(
        'facts',
        TimelineMessage.Received({ facts: facts({ items: [{ ...row, result: { output: 'hello', isError: false } }], expanded: ['call-1'] }) }),
      )
      s.expect(Locator.attr('data-part', 'loading-rest')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'tool-body')).toHaveText(/hello/u)
    }),
  )

  it.effect('an opened thought keeps its first line above the size of the rest', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-cut-thought', {
        items: [{ _tag: 'Thought', key: 'thought:m1:0', text: 'Compare both parsers…', cut: 2_048, open: true }],
      })
      s.expect(Locator.text('Compare both parsers…')).toExist()
      s.expect(Locator.attr('data-part', 'loading-rest')).toHaveText('Loading 2.0 KiB…')
    }),
  )
})
