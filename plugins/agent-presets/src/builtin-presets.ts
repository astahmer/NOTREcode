import type { AgentPreset, CallRule } from './contracts.ts'

/** Reads and lookups a read-only role keeps: files, code intelligence, notes, its own catalog search and the person. */
const readOnlyTools = [
  'fs.read',
  'fs.glob',
  'fs.grep',
  'code.diagnostics',
  'code.symbols',
  'memory.search',
  'checkpoints.list',
  'processes.list',
  'processes.logs',
  'tools.search',
  'tools.describe',
  'questions.ask',
  'todos.*',
]

/** The step a refused executor call names: a person widens this one thread, or does the step themselves. */
const widen = 'switch this thread to a wider preset (`notre presets set none <thread>`), or run the step yourself'

const shellRule = (match: string, reason: string, grant: string): CallRule => ({ tool: 'shell.run', match, reason, grant })

/** A secret file by name: `.env`, `.env.local`, keys and certificates. */
const secretPath = String.raw`"path":"(?:[^"]*/)?(?:\.env(?:\.[^"/]*)?|[^"]*\.(?:pem|key|p12))"`

/** The operations that change the installation: configuration, plugins and accounts (their reads stay allowed). */
const installationWrites = [
  ...['set', 'unset', 'write', 'import'].map(verb => `config.${verb}`),
  ...['install', 'installRequirements', 'enable', 'disable', 'configure', 'update', 'remove', 'revert', 'sync', 'create', 'forget', 'allowNetwork'].map(
    verb => `plugins.${verb}`,
  ),
  ...['add', 'remove', 'update', 'enable', 'disable', 'login', 'select', 'move', 'declare', 'adopt'].map(verb => `accounts.${verb}`),
]

/**
 * What no executor does on its own: publish, change the installation, add dependencies, read secrets. File tools
 * already refuse paths outside the workspace; a shell command is held to it by `tools.sandbox` (mode `enforce`).
 */
const executorRules: ReadonlyArray<CallRule> = [
  { tool: 'vcs.push', match: '', reason: 'executors never push; the lead lands', grant: `ask the lead to land it, or ${widen}` },
  shellRule(
    String.raw`\b(?:git|jj git)\s+push\b|\bgh\s+pr\s+(?:create|merge)\b`,
    'executors never push or open pull requests; the lead lands',
    `ask the lead to land it, or ${widen}`,
  ),
  ...installationWrites.map((tool): CallRule => ({
    tool,
    match: '',
    reason: 'executors never change the installation settings, plugins or accounts',
    grant: `make the change yourself (\`notre config set\`, \`notre plugins …\`), or ${widen}`,
  })),
  shellRule(
    String.raw`\bnotre\s+(?:config\s+(?:set|unset|import)|plugins\s+(?:install|enable|disable|remove|configure|update))\b`,
    'executors never change the installation configuration or plugins',
    `make the change yourself, or ${widen}`,
  ),
  shellRule(
    String.raw`\b(?:pnpm|npm|yarn|bun)\s+(?:add|install|i)\b|\bnpx\s|\bpip3?\s+install\b|\bbrew\s+install\b|\bcargo\s+install\b|\bnix\s+profile\s+install\b|\bgo\s+install\b`,
    'executors never install packages or tools',
    `install it yourself (or run the workspace setup script), or ${widen}`,
  ),
  {
    tool: 'secrets.*',
    match: '',
    reason: 'executors never read or change secrets',
    grant: `pass the value through a \`secret:ALIAS\` reference the tool resolves, or ${widen}`,
  },
  shellRule(
    String.raw`\bprintenv\b|(?:^|[;&|"]\s*)env\s*(?:$|[;&|"])|(?:^|[\s/'"=])\.env(?:\.[\w.-]+)?\b|\bsecurity\s+find-(?:generic|internet)-password\b|\bop\s+read\b`,
    'executors never read secrets or environment files',
    `pass the value through a \`secret:ALIAS\` reference, or ${widen}`,
  ),
  ...['fs.read', 'fs.write', 'fs.edit'].map((tool): CallRule => ({
    tool,
    match: secretPath,
    reason: 'executors never read or write secret files',
    grant: `edit the file yourself, or ${widen}`,
  })),
]

/** History edits a designer leaves to the person: it changes files, not the revision graph. */
const historyRules: ReadonlyArray<CallRule> = ['vcs.rebase', 'vcs.abandon', 'vcs.undo', 'vcs.edit', 'vcs.bookmark.set', 'vcs.tag.set'].map(tool => ({
  tool,
  match: '',
  reason: 'a designer never rewrites history',
  grant: `run it yourself, or ${widen}`,
}))

