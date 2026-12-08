// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Menu, MenuEvents, PreviewCard, PreviewCardEvents } from '@effect/ui-kit'
import { Effect } from 'effect'
import type { Item } from '../src/web/timeline.ts'
import { ReachEdge } from '@maocode/web-plugin/reach-edge'
import { pageSlots, slotSource } from '@maocode/web-plugin/page-sources'
import { CodeHighlight } from '@maocode/web-plugin/markdown'
import {
  CopyMessage,
  HistoryReserve,
  MentionCards,
  RevealQuote,
  RunPageCommand,
  Timeline,
  TimelineEvents,
  TimelineMessage,
} from '../src/web/views/timeline-component.ts'
import { type TimelineFacts, timelineChannels } from '../src/web/views/timeline-facts.ts'
import { pageRegistry } from '../src/web/shell/page-registry.ts'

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
  above: 0,
  drawn: 1,
  expanded: [],
  thumbs: {},
  unreadable: {},
  ...seed,
})

const opened = (panel: string, seed: Partial<TimelineFacts> = {}) =>
  Effect.gen(function* () {
    timelineChannels.of(panel).publish(facts(seed))
    const s = yield* HtmlScene.make(Timeline, { panel })
    s.expectMount(MentionCards({}))
    // The answer's closed `ts` fence is coloured by the one highlighter (`@maocode/web-plugin/highlight`).
    if (seed.items === undefined) s.expectMount(CodeHighlight({ code: 'export const add = (a: number, b: number) => a + b', language: 'ts' }))
    return s
  })

describe('the timeline draws the rows the thread view publishes', () => {
  it.effect('a user bubble with its file and steering note, an answer as Markdown, a tool row and a notice', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-rows')
      s.expect(Locator.attr('id', 'messages')).toHaveAttribute('role', 'log')
      s.expect(Locator.attr('data-turn', 'user')).toHaveText(/Explain addnotes\.txt2 KBQueued for the next step/u)
      s.expect(Locator.attr('data-language', 'ts')).toHaveText('export const add = (a: number, b: number) => a + b')
      s.expect(Locator.attr('data-markdown-table', 'scroll')).toExist()
      s.expect(Locator.attr('data-align', 'right')).toExist()
      s.expect(HtmlLocator.role('link', { name: 'docs' })).toHaveAttribute('href', 'https://example.com')
      s.expect(Locator.attr('data-file-path', 'src/add.ts')).toHaveText('the file')
      s.expect(Locator.attr('data-part', 'tool')).toHaveAttribute('data-status', 'done')
      s.expect(Locator.text('The run was interrupted.')).toExist()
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
      // The quiet dot alone told a person nothing: the two states that need them say so in words.
      s.expect(Locator.attr('data-part', 'tool-status')).toHaveCount(2)
      s.expect(Locator.inside(Locator.attr('data-status', 'failed'), Locator.attr('data-part', 'tool-status'))).toHaveText('Failed')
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
      s.resolve(RevealQuote, TimelineMessage.QuoteShown({ found: true }))
    }),
  )

  it.effect('older pages load with no button: an unseen read-ahead mark, under another tab’s own ids (owner round 52)', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-other', { scope: 't-other', earlier: true })
      s.expect(Locator.attr('id', 'messages--t-other')).toExist()
      s.expect(Locator.attr('id', 'messages')).toBeAbsent()
      s.expect(Locator.attr('id', 'timeline-earlier--t-other')).toHaveAttribute('aria-hidden', 'true')
      s.expect(Locator.text('Show earlier messages')).toBeAbsent()
      s.expectMount(HistoryReserve({ scroller: 'thread-scroll--t-other', above: 0, drawn: 1 }))
      s.expectMount(ReachEdge({ edge: 'start' }))
    }),
  )

  it.effect('nearing the top reads the page before, with no press', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-reach', { earlier: true })
      s.expectMount(HistoryReserve({ scroller: 'thread-scroll', above: 0, drawn: 1 }))
      s.mounted(ReachEdge, undefined).emitted(TimelineEvents.ShowedEarlier())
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
          { _tag: 'Fold', key: 'fold:r1', runId: 'r1', count: 2, failed: 1, ms: 72_000, open: false },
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
          { _tag: 'Working', key: 'working', since: 0, thought: 'Reading the tests' },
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
      s.expectHas(CopyMessage.make({ key: 'm2:0', text: 'Shipped.' })).resolve(CopyMessage, TimelineMessage.CopyAnswered({ key: 'm2:0', copied: true }))
      s.expect(Locator.attr('data-copy', 'm2:0')).toHaveAttribute('aria-label', 'Copied')
    }),
  )
})

