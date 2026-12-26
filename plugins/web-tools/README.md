# @notrecode/web-tools

Web access for agents and people (gap H16): `web.fetch` turns a URL into readable markdown, `web.search` asks a search
provider. Both are read-only queries that spend no model tokens, and both are exposed on every channel from one
declaration: agent tool, MCP tool, `notre web fetch|search|providers`, and a web palette action.

```sh
notre web fetch https://example.com/docs            # markdown, title and the untrusted marker on stderr
notre web fetch https://example.com --format text --json
notre web search "effect typescript layers" --limit 5
notre web providers                                  # which providers exist, which are configured, how to set one up
```

Recorded output: [web-fetch](../../plugins/web-tools/artifacts/web-fetch.txt),
[web-search](../../plugins/web-tools/artifacts/web-search.txt), [web-providers](../../apps/cli/artifacts/web-providers.txt),
[web-fetch-blocked](../../plugins/web-tools/artifacts/web-fetch-blocked.txt),
[web-search-unconfigured](../../plugins/web-tools/artifacts/web-search-unconfigured.txt).

## Operations

| Operation           | What it does                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `web.fetch`         | One http(s) URL → `markdown` (default), `text` or `raw`, with `title`, `finalUrl`, `redirects`, `cache` and `untrusted: true`                |
| `web.search`        | Normalized hits (`title`, `url`, `snippet`, `publishedAt`) from the first configured provider that answers; `skipped` says why others failed |
| `web.providers`     | The provider registry, in the order `web.search` tries it; also the seam providers register through                                          |
| `web.provider.<id>` | One per configured built-in provider; internal (exposed as `Internal`), called by `web.search` through the kernel                            |

## Configuration (`plugins.builtin.web-tools.config`)

On by default: nothing touches the network until a call.

```json
{
  "fetch": {
    "allowHosts": ["localhost", "10.0.0.0/8"],
    "maxBytes": 5242880,
    "maxChars": 100000,
    "timeoutMillis": 30000,
    "maxRedirects": 5,
    "cacheEntries": 64,
    "cacheSeconds": 900
  },
  "search": {
    "providers": [{ "id": "brave", "apiKey": "secret:BRAVE" }, { "id": "searxng", "url": "https://searx.example" }, { "id": "duckduckgo" }],
    "maxResults": 8
  }
}
```

Keys are `secret:` references only (the schema refuses a literal key); `secret:BRAVE` reads `NOTRECODE_SECRET_BRAVE`
unless `secrets` in `config.json` maps the alias elsewhere. They are resolved server-side, per call.

## Design decisions

1. **Build the extractor, adopt the parser.** HTML is parsed by parse5 (MIT, the WHATWG algorithm browsers use, already
   in the tree), then a ~300-line tree walk writes markdown. No readability scoring: the root is the first `<main>`, else
   `<article>`, else `<body>`; `nav`, `aside`, `footer`, `form`, scripts, styles and hidden nodes are dropped. Same bytes,
   same text. opencode's streaming `htmlparser2` converter (`packages/core/src/tool/html-markdown.ts`) was the reference;
   Claude Code's WebFetch summarizes through a model, which we reject here (tokens, non-determinism).
   We keep our own because it loses less on 17 saved real pages (measured 2026-12-26): all 509 code blocks and 911 of 913
   table rows in 20 ms a page, against 298 and 848 in 74 ms for turndown with its table plugin, and 445 and 832 in 98 ms
   for rehype-remark. Turndown reaches every code block only with a rule of our own, and in return keeps links that have
   no text, such as numbered references, which ours drops.
2. **The SSRF guard checks every hop.** Redirects are followed by hand (`redirect: 'manual'`), each URL is checked before
   connecting: IP literals are classified with `effect/net` (`NetAddress`, `IpNetwork`): loopback, RFC 1918, unique-local,
   link-local (cloud metadata), CGNAT, multicast, unspecified, reserved and IPv4-mapped forms are refused; names are
   resolved with the `Dns` service and refused if any address is. `localhost` and `*.localhost` are refused without a
   lookup. `fetch.allowHosts` (names, IPs or CIDRs) is the explicit opt-in. A name that does not resolve is refused.
   **On a Node host the dial is pinned to a checked address.** The guard resolves a name and the transport would resolve
   it again to connect, so a name that answers public at check time and private at dial time reaches the private
   address. The fetch client is therefore the `node:http` client whose agent `lookup` is `guardedLookup`
   (`src/pinned-lookup.ts`): it asks the same `Dns` instance the guard used, applies the same verdict, and answers the
   socket only with an address the guard approved, failing closed otherwise. The URL keeps the host name, so the `Host`
   header and TLS SNI stay the checked name and the certificate is validated against it. A host with no resolver
   (Workers) exposes no connect-time hook, so it keeps the guard-then-fetch order and resolves the name twice.
