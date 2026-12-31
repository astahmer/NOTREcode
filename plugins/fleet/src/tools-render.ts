import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'

/** The text rendering for the tools a machine has, what is missing or too old, and the next step for each. */
export const hostToolsRender: RenderSpec = {
  _tag: 'Text',
  lines: [
    {
      each: 'hosts',
      lines: [
        '{host}[[ ({name})]] · [[checked {checkedAt|ago}]]{checkedAt|missing:not checked yet}',
        '[[  {waiting.sentence}]][[ {waiting.next}]][[ {waiting.command}]]',
        '[[  update {update.state}]][[: {update.sentence}]]',
        {
          each: 'tools',
          lines: ['  {tool|pad:10} {version|default:-|pad:12} {finding|map:ok=ok,not-needed=not installed (not needed),*=}{sentence}[[ {next}]][[ {command}]]'],
        },
      ],
      empty: 'no machines yet; `notre fleet enroll` prints the join command for another machine',
    },
  ],
}

/** The text rendering for the plan of one machine's tool update and for the update of every machine. */
export const toolsUpdateRender: RenderSpec = {
  _tag: 'Text',
  lines: [
    {
      each: 'machines',
      lines: [
        '{name}[[ · {busy}]][[ · {blocked}]]',
        {
          each: 'steps',
          lines: [
            '  {tool|pad:10} {from|default:missing} → {to|default:?}  {by|map:notrecode=NOTREcode runs,person=you run}[[ {command}]][[ · {note}]] ({rule})[[ · back with {undo}]]',
          ],
        },
      ],
    },
    '{summary}',
  ],
}

/** The text rendering for stopping or dismissing a tool update. */
export const toolsUpdateStopRender: RenderSpec = { _tag: 'Text', lines: ['{summary}'] }
