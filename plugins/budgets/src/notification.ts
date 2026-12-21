import type { Participant } from '@notrecode/kernel/invocation'
import { NotificationKinds, type ProducedNotificationKind } from '@notrecode/runtime-contracts/notifications'
import { Schema } from 'effect'

/** The producer identity a budget alert is published under; the center accepts these kinds from this owner only. */
export const budgetsProducer: Participant = { id: 'budgets', kind: 'service' }

/**
 * What a budget alert says, bounded to what a screen shows: which budget, on which subject, in which window, and how
 * full it is. Never a prompt, a model output or an amount of somebody else's money — the readable text is the
 * notification's own title and body.
 */
const payload = Schema.Struct({
  budgetId: Schema.String.check(Schema.isMaxLength(200)),
  scope: Schema.String,
  subject: Schema.String.check(Schema.isMaxLength(200)),
  percent: Schema.Int,
})

/** The budget passed its alert threshold: work continues, and the person may want to raise the limit. */
export const budgetsThresholdKind = NotificationKinds.define({
  id: 'budgets.threshold',
  title: 'A budget nears its limit',
  version: 1,
  producer: 'budgets',
  severity: 'ready',
  payload,
})

/** The budget paused running work, or refused a call: something stopped, so this is not a quiet signal. */
export const budgetsExceededKind = NotificationKinds.define({
  id: 'budgets.exceeded',
  title: 'A budget is exceeded',
  version: 1,
  producer: 'budgets',
  severity: 'failed',
  payload,
})

/** The kinds the center accepts from this producer, declared on the `budgets` entry. */
export const budgetsNotificationKinds: ReadonlyArray<ProducedNotificationKind> = [
  { kind: budgetsThresholdKind, owner: { ...budgetsProducer, installation: null } },
  { kind: budgetsExceededKind, owner: { ...budgetsProducer, installation: null } },
]

/** One row per budget, subject, window and level: a repeated crossing of the same window updates it instead of stacking. */
export const budgetAlertKey = (options: { readonly budgetId: string; readonly subject: string; readonly window: number; readonly level: string }): string =>
  `budget:${options.budgetId}:${options.subject}:${options.window}:${options.level}`.slice(0, 400)
