# @notrecode/cloud-sessions

`cloud.preview` says what starting a Codex cloud or Claude Code cloud session from a folder would do, before anything is started: the commit it would work on, what would leave this machine, which accounts have a plan the provider lists, and what each official CLI can do. **It starts nothing, uploads nothing and asks no provider anything.**

An experiment, **off by default**: `notre plugins enable cloud-sessions`. It also keeps the record of cloud sessions (`cloud.sessions`). Codex starts and follow-ups require personal confirmation. Only synthetic sessions have been tested.

## Operations

| Operation        | Kind     | Exposed                     | Notes                                                                                                                                             |
| ---------------- | -------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cloud.preview`  | query    | tool, MCP, `notre`, palette | `path` (default: the thread's workspace), `provider` (`codex` or `claude`, default both) → `{ code, providers }`; fails with `CloudPreviewFailed` |
| `cloud.sessions` | query    | tool, MCP, `notre`, palette | `limit` → the recorded sessions, newest first, each with `canSend` and one next step; for the owner of the installation; asks no provider         |
| `cloud.add`      | mutation | owner, from the UI and CLI  | `session` (`session_…`, `cse_…` or its `claude.ai/code` link), `account`, `path` → records a Claude Code session a person started; sends nothing  |
| `cloud.check`    | mutation | the same, a person only     | `session`, `found` (`running`, `ended`, `not-there`): what a person saw at the provider. It sends nothing                                         |
| `cloud.start`    | mutation | person confirms             | Preview a Codex turn and follow it with `--confirm`                                                                                               |
| `cloud.send`     | mutation | person confirms             | Follow up on the same account and remote thread (Codex), or queue a message to a Claude Code session with `--confirm`                             |
| `cloud.stop`     | mutation | owner                       | Request a stop and wait for evidence of the outcome (Codex); a Claude Code session is stopped on its page                                         |

## Starting Codex

Run `notre cloud start "<message>" --environment <id> --path <absolute-clone-path>` to preview the account, GitHub repository, branch and commit. Use a clean clone outside jj. Codex chooses the actual checkout from the published environment. The CLI cannot independently verify its mapping or GitHub App access.

Check that access in Codex once and add `--verified-access owner/repository` on the first confirmed start for that repository, environment and account. A new commit needs no new access confirmation. Remove an entry from **Settings → Cloud sessions → Verified access** to forget it, or reset the list to forget all entries.

Every message still requires `--confirm`. Before starting, Git reads the live branch tip from origin without a password prompt. A mismatch, missing branch or failed read stops the start. The CLI receives the message over stdin in a disposable empty folder. Usage counts against the selected account.

Keep the command open to follow the turn. Use `notre cloud sessions` to see the result and `notre cloud send <id> "<message>"` to preview a follow-up. Add `--confirm` to send. From another terminal, `notre cloud stop <id>` requests an stop.

## Claude Code sessions

Start the session on claude.ai/code yourself, then record it here: `notre cloud add <session id or link>`. Add `--account <id>` when more than one Claude account is turned on, and `--path <absolute checkout>` to record the repository's origin, branch and commit from a local checkout. Adding contacts no provider and sends nothing; adding a session that is already recorded returns that one.

`notre cloud send <id> "<message>"` previews the message; add `--confirm` to queue it with `claude -p --cloud <session>`. The message goes in on stdin, from an empty disposable folder, under the account's own sign-in only. Claude Code answers when the message is queued, not when it is done, so the session shows **queued** and nothing says what the session does with it. The session's page shows that. A message whose answer never came within a minute is **unsure**, and nothing sends it again by itself.

Claude Code cannot be stopped from here: `notre cloud stop` names the session's page. To bring a session back to a local checkout, the next step says to run `claude --teleport <session>` in a clean checkout of the same repository, signed in as the same account, once the session has pushed its branch.

## What it reads

1. The folder through `git`, because both CLIs do. "On the remote" means at the last fetch: nothing is fetched. A jj workspace git cannot see is refused with the folder to pass instead.
2. Files and branches by name only. A name like `.env`, `server.pem` or `prod.tfvars` is flagged; no content is read. A key deleted in an older commit is not looked for, and the answer says so.
3. The address of `origin` as server address and repository, without the account name or token it may hold.
4. `harness.versions` (which runs `<cli> --version`) and `accounts.list` (stored state). When one is off or closed to the caller, the answer is "unknown" with the reason.

The owner, acting for themselves, names any folder. Everyone else, an agent or an MCP client included, reads inside the workspace only, and not at all when the repository is larger than that workspace.

Lists show 50 names at most, with the total and how many are left out.

## What Claude Code may upload

A plain `claude --cloud` can upload a copy of the repository, with the history of all branches ([Anthropic's page](https://code.claude.com/docs/en/claude-code-on-the-web)):

| Folder          | `upload`        | Why                                                                  |
| --------------- | --------------- | -------------------------------------------------------------------- |
| No remote       | `yes`           | Nothing to clone from                                                |
| `github.com`    | `maybe`         | When the Claude GitHub App has no access, which is not readable here |
| Another machine | `only-if-asked` | Needs `CCR_FORCE_BUNDLE=1`                                           |
| No commit       | `no`            | Nothing to work on                                                   |

`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` before the command stops the upload ([documented](https://code.claude.com/docs/en/env-vars)); every command shown here carries it.

## The record of a session

One row per session: provider, account, the provider's session id, the id of a doubtful message, environment, the code it started from, thread and run here. It is saved before the official CLI starts, and the session id as soon as the CLI prints it.

| State                            | What is proven                                                                               |
| -------------------------------- | -------------------------------------------------------------------------------------------- |
| `sending`, `running`             | The CLI was handed the message; the provider began the turn                                  |
| `queued`                         | The provider took the last message into its queue; nothing here follows what it does with it |
| `unsure`                         | The message may or may not have arrived. Both ids are kept                                   |
| `unfollowed`                     | The turn began, and nothing here follows it any more                                         |
| `waiting`                        | The session asks a person something                                                          |
| `stop-asked`                     | A stop was asked and nobody confirmed it                                                     |
| `finished`, `failed`, `not-sent` | The last turn is over, or its message never left. Only these take another message            |

A Claude Code session moves between `unfollowed`, `queued`, `unsure`, `failed` and `not-sent`; it has no `finished`, because Claude Code does not report one here.

1. **Nothing is sent again by itself**, after a restart either. An `unsure` session offers one action: open it at the provider, then `notre cloud check <session> --found <running|ended|not-there>`.
2. **The account stays with the session.** Missing, signed out or disabled, it stops the next message and the next step says so. No other account is used.
3. **A restart** is noticed by time, not by a start-up, because a `notre` command and the server share the database: a follower renews a 60 second lease, and a session whose lease ran out is `unsure` or `unfollowed`.
4. **Tokens** Codex reports as zero for a cloud turn (openai/codex#68605) are shown as unknown.

The reader of Codex's lines is the one local Codex turns use (`@notrecode/agent-runtime-contracts/codex-lines`). The cloud failures it knows come from the public source at rust-v0.180.0; an end it does not know is `unsure` or `unfollowed`, never `failed`.
