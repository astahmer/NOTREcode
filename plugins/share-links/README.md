# @notrecode/share-links

Read-only public links to a thread (VISION §5.13): one token, an optional passphrase and expiry, and a plain server-rendered
page at `/share/<token>` that anyone with the link can read without a notrecode account. Adapted from
[`@dshfiles/thread-share`](https://github.com/astahmer/dshfiles/tree/main/plugins/%40dshfiles/thread-share) (MIT) — the
README's behavior spec, ported onto operations; the tunnel (cloudflared / Tailscale Funnel) is a follow-up.

Off by default: publishing a thread outside the installation is opt-in (`notre plugins enable share-links`), and nothing is
ever shared automatically.

## What is shared, and what never is

1. **Text only.** A message contributes its `Text` parts. `include: 'text-and-tool-names'` (off by default) adds one
   `used tool <name>` line per tool call. Tool **input**, tool **output**, `AttachmentRef` and `Extension` parts are
   dropped before the page is built, not redacted afterwards.
2. **Best effort redaction** of what text does reach the page: `redactText` from `@notrecode/runtime-contracts/text` (9 credential
   shapes, `Bearer …`, `key=value` assignments, tokenized URLs) and then `/Users/<name>` and `/home/<name>` become `~`.
   **Review a thread before sharing it**: redaction misses paraphrased secrets, internal hostnames and anything a model
   wrote down from memory.
3. Each message is clipped to `maxChars` (8 000 by default) and a page shows at most `maxMessages` (200).
4. A `live` link reads the thread each time it is opened, as the person who created it (their `threads.get` and
   `messages.list` access decides; lost access is the same 404 as a revoked link). A `snapshot` link renders the entries
   frozen at creation, and revoking it deletes those entries. A snapshot page also reads the thread as its creator
   (`threads.get` only): a purged thread, or one the creator can no longer read, is the same 404 as a revoked link.

## Publish a part of a thread (multiplayer M23, D60–D64)

A snapshot need not be the whole thread. `shareLinks.create` takes a `scope` and `hidden` (both snapshot only, D62):

1. **`{ kind: 'whole' }`** (the default), **`{ kind: 'range', fromSeq, toSeq }`** (message seqs, both ends kept) or
   **`{ kind: 'summary', text }`**, an edited summary that is redacted again on the server and served as one entry
   labelled `AI summary, edited by <name>` (D63).
2. **`hidden`**: seqs left off the page. Nothing published later joins it, and editing the thread changes nothing on a
   page already made: there is no live range.
3. **`shareLinks.preview`** returns exactly the entries the page would serve, after the same redaction, with the spans
   that were replaced and their counts (`secrets`, `paths`), plus what this caller may publish (`policy`). It creates
   nothing, so the Publish tab shows "1 secret, 1 path hidden" before anything is public.
4. **`shareLinks.summarize`** drafts the summary with one model call, only when asked (the Generate button): the messages
   are redacted before the model reads them and the draft again after it. The person edits it before publishing.
5. **`shareLinks.download`** returns the same static page as a file (D64). It is gated like publishing, but a file once
   saved cannot be revoked; the Publish tab says so beside the button.
6. **Who publishes** is `publicPages` (D60): `everyone` who may read the thread, `admins` (the installation owner only),
   or `off`. Create, summarize and download are refused otherwise, with the setting to change in the error.
7. **Expiry** defaults to `defaultExpiryDays` (7). A page that never expires is the installation owner's choice, or
   anyone's when `defaultExpiryDays` is 0 (D61); `preview`'s `policy.never` says which.

The Publish tab of Share (`@notrecode/invites`) is the web surface: "Share from here" on a message's menu opens it with the
range starting at that message.

## Page and headers

The page is one HTML document with inline `<style>` and **no `<script>`**. The title, the author and every message line go
through an escaping function, so a thread titled `<script>alert(1)</script>` renders as text. Every response from
`/share/` carries:

| Header                    | Value                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| `content-security-policy` | `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'` |
| `x-robots-tag`            | `noindex, nofollow, noarchive, nosnippet`                                                   |
| `cache-control`           | `no-store`                                                                                  |
| `referrer-policy`         | `no-referrer`                                                                               |
| `x-frame-options`         | `DENY`                                                                                      |
| `x-content-type-options`  | `nosniff`                                                                                   |

The passphrase form does not name the thread: a token without its passphrase learns nothing, not even a title. An
unknown token, an expired link and a revoked link get **the same 404 page** ("This link is not available. Ask the
person who shared it for a new link."), so the page cannot be used to enumerate which links ever existed. A live page
refreshes itself with `<meta http-equiv="refresh" content="30; url=/share/<token>?refresh=1">`; those refreshes are not
counted as views.

## Credentials and rate limits

1. **A token is shown once.** `shareLinks.create` returns `{share, token, path}`; the database stores only the SHA-256 hex
   of `msl_<32 random bytes base64url>`, and `shareLink` (the record `list` returns) has no token or hash field.
2. **A passphrase is hashed with PBKDF2-SHA256** through `effect/crypto`'s `Password` (600 000 iterations by default,
   PHC string with its own salt and cost; `verify` is constant-time). The clear text is never stored, logged or spanned.
   A verified passphrase sets a 32-byte grant in an `HttpOnly; SameSite=Strict; Path=/share/<token>` cookie (`Secure` on
   HTTPS), valid for `min(12 h, expiresAt)`. Grants live in process memory and reset with the process.
3. **Rate limits** (also in memory): `viewsPerMinute` page opens per client address (default 120, 429 with `retry-after`)
   and `wrongPassphrasesPer15Minutes` wrong passphrases per link (default 5, then 429). Both windows clear with time.
4. Views count real opens only: `views` and `lastViewedAt` on the link, never a refresh.

## Operations

| Operation              | Kind     | CLI (generated)                                                                              | What it does                                                                                                                                                                                                                                                                    |
| ---------------------- | -------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shareLinks.create`    | mutation | `notre share-links create <thread> [--mode] [--include] [--passphrase] [--expires-in-hours]` | Makes a link; prints `/share/<token>` and says it is shown once.                                                                                                                                                                                                                |
| `shareLinks.list`      | query    | `notre share-links list [--thread <id>] [--all]`                                             | The caller's own links (every link for the installation owner), active only unless `--all`; never a token.                                                                                                                                                                      |
| `shareLinks.revoke`    | mutation | `notre share-links revoke <id> --yes`                                                        | Turns a link off at once for every viewer and deletes its snapshot; needs `confirm: true`. Only the link's creator or the installation owner may revoke it (`forbidden` otherwise).                                                                                             |
| `shareLinks.reset`     | mutation | `notre share-links reset <id> --yes [--expires-in-hours] [--never-expires]`                  | A new link for the same page and the old one dead at once (same 404 as an unknown token); id, snapshot, passphrase and views stay. The expiry restarts: the hours given, else `defaultExpiryDays`. Creator or owner only; refused for a revoked link. Prints the new path once. |
| `shareLinks.preview`   | query    | `notre ops run shareLinks.preview '<json>'`                                                  | The page a `create` would serve, redacted, with what was hidden and counted; creates nothing.                                                                                                                                                                                   |
| `shareLinks.summarize` | mutation | `notre ops run shareLinks.summarize '<json>'`                                                | One model call over the redacted selection, only when asked; returns a redacted draft to edit.                                                                                                                                                                                  |
| `shareLinks.download`  | query    | `notre ops run shareLinks.download '<json>'`                                                 | The same static page as a file name and HTML. A saved file cannot be revoked.                                                                                                                                                                                                   |
| `shareLinks.open`      | mutation | — (`Internal`)                                                                               | The `/share/` route's seam: renders one page, or the same 404, or a 429. The token is the credential, so it is not a tool.                                                                                                                                                      |

Recorded output: [plugins/share-links/artifacts/share-links-create.txt](../../plugins/share-links/artifacts/share-links-create.txt),
[share-links-list.txt](../../plugins/share-links/artifacts/share-links-list.txt),
[share-links-revoke.txt](../../plugins/share-links/artifacts/share-links-revoke.txt) (the recordings replace real tokens with
`msl_<token>`).

## Configuration (`plugins.builtin.share-links.config`)

| Key                            | Default    | Meaning                                                                                     |
| ------------------------------ | ---------- | ------------------------------------------------------------------------------------------- |
| `passphraseIterations`         | `600000`   | PBKDF2-SHA256 rounds for a new hash; older hashes keep their own cost.                      |
| `maxMessages`                  | `200`      | Newest messages a page shows.                                                               |
| `maxChars`                     | `8000`     | Characters per message before it is clipped.                                                |
| `viewsPerMinute`               | `120`      | Page opens one client address may make a minute.                                            |
| `wrongPassphrasesPer15Minutes` | `5`        | Wrong passphrases one link accepts before it answers 429.                                   |
| `publicPages`                  | `everyone` | Who may publish or download a page: `everyone`, `admins` (the installation owner) or `off`. |
| `defaultExpiryDays`            | `7`        | A new page's expiry; `0` means none, and lets anyone choose never.                          |
| `summaryModel`                 | —          | The model `shareLinks.summarize` asks; else the cheapest available.                         |

Tests pass `passphraseIterations: 1_000`: 600 000 rounds per hash is over 100 ms, well past the 2 s test budget.

## What is not built

1. **No tunnel.** The link points at this installation's own address (`/share/<token>`); exposing it to the internet needs
   a reverse proxy, cloudflared or Tailscale Funnel, as dshfiles' upstream does. Follow-up.
2. **Publishing is sharing.** With the members plugin and an organization, `create`, `summarize` and `download` need
   `manage` on the thread (its creator, an owner or an admin); without an organization whoever may read the thread may.
   `preview`'s `policy.publish` does not know the role yet, so a viewer's Publish fails with the members refusal.
3. **Web UI**: the Publish tab of Share (`plugins/invites/src/ui/publish.ts`) publishes, downloads and revokes this thread's
   pages; settled/share chips elsewhere in the app are not built.
4. **No forwarded-client handling**: the per-minute limit keys on the socket address (`request.remoteAddress`), never
   `X-Forwarded-For` (which a client could forge), so behind a reverse proxy every viewer shares the proxy's budget. Wire
   a trusted-proxy address only with a server setting that names the proxies.
5. **Purged threads keep their link rows.** `threads.purge` does not delete them; a snapshot page 404s once the thread
   is gone and a live page 404s as its creator loses access, so nothing is published, but `shareLinks.list --all` still
   shows the dead rows until they are revoked. Deleting them belongs to a cross-plugin observer, which would make this
   plugin depend on the threads plugin's purge operation being present.

## Design: the Share popover

Share hangs under the header's Share button as a popover, nothing dimmed on a desktop, a bottom sheet on a phone; Copy
link and the QR code sit in its header beside ✕ (Figma's), the name typed survives a reopen, and the invite row stays on
one line at 390 px. The server keeps each invitation's link, so Share copies it after a reload, and Reset link
(`invites.reset`) ends the old link's sessions. Decisions D41–D50 are in
[plans/work/multiplayer.md](../../plans/work/multiplayer.md).

## Tests

`pnpm exec vitest run plugins/share-links/test` — a live link renders a message sent after creation, a snapshot does not;
`sk-proj-…`/`/Users/someone` become `[REDACTED:api-key]`/`~/x`, a `ToolResult` and an `AttachmentRef` never appear, a
`<script>` title is escaped; revoke → 404 with the unknown token's exact body and `list` showing `revokedAt`; expiry through
`TestClock`; passphrase 401/401/303 + grant/200, a grant bound to one link, and the sixth wrong passphrase a 429;
`views` counting opens but not refreshes; `list` never carrying the token; `revoke` without `confirm` an `InvalidInput`.

`pnpm exec vitest run --project system packages/runtime/test/share-links-route.system.test.ts` — the mounted route: 200 with
the exact CSP and the other five headers, no `<script>`, the redacted body; revoke → 404; an unknown token → the same 404
body and headers; `PUT` → 405; with the plugin off, the same 404 page.

`pnpm exec vitest run apps/cli/test/share-links.test.ts` — `plugins enable share-links`, `threads new`, `threads send`,
`share-links create`, `list`, `revoke --yes`, `list` (empty) and `list --all`, asserting the token never appears in a list.

Every security test was run with its guard removed first, so it is known to fail without it (2026-11-26, this workspace):

| Guard removed                               | Test that failed                                      |
| ------------------------------------------- | ----------------------------------------------------- |
| token stored raw instead of its SHA-256 hex | `the row stores only the token's SHA-256 hex`         |
| `redact` returning its input                | renders text only                                     |
| every part serialized instead of dropped    | renders text only                                     |
| `escapeHtml` returning its input            | renders text only                                     |
| `revokedAt` not checked                     | revoking turns the link off at once                   |
| `expiresAt` not checked                     | an expired link is a 404                              |
| the passphrase requirement bypassed         | a protected link asks for its passphrase              |
| a grant accepted for another link           | a protected link asks for its passphrase              |
| the wrong-passphrase limiter disabled       | the sixth wrong passphrase within 15 minutes is a 429 |
| the per-client view limiter disabled        | a client over the per-minute view limit is refused    |
| a refresh counted as a view                 | views count opens, not the live page's refreshes      |
| a snapshot read live instead of frozen      | a live link renders a message sent after creation     |
| `confirm` made optional on revoke           | revoking turns the link off at once                   |
| the CSP header removed                      | `GET /share/<token>` (system test)                    |

## Proof

The public page and its passphrase form on the mounted `/share/` route, at 1280 and 390: one plain link with two text
messages, and one passphrase-protected link where the page shows only its form (not even the thread title). Captured
against one throwaway scratch instance (`node verification/src/scratch/main.ts up`, the `share-links` built-in enabled, a
thread with two messages, links made by `notre share-links create`); the token is shown once and never written to the
repository.

| ![](../../plugins/share-links/artifacts/share-links-desktop-01-page.png)       | ![](../../plugins/share-links/artifacts/share-links-phone-01-page.png)       |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| ![](../../plugins/share-links/artifacts/share-links-desktop-02-passphrase.png) | ![](../../plugins/share-links/artifacts/share-links-phone-02-passphrase.png) |

At 390 px neither page overflows (`scrollWidth` 390) and the passphrase input and Open button are 44 px tall.

## Provenance

Behavior and page shape adapted from `@dshfiles/thread-share` (MIT, astahmer/dshfiles): token-only links, optional
passphrase and expiry, the one 404 page, the text-only projection and the strict CSP. Reimplemented against notrecode
contracts: operations + contributions instead of a DSH service, `effect/crypto` for PBKDF2 and SHA-256 instead of `node:crypto`,
Effect `Clock`/`TestClock` instead of timers, and the projector/redaction as pure functions instead of a React page.
