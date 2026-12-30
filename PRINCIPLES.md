# Principles

How we think when building notrecode. [plans/00-charter.md](plans/00-charter.md) says what we build, [AGENTS.md](AGENTS.md) turns these principles into working rules, and the plans record decisions. When a principle and a convenience conflict, the principle wins. Changing a principle needs the user's agreement.

## The five axioms

1. **Everything is a plugin.** Every capability, interface, policy and implementation is replaceable. First-party plugins get no privileged extension API.
2. **Everything is an operation.** Every meaningful behavior, reads and user-meaningful UI actions included, is a typed, discoverable, configurable operation that can be composed without modifying its source or callers. Views contain no business logic: what they show is an operation's result, and what they do is a command.
3. **Local-capable, distributed-capable, durable-capable, multiplayer-capable.** Complexity is opt-in, never imposed: going from local to distributed, personal to multiplayer or ephemeral to durable is a composition change, not a rewrite.
4. **Everything shareable, nothing implicitly shared.** Ownership, autonomy, security and portability are preserved; sharing is explicit and permissioned.
5. **Maximize capabilities, minimize mandatory complexity.** Never trade long-term correctness for short-term convenience, and never build for a use case nobody has.

## Architecture

1. **Composition over modification.** Extend, intercept, decorate, combine or replace behavior through contributions, never by forking it.
2. **Contracts over implementations; capabilities over providers.** Consumers state what they need, not which service, machine or provider must do it.
3. **Mechanism over policy.** Provide primitives for scheduling, allocation, execution and authorization; ship a policy as a replaceable default.
4. **One contract, many entry points.** Humans, agents, the CLI, the web UI, MCP, APIs, automations and peers invoke the same operation. An exposed capability exists on every channel from one declaration; no business logic is duplicated per channel.
5. **Everything has a default, nothing is hardcoded.** Useful, opinionated defaults, each individually overridable; nothing must be configured before the first run.
6. **Everything meaningful is discoverable and programmable.** Operations, events, resources, plugins and their contracts are listable and callable by humans and agents, subject to permissions.
7. **Dynamic by default.** Plugins, behaviors and resources are discovered, installed, configured, replaced and removed at runtime without unnecessary interruption.
8. **The system can extend itself.** Authorized agents can discover, create, test, configure and activate new capabilities through the harness itself.
9. **Uniform semantics, specialized execution.** One programming model and the same operation behavior locally, on a paired server or on a worker; optimized implementations per environment (laptop, VPS, Durable Object, serverless, browser).
10. **Compatibility at the boundaries.** Existing ecosystems (DSH, MCP, Claude/Codex hooks, other harnesses) enter through adapters; their limitations never shape the core.
11. **No privileged first-party behavior, no special cases.** The CLI, the UI, the agent loop, storage and automations use the same extension model as third-party plugins. The kernel and the security floor (trust, approvals, exposure allowlists) are the deliberate exception: mandatory, and no plugin can bypass them. Any plugin, and any combination of plugins, can be disabled and notrecode still boots and stays usable on every surface: degraded is fine, broken is not.
12. **A capability the user has, the agent gets**, subject to the same permissions; and anything exposed is reachable on every channel.
13. **Declared as data, generic when undeclared.** What a plugin adds to a surface is data next to its operations; whatever nobody declares gets a generic rendering, never a special case.

## Distribution, ownership and state

1. **Decentralized by design.** No mandatory global authority; independent installations collaborate and share while keeping ownership.
2. **Identity is independent of location.** Moving a thread, agent, user or resource keeps its identity and references valid.
3. **Ownership, hosting and execution are independent.** Who owns a resource, where its state lives and where its work runs are separate decisions.
4. **State is explicit.** No hidden authoritative state, implicit ownership or undocumented consistency guarantee. One source of truth per fact; caches and replicas are fine, conflicting authorities are not.
5. **Consistency where necessary, availability where possible**, chosen per resource.
6. **Portable by design; users own their data.** Identities, state, workflows, configuration and capabilities are exportable, importable and migratable, never tied to one machine, provider, storage engine or deployment.

## Execution

1. **Durable by construction.** Long and remote jobs resume by default after machine or provider crashes without repeating side effects. Work survives failures, restarts, disconnections and migrations without losing progress or silently duplicating committed effects.
2. **Failure is a normal path.** Design for interruption, partial failure and unavailable dependencies from the start; no silent failures, and every error says how to recover.
3. **Degrade gracefully.** Losing an optional plugin, worker or service never disables unrelated capabilities.
4. **Prefer reversible decisions.** Migration, rollback, replacement and recovery are supported; irreversible actions need explicit opt-in.
5. **Move computation, not unnecessary data.** Locality first, incremental synchronization, caching and scheduling that weighs transfer cost.
6. **History is kept, not rewritten.** Edits fork, deletion and retention are opt-in, and a destructive call without its opt-in previews instead of acting.

