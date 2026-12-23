# @notrecode/agent-browser

A browser per thread. One thread gets one Chromium, in a process this installation starts and a profile this
installation made, that agents inspect (`browser.snapshot`, `browser.screenshot`, `browser.console`,
`browser.network`) and drive (`browser.navigate`, `browser.click`, `browser.fill`), and that `browser.close` ends. The
page is read as roles, names and refs (`g<generation>e<n>`), so an agent acts on what a snapshot saw rather than on a
selector it guessed.

Off by default (`plugins.builtin.agent-browser.enabled`, `notre plugins enable agent-browser`): a browser is a process
and machine time this installation chooses to spend, and the isolation the plan owes (OS sandbox, egress and portal
grants) is not proven yet. The nine operations reach agents, MCP, the CLI and the palette from one declaration, and
archiving or purging a thread closes its browser and removes its profile.

It never falls back to the browser you are signed into: the profile is a fresh directory under the system temp
directory (or `profileRoot`), and a browser it cannot start is a refusal that names the fix. Navigating off loopback
asks a person first (`Verdict.ask`): leaving this machine is a decision, never a default.

The browser runs in a child, `src/sidecar.ts`: a checkout starts that file, an installed `notre` starts itself again as
`notre __browser-sidecar <profile>`. Both load `playwright-core` when the first page opens, and an ended child refuses the
call at once with its last line of stderr.

## Operations

1. `browser.navigate` — open a URL in the thread's browser; `notre browser navigate <thread> <url>`. Off loopback asks a
   person.
2. `browser.snapshot` — the page as `{generation, url, title, nodes}`, one `{ref, role, name}` per element, bounded at
   200 nodes and 160 characters per name. A ref belongs to the snapshot that minted it.
3. `browser.click` / `browser.fill` — act on one ref of the latest snapshot; a stale ref is refused with "take a new
   snapshot".
4. `browser.screenshot` — the page as a base64 PNG.
5. `browser.console` / `browser.network` — the bounded console messages (100) and request metadata (100, never a
   body).
6. `browser.status` — whether the thread has a browser running, read without starting one: the panel asks it before
   it captures, so opening the panel never launches a Chromium.
7. `browser.close` — end the browser and remove its profile; archiving or purging the thread does the same.

## Settings

1. `agent-browser.adapter`: the engine the sidecar drives. One adapter today: `playwright`.
2. `agent-browser.profileRoot`: the directory the per-thread profiles are made in. System temp by default; a directory
   of a browser people sign in to is refused.

## Design: the Thread browser panel

The page reads as a window, after Browserbase's live session view and Playwright's trace viewer: the thread's title as
the heading, Refresh / Take over / Close as header actions, the page title as a tab, an Agent driving / You are driving
chip, the URL in an address bar, the frame under it and its capture time. A browser on `about:blank`, a closed panel and
the plugin switched off are empty states naming their next step. No action timeline yet: nothing records the agent's
browser actions.
