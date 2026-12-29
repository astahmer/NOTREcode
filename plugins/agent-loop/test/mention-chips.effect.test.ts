// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { KernelClient } from '@notrecode/web-plugin/client'
import { ComposerEditor, defineComposerEditor } from '@notrecode/threads/web/composer-editor'
import { bindReferences } from '@notrecode/threads/web/mention-references'
import type { MentionLabel } from '@notrecode/threads/web/mention-chips'
import { MentionLabelReads } from '@notrecode/threads/web/mention-labels'
import { LaterReserve, MentionCards, Timeline, TimelineMessage } from '@notrecode/threads/web/timeline-component'
import { type TimelineFacts, timelineChannels } from '@notrecode/threads/web/timeline-facts'
import { agentsMentionSource } from '../src/ui-metadata.ts'

/**
 * Resolves once `element` holds a node matching `selector` (and showing `text`, or text it matches, when given): an island's Commands answer
 * on their own fiber, so a test waits on the DOM change itself rather than on a timer.
 */
const appeared = (element: Element, selector: string, text?: string | RegExp) =>
  Effect.callback<Element>(resume => {
    const shows = (node: Element) => (text === undefined ? true : typeof text === 'string' ? node.textContent === text : text.test(node.textContent ?? ''))
    const find = () => [...element.querySelectorAll(selector)].find(shows) ?? null
    const found = find()
    if (found !== null) return resume(Effect.succeed(found))
    const observer = new MutationObserver(() => {
      const match = find()
      if (match === null) return
      observer.disconnect()
      resume(Effect.succeed(match))
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

/**
 * Owner rounds 11 and 13: a picked `@` reference reads as DSH's inline reference, not as `@thread:<uuid>` and not as a
 * grey box as wide as its token. The composer's editor keeps the token as the draft's text (the wire format) and draws
 * each reference as what it names; a sent message draws the same. The browser proof is `mention-chips.system.test.ts`.
 */

const thread = (id: string, title: string) => ({
  id,
  title,
  project: null,
  createdBy: { id: 'local', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt: 2,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const agent = {
  id: 'vibe',
  name: 'Vibe',
  glyph: 'pen',
  tone: 2,
  description: 'Writes the code',
  model: null,
  systemPrompt: '',
  tools: [],
  approvalMode: 'inherit',
  maxSteps: 10,
  isDefault: false,
}

/** The sources the plugins declare (threads, agent-loop, skills, tools-core): what `ui.contributions` answers the page. */
const sources = [
  {
    _tag: 'MentionSource',
    plugin: 'threads',
    id: 'threads.threads',
    kind: 'thread',
    alias: 't',
    title: 'Threads and files',
    icon: 'chat',
    rank: 20,
    operation: 'threads.list',
    input: {},
    target: 'id',
    chip: {
      read: { operation: 'threads.get', input: { thread: '{target}' } },
      label: ['{title}'],
      card: ['{project|tail}', 'Updated {updatedAt|ago}'],
      open: { command: 'page.thread.open', input: { threadId: '{target}', newTab: true } },
    },
  },
  // The agent-loop plugin's own source: the page caches the first sources it reads, so every test reads the real one.
  agentsMentionSource,
  {
    _tag: 'MentionSource',
    plugin: 'skills',
    id: 'skills.skills',
    kind: 'skill',
    title: 'Skills',
    icon: 'skill',
    rank: 10,
    operation: 'skills.list',
    input: {},
    target: 'name',
    chip: { read: { operation: 'skills.list', input: {}, match: 'name' }, prefix: '/', card: ['{description}'] },
  },
  {
    _tag: 'MentionSource',
    plugin: 'tools-core',
    id: 'tools-core.files',
    kind: 'file',
    title: 'Threads and files',
    icon: 'file',
    rank: 30,
    operation: 'fs.mentions',
    input: {},
    layout: 'paths',
    chip: { label: ['{target|name}'], card: ['{target}'] },
  },
  {
    _tag: 'MentionSource',
    plugin: 'backlog',
    id: 'backlog.items',
    kind: 'backlog',
    alias: 'b',
    bareRefs: true,
    title: 'Backlog',
    icon: 'kanban',
    rank: 50,
    operation: 'backlog.list',
    input: {},
    list: 'items',
    target: 'id',
    chip: {
      read: { operation: 'backlog.get', input: { id: '{target}' } },
      label: ['{item.title}'],
      card: ['b:{item.id} · {item.status|words}'],
      open: { command: 'page.panel.open', input: { kind: 'backlog.board', params: { item: '{target}' } } },
    },
  },
  {
    _tag: 'MentionSource',
    plugin: 'agent-mail',
    id: 'agent-mail.mails',
    kind: 'mail',
    title: 'Agent messages',
    icon: 'mail',
    rank: 80,
    operation: 'agents.read',
    input: {},
    target: 'id',
    chip: {
      read: { operation: 'agents.read', input: { ids: '{targets}' }, match: 'ref' },
      label: ['{body}'],
      open: { command: 'page.thread.open', input: { threadId: '{thread}', newTab: true } },
    },
  },
]

describe("the composer's editor keeps the draft's text and draws its references", () => {
  it.effect('each reference reads as its plugin declares at its own width; an undeclared kind stays text; the value is the tokens', () =>
    Effect.gen(function* () {
      defineComposerEditor()
      const scene = yield* SceneKernel.make({
        scene: 'mention-chips',
        fixtures: [
          { operation: 'ui.contributions', reply: { ok: true, output: sources } },
          { operation: 'agents.list', reply: { ok: true, output: [agent] } },
        ],
        call: operation => (operation === 'threads.get' ? { ok: true, output: thread('t2', 'Fix the login flow') } : undefined),
      })
      const field = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const created = document.createElement(ComposerEditor.tag)
          assert.instanceOf(created, ComposerEditor)
          return document.body.appendChild(created)
        }),
        created => Effect.sync(() => created.remove()),
      )
      const text = 'see @thread:t2 and @agent:vibe then @file:.agents/skills/animate/PROVENANCE.md or @nope:x ok'
      field.value = text
      yield* bindReferences({ field }).pipe(Effect.provide(Layer.succeed(KernelClient, KernelClient.of(scene.client))), Effect.forkScoped)

      // A file reads as its name, a thread as its title, an agent as `@` and its name: what it says, not its token.
      yield* appeared(field, '[data-mention-chip="file"][data-state="known"]', 'PROVENANCE.md')
      yield* appeared(field, '[data-mention-chip="thread"][data-state="known"]', 'Fix the login flow')
      yield* appeared(field, '[data-mention-chip="agent"][data-state="known"]', '@Vibe')
      // No plugin declares `@nope:`: once the answer says so, it is the text it was typed as.
      assert.isNull(field.querySelector('[data-mention-chip="nope"]'))
      assert.include(field.textContent ?? '', '@nope:x')
      // Each reference is one atomic node holding its token, and the value is the wire format, unchanged.
      assert.deepStrictEqual(
        [...field.querySelectorAll('[data-token]')].map(node => [node.getAttribute('contenteditable'), node.getAttribute('data-token')]),
        [
          ['false', '@thread:t2'],
          ['false', '@agent:vibe'],
          ['false', '@file:.agents/skills/animate/PROVENANCE.md'],
        ],
      )
      assert.strictEqual(field.value, text)

      // A token the draft ends on is still being typed: it stays text until something follows it.
      field.value = 'ask @agent:vibe'
      assert.isNull(field.querySelector('[data-token]'))
      field.value = 'ask @agent:vibe '
      yield* appeared(field, '[data-mention-chip="agent"]', '@Vibe')
      // A line break is a `\n` of the draft, and an empty last line keeps its place.
      field.value = 'one\ntwo\n'
      assert.strictEqual(field.value, 'one\ntwo\n')
      assert.strictEqual(field.dataset['empty'], 'false')
      field.value = ''
      assert.strictEqual(field.dataset['empty'], 'true')
    }).pipe(Effect.scoped),
  )
})

const facts = (text: string): TimelineFacts => ({
  scope: '',
  threadId: 't1',
  items: [{ _tag: 'User', key: 'm1:0', messageId: 'm1', author: undefined, authorName: undefined, text, steer: undefined, files: [], quotes: [], at: 0 }],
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
})

const label = (over: Partial<MentionLabel>): MentionLabel => ({
  chip: true,
  found: true,
  label: '',
  prefix: '',
  icon: 'dots',
  card: [],
  tone: null,
  glyph: '',
  open: null,
  actions: [],
  ...over,
})

describe('a sent message draws its references as DSH does', () => {
  it.effect('accent text with an icon or a prefix, the card lines and the click each plugin declares; undeclared kinds stay text', () =>
    Effect.gen(function* () {
      timelineChannels.of('t-chips').publish(facts('compare @thread:t2 with @file:src/main.ts, @skill:animate, @agent:vibe and @nope:x'))
      const s = yield* HtmlScene.make(Timeline, { panel: 't-chips' })
      s.expectMount(MentionCards({}))
      s.expectMount(LaterReserve({ scroller: 'thread-scroll' }))
      s.expect(Locator.attr('data-mention-chip', 'thread')).toHaveAttribute('data-state', 'pending')
      s.subscription(
        'mention-labels::thread::t2 file::src/main.ts skill::animate agent::vibe nope::x',
        TimelineMessage.LabeledMentions({
          labels: {
            'thread:t2': label({
              label: 'Fix the login flow',
              icon: 'chat',
              card: ['dev/notrecode', 'Updated 3h'],
              open: { command: 'page.thread.open', input: { threadId: 't2', newTab: true } },
            }),
            'file:src/main.ts': label({ label: 'main.ts', icon: 'file', card: ['src/main.ts'] }),
            'skill:animate': label({ prefix: '/', icon: 'skill', card: ['Build an animation from scratch.'] }),
            'agent:vibe': label({ label: 'Vibe', prefix: '@', icon: 'bot', card: ['Writes the code'], tone: 2 }),
            'nope:x': { ...label({}), chip: false, found: false },
          },
        }),
      )
      s.expect(Locator.attr('data-mention-chip', 'thread')).toHaveText('Fix the login flow')
      s.expect(Locator.attr('data-mention-chip', 'thread')).toHaveAttribute('data-card', 'dev/notrecode\nUpdated 3h')
      s.expect(Locator.attr('data-mention-chip', 'thread')).toHaveAttribute('data-open-command', 'page.thread.open')
      s.expect(Locator.attr('data-mention-chip', 'thread')).toHaveAttribute('data-open-input', '{"threadId":"t2","newTab":true}')
      s.expect(Locator.attr('data-mention-chip', 'file')).toHaveText('main.ts')
      s.expect(Locator.attr('data-mention-chip', 'skill')).toHaveText('/animate')
      s.expect(Locator.attr('data-mention-chip', 'skill')).toHaveAttribute('data-open-command', '')
      s.expect(Locator.attr('data-mention-chip', 'agent')).toHaveText('@Vibe')
      s.expect(Locator.attr('data-turn', 'user')).toHaveText(/^compare Fix the login flow with main\.ts, \/animate, @Vibe and @nope:x/u)
    }),
  )
})

const backlogItem = {
  id: 'kj24',
  title: 'Migrate the dshfiles memories',
  body: '',
  status: 'doing',
  priority: 'none',
  tags: [],
  assignee: null,
  parent: null,
  project: null,
  attention: 'none',
  attentionNote: null,
  links: [],
  claim: null,
  external: null,
  budgetMicros: null,
  estimate: null,
  dueOn: null,
  rank: 0,
  revision: 1,
  createdBy: { id: 'local', kind: 'human' },
  createdAt: 1,
  updatedAt: 2,
}

describe('a bare backlog ref reads as the backlog chip (owner: "b:kj24 renders as plain text")', () => {
  it.effect('`b:kj24` is read through the source whose alias it starts with, only when that source reads bare refs', () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({
        scene: 'bare-refs',
        fixtures: [{ operation: 'ui.contributions', reply: { ok: true, output: sources } }],
        call: operation =>
          operation === 'backlog.get'
            ? { ok: true, output: { item: backlogItem, comments: [], activity: [], receipts: [], spent: { costMicros: 0, calls: 0, tokens: 0 }, children: [] } }
            : undefined,
      })
      const labels = yield* MentionLabelReads.resolve([
        { kind: 'b', target: 'kj24' },
        { kind: 't', target: 't2' },
      ]).pipe(Effect.provide(Layer.succeed(KernelClient, KernelClient.of(scene.client))))
      assert.deepInclude(labels['b:kj24'], {
        chip: true,
        found: true,
        label: 'Migrate the dshfiles memories',
        card: ['b:kj24 · Doing'],
        open: { command: 'page.panel.open', input: { kind: 'backlog.board', params: { item: 'kj24' } } },
      })
      // Threads declare `t` for `@t:`, not bare refs: `t:t2` in prose is no chip.
      assert.isFalse(labels['t:t2']?.chip)
    }),
  )

  it.effect('a message draws a found ref as the chip, and leaves one nothing found (or still out) as its text', () =>
    Effect.gen(function* () {
      timelineChannels.of('t-bare').publish(facts('Work on backlog item b:kj24: migrate, after b:zz99 and b:qq77'))
      const s = yield* HtmlScene.make(Timeline, { panel: 't-bare' })
      s.expectMount(MentionCards({}))
      s.expectMount(LaterReserve({ scroller: 'thread-scroll' }))
      s.subscription(
        'mention-labels::b::kj24 b::zz99 b::qq77',
        TimelineMessage.LabeledMentions({
          labels: {
            'b:kj24': label({
              label: 'Migrate the dshfiles memories',
              icon: 'kanban',
              card: ['b:kj24 · Doing'],
              open: { command: 'page.panel.open', input: { kind: 'backlog.board', params: { item: 'kj24' } } },
            }),
            'b:zz99': label({ found: false }),
          },
        }),
      )
      s.expect(Locator.attr('data-mention-chip', 'b')).toHaveText('Migrate the dshfiles memories')
      s.expect(Locator.attr('data-mention-chip', 'b')).toHaveAttribute('data-card', 'b:kj24 · Doing')
      s.expect(Locator.attr('data-mention-chip', 'b')).toHaveAttribute('data-open-input', '{"kind":"backlog.board","params":{"item":"kj24"}}')
      s.expect(Locator.attr('data-turn', 'user')).toHaveText(/^Work on backlog item Migrate the dshfiles memories: migrate, after b:zz99 and b:qq77/u)
    }),
  )
})

const mailText = (input: { readonly id: string; readonly replyTo?: string; readonly body: string }) =>
  [
    `Message ${input.id} from local${input.replyTo === undefined ? '' : ` (reply to ${input.replyTo})`}:`,
    '',
    input.body,
    '',
    `Answer it with agents_send { "replyTo": "${input.id}", "body": "…" }.`,
  ].join('\n')

const mails = (texts: ReadonlyArray<string>): TimelineFacts => ({
  ...facts(''),
  items: texts.map((text, index) => ({
    _tag: 'User' as const,
    key: `m${String(index)}:0`,
    messageId: `m${String(index)}`,
    author: undefined,
    authorName: undefined,
    text,
    steer: undefined,
    files: [],
    quotes: [],
    at: index,
  })),
  below: 0,
})

describe("another agent's mail reads as a mail card (owner plan item 35)", () => {
  it.effect('the sender and the mail it answers head the body, and the line telling the model how to answer is left out', () =>
    Effect.gen(function* () {
      const body = 'Landed.\n\n**FEEDBACK NEEDED**\n\n1. First\n   1. Nested'
      timelineChannels.of('t-mail').publish(mails([mailText({ id: 'mail-2', replyTo: 'mail-1', body })]))
      const s = yield* HtmlScene.make(Timeline, { panel: 't-mail' })
      s.expectMount(MentionCards({}))
      s.expectMount(LaterReserve({ scroller: 'thread-scroll' }))
      s.subscription(
        'mention-labels::mail::mail-1',
        TimelineMessage.LabeledMentions({
          labels: {
            'mail:mail-1': label({
              label: 'Owner additions (timeline rendering)',
              icon: 'mail',
              open: { command: 'page.thread.open', input: { threadId: 'th-9', newTab: true } },
            }),
          },
        }),
      )
      s.expect(Locator.attr('data-part', 'mail-from')).toHaveText('local')
      s.expect(Locator.attr('data-mention-chip', 'mail')).toHaveText('Owner additions (timeline rendering)')
      s.expect(Locator.attr('data-mention-chip', 'mail')).toHaveAttribute('data-open-input', '{"threadId":"th-9","newTab":true}')
      // Owner 2026-12-17: the body is Markdown, as the sender's own thread draws it, bold and nested lists kept.
      s.expect(Locator.inside(Locator.attr('data-part', 'message-text'), Locator.tag('strong'))).toHaveText('FEEDBACK NEEDED')
      s.expect(Locator.inside(Locator.attr('data-part', 'message-text'), Locator.inside(Locator.tag('li'), Locator.tag('ol')))).toHaveText('Nested')
      s.expect(Locator.attr('data-turn', 'user')).toHaveText(/^(?!.*Answer it with)(?!.*Message mail-2)/su)
      // Owner 2026-12-18: a mail steers the thread but is not the person's words, so it never takes the person's bubble.
      s.expect(Locator.inside(Locator.attr('data-part', 'mail-card'), Locator.attr('data-part', 'mail-head'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-part', 'mail-card'), Locator.attr('data-part', 'mail-body'))).toExist()
      s.expect(Locator.attr('data-part', 'message-bubble')).toBeAbsent()
    }),
  )

  it.effect('consecutive mails with one sender and one body fold into one card that counts them', () =>
    Effect.gen(function* () {
      const body = 'Ack, on it.'
      const sent = [
        mailText({ id: 'mail-1', body }),
        mailText({ id: 'mail-2', body }),
        mailText({ id: 'mail-3', body }),
        mailText({ id: 'mail-4', body: 'Done.' }),
      ]
      timelineChannels.of('t-mails').publish(mails(sent))
      const s = yield* HtmlScene.make(Timeline, { panel: 't-mails' })
      s.expectMount(MentionCards({}))
      s.expectMount(LaterReserve({ scroller: 'thread-scroll' }))
      s.expect(Locator.attr('data-mail', 'mail-1')).toExist()
      s.expect(Locator.attr('data-mail', 'mail-2')).toBeAbsent()
      s.expect(Locator.attr('data-mail', 'mail-3')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-mail', 'mail-1'), Locator.attr('data-part', 'mail-count'))).toHaveText('×3')
      s.expect(Locator.inside(Locator.attr('data-mail', 'mail-4'), Locator.attr('data-part', 'mail-count'))).toBeAbsent()
    }),
  )

  it.effect("a chip's click opens what its read resolved to: a mail's thread, not the mail id", () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({
        scene: 'mail-refs',
        // The page reads the sources once for its life: the list every test here answers declares the mail source too.
        fixtures: [{ operation: 'ui.contributions', reply: { ok: true, output: sources } }],
        call: operation =>
          operation === 'agents.read' ? { ok: true, output: [{ ref: 'mail-7', id: 'mail-7', thread: 'th-9', body: 'Owner additions' }] } : undefined,
      })
      const client = Layer.succeed(KernelClient, KernelClient.of(scene.client))
      const labels = yield* MentionLabelReads.resolve([{ kind: 'mail', target: 'mail-7' }]).pipe(Effect.provide(client))
      const open = { command: 'page.thread.open', input: { threadId: 'th-9', newTab: true } }
      assert.deepInclude(labels['mail:mail-7'], { found: true, label: 'Owner additions', open })
    }),
  )

  // A long thread sent up to 12 single reads of its mails before anyone scrolled (2026-12-24).
  it.effect('the mails a draw names are read in one call, a shortened id and one that names no mail included', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const scene = yield* SceneKernel.make({
        scene: 'mail-refs-together',
        fixtures: [{ operation: 'ui.contributions', reply: { ok: true, output: sources } }],
        call: operation => {
          if (operation !== 'agents.read') return undefined
          asked.push(operation)
          const mail = (ref: string, id: string) => ({ ref, id, thread: 'th-9', body: `Body of ${id}` })
          return { ok: true, output: [mail('mail-11', 'mail-11'), mail('abcdef12', 'abcdef12-long')] }
        },
      })
      const targets = ['abcdef12', 'mail-gone', 'mail-11']
      const labels = yield* MentionLabelReads.resolve(targets.map(target => ({ kind: 'mail', target }))).pipe(
        Effect.provide(Layer.succeed(KernelClient, KernelClient.of(scene.client))),
      )
      assert.deepStrictEqual(asked, ['agents.read'])
      assert.deepStrictEqual(
        targets.map(target => labels[`mail:${target}`]?.label),
        ['Body of abcdef12-long', '', 'Body of mail-11'],
      )
    }),
  )
})

describe('a short id in a message reads as its thread (owner: "67cd6304 should render as a ref")', () => {
  it.effect('a bare short id or `t:<id>` a read found is the thread chip with its state; one nothing found, or no id, stays text', () =>
    Effect.gen(function* () {
      const full = '67cd6304-1111-4222-8333-444455556666'
      timelineChannels.of('t-short').publish(facts('Ask 67cd6304 and t:15ab0c2c, not 12345678, deadbeef or 9f3a2b1c'))
      const s = yield* HtmlScene.make(Timeline, { panel: 't-short' })
      s.expectMount(MentionCards({}))
      s.expectMount(LaterReserve({ scroller: 'thread-scroll' }))
      s.expect(Locator.attr('data-mention-chip', 'thread')).toBeAbsent()
      s.subscription(
        'mention-labels::t::15ab0c2c thread::67cd6304 thread::9f3a2b1c',
        TimelineMessage.LabeledMentions({
          labels: {
            'thread:67cd6304': label({
              label: 'Fix the takeover',
              icon: 'chat',
              card: ['Updated 2m'],
              open: { command: 'page.thread.open', input: { threadId: full, newTab: true } },
            }),
            't:15ab0c2c': label({ label: 'Land the queue', icon: 'chat' }),
            'thread:9f3a2b1c': label({ found: false }),
          },
        }),
      )
      s.expect(Locator.attr('data-mention-chip', 'thread')).toHaveText('Fix the takeover')
      s.expect(Locator.attr('data-mention-chip', 'thread')).toHaveAttribute('data-open-input', `{"threadId":"${full}","newTab":true}`)
      s.expect(Locator.attr('data-mention-chip', 't')).toHaveText('Land the queue')
      s.subscription(`thread-states::${full}`, TimelineMessage.ReadThreadStates({ states: { [full]: 'working' } }))
      s.expect(Locator.attr('data-mention-chip', 'thread')).toHaveAttribute('data-thread-state', 'working')
      s.expect(Locator.attr('data-mention-chip', 'thread')).toHaveAttribute('data-card', 'Working\nUpdated 2m')
      s.expect(Locator.attr('data-turn', 'user')).toHaveText(/not 12345678, deadbeef or 9f3a2b1c/u)
    }),
  )

  it.effect('`thread:<id>` written without its `@` is asked like a mention and reads as the thread chip its read found', () =>
    Effect.gen(function* () {
      const full = '67cd6304-1111-4222-8333-444455556666'
      timelineChannels.of('t-bare-thread').publish(facts(`Asked by thread:${full}.`))
      const s = yield* HtmlScene.make(Timeline, { panel: 't-bare-thread' })
      s.expectMount(MentionCards({}))
      s.expectMount(LaterReserve({ scroller: 'thread-scroll' }))
      s.expect(Locator.attr('data-mention-chip', 'thread')).toBeAbsent()
      s.subscription(
        `mention-labels::thread::${full}`,
        TimelineMessage.LabeledMentions({ labels: { [`thread:${full}`]: label({ label: 'Fix the takeover', icon: 'chat' }) } }),
      )
      s.expect(Locator.attr('data-mention-chip', 'thread')).toHaveText('Fix the takeover')
    }),
  )
})

// M35 (VISION §6 item 32): an agent's `@` chip wears the glyph its square face wears everywhere else, in its tone's wash.
describe("an agent's chip draws its glyph beside its name", () => {
  it.effect('the composer and a sent message draw the agent’s glyph before `@Name`, keep its tone, and an agent with none its name alone', () =>
    Effect.gen(function* () {
      defineComposerEditor()
      const plain = { ...agent, id: 'plain', name: 'Plain', glyph: '' }
      const scene = yield* SceneKernel.make({
        scene: 'mention-chips-glyph',
        fixtures: [
          { operation: 'ui.contributions', reply: { ok: true, output: sources } },
          { operation: 'agents.list', reply: { ok: true, output: [agent, plain] } },
        ],
      })
      const field = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const created = document.createElement(ComposerEditor.tag)
          assert.instanceOf(created, ComposerEditor)
          return document.body.appendChild(created)
        }),
        created => Effect.sync(() => created.remove()),
      )
      field.value = 'ask @agent:vibe and @agent:plain now'
      yield* bindReferences({ field }).pipe(Effect.provide(Layer.succeed(KernelClient, KernelClient.of(scene.client))), Effect.forkScoped)
      const vibe = yield* appeared(field, '[data-mention-chip="agent"][data-mention-target="vibe"][data-state="known"]', '@Vibe')
      const glyph = vibe.querySelector('[data-part="chip-glyph"]')
      assert.isNotNull(glyph, 'the agent’s glyph is drawn beside its name')
      assert.strictEqual(glyph?.getAttribute('data-agent-glyph'), 'pen')
      assert.strictEqual(vibe.getAttribute('data-agent-tone'), '2', 'the chip keeps its tone wash')
      const other = yield* appeared(field, '[data-mention-chip="agent"][data-mention-target="plain"][data-state="known"]', '@Plain')
      assert.isNull(other.querySelector('[data-part="chip-glyph"]'), 'an agent with no glyph reads as its name alone')

      timelineChannels.of('t-agent-glyph').publish(facts('thanks @agent:vibe'))
      const s = yield* HtmlScene.make(Timeline, { panel: 't-agent-glyph' })
      s.expectMount(MentionCards({}))
      s.expectMount(LaterReserve({ scroller: 'thread-scroll' }))
      s.subscription(
        'mention-labels::agent::vibe',
        TimelineMessage.LabeledMentions({
          labels: { 'agent:vibe': label({ label: 'Vibe', prefix: '@', icon: 'bot', card: ['Writes the code'], tone: 2, glyph: 'pen' }) },
        }),
      )
      const chip = Locator.attr('data-mention-chip', 'agent')
      s.expect(chip).toHaveText('@Vibe')
      s.expect(chip).toHaveAttribute('data-agent-tone', '2')
      s.expect(Locator.inside(chip, Locator.attr('data-part', 'chip-glyph'))).toHaveAttribute('data-agent-glyph', 'pen')
    }).pipe(Effect.scoped),
  )
})

