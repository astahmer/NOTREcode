import type { ExternalProtocol, ExternalToolView } from '@notrecode/agent-runtime-contracts/protocol'
import type { ApprovalView, ToolView } from '@notrecode/runtime-contracts/ui'

/** The groups notrecode's own tools count in (tools-core), so a CLI's calls group with them: "Ran 2 commands". */
export const cliActivity = {
  ran: { verb: 'Ran', one: 'command', many: 'commands' },
  read: { verb: 'Read', one: 'file', many: 'files' },
  wrote: { verb: 'Wrote', one: 'file', many: 'files' },
  edited: { verb: 'Edited', one: 'file', many: 'files' },
  searched: { verb: 'Searched', one: 'time', many: 'times' },
  // dshfiles' subagents share: a launch and the messages sent to it are no count of the subagents.
  coordinated: { verb: 'Coordinated', one: 'subagent', many: 'subagents', counted: false },
} as const satisfies Record<string, NonNullable<ExternalToolView['activity']>>

/** The rows `codexEvents` and the app-server post (`shell`, `file_change`, `web_search`). */
export const codexToolViews: ReadonlyArray<ExternalToolView> = [
  { tool: 'shell', label: 'Run', summary: ['{input.command}'], result: ['exit {output.exitCode}', '{output.status}'], activity: cliActivity.ran },
  { tool: 'file_change', label: 'Edit', summary: ['{input.path}'], result: ['{output.status}'], activity: cliActivity.edited },
  { tool: 'web_search', label: 'Search the web', summary: ['{input.query}'], activity: cliActivity.searched },
]

/** The `ToolView` contributions of the runtime `plugin` for its protocol's tools. */
export const cliToolViews = (plugin: string, protocol: ExternalProtocol): ReadonlyArray<ToolView> =>
  (protocol.toolViews ?? []).map(view => ({ _tag: 'ToolView', plugin, id: `${plugin}.view.${view.tool}`, ...view }))

/** The tool a run waits on while the CLI's question is open (`turn.ts`): its permission request card offers the question's answers. */
export const cliQuestionTool = 'question'

/**
 * A run waiting on a CLI's question is answered, not approved: the web card shows the question's choices in place
 * (`question: true`), a batch is answered inline in its thread card (the run card keeps only Skip, never a side panel or
 * a dead Answer button), and Skip approves the wait, which withdraws the question and hands the CLI an empty answer.
 */
export const cliQuestionApprovalView = (plugin: string): ApprovalView => ({
  _tag: 'ApprovalView',
  plugin,
  id: `${plugin}.approval.${cliQuestionTool}`,
  tool: cliQuestionTool,
  decide: false,
  question: true,
  actions: [
    {
      label: 'Skip',
      command: 'runs.approve',
      input: { runId: '$runId' },
      quiet: true,
      cli: 'notre runs approve $runId',
      hint: 'The agent continues without an answer',
    },
  ],
})
