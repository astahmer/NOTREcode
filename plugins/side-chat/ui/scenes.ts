import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The TUI Side chat screen's scenes (`plugins/side-chat/src/tui/side-chat.ts`, plans/sandbox.md chunk A): a side chat
 * nobody asked in yet, the read still in flight, a read that failed, and a side chat with a question and an answer — the
 * screen always draws its first row, which says what the chat is about, so an empty side chat is one row and no message.
 *
 * A moment in a capture never moves: `parentSeq` and every message's `seq` are fixed numbers, and the rows print those
 * numbers and the part counts, never a time.
 */

/** Fixed provenance: `at` reaches no row, so one instant names every message. */
const asked = 1_764_000_000_000

/** The side chat of the open thread: its own thread, the thread it is a fork of, and the last message they share. */
const sideChat = {
  threadId: 'thr-side-scenes',
  parentThreadId: 'thr-nightly',
  title: 'Why does the sweep wake the same thread twice?',
  created: false,
  parentSeq: 12,
  createdAt: asked,
}

const participantRef = (id: string, kind: 'human' | 'agent') => ({ id, kind, installation: null })

/** One message as `threads.side.open` sends it: the parts a row counts and the text its label ends with. */
const message = (input: { readonly id: string; readonly seq: number; readonly author: string; readonly text: string }) => ({
  id: input.id,
  thread: sideChat.threadId,
  seq: input.seq,
  parts: [{ _tag: 'Text' as const, text: input.text }],
  author: participantRef(input.author, input.author === 'local' ? ('human' as const) : ('agent' as const)),
  onBehalfOf: null,
  correlationId: `corr-${input.id}`,
  at: asked,
})

const messages = [
  message({ id: 'msg-ask', seq: 13, author: 'local', text: 'Why does the sweep wake the same thread twice?' }),
  message({
    id: 'msg-answer',
    seq: 14,
    author: 'notre',
    text: 'Two triggers share one dedup key.\nGive each its own key so one event wakes one thread.',
  }),
]

/** The terminal pairs itself on connect, so every scene answers that lease too, with a fixed id. */
const lease = {
  ok: true as const,
  output: {
    _tag: 'Opened' as const,
    pairing: '33333333-4444-5555-6666-777777777777',
    expiresAt: asked + 300_000,
    participant: 'owner',
  },
}

export default defineScenes({
  plugin: 'side-chat',
  scenes: [
    {
      id: 'side-chat-empty',
      label: 'A side chat nobody asked in yet: the first row says what it is about',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'threads.side.open', reply: { ok: true, output: { sideChat, messages: [], leftOut: false } } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'side-chat-loading',
      label: 'Opening the side chat',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [{ operation: 'tui.pair', reply: lease }],
    },
    {
      id: 'side-chat-error',
      label: 'No thread is open, so there is no side chat to read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        {
          operation: 'threads.side.open',
          reply: { ok: false, error: 'ThreadNotFound: no thread is open — open one with /threads, then press a' },
        },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'side-chat-populated',
      label: 'A question and the answer it got in the side chat',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'threads.side.open', reply: { ok: true, output: { sideChat, messages, leftOut: false } } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
  ],
})
