import { assert, describe, it } from '@effect/vitest'
import { ContextCardFolds } from '../src/web/views/context-card-folds.ts'

/** Owner 2026-12-19: a card stays as the person left it, unless something new needs them. */
describe('a context card’s fold', () => {
  const quiet = { id: 'host-open.where', needs: null, rows: [] }
  const waiting = { id: 'agent-loop.questions', needs: '1 question waits for your answer', rows: [] }
  const failing = { id: 'workspace.checks', needs: null, rows: [{ state: 'failed' }, { state: 'passed' }] }

  it('opens a card nobody touched only when it needs the person or something failed', () => {
    assert.isFalse(ContextCardFolds.isOpen(quiet, {}))
    assert.isTrue(ContextCardFolds.isOpen(waiting, {}))
    assert.isTrue(ContextCardFolds.isOpen(failing, {}))
  })

  it('keeps a card the person opened open, and one they closed closed while nothing new needs them', () => {
    assert.isTrue(ContextCardFolds.isOpen(quiet, { [quiet.id]: { open: true, attention: null } }))
    const closedWhileWaiting = { [waiting.id]: { open: false, attention: ContextCardFolds.attentionOf(waiting) } }
    assert.isFalse(ContextCardFolds.isOpen(waiting, closedWhileWaiting))
    assert.isFalse(ContextCardFolds.isOpen({ ...waiting, needs: null }, closedWhileWaiting))
  })

  it('opens a closed card again when something new needs the person: a new question, a new failure', () => {
    const closedWhileWaiting = { [waiting.id]: { open: false, attention: ContextCardFolds.attentionOf(waiting) } }
    assert.isTrue(ContextCardFolds.isOpen({ ...waiting, needs: '2 questions wait for your answer' }, closedWhileWaiting))
    const closedQuiet = { [failing.id]: { open: false, attention: null } }
    assert.isTrue(ContextCardFolds.isOpen(failing, closedQuiet))
    const closedFailing = { [failing.id]: { open: false, attention: ContextCardFolds.attentionOf(failing) } }
    assert.isFalse(ContextCardFolds.isOpen(failing, closedFailing))
    assert.isTrue(ContextCardFolds.isOpen({ ...failing, rows: [{ state: 'failed' }, { state: 'failed' }] }, closedFailing))
  })
})