// M54 (VISION §6 item 33): in a thread another installation shares, `@` offers its agents by identity (`scout@<did>`), and
// the chip of one reads the name, glyph and tone its own installation gives it, as an agent of this one reads.
describe("another installation's agent reads as its own chip", () => {
  it.effect('`@agent:scout@<did>` draws `@Scout` with its glyph and tone, the whole identity as its target', () =>
    Effect.gen(function* () {
      defineComposerEditor()
      const did = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK'
      const scout = { ...agent, id: `scout@${did}`, name: 'Scout', glyph: 'search', tone: 3, description: 'Finds what the thread needs.', model: null }
      const scene = yield* SceneKernel.make({
        scene: 'mention-chips-peer-agent',
        fixtures: [
          { operation: 'ui.contributions', reply: { ok: true, output: sources } },
          { operation: 'agents.list', reply: { ok: true, output: [agent, scout] } },
        ],
      })
      const asked: Array<unknown> = []
      const recording = {
        ...scene.client,
        invokeById: (operation: string, input: Parameters<typeof scene.client.invokeById>[1]) => {
          if (operation === 'agents.list') asked.push(input)
          return scene.client.invokeById(operation, input)
        },
      }
      const field = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const created = document.createElement(ComposerEditor.tag)
          assert.instanceOf(created, ComposerEditor)
          return document.body.appendChild(created)
        }),
        created => Effect.sync(() => created.remove()),
      )
      field.value = `ask @agent:scout@${did} to look`
      yield* bindReferences({ field }).pipe(Effect.provide(Layer.succeed(KernelClient, KernelClient.of(recording))), Effect.forkScoped)
      const chip = yield* appeared(field, `[data-mention-chip="agent"][data-mention-target="scout@${did}"][data-state="known"]`, '@Scout')
      assert.strictEqual(chip.querySelector('[data-part="chip-glyph"]')?.getAttribute('data-agent-glyph'), 'search')
      assert.strictEqual(chip.getAttribute('data-agent-tone'), '3')
      assert.strictEqual(field.value, `ask @agent:scout@${did} to look`, 'the draft keeps the identity as its token')
      assert.deepInclude(asked, { agents: [`scout@${did}`] }, 'the chip asks for the identity it names, so its installation is read')
    }).pipe(Effect.scoped),
  )
})
