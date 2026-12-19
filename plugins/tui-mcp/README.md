# @notrecode/tui-mcp

Agents inspect and drive a running terminal: a paired `notre tui` registers the actions its own keys and palette already run, and `tui.tools` / `tui.call` (the agent tool, the MCP tool, `notre tui tools` / `notre tui call`) reach them — the terminal counterpart of [`@notrecode/webmcp`](../webmcp/README.md). Built-in (`tui`), on by default: setup does no I/O and starts no fiber, and a terminal that never opens pays one operation call it never gets.

## The authority model

1. **A terminal pairs itself.** `notre tui` opens `tui.pair { _tag: 'Open' }` on its own authenticated connection and gets a random pairing id (a UUID, never derived from a title, a pid, a tty or a port) with five minutes to live. Only that exact connection — the same session, or the same transport source and connection — can follow (`tui.offers`), claim, finish or revoke it, and only a human principal without `onBehalfOf` may open one: an agent asks to drive a terminal, it never becomes one. At most eight terminals pair at once, one request is in flight per terminal, and a terminal that does not answer in ten seconds fails the call instead of hanging it. The status line shows the first eight characters and that prefix names the lease: it resolves while exactly one live lease carries it, a full id always does, and every answer hands the full id back.
2. **Every call re-checks.** Before listing, before calling and after the terminal answers, the channel asks the live transport session for the operation: still authenticated, still inside the credential ceiling, and the same principal, scope, owner flag and grant the terminal paired with. A caller whose ceiling differs is refused outright instead of silently narrowed. Leases die with their connection, on revocation (`Close`, the status-line chip or the palette's "Revoke the terminal pairing" row), on expiry and on a kernel generation change.
3. **Decisions stay human.** The registry declares eleven actions — `tui.screen.open`, `tui.screen.close`, `tui.screen.filter`, `tui.thread.select`, `tui.thread.rename`, `tui.thread.archive`, `tui.thread.restore`, `tui.frame.read`, `tui.composer.type`, `tui.palette.run`, `tui.panes.set` — and nothing that decides. Rename opens the form and waits for the person's title; archive and restore act on the row a caller names, and both are reversible. A screen is never a dead end: `tui.screen.close` sends the Escape key's own Message, so the caller that opened a screen closes it and the composer comes back, and `tui.screen.filter` narrows the open screen by a query through the same read `/` starts, leaving the line to the screen's keys so a caller can act on the rows it kept. The composer types without sending, and the palette rows `approve`, `reject`, `steer-now`, `interrupt`, `quit` and `pairing` are refused by name. The channel refuses a decision again on its own side: the kernel's `approval` flag (`runs.approve`, `reviews.accept`, `agent.plan.approve`, hooks, compositions, pairing), the few consent decisions that still do not carry it (`runs.reject`, `reviews.reject`, `reviews.requestChanges`, `questions.answer`), and any action whose name decides or sends (`plugins/tui-mcp/src/policy.ts`), so a terminal that declares `tui.approve` smuggles nothing. `tui.call` also refuses the channel's own control plane.
4. **Reading is untrusted.** The frame an action answers with is the person's screen as text (`tui.frame.read`, and the frame redrawn after any dispatch), never a draft, a model field or a token; it is capped at 65 536 chars, tool catalogs at 64 entries, and every action that changes the terminal is `consequential`.

## How it works

| Piece                                                                                                                                                                                           | Where                                                                                                                                    | Loaded                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| The lease, listing and calling: `tui.pair`, `tui.tools`, `tui.call`                                                                                                                             | `src/contracts.ts`, `src/channel.ts`, `src/policy.ts`                                                                                    | server, when the plugin is on    |
| Built-in `tui-mcp`: the operations, the `@admin` exposure and `tui-mcp.pairing`                                                                                                                 | `src/builtin.ts`, the contracts' `exposure`                                                                                              | server, on by default            |
| The actions a paired agent may take, declared once as data next to the Messages they send                                                                                                       | `apps/tui/src/app/actions.ts` (`TuiActions`)                                                                                             | the terminal, in its own process |
| The terminal's half: open and close the lease, follow `tui.offers`, claim and answer one request at a time                                                                                      | `src/terminal.ts` (`@notrecode/tui-mcp/terminal`: `TerminalPairing.openLease`, `.closeLease`, `.loop`), run by `apps/tui/src/runtime.ts` | one fiber per live lease         |
| The pairing chip in the status line, the palette's revoke row, `PairOpen` / `PairClose` (still in the shell: the lease is this terminal's own state, and the TUI has no plugin-module hook yet) | `apps/tui/src/app/{view,lists,commands,update,model}.ts`                                                                                 | with the terminal                |
| `notre tui tools` / `notre tui call` (`--pairing`, `--input`, `--remote`/`--remote-url`/`--server`)                                                                                             | `apps/cli/src/exposed/` (generated from the exposure)                                                                                    | CLI                              |

