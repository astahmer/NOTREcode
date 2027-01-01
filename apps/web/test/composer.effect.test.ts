// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { Composer, ComposerEvents, Editor, ComposerMessage, Mentions, receive, reported } from '@notrecode/threads/web/composer-component'
import { ComposerScroll } from '@notrecode/threads/web/composer-scroll'
import { AnswerTray, ComposerTray, ComposerTrayEvents, ComposerTrayMessage, DrawFile } from '@notrecode/threads/web/composer-tray-component'
import { type ComposerFacts, composerChannels, drawComposerFacts } from '@notrecode/threads/web/composer-facts'
import { composerAnswers } from '@notrecode/web-plugin/composer-answers'
import { runControlChannels } from '@notrecode/web-plugin/run-control'
import { ShortcutKeys } from '@notrecode/web-plugin/shortcut-keys'
import { textShimmerInk } from '@notrecode/web-plugin/text-shimmer'

/**
 * A thread tab's composer field as an Effect UI component (`plans/30-effect-ui.md`, phase 3): its keys tell the
 * thread view what to do, and the facts it draws arrive on the tab's own channel. Each case uses a panel id of its own,
 * as two tabs do, so no case reads another's facts.
 */

const facts = (seed: Partial<ComposerFacts> = {}): ComposerFacts => ({
  busyEnter: 'queue',
  scope: '',
  threadId: 't1',
  opened: 0,
  draft: '',
  draftReplaces: 0,
  taken: null,
  recalling: false,
  busy: false,
  sideChat: false,
  subagentWorking: false,
  answerWait: false,
  runId: '',
  pending: [],
  preparing: 0,
  arriving: [],
  inLine: false,
  sendsQueued: 0,
  ...seed,
})

const field = Locator.attr('id', 'message-draft')

/** A composer on `panel` whose thread view drew `seed`: the mention host and the caret container are mounted. */
const opened = (panel: string, seed: Partial<ComposerFacts> = {}) =>
  Effect.gen(function* () {
    composerChannels.of(panel).publish(facts(seed))
    const s = yield* HtmlScene.make(Composer, { panel })
    s.expectMount(Mentions({}))
    s.expectMount(ComposerScroll.keep({ threadId: seed.threadId ?? 't1' }))

    return s
  })