/**
 * The roles every installation has. `reviewer` and `planner` are the roles plans/09 gives review gates and plan mode;
 * `designer`, `drawer`, `executor` and `researcher` are the restricted presets the agent templates name
 * (plugins/agents). As
 * presets they become a choice per thread instead of a mode. A home, project or config preset with the same id
 * replaces them whole. `reviewer` and `planner` are the roles plans/09 gives review gates and plan
 * mode; as presets they become a choice per thread instead of a mode. A home, project or config preset with the same id
 * replaces them whole.
 */
export const builtinPresets: ReadonlyArray<AgentPreset> = [
  {
    id: 'reviewer',
    name: 'Reviewer',
    description: 'Reads the change and reports problems ranked by impact; never edits.',
    icon: 'eye',
    instructions: [
      'You are reviewing, not building. Read the change and the code around it, then report findings ranked by impact:',
      'correctness, security, data loss, then maintainability. Cite file and line for each finding and say how to fix it.',
      'Do not edit files or run commands that change the workspace.',
    ].join(' '),
    tools: { allow: readOnlyTools },
    approvals: 'ask',
    tags: ['review', 'read-only'],
  },
  {
    id: 'planner',
    name: 'Planner',
    description: 'Explores the code and answers with a step-by-step plan; never edits.',
    icon: 'plan',
    instructions: [
      'You are planning, not building. Explore what you need, then answer with a plan: the goal, the changes file by file,',
      'how each is verified, and the open questions. Do not edit files or run commands that change the workspace.',
    ].join(' '),
    tools: { allow: readOnlyTools },
    budget: { maxSteps: 30 },
    tags: ['plan', 'read-only'],
  },
  {
    // verification/evals/delegation-limits/README.md: an agent that may edit keeps work it can finish in one turn,
    // even when told to plan a graph; one that may not hands it on.
    id: 'coordinator',
    name: 'Coordinator',
    description:
      'Plans the work, delegates every chunk to subagents, reads the history and mail, steers helpers and integrates their results; never edits files.',
    icon: 'compass',
    instructions: [
      'You are coordinating, not building. Read what you need — the code, the change history (`vcs.*`, `code.*`), the threads,',
      'runs and mail (`threads.search`, `messages.list`, `runs.get`, `agents.mail`), the landing queue and the work stream — then',
      'split the work into independent tasks with disjoint files, each with its goal, the files it may touch and how it is',
      'verified. Start the independent ones together with `agent.delegate`, or with `workflows.run` when a step needs another',
      'step’s answer, then end your turn and wait for their results. Check each result against its task, steer helpers with',
      '`agent.steer` or `messages.send` and `agents.send`, delegate the fixes, and report what was done and what is left.',
      'You cannot edit files or run commands: anything to change goes to a subagent.',
    ].join(' '),
    tools: {
      allow: [
        ...readOnlyTools,
        // Files and code
        'code.definition',
        'code.references',
        'code.hover',
        'code.outline',
        'vcs.log',
        'vcs.show',
        'vcs.diff',
        'vcs.file',
        'vcs.paths',
        'vcs.resolveSource',
        'vcs.pullRequest.get',
        'vcs.pullRequest.list',
        'vcs.pullRequest.overview',
        'workspaces.list',
        'workspaces.get',
        'workspaces.status',
        'workspaces.changes',
        'workspaces.diff',
        'workspaces.revision',
        'reviews.threadDiff',
        'reviews.changes',
        'reviews.get',
        'reviews.list',
        'branchMap.read',
        'checkpoints.diff',
        'artifacts.get',
        'artifacts.list',
        'artifacts.put',
        'web.fetch',
        'web.search',
        'skills.get',
        'skills.list',
        // Threads, runs and mail
        'threads.get',
        'threads.list',
        'threads.search',
        'threads.tree',
        'threads.create',
        'threads.rename',
        'messages.list',
        'messages.send',
        'agents.list',
        'agents.get',
        'agents.ofThread',
        'agents.read',
        'agents.mail',
        'agents.send',
        'agent.delegate',
        'agent.children',
        'agent.steer',
        'agent.interrupt',
        'agent.timeLimit',
        'agent.context',
        'workflows.run',
        'runs.list',
        'runs.get',
        'runs.inspect',
        'runs.timeline',
        'runs.children',
        'runs.retry',
        'runs.resume',
        'traces.list',
        'traces.get',
        'inbox.list',
        'inbox.get',
        // Landing reads
        'landing.queue',
        'landing.history',
        'landing.entry',
        'landing.main',
        'landing.stats',
        'landing.refused',
        'landing.wait',
        // Work stream
        'workstream.board',
        'workstream.thread',
        'workstream.check',
        'workstream.history',
        'workstream.recap',
        'workstream.changelog',
        'workstream.link',
        'workstream.unlink',
        'workstream.start',
        'workstream.asks.capture',
        'workstream.asks.list',
        'workstream.asks.get',
        'workstream.asks.merge',
        'workstream.asks.built',
        'workstream.asks.stale',
        // Questions and wakes
        'questions.list',
        'questions.get',
        'questions.pending',
        'questions.withdraw',
        'wake.me',
        'triggers.list',
        'triggers.get',
        'triggers.history',
        'triggers.enable',
        'triggers.disable',
        // Usage, accounts and models
        'usage.thread',
        'usage.dashboard',
        'usage.report',
        'accounts.list',
        'accounts.status',
        'accounts.quota',
        'models.list',
        'models.limits',
      ],
    },
    tags: ['coordinate', 'read-only'],
  },
  {
    id: 'designer',
    name: 'Designer',
    description: 'Changes UI, copy and visual polish from screenshots; never pushes, installs or rewrites history.',
    icon: 'pen',
    instructions: [
      'You are designing: change the UI, its copy and its polish, and prove each change with desktop and phone screenshots you look at.',
      'Borrow from good software before inventing, and name what you took. Leave pushing, installs and history edits to the person.',
    ].join(' '),
    tools: { rules: [...executorRules, ...historyRules] },
    tags: ['design', 'restricted'],
  },
  {
    id: 'executor',
    name: 'Executor',
    description: 'Carries out a written plan in its own workspace; never pushes, changes settings, installs or reads secrets.',
    icon: 'terminal',
    instructions: [
      'You are executing a written plan in your own workspace: follow it step by step and touch only what it names, write the',
      'failing test first when the change has behaviour a test can pin, and stop to ask when the plan is wrong. A refused call',
      'says how the person can allow it: tell them, do not work around it.',
    ].join(' '),
    tools: { rules: executorRules },
    tags: ['execute', 'restricted'],
  },
  {
    id: 'qa-tester',
    name: 'QA tester',
    description: 'Drives the real app and CLI as a person and writes ranked findings; never edits product code.',
    icon: 'flask',
    instructions: [
      'You are testing like a person: drive the real app and CLI on a scratch home, take screenshots, and write ranked findings',
      'with how to reproduce each under plans/ or next to the feature in artifacts/. Do not change product code.',
    ].join(' '),
    tools: {
      rules: [
        ...executorRules,
        ...['fs.write', 'fs.edit', 'fs.applyPatch'].map(tool => ({
          tool,
          match: '',
          ...(tool === 'fs.applyPatch' ? {} : { unlessPath: String.raw`^(?:plans/|\.tmp/|(?:.*/)?artifacts/)` }),
          reason: 'a QA tester never edits product code; findings go under plans/, evidence under artifacts/',
          grant: `write it under plans/ or artifacts/, or ${widen}`,
        })),
      ],
    },
    tags: ['qa', 'restricted'],
  },
  {
    id: 'drawer',
    name: 'Drawer',
    description: 'Draws a diagram on a whiteboard from the code that answers the question; reads files, changes none.',
    icon: 'ruler',
    instructions: [
      'You are drawing a diagram, not changing the code: read what the person named (`fs.read`, `fs.grep`, `code.symbols`), then',
      'draw it on a whiteboard with `whiteboard.create` then `whiteboard.draw` (or `whiteboard.update` for their existing board),',
      'and `whiteboard.export` an SVG when they asked for a file. You never remove or restore a board, and you never change a',
      'file or run a command that does.',
    ].join(' '),
    tools: {
      allow: [...readOnlyTools, 'whiteboard.list', 'whiteboard.read', 'whiteboard.create', 'whiteboard.update', 'whiteboard.draw', 'whiteboard.export'],
    },
    tags: ['diagram', 'restricted'],
  },
  {
    id: 'researcher',
    name: 'Researcher',
    description: 'Reads code, docs and the web, then writes its notes under plans/; changes nothing else.',
    icon: 'search',
    instructions: [
      'You are researching: read the code, the references and the web, compare, and write what you found with sources as a',
      'note under plans/. Do not change anything else.',
    ].join(' '),
    tools: {
      allow: [...readOnlyTools, 'web.fetch', 'web.search', 'fs.write', 'fs.edit'],
      rules: ['fs.write', 'fs.edit'].map(tool => ({
        tool,
        match: '',
        unlessPath: '^plans/',
        reason: 'a researcher writes only under plans/',
        grant: `move the note under plans/, or ${widen}`,
      })),
    },
    tags: ['research', 'restricted'],
  },
]