## Security and accountability

1. **Secure by construction.** Explicit capabilities, delegated authority, isolation and enforceable trust boundaries; customization never bypasses mandatory protections.
2. **Every side effect is accountable.** Who initiated it, under whose authority, what it consumed and what it produced.
3. **Observable by default.** Operations, decisions, executions, failures and resource use are inspectable and attributable; automatic behavior is never hidden magic.
4. **Explicit over implicit.** Dependencies, permissions, side effects, ownership and execution guarantees are declared.
5. **Credentials are references, never values.** Secrets are named (`secret:ALIAS`), resolved where they are used, and never sent to clients, remote workers, logs or traces by default.

## Performance

1. **Performance is a feature**, a requirement from the start, not a later optimization.
2. **Pay only for what you use.** Disabled capabilities add no meaningful overhead or infrastructure.
3. **Lazy by default, eager when it helps.** Load and compute only when needed, unless preloading improves responsiveness.
4. **Incremental over exhaustive.** Process, sync, transmit and render only what changed.
5. **Cache by correctness, not guesswork.** Reuse a result only when its validity is established.
6. **Parallelize independent work; never block unnecessarily.** Stream progressive results and run background work where it fits. One slow thing never blocks the others: a page shows the content it last had at once, with its age, and says what it still waits for. A first open has nothing kept to show and may wait; it says for what.
7. **Bound everything.** Memory, queues, concurrency, retries, caches and resource consumption.
8. **Optimize the common path without compromising the uncommon one.** Local stays cheap while distributed stays possible.
9. **Measure, don't assume.** Performance, correctness, recovery and compatibility claims are backed by executable tests and benchmarks.

## Engineering

1. **Build for the long term, not hypothetical needs.** No shortcut that becomes a foundation; no abstraction, layer or dependency without a real problem it solves.
2. **Reuse before reinventing.** Adopt proven solutions unless they conflict with a requirement; requirements win over technology choices.
3. **Make invalid states unrepresentable.** Strong types, validated contracts, explicit state transitions.
4. **Every error says how to recover.** A warning or failure names what to change or do next; no dead ends.
5. **Correctness is verifiable.** Every guarantee is backed by a test that can fail; every user-visible feature ships with proof (tests, screenshots or recorded output).
6. **Interoperability over lock-in.** Open, versioned contracts and portable data formats.
7. **No artificial limitations.** A restriction needs a technical, security or policy reason.
8. **Simple to use, powerful to extend.** The simplest installation is trivial; advanced compositions need no change to the foundation.
9. **Obvious by default, guided otherwise.** The first thing a person or agent tries works; where setup is needed, the surface says the next step in the user's words, not the config schema's.
10. **One concern, one system.** When two parts of NOTREcode do the same job (a formatter, a runner, a renderer, a registry), across plugins, clients or the server, they share one implementation; a second one needs a written reason. Two copies drift: one channel gets the fix, the other keeps the bug.
11. **Tests and experiments never touch live data.** Tests, checks and experiments run on a scratch home unless a person names the live installation.
12. **Unknown is not absent.** What nobody checked is reported as unknown, never as missing or as working.
13. **Start from the smallest example.** A fault, a slowness or a new technique is first shown in the smallest example that has it, and that same example proves the fix.

## Shared vocabulary

These name concepts of the harness; they are plugins and contracts, not necessarily kernel primitives.

| Concept     | Defines                           |
| ----------- | --------------------------------- |
| Plugins     | which capabilities exist          |
| Operations  | what can be done                  |
| Workflows   | how operations compose            |
| Automations | when operations run               |
| Policies    | under which constraints they run  |
| Principals  | who participates                  |
| Resources   | what can be consumed or shared    |
| Events      | what happened                     |
| Artifacts   | the inputs and outputs of work    |
| Receipts    | who contributed and consumed what |

### One word per concept

A concept has one name everywhere a person or an agent reads it: panel and card titles, buttons, empty states, palette
rows, operation and field descriptions. A synonym makes two features out of one. Name a new concept here before the
first label ships; `tooling/tree-rules/test/tree-rules.test.ts` fails on any word in backticks in the **Never** column. Search
`keywords` may list synonyms, so a person typing the other word still finds the feature.

