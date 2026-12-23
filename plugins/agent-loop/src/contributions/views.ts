import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import {
  approveCommand,
  compactToolView,
  contextStatusItem,
  contextUpdatedRow,
  interruptCommand,
  liveWorkItem,
  queueBand,
  rejectCommand,
  rememberCommand,
  runningToolItem,
  turnWorkItem,
} from '../ui-metadata.ts'
import type { ContributionDomain } from './sources.ts'

/** The loop's own web islands: the reminder row, the Working row with the tool it runs, the context status item, and the commands that answer its run (approve, reject, interrupt). */
export const viewsDomain: ContributionDomain = {
  file: 'views.ts',
  order: 2,
  build: () =>
    Effect.succeed([
      // The reminder the loop posts when its runtime context changed, drawn as one quiet row in the timeline.
      contributeUi({ plugin: 'agent-loop', part: 'timeline', entries: [contextUpdatedRow, turnWorkItem] }),
      // How the Working card names a compaction while it runs.
      contributeUi({ plugin: 'agent-loop', part: 'tools', entries: [compactToolView] }),
      // The running turn above and beside the composer: the Working row and the tool it runs now.
      contributeUi({ plugin: 'agent-loop', part: 'composer', entries: [liveWorkItem, runningToolItem, queueBand] }),
      contributeUi({ plugin: 'agent-loop', part: 'status', entries: [contextStatusItem] }),
      contributeUi({ plugin: 'agent-loop', part: 'run-control', entries: [approveCommand, rememberCommand, rejectCommand, interruptCommand] }),
    ]),
}
