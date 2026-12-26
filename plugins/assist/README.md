# @notrecode/assist

The host's side of a help session: a person on this machine lets someone else (and that person's agent) act on it, for a
while, inside a scope, with every call on the host's terminal and a stop key that revokes them.

The other pieces live elsewhere on purpose: pairing a device is `@notrecode/relay` (`devices.*`, `relay.serve`, and the
`link`/`code` pairing methods of `@notrecode/pairing`), the helper's own command is `notre join` in the CLI, and the
no-install one-liner is lane A3 of the help-link plan. This plugin is the **host's guard**: what a scope exposes, what the
host is asked, and what the host's log keeps.

An agent reads the open help sessions with `assist.list` (the `assist` built-in, on by default): whose, the scope, the
lifetime and the number of tools, never the credentials. It removes nothing, not even an ended session's file.

## What `notre get-help` does with it

1. **Consent, before anything dials.** The scope as verbs, the lifetime, the approval mode and the audit path are printed
   first; a piped run without `--yes` starts nothing, so EOF is never mistaken for agreement.
2. **A scoped, expiring device, with the method you chose.** `--method link` (default) mints a one-time link with
   `devices.pair { expose: AssistScopes.operations(scope), deviceTtlSeconds: minutes, confirm: true }`; `--method code`
   mints a `pairing.offer { method: 'code' }` door and the helper runs `notre join <code>`. Either way the helper only ever
   reaches the operations the scope lists, the device expires by itself, and nothing it calls runs before the host has
   compared the match code — with `code`, the owner's `pairing.decide` creates the device, so an unapproved code has
   nothing to admit.
3. **The match code.** The host prints the code both screens show and answers y/N. With `link`, `y` runs `devices.confirm`
   and `n` revokes the device; with `code`, `y` runs `pairing.decide { allow: true }` and `n` refuses the request, after
   which no device exists to revoke. Either way the session never opens on `n`.
4. **The live log.** Every call from that device becomes one terminal line (≤160 characters) and one JSONL record in
   `notre-get-help-<timestamp>.log`: `{at, caller, operation, verdict, detail}`. Verdicts are `read`, `approved`, `trusted`,
   `refused`, `unanswered`, `denied`.
5. **Per-command approval.** Reads (queries and subscriptions) run at once. Every mutation waits for `y` / `a` (always
   this session) / `n`, and 120 s without an answer refuses it.
6. **Stop.** `q` then Enter, or Ctrl-C: the device is revoked, the session ends, and the next call from the helper is
   refused. The audit file stays; nothing else does.

## Scopes

| Scope   | What the helper may reach                                                                                | The consent screen says                                                             |
| ------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `read`  | `fs.read`, `fs.glob`, `fs.grep`, `shell.output`, `workspace.root`, `processes.list`                      | reads files, searches them, reads shell output and lists processes; changes nothing |
| `files` | `read` plus `fs.write`, `fs.edit`, `fs.applyPatch`                                                       | reads files and creates, edits, moves or deletes files under the workspace root     |
| `shell` | `files` plus `shell.run`, `shell.kill`, `processes.logs/follow`, `processes.start/stop/restart/shutdown` | …your whole user account, not just this project                                     |

Reads are classified by the operation's own kind (`query`/`subscription`), not by an id list, so a new query in a family
is a read without touching this plugin. The guard is contributed only for the operations a scope can expose, never for
the whole registry. Process logs print environment dumps and tokens, so only `shell` grants them, and the consent screen lists every
operation the chosen scope grants.

**The default is `files`.** `notre get-help` without `--scope` lets the helper read and change files under the workspace
root, and every change still waits for your y. `shell` is never a default: it is used only when asked for explicitly
(`--scope shell`), and the consent screen prints a caution line saying the helper's commands run as you, not only edits
in this project. A stranger's one-liner should not hand over a shell.

## The helper's side (`notre assist`)

The same plugin holds the helper's half of the reverse direction: someone helps on a machine where nothing is installed.