**Single declaration.** Each action is one `dispatchAction` — name, title, description, input Schema and the Msgs a key press would send — or one `readAction` (no input, the frame's text). `TuiActions.describe()` is what `tui.tools` reports, with each input's JSON Schema; `TuiActions.of(name)` is what a claim runs, through the same `applyMessage` a key uses, so an action and a keystroke cannot drift. The screen list is `ScreenRegistry.entries(model)` (the registry the palette reads), the thread list the sidebar already holds, and the palette rows `Lists.palette(model, '')`: a request for a screen, thread or row this terminal does not offer is refused by name, never invented.

**Status line.** The chip reads `pair <first 8 of the id>`, is clickable, and the palette row "Revoke the terminal pairing" does the same from the keyboard. A new generation clears the chip and re-pairs when the terminal had one; quitting closes the lease explicitly instead of waiting five minutes.

**Replay and capture.** A lease is live state, so a recording excludes `tui.pair` and the `Paired` / `PairEnded` witnesses, an archive answers its terminal a fixed lease through `tui.pair`'s own output Schema, and captured frames mask the random id (`pair <lease>`) so a replay compares byte for byte (`apps/tui/src/replay/`).

**Exposure.** `tui.pair`, `tui.tools` and `tui.call` are `@admin`: a default, `@ui` or guest credential cannot pair with, read or drive a terminal. `tui-mcp.pairing: false` makes `tui.pair` fail with the `notre config set` command that turns it back on.

## Driving a paired terminal from the CLI and agents

```sh
# In the terminal you mean, read the id off the status line (pair 1a2b3c4d, full id from the chip's tooltip).
notre tui tools --pairing <pairing-id>                          # what that terminal offers
notre tui call tui.frame.read --pairing <pairing-id>            # what the person sees now
notre tui call tui.screen.open --pairing <pairing-id> --input '{"screen":"usage"}'
notre tui call tui.screen.close --pairing <pairing-id>         # Escape: back to the thread under it
notre tui call tui.screen.filter --pairing <pairing-id> --input '{"screen":"memory","query":"invoice"}'
notre tui call tui.thread.select --pairing <pairing-id> --input '{"thread":null}'
notre tui call tui.thread.archive --pairing <pairing-id> --input '{"thread":"<thread-id>"}'
notre tui call tui.composer.type --pairing <pairing-id> --input '{"text":"run the focused tests"}'
notre tui call tui.palette.run --pairing <pairing-id> --input '{"action":"inbox"}'
notre tui tools --remote --pairing <pairing-id>                 # a terminal on a server
```

1. **One implementation, every channel.** `tui.tools` and `tui.call` are operations exposed with `exposeTools`: the same calls are the generated `notre tui` verbs, the agent tools, the MCP tools and web palette actions. `--input` is one JSON object (`-` reads stdin), `{}` when omitted; reaching a server's terminal needs an authenticated server (`--remote`, `--remote-url` or `--server`) and the exact pairing id.
2. **A refusal is a failure.** A decision, a screen or thread this terminal does not offer, an unknown action, an expired or revoked lease, a different principal: `tui.call` fails with the terminal's or the channel's own text and a hint, and the CLI exits non-zero.
3. **Revoke, expire, reconnect.** Revoke from the chip or the palette, quit `notre tui`, change the plugin generation or let the five minutes pass: the lease is gone, and the next call says to pair again.

## Tests

1. `test/pairing.test.ts` (unit): the policy refusing decisions, consent decisions and deciding names, and the channel's own control plane; pairing a person's own terminal, exact-id lookup, the same-connection rule, revocation, expiry (TestClock), a generation change, the eight-terminal bound, pairing switched off; an agent principal refused, a narrowed credential refused, a caller whose principal differs refused; `tui.tools` hiding what decides, and `tui.call` running an action, refusing a decision and refusing the control plane.
2. `plugins/tui-mcp/test/actions.test.ts` (unit): the declared actions with one read; opening a screen the connection offers and refusing one it does not; selecting a listed thread and refusing an unlisted one; typing without sending; running a palette row and refusing the deciding ones; reading the frame and refusing an input that does not match its Schema, with text instead of a throw.
3. `plugins/tui-mcp/test/pairing.test.ts` (system, scratch home): the chip appears with the lease, a generation replaces it and the palette revokes it; and an agent — another connection with the same grant — lists the actions, reads the frame, opens a screen for real in the terminal, and is refused for what a person decides.
4. `plugins/replay/test/replay*.test.ts` and the regenerated fixtures: `maskLease`, the recorded session without `tui.pair`, and the archived chip.
5. `packages/runtime/test/exposure-groups.test.ts`: `tui.pair`, `tui.tools` and `tui.call` need `@admin`.

## Open

1. **No real terminal is driven over a PTY in a test**: what is proven is a `notre tui` runtime driven in-process (and a connected one, through its own connection). A PTY run that pairs and shows the chip is verification debt.
2. **A frame's text is what fits the cell grid**: a scrolled-off line or a collapsed panel is not in the answer, and `tui.frame.read` has no paging. Reading a screen means opening it first.
3. **The composer types only.** Sending stays the person's Enter, by design; `tui.palette.run` cannot reach a row that approves, rejects, steers, interrupts or quits.
4. **No CLI artifact is recorded yet** (`apps/cli/artifacts/tui-*`): the `features.json` surfaces claim tests, not a recorded run.
