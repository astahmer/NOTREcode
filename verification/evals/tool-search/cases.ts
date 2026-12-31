/**
 * The fixed set of requests the tool-search eval scores: what a person or an agent types when they want a capability,
 * not the id of the tool that has it. `expect` lists every tool that answers the request, best first; a ranker hits
 * when one of them is in the results it returns.
 *
 * The set is deliberately mixed: half name the domain in words a description uses (`archive`, `inbox`, `backup`), half
 * are the paraphrases a person actually writes (`branch this conversation`, `unstick a task`, `free up the space`).
 * A query that already contains a tool id would score the lexical ranker's bag of words, not its ability to bridge
 * vocabulary, so none does.
 *
 * Ids are checked against the catalog before anything is scored: a tool renamed or removed here is an eval bug, not a
 * miss (see `run.ts`).
 */
export type ToolSearchCase = {
  /** The request as someone would type it. */
  readonly query: string
  /** Exposed tools that answer it, best first: any of them counts as a hit. */
  readonly expect: ReadonlyArray<string>
  /** What makes this request hard or interesting, for whoever reads the misses. */
  readonly note: string
}

export const cases: ReadonlyArray<ToolSearchCase> = [
  { query: 'show me what changed on this thread', expect: ['threads.diff'], note: 'Names the thing, not the verb.' },
  {
    query: 'find the conversation where we debugged the deploy',
    expect: ['threads.search'],
    note: '`conversation` is not a word any description uses; the descriptions say `thread`.',
  },
  {
    query: 'branch this conversation to try another approach',
    expect: ['threads.fork'],
    note: '`branch` never appears in the description, which says `fork`.',
  },
  {
    query: 'who else has this thread open right now',
    expect: ['presence.list', 'presence.watch'],
    note: '`open` and `right now` describe presence without naming it.',
  },
  { query: 'start a new conversation', expect: ['threads.create'], note: 'The commonest request: should be a short hop.' },
  {
    query: 'delete old threads for good',
    expect: ['threads.delete', 'threads.deletable'],
    note: '`for good` is the destructive part; `purge` is the word the catalog uses.',
  },
  { query: 'who is on my team', expect: ['members.list', 'orgs.roles.list', 'orgs.get'], note: 'Team, member, organization: three vocabularies.' },
  {
    query: 'invite a teammate to the organization',
    expect: ['members.invite', 'invites.create'],
    note: 'Two ids answer it; either is right.',
  },
  { query: 'leave a message for another agent', expect: ['agents.send'], note: '`leave a message` for `send`; `agent` is the id prefix.' },
  {
    query: 'what did the subagents I started come back with',
    expect: ['agent.children'],
    note: '`come back with` for `reported back`; `subagents` for `delegate`.',
  },
  {
    query: 'split this work across several agents at once',
    expect: ['agent.delegate'],
    note: 'Parallelism as an intent: nothing says `delegate`.',
  },
  { query: 'cancel a run that is stuck', expect: ['runs.stop'], note: '`stuck` is a symptom, not a word in the catalog.' },
  {
    query: 'pause this run and pick it up tomorrow',
    expect: ['runs.pause', 'runs.resume'],
    note: '`pick it up tomorrow` is resume; `tomorrow` suggests a timer too.',
  },
  { query: 'replay a run from its transcript', expect: ['runs.replay'], note: 'Near-verbatim: a baseline.' },
  {
    query: 'retry the part of the run that failed',
    expect: ['runs.retry', 'runs.resume'],
    note: '`part` is an activity; the word never appears in the query.',
  },
  { query: 'search the web for the release notes', expect: ['web.search'], note: 'Baseline: query words are in the description.' },
  {
    query: 'grab that page and give me readable text',
    expect: ['web.fetch'],
    note: '`grab that page` for `fetch`; `readable text` for `readable markdown`.',
  },
  {
    query: 'which web search providers are configured',
    expect: ['web.providers'],
    note: 'Baseline, and it must not tie with `web.search`.',
  },
  { query: 'sign a new browser into this server', expect: ['web.signIn', 'web.open'], note: '`sign in` for `mint a login link`.' },
  { query: 'log out a browser session', expect: ['web.revoke'], note: '`log out` for `revoke`.' },
  {
    query: 'approve the sign-in request waiting for me',
    expect: ['web.approveAccess'],
    note: '`waiting for me` for `pending`; the request is a sign-in request, not a message.',
  },
  { query: 'store the API key for the model provider', expect: ['secrets.set'], note: '`store` for `set`; `API key` for `secret`.' },
  { query: 'what secrets are configured here', expect: ['secrets.list'], note: 'Baseline, and the listing must not lose to `config.resolve`.' },
  {
    query: 'free up the space old artifacts take',
    expect: ['artifacts.prune'],
    note: 'A goal, not an action: `prune` is nowhere in the query.',
  },
  { query: 'back up everything in this installation', expect: ['installation.backup'], note: '`back up` against the id `backup`: a spacing-only match.' },
  { query: 'restore yesterday’s backup', expect: ['installation.restore', 'installation.restorePreview'], note: 'Two ids answer it; either is right.' },
  {
    query: 'check whether this installation is healthy',
    expect: ['installation.doctor', 'health.list'],
    note: '`healthy` for `doctor`; either id is a hit.',
  },
  {
    query: 'keep working on this until the goal is done',
    expect: ['goals.create', 'goals.resume', 'wake.me'],
    note: 'The intent is a long-running goal; nothing says `goal` twice, and `wake` is plausible.',
  },
  { query: 'give the goal more rounds', expect: ['goals.extend', 'goals.update'], note: '`rounds` is `maxRounds`: a field, not an id word.' },
  {
    query: 'run something every morning at nine',
    expect: ['triggers.create'],
    note: 'A schedule described as a habit: no `cron`, no `trigger`.',
  },
  { query: 'fire that trigger by hand now', expect: ['triggers.runNow'], note: 'Baseline for the trigger family.' },
  {
    query: 'what is waiting for me in my inbox',
    expect: ['inbox.list', 'inbox.counts'],
    note: 'Either the list or the count reads as an answer.',
  },
  { query: 'mark all the notices as read', expect: ['inbox.markAllRead'], note: '`notices` for `inbox` items.' },
  { query: 'snooze this notice for an hour', expect: ['inbox.snooze'], note: 'Baseline for a verb that only one tool carries.' },
  {
    query: 'stop notifications for one category',
    expect: ['notifications.setPreference', 'notifications.mute'],
    note: 'Two ids answer it; the group prefix also matches.',
  },
  {
    query: 'what happened in this installation today',
    expect: ['activity.list'],
    note: '`today` for a time window; the description says `recently`.',
  },
  { query: 'which skills can this agent use', expect: ['skills.list'], note: 'Baseline, and it must beat `agentPresets.resolve`.' },
  {
    query: 'import the skills I use in Claude Code',
    expect: ['skills.import', 'skills.importable'],
    note: '`Claude Code` names another harness: a word the catalog never uses.',
  },
  { query: 'write down the plan for this thread step by step', expect: ['todos.write'], note: '`plan` collides with plans.*; `step by step` points at todos.' },
  {
    query: 'why did the guard refuse my last call',
    expect: ['decisions.recent'],
    note: '`why` and `refuse` for `verdicts` and `deny`: none of those words is in the query.',
  },
]