1. **`notre assist` mints the invite on the helper's own relay.** `devices.pair { peer: true, expose: ['assist.deliver'] }`
   produces a single-use peer link (10 minutes); the command wraps it, the helper's name and the requested scope/lifetime
   in a `notre-invite-1:` blob and prints one shell line for the host:
   `curl` the `notre` asset for the host's `uname -s -m` into a temp dir, check it against the SHA256 **embedded in the line**
   (all four assets, since the helper cannot see the host's platform), run `notre get-help --join <blob> --temporary-home`,
   remove the temp directory. `--temporary-home` keeps the session's installation (config, keys, database) in a scoped
   temporary home deleted when the session ends; a host with NOTREcode installed that runs `notre get-help --join` itself
   keeps its own home. No install, no sudo, and a tampered download is refused instead of run
   (`plugins/assist/test/invite.test.ts` proves both outcomes against a local file server, and that the line's directory
   is gone afterwards).
2. **The host delivers its own pairing back.** `notre get-help --join` joins the peer link, mints the host's scoped
   `devices.pair { confirm: true }` link on whichever relay it has (the invite's when it has none) and calls
   `assist.deliver` on this plugin, which hands the link to the waiting `notre assist`. Both screens then show one match
   code, which the host compares exactly as with `notre join`.
3. **What the helper keeps is one 0600 file per session**, under `<home>/assist`: the device credentials the pairing handed
   over, the granted scope, the lifetime and the host's tool list. It is never printed, never in the config, written with
   mode 0600 in a 0700 directory, and removed when the session process ends (or pruned by `notre assist list` once its
   device expiry passed). `notre assist list` shows the live sessions without either secret.
4. **`notre assist mcp <session>`** serves exactly that tool list as an MCP server on stdin/stdout, each call over the
   session's device credentials with `invokeById`: an operation the host did not grant is not listed, and the host's
   refusal (its `n`, a scope the transport refuses, a revoked device) reaches the MCP client as an error result.

`assist.deliver` states who may call it: a paired device of this installation (the host an invite was handed to), never a
local caller; an invite delivers once. `plugins/assist/test/invite-plugin.test.ts` covers both refusals and
`plugins/assist/test/assist-cli.system.test.ts` drives the whole flow through two CLI processes and a real relay.

## What it is not

- **No operation.** There is nothing to expose: `notre get-help` owns the lifecycle, and the helper's agent calls the host's
  ordinary operations through the relay transport.
- **No store, no service.** The session is a value (`makeAssistSession`) that `notre get-help` creates and drives; tests drive
  the same value without a relay or a terminal.
- **No permissions change.** The guard only acts on the `did:key` the host admitted; the local person, their agents and
  other installations pass through untouched. `--trust-session` answers `a` up front and still logs every call.

## Test

```
pnpm exec vitest run plugins/assist
pnpm exec vitest run plugins/assist/test/get-help-cli.system.test.ts
```

`plugins/assist/test/session.test.ts` is the proof of the four rules, against a real tools-core kernel and workspace:
consent refused runs nothing; a read runs, is logged and never asks; a write parks until the host answers, and `n` leaves
no file behind; `a` stops asking; a different caller (the host's own agent) is neither asked nor logged; an ended session
refuses everything; an unanswered change times out. `scopes.test.ts` proves the scopes nest and stay off the registry;
`audit.test.ts` proves the 160-character line, the JSONL record and the append.

`plugins/assist/test/get-help-cli.system.test.ts` drives the command itself against a loopback relay and a real paired device: the
printed link, the match code both screens show, a read logged without asking, a write parked until the host answers, `q`
revoking the device with the next connection refused. It also pins that a closed terminal (EOF) admits nothing before the
code is compared and stops a live session like `q`, and drives `--method code` end to end with a second installation
running `notre join`: no device while the request waits, one code on both screens, and one confirmed device after the
approval. The recorded sample is `plugins/assist/artifacts/get-help.txt`.
