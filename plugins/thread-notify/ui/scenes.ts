import { ContextCards, uiContextCards } from '@notrecode/runtime-contracts/context-cards'
import { defineScenes } from '@notrecode/ui-scenes/contracts'
import { Schema } from 'effect'
import { type SubscriptionEntry, threadsSubscriptions } from '../src/contracts.ts'
import { NoticeData, type ThreadNotice } from '../src/notice-data.ts'
import { subscribersCard, subscriptionsCard } from '../src/ui-metadata.ts'

/**
 * The notice row (`plugins/thread-notify/src/ui/thread-notice.ts`): a finished thread with three notices folded into one
 * row and its latest answer, the row's empty, error and loading states, and a failed thread with the long title and its
 * reason, on a desktop and on a phone. The Subscriptions and Subscribers cards beside a thread are drawn by the context
 * column from `ui.contextCards`: their scenes answer with the cards `ContextCards.view` makes from one
 * `threads.subscriptions` answer, so they show the view the kernel would send.
 */

const at = 1_796_490_000_000
const minute = 60_000

const fixedTitle = 'Fix the parser'
const longTitle = 'Move the release notes and the changelog generator to the new documentation site'

const answers: ReadonlyArray<string> = [
  ['# Parser pass one', '', '- fixed quoted strings', '- trimmed trailing commas', '', '```ts', 'export const firstPass = true', '```'].join('\n'),
  ['# Parser pass two', '', '- handled nested templates', '- kept line numbers', '', '```ts', 'export const secondPass = true', '```'].join('\n'),
  [
    '# Parser fixed',
    '',
    '```ts',
    'export const parserReady = true',
    '```',
    '',
    '- handles escaped quotes and multi-line template literals',
    '- recovers at the next statement after a bad token',
    '- keeps the existing error codes stable for callers',
    '',
    'The parser now reports the source line for every syntax error and recovers at the next statement after a bad token. I re-ran the failing cases from the release notes, including unterminated strings, comments inside argument lists and deeply nested template expressions, and they all pass now. Existing callers need no changes; the next step is running this against the saved corpus before the release notes cut.',
  ].join('\n'),
]

const clip = (text: string, limit: number) => {
  const points = Array.from(text.replaceAll(/\s+/gu, ' ').trim())
  if (points.length <= limit) return points.join('')

  return `${points.slice(0, limit - 1).join('')}…`
}

const completed = (runId: string, text: string): ThreadNotice => ({
  _tag: 'Turn',
  target: 'th-parser',
  subscriber: 'th-lead',
  title: fixedTitle,
  runId,
  status: 'completed',
  reason: null,
  answer: NoticeData.bodyOf(text, 320),
})

const unanswered: ThreadNotice = {
  _tag: 'Turn',
  target: 'th-quiet',
  subscriber: 'th-lead',
  title: 'Draft the release notes',
  runId: 'run-quiet',
  status: 'completed',
  reason: null,
  answer: null,
}

const failed: ThreadNotice = {
  _tag: 'Turn',
  target: 'th-changelog',
  subscriber: 'th-lead',
  title: longTitle,
  runId: 'run-changelog',
  status: 'failed',
  reason: clip(
    "ModelError: the model rejected the prompt because the conversation is too long: This model's maximum context length is 128000 tokens, while the messages already use 131204. Nothing was sent. Start a fresh thread, or trim the oldest turns, then retry this message.",
    200,
  ),
  answer: null,
}

const noticePart = (messageId: string, when: number, notice: ThreadNotice) => ({
  messageId,
  at: when,
  data: JSON.stringify(notice),
})

const populated = [
  noticePart('m-parser-1', at - 12 * minute, completed('run-parser-1', answers[0] ?? '')),
  noticePart('m-parser-2', at - 8 * minute, completed('run-parser-2', answers[1] ?? '')),
  noticePart('m-parser-3', at - 4 * minute, completed('run-parser-3', answers[2] ?? '')),
  noticePart('m-changelog-1', at - minute, failed),
]

