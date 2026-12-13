# Which browser bridge an outside agent should use

**Research, 2026-11-29.** Answers WebMCP chunk 3 (the retired webmcp-research plan) "evaluate
existing `page.call`, Chrome DevTools MCP and MCP-B against pinned native/polyfill versions" and evidentiality row WM1 in
[plans/17](../17-verification-debt.md). Everything below is a command on this Mac and its
output; the verdict table is **proposed to the owner, not applied**.

## What was run

| Piece               | Exact version                                                                          |
| ------------------- | -------------------------------------------------------------------------------------- |
| Browser             | `Google Chrome 155.0.8059.85` (`…/Google Chrome --version`), scratch `--user-data-dir`   |
| Native WebMCP API   | present with `--enable-blink-features=WebMCP`: `document.modelContext` is an object with `registerTool`, `getTools`, `executeTool`; `navigator.modelContext` is `undefined` |
| Bridge under test   | `chrome-devtools-mcp` **1.9.0**, already cached at `~/.npm/_npx/8125ebe10bdf1a44`; the server reports `Update available: 1.9.0 -> 1.14.0` and that update was **not** fetched (npx-free rule) |
| Polyfill            | `@mcp-b/global` **6.2.0** (`plugins/webmcp/node_modules/@mcp-b/global/package.json`)      |
| Page                | verification scratch instance: `node verification/src/scratch/main.ts up` → web `http://127.0.0.1:59684`, transport `ws://127.0.0.1:59683`, scripted model, own home |

Deviation from the order, with the reason: it says "a scratch `notre serve` page", and `notre serve` serves no page (the
`verify-notrecode` skill, §3), so the scratch instance that owns both the page and the kernel was used instead. The human
pairing step was performed through the bridge's own real CDP click (`click` on the `Pair WebMCP` button uid from
`take_snapshot`) — that substitution is itself finding F4, not a shortcut around it.

The bridge was driven from a stdio MCP client script, launched as
`chrome-devtools-mcp --browserUrl http://127.0.0.1:59222 --categoryExperimentalWebmcp=true --no-page-id-routing`.
`initialize` answered `{"name":"chrome_devtools","title":"Chrome DevTools MCP server","version":"1.9.0"}` and
`tools/list` answered **31** tools, including `list_webmcp_tools[experimentalWebmcp]`,
`execute_webmcp_tool[experimentalWebmcp]`, `evaluate_script[debugging]`, `click[input]`, `take_snapshot[debugging]`,
`list_network_requests[network]`, `upload_file[input]`, `take_heapsnapshot[memory]`.

## Measurements

| #   | Command (abridged) | Output |
| --- | --- | --- |
| 1   | `evaluate_script` on the freshly loaded page, before pairing | `{"modelContext":"object","registerTool":"function","getTools":"function","executeTool":"function","navigatorModelContext":"undefined","polyfillSwitch":null,"registered":[]}` |
| 2   | `list_webmcp_tools` (default page) | `## WebMCP tools` / `No WebMCP tools available.` |
| 3   | `click` uid of `Pair WebMCP` → strip | `Successfully clicked on the element`; `#webmcp-pairing-id` rendered, 36 hex chars |
| 4   | `getTools()` after pairing, switch off | `{"registeredAfterPair":[]}`; `list_webmcp_tools` still `No WebMCP tools available.`; `execute_webmcp_tool page.state` → `Error: Tool page.state not found` |
| 5   | `localStorage['notrecode.webmcp.polyfill']='mcp-b'` + reload + pair + `getTools()` | `{"switch":"mcp-b","beforeAnyList":0}` — still no tools registered |
| 6   | `notre page tools --remote-url http://127.0.0.1:59683 --pairing <id>` | exit 0, **58** tools: 25 `page.*` (`page.state`, `page.layout.open`, `page.composer.type`, …) and 33 operation tools (`inbox.list`, `messages.list`, `messages.send`, `threads.create`, `tools.call`, …); `page.approval.approve` is absent |
| 7   | `getTools()` right after that list | `{"switch":"mcp-b","count":58,"first":["inbox.list","messages.list","messages.send","page.composer.removeattachment",…]}` |
| 8   | `list_webmcp_tools` now | 58 entries, each with `description`, full `inputSchema` and `annotations={"readOnly":…,"untrustedContent":…,"consequential":…}` |
| 9   | `execute_webmcp_tool page.state` / `page.layout.open` / `inbox.list` / `messages.send` | MCP result `isError=false`, `{"status":"Completed","output":{"content":[{"type":"text","text":"WebMCP cannot authenticate a native callback. Pair this tab and call it through notre page."}],"isError":true}}` — every call, both page tools and operation tools |
| 10  | `notre page call page.state` | exit 0, the frame: `"revision": 3`, `"connection": "connected"`, the layout groups and panels |
| 11  | `notre page call page.layout.open --input '{"kind":"settings"}'` | exit 0, `"revision": 4` and a new `{"id":"p5","kind":"settings"}` panel in group `g1` — the page really changed |
| 12  | `notre page call page.layout.reset` (no `confirm`) | exit 2, `error: page.call input is not valid: Missing key at ["confirm"]`, with the pairing hint |
| 13  | `evaluate_script` reading `meta[name=notrecode-token]` | the attribute's value, i.e. the tab's own credential, readable by the bridge; recorded here by length only, never by value |
| 14  | `notre page tools` / `page call` with a 0-char pairing | exit 2, `Expected a string matching the RegExp ^[a-f0-9-]{36}$` — the id is validated before any CDP call |