describe('the composer reports what the person does', () => {
  it.effect('typing reports every edit; Enter sends; Shift+Enter keeps typing', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-enter')
      s.fireElement(Editor, field, 'draft-input', { value: 'hello' }).emitted(ComposerEvents.Typed({ value: 'hello' }))
      s.keydown(field, 'Enter', { shift: true }).expectIgnored()
      s.keydown(field, 'Enter').emitted(ComposerEvents.Submitted())
    }),
  )

  it.effect('↑, ↓ and Escape walk the recall of earlier messages: the thread view picks the message (DSH prompt recall)', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-recall')
      s.fireElement(Editor, field, 'draft-recall', { step: 'older' }).emitted(ComposerEvents.Recalled({ step: 'older' }))
      s.fireElement(Editor, field, 'draft-recall', { step: 'newer' }).emitted(ComposerEvents.Recalled({ step: 'newer' }))
      s.fireElement(Editor, field, 'draft-recall', { step: 'leave' }).emitted(ComposerEvents.Recalled({ step: 'leave' }))
    }),
  )

  it.effect('`/` is a character the field keeps: the slash menu completes it in the card, ⌘K is the command list', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-slash')
      s.keydown(field, '/').expectIgnored()
      s.fireElement(Editor, field, 'draft-input', { value: '/' }).emitted(ComposerEvents.Typed({ value: '/' }))
    }),
  )

  it.effect('while a turn runs: Enter queues, Alt+Enter steers now and Mod+Enter steers now instead of queueing (DSH)', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-busy', { busy: true, runId: 'r1', draft: 'more' })
      s.expect(field).toHaveAttribute('placeholder', 'Queue a message for after this turn')
      s.keydown(field, 'Enter', { meta: true }).emitted(ComposerEvents.SubmittedNow())
      s.keydown(field, 'Enter', { alt: true }).emitted(ComposerEvents.SubmittedNow())
      s.keydown(field, 'Enter').emitted(ComposerEvents.SubmittedQueue())
    }),
  )

  // Owner 2026-12-25, with `bq7sw3xh`: under a first message the server has not confirmed, no turn runs, so the next
  // message waits for that message, not for a turn.
  it.effect('under a first message the server has not confirmed, the field says the next one goes after it', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-first-message', { busy: true, threadId: '', runId: '' })
      s.expect(field).toHaveAttribute('placeholder', 'Sent after your first message')
    }),
  )

  it.effect('while several messages wait, the empty field names the keys that send them all, unless it says something else', () =>
    Effect.gen(function* () {
      const waits = { busy: true, runId: 'r1', sendsQueued: 3 }
      const queues = yield* opened('p-send-all', waits)
      queues.expect(field).toHaveAttribute('data-send-all-hint', `Type to queue a message, or press ${ShortcutKeys.sendNow()} to send all 3 now`)
      queues.expect(field).toHaveAttribute('placeholder', 'Queue a message for after this turn')
      const steers = yield* opened('p-send-all-steer', { ...waits, busyEnter: 'steer' })
      steers.expect(field).toHaveAttribute('data-send-all-hint', `Type to steer the turn, or press ${ShortcutKeys.sendNow()} to send all 3 now`)
      for (const other of [{ sendsQueued: 0 }, { answerWait: true }, { inLine: true }, { preparing: 1 }]) {
        const s = yield* opened(`p-send-all-${Object.keys(other).join('')}`, { ...waits, ...other })
        s.expect(Locator.attr('data-send-all-hint')).toBeAbsent()
      }
    }),
  )

  it.effect('a turn still in line has not started, and the field says what a message does then', () =>
    Effect.gen(function* () {
      const queues = yield* opened('p-in-line', { busy: true, inLine: true, runId: 'r1' })
      queues.expect(field).toHaveAttribute('placeholder', 'Not started: messages go after this turn')
      const steers = yield* opened('p-in-line-steer', { busy: true, inLine: true, runId: 'r1', busyEnter: 'steer' })
      steers.expect(field).toHaveAttribute('placeholder', 'Not started: messages join this turn')
    }),
  )

  // Owner 2026-12-14: a running subagent's thread read an idle "Reply" while its rows arrived.
  it.effect("while the subagent a thread mirrors works, the field says so, and Enter still sends a reply of the thread's own", () =>
    Effect.gen(function* () {
      const s = yield* opened('p-subagent', { subagentWorking: true, draft: 'a reply' })
      s.expect(field).toHaveAttribute('placeholder', 'The subagent is working: a reply starts a turn of its own')
      s.keydown(field, 'Enter').emitted(ComposerEvents.Submitted())
    }),
  )

  it.effect('while the turn waits on a question it asked, the field offers a message as the second way, not that a message queues', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-asks', { busy: true, answerWait: true, runId: 'r1' })
      s.expect(field).toHaveAttribute('placeholder', 'Or write a message')
    }),
  )

  // Council round 9 (codex-ask18): one text input while a question waits. The field answers the question its run waits on
  // (its own words allowed, the reader may answer), says so in a chip whose × writes a message instead, and hands its
  // sends to the question card through the tab's answer channel, which answers with its picks.
  it.effect('while a question takes its own words, the field says "Answering codex", sends the draft as the answer, and its × writes a message instead', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-answering', { busy: true, answerWait: true, runId: 'r1' })
      const answers = composerAnswers.of('p-answering')
      const question = { id: 'q-1', text: 'Which style?', asker: 'codex', options: [], multiSelect: false, allowCustom: true }
      const pendingApproval = {
        key: 'approval:q-1',
        reason: 'codex asks: Which style?',
        request: { tool: 'question', agent: 'codex', cwd: null, digest: 'd-1' },
      }
      const run = {
        ...runControlChannels.of('p-answering').current(),
        state: 'waitingApproval',
        asksQuestion: true,
        mayDecide: true,
        pendingApproval,
        question,
      }
      s.subscription('run', ComposerMessage.ReceivedRun({ run }))
      s.expect(Locator.attr('data-part', 'composer-answering')).toHaveText('Answering codex')
      s.expect(field).toHaveAttribute('placeholder', 'Type your own answer…')
      assert.strictEqual(answers.current().as, 'codex')
      // Enter answers: the words go to the card, and the field empties instead of queueing a message.
      s.fireElement(Editor, field, 'draft-input', { value: 'Shorter' }).emitted(ComposerEvents.Typed({ value: 'Shorter' }))
      s.keydown(field, 'Enter').emitted(ComposerEvents.Typed({ value: '' }))
      assert.deepStrictEqual([answers.current().custom, answers.current().sent], ['Shorter', 1])
      s.click(Locator.attr('id', 'composer-answering-close'))
      assert.strictEqual(answers.current().dismissed, 'q-1')
      s.expect(Locator.attr('data-part', 'composer-answering')).toBeAbsent()
      s.expect(field).toHaveAttribute('placeholder', 'Or write a message')
      s.subscription('facts', ComposerMessage.Received({ facts: facts({ busy: true, answerWait: true, runId: 'r1', draft: 'Later' }) }))
      s.keydown(field, 'Enter').emitted(ComposerEvents.SubmittedQueue())
      assert.strictEqual(answers.current().sent, 1, 'a normal message: the question still waits')
      // A reader who may not answer never draws the chip.
      s.subscription('run', ComposerMessage.ReceivedRun({ run: { ...run, question: { ...question, id: 'q-2' }, mayDecide: false } }))
      s.expect(Locator.attr('data-part', 'composer-answering')).toBeAbsent()
    }),
  )

  // Owner, 2026-12-30: a question the form above the box shows is answered there; the message box draws no chip for it.
  it.effect('a run question the form above the box shows gets no Answering chip, so the field writes a message', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-form', { busy: true, answerWait: true, runId: 'r1' })
      const question = { id: 'q-1', text: 'Which style?', asker: 'codex', options: [], multiSelect: false, allowCustom: true, formAbove: true }
      const run = {
        ...runControlChannels.of('p-form').current(),
        state: 'waitingApproval',
        asksQuestion: true,
        mayDecide: true,
        pendingApproval: { key: 'approval:q-1', reason: 'codex asks: Which style?', request: { tool: 'question', agent: 'codex', cwd: null, digest: 'd-1' } },
        question,
      }
      s.subscription('run', ComposerMessage.ReceivedRun({ run }))
      s.expect(Locator.attr('data-part', 'composer-answering')).toBeAbsent()
      s.expect(field).toHaveAttribute('placeholder', 'Or write a message')
    }),
  )

  // Owner, 2026-12-30: a single question is answered in the form above the box, so the box is a plain message box while it
  // waits: no answer hint, and Enter sends an ordinary message that leaves the question unanswered.
  it.effect('a single waiting question leaves the box a plain message box: no answer hint, and Enter sends an ordinary message', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-plain', { busy: true, answerWait: true, runId: 'r1' })
      const answers = composerAnswers.of('p-plain')
      const question = { id: 'q-1', text: 'Which style?', asker: 'codex', options: [], multiSelect: false, allowCustom: true, formAbove: true }
      const run = {
        ...runControlChannels.of('p-plain').current(),
        state: 'waitingApproval',
        asksQuestion: true,
        mayDecide: true,
        pendingApproval: { key: 'approval:q-1', reason: 'codex asks: Which style?', request: { tool: 'question', agent: 'codex', cwd: null, digest: 'd-1' } },
        question,
      }
      s.subscription('run', ComposerMessage.ReceivedRun({ run }))
      s.expect(Locator.attr('data-part', 'composer-answering')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'composer-answer-instead')).toBeAbsent()
      s.expect(field).toHaveAttribute('placeholder', 'Or write a message')
      assert.strictEqual(answers.current().question, '', 'the box answers no question')
      s.fireElement(Editor, field, 'draft-input', { value: 'Also fix the footer' }).emitted(ComposerEvents.Typed({ value: 'Also fix the footer' }))
      s.keydown(field, 'Enter').emitted(ComposerEvents.SubmittedQueue())
      assert.strictEqual(answers.current().sent, 0, 'nothing went to the question: the words are a message')
    }),
  )

  // RM-9 (`plans/work/web-thread-ux.md`): the draft was written to be a message; a send posted it as the answer.
  it.effect('a draft already in the field when a question arrives stays a message until its writer says it answers', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-held', { busy: true, answerWait: true, runId: 'r1', draft: 'Also fix the footer' })
      const answers = composerAnswers.of('p-held')
      const question = { id: 'q-1', text: 'Which style?', asker: 'codex', options: [], multiSelect: false, allowCustom: true }
      const run = {
        ...runControlChannels.of('p-held').current(),
        state: 'waitingApproval',
        asksQuestion: true,
        mayDecide: true,
        pendingApproval: {
          key: 'approval:q-1',
          reason: 'codex asks: Which style?',
          request: { tool: 'question', agent: 'codex', cwd: null, digest: 'd-1' },
        },
        question,
      }
      s.subscription('run', ComposerMessage.ReceivedRun({ run }))
      s.expect(Locator.attr('data-part', 'composer-answering')).toBeAbsent()
      s.keydown(field, 'Enter').emitted(ComposerEvents.SubmittedQueue())
      assert.strictEqual(answers.current().sent, 0, 'nothing went to the question')

      s.click(HtmlLocator.role('button', { name: 'Answer codex instead' }))
      s.expect(Locator.attr('data-part', 'composer-answering')).toHaveText('Answering codex')
      // The same question read again keeps the choice, whatever the field holds by then.
      s.subscription('run', ComposerMessage.ReceivedRun({ run: { ...run, reason: 'read again' } }))
      s.keydown(field, 'Enter').emitted(ComposerEvents.Typed({ value: '' }))
      assert.deepStrictEqual([answers.current().custom, answers.current().sent], ['Also fix the footer', 1])

      // An empty field answers the next question at once.
      s.subscription('run', ComposerMessage.ReceivedRun({ run: { ...run, question: { ...question, id: 'q-2' } } }))
      s.expect(Locator.attr('data-part', 'composer-answering')).toHaveText('Answering codex')
    }),
  )

  // Council round 12 (codex-ask22): the card's choices step back while the field holds words; the field says why.
  it.effect('typed words under the Answering chip say they are sent instead of the choices', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-typed-note', { busy: true, answerWait: true, runId: 'r1', draft: '' })
      const question = {
        id: 'q-1',
        text: 'Which style?',
        asker: 'codex',
        options: [{ label: 'Concise', description: '' }],
        multiSelect: false,
        allowCustom: true,
      }
      const pendingApproval = {
        key: 'approval:q-1',
        reason: 'codex asks: Which style?',
        request: { tool: 'question', agent: 'codex', cwd: null, digest: 'd-1' },
      }
      const run = {
        ...runControlChannels.of('p-typed-note').current(),
        state: 'waitingApproval',
        asksQuestion: true,
        mayDecide: true,
        pendingApproval,
        question,
      }
      s.subscription('run', ComposerMessage.ReceivedRun({ run }))
      s.expect(Locator.attr('data-part', 'composer-typed-note')).toBeAbsent()
      s.fireElement(Editor, field, 'draft-input', { value: 'Shorter, with a table' }).emitted(ComposerEvents.Typed({ value: 'Shorter, with a table' }))
      s.expect(Locator.attr('data-part', 'composer-typed-note')).toHaveText('Your typed reply will be sent instead')
      assert.isTrue(composerAnswers.of('p-typed-note').current().typing)
      s.fireElement(Editor, field, 'draft-input', { value: '  ' }).emitted(ComposerEvents.Typed({ value: '  ' }))
      s.expect(Locator.attr('data-part', 'composer-typed-note')).toBeAbsent()
    }),
  )

  it.effect("a pending file shows in the tray, the attachment row's core item, and can be removed", () =>
    Effect.gen(function* () {
      composerChannels.of('p-files').publish(facts())
      const s = yield* HtmlScene.make(ComposerTray, { panel: 'p-files' })
      s.expect(Locator.attr('id', 'attachment-tray')).toHaveAttribute('hidden', '')
      s.subscription(
        'facts',
        ComposerTrayMessage.Received({
          facts: facts({
            pending: [
              { name: 'notes.txt', mediaType: 'text/plain', size: 2048, dataUrl: 'data:,' },
              { name: 'chart.png', mediaType: 'image/png', size: 4096, dataUrl: 'data:image/png;base64,AA==' },
            ],
          }),
        }),
      )
      s.expect(Locator.attr('data-part', 'pending-file')).toHaveCount(2)
      s.expect(Locator.inside(Locator.attr('data-tip', 'notes.txt · 2 KB'), Locator.attr('data-part', 'file-meta'))).toHaveText('2 KB')
      // An image's tile opens the gallery on it; a file's has none to open.
      s.click(HtmlLocator.role('button', { name: 'Open Image 1, chart.png' })).emitted(ComposerTrayEvents.OpenedPending({ index: 1 }))
      s.click(HtmlLocator.role('button', { name: 'Remove notes.txt' })).emitted(ComposerTrayEvents.RemovedFile({ index: 0 }))
    }),
  )

  it.effect('a file still being read shows at once, with the number and the place it keeps when its bytes land', () =>
    Effect.gen(function* () {
      composerChannels.of('p-arriving').publish(facts())
      const s = yield* HtmlScene.make(ComposerTray, { panel: 'p-arriving' })
      const chart = { name: 'chart.png', mediaType: 'image/png', size: 4096, dataUrl: 'data:image/png;base64,AA==', imageRef: '@Image1' }
      const shot = new File([new Uint8Array(2048)], 'shot.png', { type: 'image/png' })
      const log = new File(['x'.repeat(1024)], 'pasted-20261224-120000.txt', { type: 'text/plain' })
      const arriving = [
        { read: 1, file: shot },
        { read: 2, file: log },
      ]
      s.subscription('facts', ComposerTrayMessage.Received({ facts: facts({ draft: '@Image1 ', pending: [chart], preparing: 2, arriving }) }))
      s.expectMount(DrawFile({ file: shot }))
      const reading = Locator.attr('aria-busy', 'true')
      s.expect(reading).toHaveCount(2)
      s.expect(Locator.attr('data-image-number', '2')).toHaveAttribute('data-tip', 'Image 2 · shot.png · 2 KB')
      s.expect(Locator.attr('data-tip', 'pasted-20261224-120000.txt · 1 KB')).toExist()
      // Each file says itself that it is not ready (visual council 2026-12-24: one line for the box left the text looking ready).
      s.expect(Locator.attr('data-part', 'file-state')).toHaveCount(2)
      s.expect(Locator.inside(Locator.attr('data-image-number', '2'), Locator.attr('data-part', 'file-state'))).toHaveText('Preparing')
      // At 12 px the word rests in full ink; muted, it was hard to read (owner, 2026-12-24).
      s.expect(Locator.inside(Locator.attr('data-image-number', '2'), Locator.attr('data-part', 'file-state'))).toHaveAttribute('class', textShimmerInk)
      const text = Locator.attr('data-tip', 'pasted-20261224-120000.txt · 1 KB')
      s.expect(Locator.inside(text, Locator.attr('data-part', 'file-name'))).toHaveText('Pasted text')
      s.expect(Locator.inside(text, Locator.attr('data-part', 'file-meta'))).toHaveText('Preparing… · 1 KB')
      // A file pasted by mistake goes at once, before it is read (visual council 2026-12-24, both seats).
      s.expect(Locator.attr('data-part', 'tray-remove')).toHaveCount(3)
      s.click(HtmlLocator.role('button', { name: 'Remove shot.png' })).emitted(ComposerTrayEvents.RemovedArriving({ file: shot }))
    }),
  )

  it.effect('an answer hands the tray its files, and each press comes back to the answer', () =>
    Effect.gen(function* () {
      const chart = { name: 'chart.png', mediaType: 'image/png', size: 4096, dataUrl: 'data:image/png;base64,AA==' }
      const log = new File(['x'.repeat(1024)], 'run.log', { type: 'text/plain' })
      const s = yield* HtmlScene.make(AnswerTray, { scope: 'q-1', pending: [chart], arriving: [{ read: 0, file: log }], draft: '' })
      s.expect(Locator.attr('id', 'attachment-tray--q-1')).toExist()
      s.expect(Locator.attr('data-part', 'pending-file')).toHaveCount(2)
      s.click(HtmlLocator.role('button', { name: 'Open Image 1, chart.png' })).emitted(ComposerTrayEvents.OpenedPending({ index: 0 }))
      s.click(HtmlLocator.role('button', { name: 'Remove chart.png' })).emitted(ComposerTrayEvents.RemovedFile({ index: 0 }))
      s.click(HtmlLocator.role('button', { name: 'Remove run.log' })).emitted(ComposerTrayEvents.RemovedArriving({ file: log }))
    }),
  )

  it.effect('each image thumbnail carries its number in its labels, counting images only (owner round 33, items 12/13)', () =>
    Effect.gen(function* () {
      composerChannels.of('p-numbers').publish(facts())
      const s = yield* HtmlScene.make(ComposerTray, { panel: 'p-numbers' })
      s.subscription(
        'facts',
        ComposerTrayMessage.Received({
          facts: facts({
            pending: [
              { name: 'image.png', mediaType: 'image/png', size: 4096, dataUrl: 'data:image/png;base64,AA==' },
              { name: 'notes.txt', mediaType: 'text/plain', size: 2048, dataUrl: 'data:,' },
              { name: 'diagram.webp', mediaType: 'image/webp', size: 4096, dataUrl: 'data:image/webp;base64,AA==' },
            ],
          }),
        }),
      )
      const second = Locator.attr('data-image-number', '2')
      s.expect(Locator.attr('data-image-number')).toHaveCount(2)
      s.expect(Locator.inside(second, HtmlLocator.role('button', { name: 'Open Image 2, diagram.webp' }))).toExist()
      s.expect(Locator.inside(second, Locator.attr('data-part', 'file-meta'))).toHaveCount(0)
      // Owner 2026-12-11: which thumbnail is `@Image2` reads off the thumbnail itself, as in the gallery's strip.
      s.expect(Locator.inside(second, Locator.attr('data-part', 'image-number'))).toHaveText('2')
      s.expect(second).toHaveAttribute('data-tip', 'Image 2 · diagram.webp · 4 KB')
      // Owner 2026-12-17: a pasted picture's default name says nothing its number does not.
      s.expect(Locator.attr('data-image-number', '1')).toHaveAttribute('data-tip', 'Image 1 · 4 KB')
      s.expect(HtmlLocator.role('button', { name: 'Open Image 1' })).toExist()
      s.click(HtmlLocator.role('button', { name: 'Open Image 2, diagram.webp' })).emitted(ComposerTrayEvents.OpenedPending({ index: 2 }))
    }),
  )

  it.effect('two images draw two 64 px thumbnails, each opening its image and carrying its own remove (owner item 3, DSH gallery)', () =>
    Effect.gen(function* () {
      composerChannels.of('p-thumbs').publish(facts())
      const s = yield* HtmlScene.make(ComposerTray, { panel: 'p-thumbs' })
      s.subscription(
        'facts',
        ComposerTrayMessage.Received({
          facts: facts({
            pending: [
              { name: 'small-chart.png', mediaType: 'image/png', size: 872, dataUrl: 'data:image/png;base64,AA==' },
              { name: 'wide-panorama.jpg', mediaType: 'image/jpeg', size: 281_021, dataUrl: 'data:image/jpeg;base64,AA==' },
            ],
          }),
        }),
      )
      s.expect(Locator.attr('data-part', 'pending-file')).toHaveCount(2)
      s.expect(HtmlLocator.role('button', { name: 'Open Image 2, wide-panorama.jpg' })).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Remove wide-panorama.jpg' })).toExist()
      s.click(HtmlLocator.role('button', { name: 'Remove wide-panorama.jpg' })).emitted(ComposerTrayEvents.RemovedFile({ index: 1 }))
      s.click(HtmlLocator.role('button', { name: 'Remove small-chart.png' })).emitted(ComposerTrayEvents.RemovedFile({ index: 0 }))
      s.click(HtmlLocator.role('button', { name: 'Open Image 2, wide-panorama.jpg' })).emitted(ComposerTrayEvents.OpenedPending({ index: 1 }))
    }),
  )

  it.effect('another tab draws its own ids, and a new thread asks for anything', () =>
    Effect.gen(function* () {
      composerChannels.of('p-other').publish(facts({ scope: 'p-other', threadId: '' }))
      const s = yield* HtmlScene.make(Composer, { panel: 'p-other' })
      s.expectMount(Mentions({}))
      s.expectMount(ComposerScroll.keep({ threadId: '' }))
      s.expect(Locator.attr('id', 'message-draft--p-other')).toHaveAttribute('placeholder', 'Ask anything   @ mention · / commands')
      s.expect(Locator.attr('id', 'message-draft')).toBeAbsent()
    }),
  )

  it.effect('a new thread says web.composerPlaceholder, a reply keeps its own line', () =>
    Effect.gen(function* () {
      const said = 'Ask NOTREcodex anything, @ to use plugins or use files'
      composerChannels.of('p-said').publish(facts({ scope: 'p-said', threadId: '', newPlaceholder: said }))
      const s = yield* HtmlScene.make(Composer, { panel: 'p-said' })
      s.expectMount(Mentions({}))
      s.expectMount(ComposerScroll.keep({ threadId: '' }))
      s.expect(Locator.attr('id', 'message-draft--p-said')).toHaveAttribute('placeholder', said)
      composerChannels.of('p-reply').publish(facts({ scope: 'p-reply', threadId: 't1', newPlaceholder: said }))
      const reply = yield* HtmlScene.make(Composer, { panel: 'p-reply' })
      reply.expectMount(Mentions({}))
      reply.expectMount(ComposerScroll.keep({ threadId: 't1' }))
      reply.expect(Locator.attr('id', 'message-draft--p-reply')).toHaveAttribute('placeholder', 'Reply   @ mention · / commands')
    }),
  )

  it.effect('an open thread says web.replyPlaceholder, a new one keeps its own line', () =>
    Effect.gen(function* () {
      const said = 'Ask for follow-up changes'
      composerChannels.of('p-follow').publish(facts({ scope: 'p-follow', threadId: 't1', replyPlaceholder: said }))
      const s = yield* HtmlScene.make(Composer, { panel: 'p-follow' })
      s.expectMount(Mentions({}))
      s.expectMount(ComposerScroll.keep({ threadId: 't1' }))
      s.expect(Locator.attr('id', 'message-draft--p-follow')).toHaveAttribute('placeholder', said)
      composerChannels.of('p-fresh').publish(facts({ scope: 'p-fresh', threadId: '', replyPlaceholder: said }))
      const fresh = yield* HtmlScene.make(Composer, { panel: 'p-fresh' })
      fresh.expectMount(Mentions({}))
      fresh.expectMount(ComposerScroll.keep({ threadId: '' }))
      fresh.expect(Locator.attr('id', 'message-draft--p-fresh')).toHaveAttribute('placeholder', 'Ask anything   @ mention · / commands')
    }),
  )

  it.effect('a collapsed phone box reads the placeholder’s first phrase, and stays open for files or a second line', () =>
    Effect.gen(function* () {
      const said = 'Ask anything. @ files, $ skills, / commands'
      composerChannels.of('p-short').publish(facts({ scope: 'p-short', threadId: 't1', replyPlaceholder: said }))
      const s = yield* HtmlScene.make(Composer, { panel: 'p-short' })
      s.expectMount(Mentions({}))
      s.expectMount(ComposerScroll.keep({ threadId: 't1' }))
      const field = Locator.attr('id', 'message-draft--p-short')
      const form = Locator.attr('id', 'composer--p-short')
      s.expect(field).toHaveAttribute('data-short-placeholder', 'Ask anything…')
      s.expect(Locator.attr('data-keeps-open', '')).toBeAbsent()
      s.subscription('facts', ComposerMessage.Received({ facts: facts({ scope: 'p-short', threadId: 't1', replyPlaceholder: said, draft: 'one\ntwo' }) }))
      s.expect(form).toHaveAttribute('data-keeps-open', '')
      s.subscription('facts', ComposerMessage.Received({ facts: facts({ scope: 'p-short', threadId: 't1', replyPlaceholder: said, draft: 'one' }) }))
      s.expect(Locator.attr('data-keeps-open', '')).toBeAbsent()
      const notes = { name: 'notes.txt', mediaType: 'text/plain', size: 2048, dataUrl: 'data:,' }
      s.subscription('facts', ComposerMessage.Received({ facts: facts({ scope: 'p-short', threadId: 't1', replyPlaceholder: said, pending: [notes] }) }))
      s.expect(form).toHaveAttribute('data-keeps-open', '')
      // The default line cuts before its hints, and a line with nothing to cut stays whole.
      composerChannels.of('p-plain').publish(facts({ scope: 'p-plain', threadId: 't1' }))
      const plain = yield* HtmlScene.make(Composer, { panel: 'p-plain' })
      plain.expectMount(Mentions({}))
      plain.expectMount(ComposerScroll.keep({ threadId: 't1' }))
      plain.expect(Locator.attr('id', 'message-draft--p-plain')).toHaveAttribute('data-short-placeholder', 'Reply…')
      composerChannels.of('p-busy').publish(facts({ scope: 'p-busy', threadId: 't1', busy: true, runId: 'r1', busyEnter: 'steer' }))
      const busy = yield* HtmlScene.make(Composer, { panel: 'p-busy' })
      busy.expectMount(Mentions({}))
      busy.expectMount(ComposerScroll.keep({ threadId: 't1' }))
      busy.expect(Locator.attr('id', 'message-draft--p-busy')).toHaveAttribute('data-short-placeholder', 'Steer the turn now')
    }),
  )

})

