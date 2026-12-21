import { ContextCards, uiContextCards } from '@notrecode/runtime-contracts/context-cards'
import { defineScenes } from '@notrecode/ui-scenes/contracts'
import { Schema } from 'effect'
import { goalsGet } from '../src/contracts.ts'
import { goalCard } from '../src/ui-metadata.ts'

/**
 * The Goal card in the thread's context column (`goalCard`): the column answers `ui.contextCards` with the card
 * `ContextCards.view` draws from a `goals.get` answer encoded by the operation's own Schema, so a scene shows exactly the
 * view the kernel would send. A paused goal needs the person, so its card opens on why it stopped.
 */

const threadId = 't1'

const goalsAnswer = Schema.decodeUnknownSync(Schema.Json)(
  Schema.encodeSync(goalsGet.output)({
    goal: {
      id: 'g1',
      threadId,
      objective: 'Ship expiring share links for drafts, with the share tests green',
      phase: 'paused',
      revision: 3,
      rounds: 7,
      maxRounds: 30,
      idleRounds: 0,
      blockReports: 0,
      reason: { code: 'budget', message: 'the daily budget for this thread is spent' },
      evidence: null,
      triggerId: 'trg1',
      budgetId: 'b1',
      owner: 'human:local',
      createdBy: 'human:local',
      createdAt: 1_796_480_000_000,
      updatedAt: 1_796_489_000_000,
    },
    events: [],
  }),
)

const card = ContextCards.view({ now: 1_796_490_000_000, card: goalCard, answer: goalsAnswer, threadId })

const cards = {
  operation: 'ui.contextCards',
  reply: { ok: true, output: Schema.decodeUnknownSync(Schema.Json)(Schema.encodeSync(uiContextCards.output)(card === null ? [] : [card])) },
} as const

export default defineScenes({
  plugin: 'goals',
  scenes: [
    {
      id: 'goals-card-empty',
      label: 'A thread without a goal: the column draws no Goal card',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'ui.contextCards', reply: { ok: true, output: [] } }],
    },
    { id: 'goals-card-loading', label: 'Reading the thread’s cards', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'goals-card-error',
      label: 'Reading the thread’s cards failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'ui.contextCards', reply: { ok: false, error: 'UiFailure: reading the thread’s cards failed' } }],
    },
    {
      id: 'goals-card',
      label: 'A paused goal: the card opens on its objective, its rounds and why it stopped',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [cards],
    },
    { id: 'goals-card-phone', label: 'The same Goal card at 390 px', state: 'phone', viewport: 'phone', fixtures: [cards] },
  ],
})