## Findings

**F1. A default notrecode page registers nothing on `document.modelContext`.** Measurements 1, 2, 4: `getTools()` answers
`[]` before pairing, after pairing, and `list_webmcp_tools` answers "No WebMCP tools available." even though the native
API is present. Source: [`page-agent.ts`](../../apps/web/src/web/page-agent.ts#L73) returns a context only when
`localStorage['notrecode.webmcp.polyfill'] === 'mcp-b'`, and
[`makeRegistry`](../../plugins/webmcp/src/bridge.ts#L208) is the only `registerTool` caller in the product. Consequence:
a native in-browser agent (Chrome's built-in agent, edge of an origin trial) discovers nothing today. The
[plugin README](../../plugins/webmcp/README.md) first paragraph ("a paired browser tab registers one tool per exposed
operation and per page action on `document.modelContext`") states more than this machine does.

**F2. With the polyfill switch on, discovery works and invocation is refused by design.** Measurements 5, 7, 8, 9: the
registry fills only when a `page.tools` list runs (the sync happens in the `List` dispatch,
[`page-agent.ts:204`](../../apps/web/src/web/page-agent.ts#L204)), then names, schemas and annotations are all visible;
every `execute_webmcp_tool` returns the diagnostic refusal
([`bridge.ts:227`](../../plugins/webmcp/src/bridge.ts#L227)) because a native callback cannot carry the caller's
session. So a bridge can describe the page's surface but cannot act on it.

**F3. `notre page` is the only bridge that executes.** Measurements 6, 10, 11, 12: the same 58 tools, a real frame, a real
layout change, and a destructive tool refused without its `confirm` — all after a human pairing id, with the per-call
re-checks the plugin README describes.

**F4. A CDP-holding agent is not gated by the pairing at all.** Measurement 3 plus 13: the bridge clicked `Pair WebMCP`
through real CDP input and read the tab's `notrecode-token`. The pairing's "a person clicks it" property therefore holds
against a CLI caller and does **not** hold against anything already inside the browser. In practice a DevTools MCP
holder needs no `@admin` grant, no pairing id and no `confirm` to type into the composer, click `Send`, or
run arbitrary same-origin JavaScript; those are exactly the decisions
[`shell-actions.ts`](../../apps/web/src/web/shell-actions.ts) and the channel's consent filter keep away from
`page.call`.

**F5. Completion semantics differ.** Measurement 9 returns `status: "Completed"` with a refusal nested inside the
payload, so a model reading only `isError` sees success. Measurement 10 returns a typed frame with a `revision` an agent
can assert on, which is what `page.wait` is built on.

**F6. Setup cost.** Bridge: an MCP client plus a Chrome with remote debugging and the WebMCP blink feature (a cached
package is enough; no network, but the cached 1.9.0 is behind 1.14.0). notrecode side: one `Pair WebMCP` click, one 36-char
id, `--remote-url` pointed at the transport, `--admin` on the credential that calls.

## Decision table (proposed to the owner, not applied)

| Item | Status | Why, from the measurements |
| --- | --- | --- |
| `notre page tools` / `page.call` as the single bridge for a notrecode tab | `PREFERRED` | The only path that both lists (58 tools, M6) and executes (M10–M12), keeps the human pairing, re-checks the caller against the tab, and refuses a decision tool without a person. Its gap is the one F1 shows: it never feeds the native registry. |
| Chrome DevTools MCP as the agent's page-tool bridge | `REJECTED` | Its WebMCP category can list the page's tools (M8) and can execute none of them (M9); when it does work, it works by holding full CDP, which reads the tab's credential (M13) and performs the pairing click itself (M3), so it widens authority rather than narrowing it to page tools. Keep it as a debugging and accessibility-snapshot tool per the candidate design §3, not as the page channel. |
| Registering the page's tools on `document.modelContext` for native agents, as the README describes | `REJECTED` (as documented) | M1/M2/M4: nothing is registered on a default page; a native callback cannot authenticate a session, and the stub that eventually registers refuses every call (M9). Either the README narrows its claim or a native path that can authenticate is designed first. |
| MCP-B relay (`@mcp-b/webmcp-local-relay`) as a comparison | `DEFERRED` | Not measurable on this machine without a fetch: only `@mcp-b/global` 6.2.0 is in the offline store and no `*local-relay*` package exists under the workspace or the npx cache. Its default `--widget-origin` is `*`, and it needs the page to load an embed or equivalent injection. |
| A narrow "page channel only" mode for a browser bridge (list/call page tools, no evaluate/click/network) | `CANDIDATE` | The measurements show the choice is not "WebMCP vs CDP" but "typed page tools vs arbitrary CDP". A bridge that exposed only `list_webmcp_tools` + `execute_webmcp_tool` and refused `evaluate_script`/`click`/`fill` would keep F4's hole closed; not built, not measured. |
| Driving the paired tab from the CLI in tests, as today (`apps/cli/test/page-cli.system.test.ts`) | `PREFERRED` (unchanged) | M6/M10–M12 are its exact shape, with Playwright clicking the pairing; no product change needed for the no-Playwright goal. |

## Still unverified

1. Chrome's own built-in agent under an origin trial token was not driven; only the page-side registry state it would
   read was measured (F1).
2. MCP-B's relay and extension path: no package offline (F4 row above), so its authority and setup are unmeasured.
3. Chrome only. Edge 150 has a trial; Firefox and Safari have no implementation.
4. The 1.9.0 cache is behind 1.14.0; whether the newer release changes `execute_webmcp_tool` semantics was not checked.
5. A real origin trial page (no blink flag) was not tried; every measurement above used
   `--enable-blink-features=WebMCP`.

## Reproduce

```sh
node verification/src/scratch/main.ts up --evidence /tmp/m20/evidence   # prints web + transport URLs
"~/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --user-data-dir=/tmp/m20/chrome-profile --remote-debugging-port=59222 \
  --enable-blink-features=WebMCP about:blank                            # scratch profile only, never the real one
~/.npm/_npx/8125ebe10bdf1a44/node_modules/.bin/chrome-devtools-mcp \
  --browserUrl http://127.0.0.1:59222 --categoryExperimentalWebmcp=true --no-page-id-routing
# MCP: navigate_page → take_snapshot → click "Pair WebMCP" → list_webmcp_tools → execute_webmcp_tool page.state
NOTRECODE_SECRET_WEB_DEV_TOKEN=<meta notrecode-token> NOTRECODE_HOME=<the scratch home> \
  node apps/cli/src/main.ts page tools --remote-url http://127.0.0.1:59683 --pairing <id from the strip>
node verification/src/scratch/main.ts down
```
