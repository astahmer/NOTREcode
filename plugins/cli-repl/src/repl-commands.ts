/** What a REPL slash command calls: its operations, or a documented action local to the session. */
type ReplCommandTarget = { readonly kind: 'operations'; readonly operations: ReadonlyArray<string> } | { readonly kind: 'local'; readonly action: string }

export interface ReplCommand {
  readonly name: string
  readonly usage: string
  readonly summary: string
  readonly target: ReplCommandTarget
}

const ops = (...operations: ReadonlyArray<string>): ReplCommandTarget => ({ kind: 'operations', operations })
const local = (action: string): ReplCommandTarget => ({ kind: 'local', action })

/**
 * The REPL's own slash commands. Each names the operations it calls; any other `/<command …>` runs the CLI command with
 * that path (`/runs list`, `/ops describe threads.list`), or a plugin's composer command, in the REPL's own runtime.
 */
export const replCommands: ReadonlyArray<ReplCommand> = [
  {
    name: 'new',
    usage: '/new [title]',
    summary: 'Start a new thread (created with your next message unless a title is given).',
    target: ops('threads.create'),
  },
  { name: 'threads', usage: '/threads', summary: 'Threads in this project, newest first.', target: ops('threads.list') },
  { name: 'switch', usage: '/switch <threadId>', summary: 'Continue another thread.', target: ops('threads.get', 'messages.list') },
  { name: 'model', usage: '/model [id]', summary: 'Show the models, or use one for the next turns.', target: ops('models.list') },
  { name: 'agent', usage: '/agent [id]', summary: 'Show the agents, or use one for the next turns.', target: ops('agents.list') },
  { name: 'approve', usage: '/approve', summary: 'Approve the call the current run waits for.', target: ops('runs.get', 'runs.approve') },
  { name: 'reject', usage: '/reject [reason]', summary: 'Reject the call the current run waits for.', target: ops('runs.get', 'runs.reject') },
  { name: 'stop', usage: '/stop', summary: 'Stop the running turn (Ctrl-C does the same).', target: ops('agent.interrupt') },
  {
    name: 'steer',
    usage: '/steer [--now] <message>',
    summary: 'Steer the current turn: read at its next step, or with --now stop the step in flight. Typing while a turn runs does the same.',
    target: ops('agent.steer'),
  },
  { name: 'now', usage: '/now <message>', summary: 'Stop the step in flight and continue with this message.', target: ops('agent.steer') },
  { name: 'tree', usage: '/tree', summary: "This thread's forks, imports, subagents and handoffs as one tree.", target: ops('threads.tree') },
  {
    name: 'diff',
    usage: '/diff [otherThreadId]',
    summary: 'What this fork and its parent (or another thread) each have after the fork point.',
    target: ops('threads.diff'),
  },
  {
    name: 'plan',
    usage: '/plan [off|approve]',
    summary: 'Only reads: the agent answers with a plan; /plan approve switches back to build and runs it, /plan off just switches back.',
    target: ops('agent.mode', 'agent.plan.approve'),
  },
  {
    name: 'context',
    usage: '/context',
    summary: "Where this thread's prompt tokens go: sections, window, cache hit rate, what compaction would drop.",
    target: ops('agent.context'),
  },
  { name: 'status', usage: '/status', summary: 'Server, thread, run, model and agent of this session.', target: ops('runtime.info') },
  {
    name: 'project',
    usage: '/project [path]',
    summary: 'The projects the shared server serves, or switch this REPL to one (a thin terminal only).',
    target: local('switch the session’s project on the shared server'),
  },
  {
    name: 'detach',
    usage: '/detach',
    summary: 'Leave and keep the runs this terminal started running (`notre runs watch <id>` follows one).',
    target: local('leave the REPL, keeping its runs'),
  },
  { name: 'help', usage: '/help', summary: 'This list, then every command you can run as /<command>.', target: local('command table') },
  {
    name: 'exit',
    usage: '/exit (or /quit, Ctrl-D)',
    summary: 'Leave. A running turn stays durable: `notre runs list` shows it.',
    target: local('leave the REPL'),
  },
  { name: 'quit', usage: '/quit', summary: 'Same as /exit.', target: local('leave the REPL') },
]
