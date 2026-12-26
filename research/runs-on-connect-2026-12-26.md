# Picking a machine that is not connected yet

Question: what should happen when a person picks one of their own machines for a new thread and the server is not running there?

| Finding                                                                                              | Source                                                                        | Verdict                                                 |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------- |
| Picking a host prepares it; nothing is installed by hand                                             | [VS Code Remote SSH](https://code.visualstudio.com/docs/remote/ssh)           | adopt                                                   |
| The status bar names the host while it connects                                                      | same page                                                                     | adopt, in the chip                                      |
| Progress is a separate notification far from the pick                                                | same page                                                                     | reject: one line under the chips                        |
| The version there is checked, and fetched if missing                                                 | [Zed](https://zed.dev/docs/remote-development)                                | adapt: the row says so before the click                 |
| Starts or reuses a server on loopback, makes the pairing code itself, stops only a server it started | t3code `docs/user/remote-access.md`, `packages/ssh/src/tunnel.ts` (6c0626ae6) | adopt, over the fleet connection                        |
| A policy decides which machines may be reached                                                       | [Tailscale SSH](https://tailscale.com/kb/1193/tailscale-ssh)                  | adapt: the limit is a machine setting, shown in the row |
| Connecting may start a stopped workspace                                                             | [Coder](https://coder.com/docs/user-guides/workspace-lifecycle/)              | adopt                                                   |
| One row that names the current stage                                                                 | [Coder pull request 30230](https://github.com/coder/coder/pull/30230)         | adopt                                                   |

Knowledge rounds: two models, twice. Taken: "keep this page open", one action on failure, a sign of life on long waits, grey rows reachable by keyboard.
Not taken: "Run now anyway" on a closed machine (the owner set the limit; it changes on the Fleet page), a time in the menu (from the pick to ready took 4.5 to 6.2 s in four starts between two scratch installations on one busy host; a real second machine is not measured), judging whether a draft is heavy (no reliable signal).
