import { panelClasses } from '@notrecode/web-plugin/panel'
import type { MailState } from '../contracts.ts'

/** A mail's delivery state as a chip, the same in the Agent messages panel and under a mail tool call. */
export const stateChip = {
  queued: panelClasses.chip,
  delivered: panelClasses.chipAccent,
  read: panelClasses.chipAccent,
  answered: panelClasses.chipSuccess,
  refused: panelClasses.chipWarning,
  failed: panelClasses.chipDanger,
} satisfies Record<MailState, string>