const rawPart = {
  messageId: 'm-legacy-1',
  at: at - 2 * minute,
  data: '{"_tag":"Turn","target":"th-legacy"}',
  text: '[thread notice] “Build the changelog” (th-legacy) ended a turn — status: completed.\nanswer: The changelog draft is ready.',
}

const sceneParts = (scene: string): ReadonlyArray<{ readonly messageId: string; readonly at: number; readonly data: string; readonly text?: string }> => {
  switch (scene) {
    case 'thread-notify-empty':
      return [noticePart('m-quiet-1', at - minute, unanswered)]
    case 'thread-notify-error':
      return [noticePart('m-changelog-1', at - minute, failed), rawPart]
    case 'thread-notify-loading':
      return []
    case 'thread-notify-phone':
    case 'thread-notify-populated':
      return populated
    default:
      throw new Error(`unknown thread-notify scene: ${scene}`)
  }
}

/** The slot params the timeline hands each notice row: the first stored part, or empty while it is read. */
export const noticeSceneParams = (scene: string) => {
  const first = sceneParts(scene)[0]
  return first === undefined
    ? { messageId: '', at: '0', data: '', text: '' }
    : { messageId: first.messageId, at: String(first.at), data: first.data, text: first.text ?? '' }
}

/** The growing `parts` prop the timeline hands each notice row. */
export const noticeSceneProps = (scene: string) => ({ parts: JSON.stringify(sceneParts(scene)) })

const pair = (thread: string, title: string, over: Partial<SubscriptionEntry> = {}): SubscriptionEntry => ({
  thread,
  title,
  muted: false,
  state: null,
  source: 'create',
  origin: 'created here',
  events: ['turn'],
  since: at - 40 * minute,
  ...over,
})

const subscriptionsAnswer = Schema.decodeUnknownSync(Schema.Json)(
  Schema.encodeSync(threadsSubscriptions.output)({
    thread: 't1',
    watching: [
      pair('th-parser', fixedTitle),
      pair('th-changelog', longTitle, { muted: true, state: 'muted' }),
      pair('th-quiet', 'Draft the release notes', { source: 'manual', origin: 'subscribed here' }),
    ],
    watchers: [pair('th-lead', 'Ship release 4.2', { source: 'manual', origin: 'subscribed to this thread' })],
  }),
)

const cards = {
  operation: 'ui.contextCards',
  reply: {
    ok: true,
    output: Schema.decodeUnknownSync(Schema.Json)(
      Schema.encodeSync(uiContextCards.output)(
        [subscriptionsCard, subscribersCard].flatMap(card => ContextCards.view({ now: at, card, answer: subscriptionsAnswer, threadId: 't1' }) ?? []),
      ),
    ),
  },
} as const

export default defineScenes({
  plugin: 'thread-notify',
  scenes: [
    {
      id: 'thread-notify-populated',
      label: 'A finished thread with three notices folded into one row, and a failed thread with its reason',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'thread-notify-phone',
      label: 'The same notices and failed row at 390 px',
      state: 'phone',
      viewport: 'phone',
      fixtures: [],
    },
    {
      id: 'thread-notify-empty',
      label: 'A thread that ended without an answer',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'thread-notify-error',
      label: 'A failed thread with its reason, and a stored notice that cannot be decoded and keeps its message text',
      state: 'error',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'thread-notify-loading',
      label: 'Before its notice is read the row draws nothing',
      state: 'loading',
      viewport: 'desktop',
      drawsNothing: 'before its notice is read the row draws nothing',
      fixtures: [],
    },
    {
      id: 'thread-notify-cards',
      label: 'The Subscriptions and Subscribers cards of a thread that hears three threads, one muted, and is heard by one',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [cards],
    },
    { id: 'thread-notify-cards-phone', label: 'The same two cards at 390 px', state: 'phone', viewport: 'phone', fixtures: [cards] },
  ],
})
