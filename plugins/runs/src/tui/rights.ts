import { type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { approvalsAllowed, approvalsTakeBack } from '../rights-contracts.ts'

const RowKey = Schema.Struct({ id: Schema.String })

/** What agents may do because a person said yes: `/rights` lists it, and `x` takes one back after a second press. */
const rightsScreen: ScreenSpec = {
  id: 'rights',
  title: 'Rights and changes',
  slash: 'rights',
  load: { operation: approvalsAllowed.id, input: () => ({}) },
  rows: output => {
    const { changes, standing } = ScreenSpecs.decode(approvalsAllowed.output, output)
    const rows = [
      ...changes.map(change => ({
        key: change.id,
        label: change.title,
        detail: change.takenBackAt === null ? change.rows.map(row => `${row.label}: ${row.now} → ${row.after}`).join(' · ') : 'taken back',
        section: 'changes you allowed',
        data: { id: change.id },
      })),
      ...standing.map(answer => ({
        key: answer.id,
        label: answer.call,
        detail: answer.thread?.title ?? answer.thread?.id ?? '',
        section: 'runs without asking in one thread',
        data: { id: answer.id },
      })),
    ]
    return rows.length === 0
      ? [{ key: 'empty', label: 'Nothing allowed yet', detail: 'a change an agent asks for and you allow is listed here', data: {} }]
      : rows
  },
  actions: [
    {
      key: 'x',
      label: 'Take back',
      operation: approvalsTakeBack.id,
      input: row => {
        if (row.key === 'empty') throw new Error('there is nothing to take back yet')
        return { id: ScreenSpecs.decode(RowKey, row.data).id }
      },
      confirm: true,
      after: 'result',
      format: output => `taken back: ${ScreenSpecs.decode(approvalsTakeBack.output, output).title}`,
    },
  ],
}

export default rightsScreen