describe('an expanded turn', () => {
  it.effect('holds its work in one group under a sticky header, and Collapse after the work folds it back in one press', () =>
    Effect.gen(function* () {
      const at = new Date(2026, 11, 2, 21, 40).getTime()
      const s = yield* opened('t-fold-open', {
        items: [
          { _tag: 'User', key: 'm1', messageId: 'm1', author: undefined, authorName: undefined, text: 'Ship it', steer: undefined, files: [], quotes: [], at },
          { _tag: 'Fold', key: 'fold:r1', runId: 'r1', count: 0, failed: 0, ms: 72_000, open: true },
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
      // The work, with the text between its steps, is inside; the closing answer stays below the group, in view.
      s.expect(Locator.inside(Locator.attr('data-part', 'fold-group'), Locator.attr('data-part', 'thought'))).toHaveCount(2)
      s.expect(Locator.inside(Locator.attr('data-part', 'fold-group'), Locator.text('Looking around.'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-part', 'fold-group'), Locator.text('Shipped.'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-part', 'fold-group'), Locator.attr('data-part', 'fold'))).toHaveAttribute('aria-expanded', 'true')
      s.click(Locator.attr('data-part', 'fold-collapse')).emitted(TimelineEvents.ToggledTool({ callId: 'fold:r1' }))
    }),
  )
})

describe('a tool row drawn by the plugin that owns the tool', () => {
  it.effect('reads the label, the summary and the result line its ToolView declares; an undescribed tool keeps the generic row', () =>
    Effect.gen(function* () {
      const dispose = pageRegistry.registerToolView({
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
      pageRegistry.registerToolView({
        _tag: 'ToolView',
        plugin: 'tools-core',
        id: 'v.run',
        tool: 'shell.run',
        label: 'Run',
        summary: ['{input.command}'],
        activity: { verb: 'Ran', one: 'command', many: 'commands' },
      }),
      pageRegistry.registerToolView({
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
      s.expect(ref('/etc/shot.png')).toHaveText('/etc/shot.png')
      s.focus(ref('/etc/shot.png')).emitted(TimelineEvents.PreviewedImage({ uri: '/etc/shot.png' }))
      s.childEmit(PreviewCard, 'image-preview', PreviewCardEvents.RequestedOpen({ triggerId: 'image-ref-m9-0-1', reason: 'trigger-focus' }))
      s.expect(Locator.inside(Locator.attr('data-image-preview', '/etc/shot.png'), Locator.attr('role', 'alert'))).toHaveText(/outside the workspace/u)
    }),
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

  it.effect('a path that was not copied says why and what to do, and a streaming answer waits for its message', () =>
    Effect.gen(function* () {
      const reason = '/root/x.png is outside this thread’s workspace: ask the agent to save it under /tmp.'
      // The server's reason wins over the page's own read of the path (the gallery reads what a message names).
      const refused = yield* opened('t-embed-refused', {
        items: [shown({ text: '![](/root/x.png)', unshown: { '/root/x.png': reason } })],
        unreadable: { '/root/x.png': 'fs.readImage is not exposed by this server' },
      })
      refused.expect(Locator.attr('data-part', 'embed-problem')).toHaveText(`/root/x.png${reason}`)
      refused.expect(Locator.tag('img')).toBeAbsent()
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

  it.effect('no ⋯ while no plugin adds an entry', () =>
    Effect.gen(function* () {
      const s = yield* opened('t-menu-none', { items: [prose] })
      s.expect(Locator.attr('data-message-menu', 'm2:0')).toBeAbsent()
    }),
  )

  it.effect('an entry draws under the ⋯ and runs its page command filled with the message', () =>
    Effect.gen(function* () {
      const dispose = pageRegistry.registerMenuItem({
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
      const dispose = pageRegistry.registerPathOpener({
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
})

/** A fenced block's bar draws the buttons plugins declare for its language (additions A6); with none it has Copy only. */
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

  it.effect("draws a plugin's action before Copy, which runs its page command with the code and the thread", () =>
    Effect.gen(function* () {
      const dispose = pageRegistry.registerCodeBlockAction({
        _tag: 'CodeBlockAction',
        plugin: 'terminal',
        id: 'run',
        title: 'Run in terminal',
        icon: 'terminal',
        languages: ['sh', 'bash'],
        command: 'page.terminal.run',
        input: { thread: '{threadId}', text: '{text}' },
      })
      yield* Effect.addFinalizer(() => Effect.sync(dispose))
      const s = yield* opened('t-code-one', { items: [prose] })
      s.expectMount(CodeHighlight({ code: 'pnpm test', language: 'bash' }))
      s.expect(Locator.attr('data-code-action', 'terminal/run')).toHaveText('Run in terminal')
      s.click(Locator.attr('data-code-action', 'terminal/run'))
      s.expectHas(RunPageCommand.make({ command: 'terminal.run', input: { thread: 't1', text: 'pnpm test' } })).resolve(
        RunPageCommand,
        TimelineMessage.SentCommand(),
      )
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