describe('the draft the thread view draws back', () => {
  const model = { facts: facts(), draft: 'ab', echoes: ['a', 'ab'], gone: { count: 0, texts: [] } }

  it('a late echo of the person’s own typing leaves the field alone', () => {
    const next = receive(model, facts({ draft: 'a' }))
    assert.strictEqual(next.draft, 'ab')
    assert.deepStrictEqual(next.echoes, ['ab'])
  })

  it('a draw of some other fact, with the draft the field already took in, leaves the letter typed since alone', () => {
    const caughtUp = receive(model, facts({ draft: 'ab' }))
    const typed = { ...caughtUp, draft: 'abc', echoes: ['abc'] }
    const drawn = receive(typed, facts({ draft: 'ab', busy: true }))
    assert.strictEqual(drawn.draft, 'abc')
    assert.deepStrictEqual(drawn.echoes, ['abc'], 'the letter is still on its way up')
  })

  it('the drawn draft catching up clears the echoes', () => {
    assert.deepStrictEqual(receive(model, facts({ draft: 'ab' })).echoes, [])
  })

  it('a new thread getting its id leaves the words typed since the send alone; another thread brings its own draft', () => {
    const typing = { ...model, facts: facts({ threadId: '' }) }
    assert.strictEqual(receive(typing, facts({ threadId: 't1', draft: 'a' })).draft, 'ab')
    assert.strictEqual(receive({ ...model, facts: facts({ threadId: 't1' }) }, facts({ threadId: 't2', opened: 1, draft: 'a' })).draft, 'a')
    const unsent = { ...model, facts: facts({ threadId: '' }) }
    assert.strictEqual(receive(unsent, facts({ threadId: 't2', opened: 1, draft: 'a' })).draft, 'a', 'an unsent new thread stays behind')
  })

  it('a send empties the field of what it sent only: words typed before the draw came stay and go up', () => {
    const typing = { ...model, draft: 'sent next', echoes: ['sent n', 'sent next'] }
    const emptied = receive(typing, facts({ draftReplaces: 1, taken: 'sent' }))
    assert.strictEqual(emptied.draft, ' next')
    assert.strictEqual(emptied.typed, ' next')
    assert.strictEqual(reported(emptied, { value: 'sent next!', gone: 0 }), ' next!', 'the field had not given the sent draft up yet')
    assert.strictEqual(reported(emptied, { value: 'sent next!', gone: 1 }), 'sent next!', 'it had: the person typed the same words again')
    // The thread view's late draws of the sent draft with those words behind it are echoes, never the field's text again.
    assert.strictEqual(receive(emptied, facts({ draftReplaces: 1, taken: 'sent', draft: 'sent next' })).draft, ' next')
    assert.strictEqual(receive({ ...typing, draft: 'sent' }, facts({ draftReplaces: 1, taken: 'sent' })).typed, undefined)
    assert.strictEqual(receive(typing, facts({ draftReplaces: 1 })).draft, '', 'a command empties the whole field')
  })

  it('any other draft — a command typed it, a send cleared it — replaces the field', () => {
    assert.strictEqual(receive(model, facts({ draft: '', draftReplaces: 1 })).draft, '')
    assert.strictEqual(receive(model, facts({ draft: 'from a command' })).draft, 'from a command')
  })

  // A busy machine: the thread view learned another fact before it heard of the keys, and drew its old draft with it.
  it('another fact drawn with the draft from before the keys leaves what was typed', () => {
    const next = receive(model, facts({ busy: true }))
    assert.strictEqual(next.draft, 'ab')
    assert.deepStrictEqual(next.echoes, ['a', 'ab'], 'the keys are still to be drawn back')
  })

  it('a word typed and taken back is not brought back by the draws in between', () => {
    const typed = { ...model, facts: facts({ draft: 'a' }), draft: 'a', echoes: ['ab', 'a'] }
    const unrelated = receive(typed, facts({ draft: 'a', busy: true }))
    assert.strictEqual(receive({ ...typed, ...unrelated }, facts({ draft: 'ab', busy: true })).draft, 'a')
  })

  it.effect('a drawn draft reaches the field without a remount', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-command')
      s.subscription('facts', ComposerMessage.Received({ facts: facts({ draft: 'typed by page.composer.type' }) }))
      s.expect(field).toHaveValue('typed by page.composer.type')
    }),
  )

  // Owner 2026-12-21: on thread dc75809d the message posted, the turn ran, and the same text stayed in the composer.
  it.effect('a send clears the field although the person emptied the draft earlier', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-send-after-clear')
      s.fireElement(Editor, field, 'draft-input', { value: 'first' }).emitted(ComposerEvents.Typed({ value: 'first' }))
      s.fireElement(Editor, field, 'draft-input', { value: '' }).emitted(ComposerEvents.Typed({ value: '' }))
      s.fireElement(Editor, field, 'draft-input', { value: 'the message' }).emitted(ComposerEvents.Typed({ value: 'the message' }))
      s.keydown(field, 'Enter').emitted(ComposerEvents.Submitted())
      s.subscription('facts', ComposerMessage.Received({ facts: facts({ draft: '', draftReplaces: 1 }) }))
      s.expect(field).toHaveValue('')
    }),
  )

  // A busy machine: the thread was on the page, its title too, and the words typed into its field were gone a moment later.
  it.effect('words typed before the field heard of the thread just opened stay in it', () =>
    Effect.gen(function* () {
      const panel = 'p-typed-early'
      const s = yield* opened(panel, { threadId: '' })
      const next = facts({ threadId: 't2', opened: 1 })
      drawComposerFacts({ panel, facts: next, typed: false })
      s.fireElement(Editor, field, 'draft-input', { value: 'early' }).emitted(ComposerEvents.Typed({ value: 'early' }))
      s.subscription('facts', ComposerMessage.Received({ facts: next }))
      s.expect(field).toHaveValue('early')
    }),
  )

  it.effect('a key pressed before the field heard of the next draft joins that draft, not the one it still showed', () =>
    Effect.gen(function* () {
      const panel = 'p-typed-over'
      const s = yield* opened(panel, { draft: 'sent' })
      const next = facts({ threadId: 't2', opened: 1, draft: 'kept ' })
      drawComposerFacts({ panel, facts: next, typed: false })
      s.fireElement(Editor, field, 'draft-input', { value: 'sentx' }).emitted(ComposerEvents.Typed({ value: 'kept x' }))
      s.subscription('facts', ComposerMessage.Received({ facts: next }))
      s.expect(field).toHaveValue('kept x')
    }),
  )

  it.effect('two sends the field has not heard of leave neither sent draft in front of the next letters', () =>
    Effect.gen(function* () {
      const panel = 'p-typed-after-two-sends'
      const s = yield* opened(panel)
      s.fireElement(Editor, field, 'draft-input', { value: 'one', gone: 0 }).emitted(ComposerEvents.Typed({ value: 'one' }))
      s.keydown(field, 'Enter').emitted(ComposerEvents.Submitted())
      drawComposerFacts({ panel, facts: facts({ draftReplaces: 1, taken: 'one' }), typed: false })
      s.fireElement(Editor, field, 'draft-input', { value: 'one two', gone: 0 }).emitted(ComposerEvents.Typed({ value: ' two' }))
      s.keydown(field, 'Enter').emitted(ComposerEvents.Submitted())
      drawComposerFacts({ panel, facts: facts({ draftReplaces: 2, taken: ' two' }), typed: false })
      s.fireElement(Editor, field, 'draft-input', { value: 'one two!', gone: 0 }).emitted(ComposerEvents.Typed({ value: '!' }))
      s.fireElement(Editor, field, 'draft-input', { value: 'one two!?', gone: 0 }).emitted(ComposerEvents.Typed({ value: '!?' }))
      s.expect(field).toHaveValue('!?')
    }),
  )

  // A press can wait (files still read, someone else typing): the send that follows takes the draft as it is by then.
  it.effect('a send that takes the draft later than its press leaves nothing of it in the field', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-sent-later')
      s.fireElement(Editor, field, 'draft-input', { value: 'sent', gone: 0 }).emitted(ComposerEvents.Typed({ value: 'sent' }))
      s.keydown(field, 'Enter').emitted(ComposerEvents.Submitted())
      s.subscription('facts', ComposerMessage.Received({ facts: facts({ draft: 'sent', preparing: 1 }) }))
      s.fireElement(Editor, field, 'draft-input', { value: 'sent more', gone: 0 }).emitted(ComposerEvents.Typed({ value: 'sent more' }))
      s.subscription('facts', ComposerMessage.Received({ facts: facts({ draftReplaces: 1, taken: 'sent more' }) }))
      s.expect(field).toHaveValue('')
    }),
  )

  it.effect('a send that failed gives its words back once, and a command then empties the whole field', () =>
    Effect.gen(function* () {
      const panel = 'p-send-failed'
      const s = yield* opened(panel)
      const draw = (next: ComposerFacts) => {
        drawComposerFacts({ panel, facts: next, typed: false })
        s.subscription('facts', ComposerMessage.Received({ facts: next }))
      }
      s.fireElement(Editor, field, 'draft-input', { value: 'sent', gone: 0 }).emitted(ComposerEvents.Typed({ value: 'sent' }))
      s.keydown(field, 'Enter').emitted(ComposerEvents.Submitted())
      draw(facts({ draftReplaces: 1, taken: 'sent' }))
      draw(facts({ draftReplaces: 2, draft: 'sent' }))
      s.expect(field).toHaveValue('sent')
      s.fireElement(Editor, field, 'draft-input', { value: 'sent more', gone: 1 }).emitted(ComposerEvents.Typed({ value: 'sent more' }))
      draw(facts({ draftReplaces: 3 }))
      s.expect(field).toHaveValue('')
    }),
  )

  // Both the send's empty draft and the field's own count take the sent text off: together they must do it once.
  it.effect.each([
    { name: 'other words', sent: 'sent', field: 'sent next', kept: ' next' },
    { name: 'the sent text again', sent: 'a', field: 'aa', kept: 'a' },
  ])('a key pressed after a send, before the field heard that it was emptied, keeps only what follows the sent draft: $name', given =>
    Effect.gen(function* () {
      const panel = `p-typed-after-send-${given.sent}`
      const s = yield* opened(panel)
      s.fireElement(Editor, field, 'draft-input', { value: given.sent, gone: 0 }).emitted(ComposerEvents.Typed({ value: given.sent }))
      s.keydown(field, 'Enter').emitted(ComposerEvents.Submitted())
      const next = facts({ draftReplaces: 1, taken: given.sent })
      drawComposerFacts({ panel, facts: next, typed: false })
      s.fireElement(Editor, field, 'draft-input', { value: given.field, gone: 0 }).emitted(ComposerEvents.Typed({ value: given.kept }))
      s.subscription('facts', ComposerMessage.Received({ facts: next }))
      s.expect(field).toHaveValue(given.kept)
    }),
  )
})

// Owner 2026-12-18: after a long draft, a switch to another tab and back drew the field without its last words, which
// came back seconds later, when some other fact was published.
describe('a composer drawn again after its keystrokes', () => {
  it.effect('starts from the last word typed, not the draft the thread view last published', () =>
    Effect.gen(function* () {
      const panel = 'p-remount'
      // The thread view's draws share its Model's file list: only the draft changes between keystrokes.
      const drawn = facts({ draft: 'the first line' })
      drawComposerFacts({ panel, facts: drawn, typed: false })
      drawComposerFacts({ panel, facts: { ...drawn, draft: 'the first line and the last words' }, typed: true })
      const s = yield* HtmlScene.make(Composer, { panel })
      s.expectMount(Mentions({}))
      s.expectMount(ComposerScroll.keep({ threadId: 't1' }))
      s.expect(field).toHaveValue('the first line and the last words')
    }),
  )
})
