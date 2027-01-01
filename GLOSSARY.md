# Glossary

A concept has one name everywhere a person or an agent reads it: panel and card titles, buttons, empty states, palette
rows, operation and field descriptions. A synonym makes two features out of one. Name a new concept here before the
first label ships; `tooling/tree-rules/test/tree-rules.test.ts` fails on any word in backticks in the **Never** column. Search
`keywords` may list synonyms, so a person typing the other word still finds the feature. Why: [PRINCIPLES.md § One word
per concept](PRINCIPLES.md#one-word-per-concept).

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
| Grey text after the caret that Tab takes into the message box     | suggestion                       | ghost text, autocomplete                                   |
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
| A look-only person's request to be let edit a thread               | ask to edit                      | request access, edit access                                |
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
| A newer version a plugin's author published, read but not taken    | the author's update              | —                                                          |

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
| The panel that gathers what plugins add for setup (MCP, Plugins)             | Customize                                  | —                                                 |
| Install a plugin                                                             | Install                                    | Add (for a plugin)                                |
| Stop hearing a thread                                                        | Unsubscribe                                | Stop (for a subscription)                         |

A word whose other sense belongs to someone else keeps it, with a qualifier wherever the bare word could mean either:
profile (settings, agent, provider CLI, browser, DSH), preset (plugin, agent), review (review, pull request review,
visual review), thread (a NOTREcode thread, a review thread on GitHub), session (sign-in, cloud, provider CLI), device
(paired device, simulator), server (NOTREcode, MCP, paired), and branch, checks, source, receipt, draft, board, task on
first use. Before the first release an operation id or command is renamed with its label; one that keeps the old word
names its reason in [plans/work/terminology.md](plans/work/terminology.md).