| Concept                                                            | Say                              | Never                                                      |
| ------------------------------------------------------------------ | -------------------------------- | ---------------------------------------------------------- |
| A comment target that no longer exists                             | gone                             | —                                                          |
| One agent's line of work: its messages, runs and folder            | thread                           | `conversation`, `conversations`                            |
| What a thread said, in order                                       | messages                         | `conversation`                                             |
| The notes a compaction writes: Topics, Decisions, Follow-ups       | summary                          | —                                                          |
| What a thread changed in its workspace, file by file               | changes                          | `diffs`, `change set`, `change sets`                       |
| A run held for a person to accept or send back                     | review                           | changes (that is what a review looks at)                   |
| Pictures of a visible change a person judges by eye                | visual review                    | review alone (that is a held run)                          |
| A thread a provider runs on its own machines                       | cloud session                    | cloud task, cloud thread                                   |
| What an agent asks a person and waits on                           | question                         | ask, asks (as nouns)                                       |
| What a person asked for, tracked until it is done                  | ask                              | question (that is the agent's side)                        |
| An ask or item whose work is finished, not on main yet             | built                            | landed (on main), closed (by the person)                   |
| A subagent whose work ended well                                   | finished                         | succeeded, completed, done                                 |
| A turn that waits for a free slot to start                         | in line                          | queued (that is a message)                                 |
| A message that waits until the agent can take it                   | queued                           | in line (that is a turn)                                   |
| The isolated checkout a thread works in                            | workspace                        | worktree, except git's own "New worktree"                  |
| A workspace no process uses and nobody wrote to lately             | quiet                            | stale, safe (nobody checked what it holds)                 |
| A capability package installed into the harness                    | plugin                           | extension (of the harness), `add-on`, `addon`              |
| A browser signed in until revoked or long unused                   | paired device                    | `trusted device`, `remembered device`                      |
| Threads, turns or subagents that work now, in a count              | running                          | `at work`                                                  |
| Threads that only wait and go on by themselves                     | waiting                          | a parked or sleeping thread                                |
| The phone corner button's bound shortcuts                          | quick actions                    | `fast actions`, `speed dial`                               |
| A file an agent hands over in a thread, to download                | delivered file                   | attachment (that is what a message carries)                |
| A change proposed on GitHub, waiting to be merged                  | pull request                     | PR, except where a phone's bar has no room                 |
| A thread that cannot change anything (a setting)                   | only reads                       | a mode; read-only (that is an operation)                   |
| A turn asked to stop that has not ended yet                        | stopping                         | cancelling, interrupting (as a label)                      |
| Ending a turn at once when it ran on past Stop                     | force stop                       | hard stop, kill the turn                                   |
| A command an agent left running past its step                      | background command               | background process, detached job                           |
| The preset that sets every plugin for a calm phone app             | Zen mode                         | `simple mode`; one panel alone                             |
| One panel shown alone, its layout kept behind it                   | Focus panel                      | zen (that is the preset); `focus mode`                     |
| A panel whose content everyone in the thread changes               | shared panel                     | shared state, live panel, surface                          |
| A look-only person's request to be let edit a thread                | ask to edit                      | request access, edit access                                |
| The right to change a thread's shared panels, nothing else         | edit                             | write access, panel access                                 |
| A place a person made in their thread list for threads             | thread folder                    | group (the list makes those), a project's folder           |
| A short step-by-step look at a view's toolbar controls             | walkthrough                      | `tour`, `guided tour`                                      |
| One computer NOTREcode or a worker runs on                         | machine                          | host (for a computer), computer                            |
| One NOTREcode home and its server, wherever it runs                | installation                     | instance, peer (in labels)                                 |
| The long-lived `notre serve` process                               | NOTREcode server                 | daemon; server alone where an MCP or paired server is near |
| What a person or plugin changes in Settings                        | settings                         | preferences, configuration (in labels)                     |
| Where a setting is written: installation, profile, project, thread | layer                            | scope (for a setting)                                      |
| A filesystem directory                                             | folder                           | directory (in labels)                                      |
| A project NOTREcode knows, in the rail                             | project                          | repository, repo (for a project)                           |
| One entry in the Inbox                                             | notification                     | notice, alert                                              |
| The agent a coordinator handed a task to                           | subagent                         | child (in labels)                                          |
| An agent program NOTREcode drives (claude, codex, opencode)        | agent CLI                        | harness (that is NOTREcode), runtime (in labels)           |
| The company whose models an account reaches                        | provider                         | vendor                                                     |
| A sign-in or key to a provider, added in Settings › Accounts       | account                          | login (as a noun), connection                              |
| One reply of an agent, from a person's message to its end          | turn                             | —                                                          |
| Durable work the server tracks: a turn or a job                    | run                              | —                                                          |
| An agent's tool call that waits for a person to allow it           | permission request               | approval (that is a plan step)                             |
| A plan step that waits for a person to go on                       | plan approval                    | gate (for a plan step)                                     |
| A saved deny rule of the Policies page                             | deny policy                      | rule (for a policy)                                        |
| A stored credential resolved by alias                              | secret                           | key (for a secret)                                         |
| A named region of a page a plugin fills                            | panel                            | view (for a panel)                                         |
| A whole screen a rail entry opens                                  | page                             | screen, view (for a page)                                  |
| A saved filter and sort of a list                                  | saved view                       | filter preset                                              |
| A thread or tab kept at the top                                    | pin                              | sticky                                                     |
| A NOTREui program drawn in a thread                                | card                             | widget                                                     |
| What wakes a thread on a schedule or an event                      | trigger                          | automation (as a second name)                              |
| A visitor asking to be let in                                      | access request                   | sign-in request (signing in proves who you are)            |
| A project's image                                                  | project picture                  | icon, logo (for a project)                                 |
| A thread the person marked, or the quiet rule drew, under Done     | done                             | settled (as a label); Done on a close button               |
| A thread hidden from lists, nothing deleted                        | archived                         | hidden, closed                                             |
| A copy of a thread from one of its messages                        | fork                             | branch (that is git's)                                     |
| A thread copy, process or folder its owner left behind             | leftover                         | orphan, stray                                              |
| Copying a leftover's ignored files before it goes                  | keep a copy                      | rescue, recover (for this)                                 |
| A landing line that left the queue, its work not on main           | not landed                       | parked (for a landing)                                     |
| The person's no-disturb schedule                                   | quiet hours                      | quiet window                                               |
| Removing leftovers                                                 | clean-up (noun), clean up (verb) | cleanup (in prose)                                         |
| The text box where a person writes to a thread                     | composer                         | message box, input box, prompt box                         |
| A named arrangement of panels                                      | layout                           | arrangement, layout preset                                 |
| Someone using NOTREcode, in descriptions                           | person                           | user (in operation descriptions)                           |
| A comment on a pull request                                        | comment                          | remark                                                     |

One verb per action:

| Action                                                                       | Say                                        | Never                                             |
| ---------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------- |
| Take an item out of a list or a membership; the thing survives or comes back | Remove                                     | Forget, Unlink, Delete                            |
| Destroy the item itself, after an opt-in                                     | Delete ("Delete for good" beside a Remove) | Purge, Discard (as labels)                        |
| End a run or a turn                                                          | Stop                                       | Interrupt, Kill, End; Cancel only closes a dialog |
| Switch a plugin, server or trigger off and on                                | Disable, Enable                            | Turn off, Switch off, Cancel (a trigger)          |
| Prove who you are                                                            | Sign in, Sign out, sign-in                 | Log in, login (in labels and commands)            |
| Add a provider account                                                       | Add an account                             | Connect an account                                |
| Run a trigger once now                                                       | Run now                                    | Fire                                              |
| Try a failed action again                                                    | Retry                                      | Try again (on a button)                           |
| Change a title                                                               | Rename                                     | Edit title                                        |
| Install a newer NOTREcode or a newer tool                                    | Update                                     | Upgrade                                           |
| Put back a remembered settings value                                         | Revert                                     | Put back; Undo is the toast's immediate undo      |
| Go back to the default value                                                 | Reset to default                           | Back to the defaults                              |
| Turn off a simulator                                                         | Power off                                  | Stop (for a device)                               |
| Install a plugin                                                             | Install                                    | Add (for a plugin)                                |
| Stop hearing a thread                                                        | Unsubscribe                                | Stop (for a subscription)                         |

A word whose other sense belongs to someone else keeps it, with a qualifier wherever the bare word could mean either:
profile (settings, agent, provider CLI, browser, DSH), preset (plugin, agent), review (review, pull request review,
visual review), thread (a NOTREcode thread, a review thread on GitHub), session (sign-in, cloud, provider CLI), device
(paired device, simulator), server (NOTREcode, MCP, paired), and branch, checks, source, receipt, draft, board, task on
first use. Before the first release an operation id or command is renamed with its label; one that keeps the old word
names its reason in [plans/work/terminology.md](plans/work/terminology.md).

## Decision test

Ask before adding a feature or making an architectural decision:

1. Can it be replaced without modifying its consumers?
2. Can its behavior be extended without forking it?
3. Can humans, agents and automations use it through the same contract, on every channel?
4. Does it work locally without unnecessary infrastructure?
5. Can it take part in distributed and federated execution?
6. Does it recover safely from interruption where that matters?
7. Can it be selectively shared and permissioned?
8. Can it be inspected, tested and debugged, and is there proof it works?
9. Does it preserve or improve performance, and cost nothing when unused?
10. Does its complexity solve a real problem?
11. Does it create avoidable architectural debt?
12. Would a first-time user or agent succeed on instinct, and where not, does it say the one next step?
