import { Schema } from 'effect'
import { loosensSandbox } from './sandbox-loosens.ts'
import { SandboxOptions } from './sandbox-settings.ts'

export const ToolsConfig = Schema.Struct({
  readRoots: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      'Folders a read reaches beyond the project, as absolute paths (`~` is the home folder): the file tools and a linked image open an absolute path inside one, so a file of another project shows in the thread. No extra folders are allowed unless configured. A hidden folder at the top of each (`~/.ssh`) and `.env` files stay closed; writes and the shell stay in the project.',
  }),
  sandbox: Schema.optionalKey(SandboxOptions).annotate({
    description: 'The OS sandbox around `shell.run`: `off` by default, `enforce` to run every command confined and refuse when the mechanism is missing.',
  }),
  riskAdvice: Schema.optionalKey(Schema.Literals(['off', 'decide', 'gate'])).annotate({
    description:
      'A second opinion on each waiting permission request, from `decide.ask`. `off` (default): the approval mode alone decides. `decide`: a judge adds `advisor: looks routine` or `advisor: risky, <why>` to the reason a person reads; it never approves or changes the mode, and an abstain or timeout adds nothing. `gate`: also asks about each call the mode would let run and holds the risky ones; it never lets through a call the mode holds. Costs one judge call per call it asks about, so it stays off until asked for.',
  }),
  shellTimedOutToBackground: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'A foreground `shell.run` past its timeout keeps running as a background command instead of being stopped, returning its `jobId` and output so far (read it with `shell.output`, stop it with `shell.kill`). A call can choose either with `onTimeout`. Default false.',
  }),
  shellWarningMs: Schema.optionalKey(
    Schema.Struct({
      general: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      jjStatus: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      workspaceCreation: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    }),
  ).annotate({ description: 'Warn once after this many milliseconds without stopping the command. General 60000, jj status 10000, jj workspace add 60000.' }),
  shellDetachAfterMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      'How long a foreground `shell.run` of an agent holds its turn, in milliseconds. Past it the command goes on as a background command, the agent continues with its `jobId` and the output so far, and the end is posted to the thread. A person’s message moves it after 2 seconds. A command you run yourself, one called with `onTimeout: "kill"` and one whose own `timeoutMs` is shorter stay in the foreground. 0 never moves one. Default 30000.',
  }),
  shellMaxBackgroundJobs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: 'Background shell jobs allowed to run at once. Another `shell.run` past it fails with JobLimitReached, naming how many run. Default 16.',
  }),
})
export type ToolsConfig = typeof ToolsConfig.Type

/**
 * The `tools` built-in entry, as data: the file and shell tools scoped to the project, and the default approval policy
 * beside them (a different policy can replace this entry). Needs a project: a boot without one loads no tool.
 */
export const toolsBuiltin = {
  id: 'tools',
  description: 'File and shell tools, scoped to the project (or the thread workspace when workspace records one).',
  enabledByDefault: true,
  // Every server surface that serves a project turns it on (`ServerStarts`): it reads the project's tree.
  startsOnServer: 'with-project' as const,
  config: ToolsConfig,
  personSettings: ['enabled', 'riskAdvice'],
  personLoosens: { sandbox: loosensSandbox },
  asksWhile: {
    when: Schema.is(Schema.Struct({ riskAdvice: Schema.Literal('gate') })),
    // The judge the review asks, the models it runs on, and the plugins that could answer in its place.
    settings: [
      'decide.enabled',
      'decide.model',
      'decide.maxOutputTokens',
      'decide.gates',
      'decide.rules',
      'decide.jev',
      'models.enabled',
      'plugins.installed',
      'plugins.directories',
      'plugins.load',
    ],
    because: 'while the call review (`tools.riskAdvice`) relies on it',
  },
  manifest: { area: 'general' as const, tags: ['agents'] as const, capabilities: { operations: ['fs.*', 'shell.*', 'workspace.*'] } },
  notificationKinds: async () => {
    const [{ shellNotificationKinds }, { personGateNotificationKinds }] = await Promise.all([
      import('./notification.ts'),
      import('@notrecode/runtime-contracts/person-only'),
    ])
    return [...shellNotificationKinds, ...personGateNotificationKinds]
  },
  load: async (config: ToolsConfig) => {
    const { toolsPlugins } = await import('./tools-entry.ts')
    return toolsPlugins(config)
  },
}