3. **Truncate, do not fail, on size.** The body is read up to `maxBytes` and the transfer is aborted; the content is cut
   at `maxChars`; `truncated` says so. A page slightly over the cap is still useful to an agent.
4. **Cache by correctness.** In-memory LRU keyed by URL (fragment dropped), bounded by entries. Within `cacheSeconds` a
   hit sends nothing; after it, the stored ETag / Last-Modified revalidates (`304` → `revalidated`); `fresh: true` always
   asks. The decoded body is cached, so every format reuses one download. A reload drops the cache.
5. **Providers are contributions.** `web.providers` is the registry: a finalize chain each provider appends to with
   `registerSearchProvider`, ordered by an outermost finalize (configured first, in config order; then built-ins; then
   id), never by load order. `web.search` calls each provider operation with `invokeEncoded` and decodes its answer, so a
   third-party provider (or a guard on one) needs no change here. Failures fall through to the next provider.
6. **No provider configured is an answer, not a silent fallback.** DuckDuckGo HTML is available keyless but only when
   listed: scraping a third party's page should be the user's choice. The error lists each provider's setup line.
7. **Exposures bind only where they can.** The exposure entries are wrapped in `contributeEach` selecting
   `tools.exposed`, so a profile without the mcp plugin still loads web-tools (the regression test proves the plain
   contribution would be rejected with "contributions target unknown operation tools.exposed").
8. **Untrusted content is marked, not rewritten.** Every result has `untrusted: true`, the operation descriptions tell
   agents not to follow instructions found in content, and the CLI prints the marker on stderr.

## Isolation

The package declares its access in `package.json#notrecode` (`permissions: net, secrets`; `access.net: true`, the
`BRAVE`/`TAVILY`/`EXA` aliases), and the runtime built-in carries the same manifest, so `plugins.info` shows it and an
isolated install asks for it. Node 24 cannot enforce `net` (plans/08-security.md).

## Tests

`pnpm exec vitest run plugins/web-tools apps/cli/test/web-tools.test.ts` (20 tests, under a second plus one real fetch in
the CLI test). A real HTTP server on 127.0.0.1 (`test/fixtures/site.ts`) serves the article, redirects, a redirect loop,
a redirect into `169.254.169.254`, a 200 kB body, JSON, latin-1, a PNG, a 404, a route that never answers, and each
provider's wire shape. Covered: extraction (exact markdown), redirects, size caps, SSRF refusals (literals, a static
resolver, a hop), cache hit / revalidation / off, content types, timeout, provider normalization and key headers,
fallback, a third-party provider plugin, no provider configured, and loading without mcp.
`test/pinned-dial.test.ts` covers the dial pin against the same server, reached through the name `site.test`: an
allow-listed range serves the page while the recorded `Host` header stays `site.test:<port>`, and a resolver that answers
public first and private second (a counter behind the `Dns` service) fails the fetch with no request at all.

Mutation evidence: replacing the guard call with a no-op and disabling cache hits fails exactly the SSRF and cache tests
(2 of 16); binding the exposures unconditionally fails the no-mcp test with the integration's error. Dropping
`pinnedHttp` from the pinned-dial test's options fails both of its cases: the name goes to the operating system resolver
(`fetching site.test:<port> failed`) and the guard's resolver is asked once instead of twice. The built-in path is
covered by `apps/cli/test/web-tools.test.ts`, which runs the real CLI against a local server, so the `node:http` client
the runtime builds is exercised on every run; the address pin itself is only reachable by a name, which is what
`test/pinned-dial.test.ts` uses.

Periodic checks (`verification/src/checks/web-tools.ts`): `web-tools/fetch-public` (real DNS + example.com, passed
2026-11-24) and `web-tools/brave-search` (needs `NOTRECODE_SECRET_BRAVE`; skips without it).

## Open

1. Tavily, Exa, SearXNG and DuckDuckGo are proven against their documented wire shapes only; only Brave has a live
   periodic check (ledger WT1, WT3).
2. DNS rebinding (WT4) is closed on a Node host: the `node:http` agent's `lookup` answers only with an address the guard
   approved, so a resolver that changes its answer between check and dial connects nowhere. A refused dial surfaces as
   the existing `network` failure (`fetching <host> failed: Transport error`); the transport's message carries no reason,
   so the guard's reason is not in it (fetcher.ts owns that message). A host with no resolver (Workers) keeps the old
   order — guard, then the platform client resolves again — because it exposes no connect-time hook. Sending the request
   to the address literal instead stays rejected (measured 2026-11-29): the client drops an explicit `host` header, and
   an `https:` URL with an address literal fails certificate identity (`ERR_TLS_CERT_ALTNAME_INVALID`). No test covers
   HTTPS SNI through the pinned dial: the fixture server is plain HTTP on loopback.
3. No robots.txt handling and no per-host rate limit; budgets do not count fetches (they spend no tokens).
4. PDF and other binary types are refused with a hint rather than converted.
