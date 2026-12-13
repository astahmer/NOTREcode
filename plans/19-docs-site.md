# 19 — Documentation site: migrate to Astro Starlight

Status: phases 0–2 `DECIDED` and built (2026-11-25: the user asked to build the site now, with a plugin catalog and a
profile builder, local only); phases 3–6 (guide split, versions, deploy, previews) stay `CANDIDATE`, not now.

## Progress

| Phase                           | State       | Evidence                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0 — spike                       | done        | Astro 7.3.1 + Starlight 0.42.0 + starlight-links-validator 0.26.0 as `@notrecode/docs` dependencies (no new workspace package); Astro's own Vite coexists with the catalog's 8.3.8; `astro build` 137 pages + Pagefind in 9 s, `docs:build` ≈25 s end to end (Apple M4, arm64, at load average ~30 shared with other agents); Pagefind index 2.2 MB, `dist` 21 MB (4.4 MB of copied screenshots) |
| 1 — reference through Starlight | done        | `docs/src/starlight.ts` writes `src/content/docs/**.md` with front matter; `docs/reference/*.md` is generated and git-ignored (`docs:build` writes it before the site reads it), and `docs:check` (`regen --check`) regenerates and verifies it, extended to catalog.json, catalog pages and links                                                                                               |
| 2 — source pages                | done        | README/PRINCIPLES/AGENTS/guide/package/plugin/app pages through the prebuild; relative links → page routes, `/media/` copies or GitHub URLs; missing targets and broken anchors fail the build (generator + links validator); `marked` and `Site.render` deleted, their tests ported to `Starlight.generate`                                                                                     |
| + plugin catalog                | done        | one page per built-in from `docs/reference/catalog.json` + `docs/catalog/<id>.md` (use cases, key settings, screenshots, CLI recordings as terminal blocks); `docs:check` fails on a built-in without a page                                                                                                                                                                                     |
| + profile builder               | done        | `/builder/`, client-side: presets (`minimal`/`full` from `profiles.list`, everything on), toggles, validated key settings, diff vs defaults, `notre1.` and `notreprofile1.` strings, profile file, `config set` lines, state in the URL fragment                                                                                                                                                 |
| + `notre setup --web`           | replaced    | 2026-12-06: the bridge that served this page with an apply flow is gone (one concern, one system); `notre setup --web` opens the web UI's own `?setup` page, and the site only writes strings and files                                                                                                                                                                                          |
| 3 — guide split                 | `CANDIDATE` |                                                                                                                                                                                                                                                                                                                                                                                                  |
| 4 — versions                    | `CANDIDATE` | no release yet                                                                                                                                                                                                                                                                                                                                                                                   |
| 5 — deploy, previews            | `CANDIDATE` | no credentials on this machine; not attempted                                                                                                                                                                                                                                                                                                                                                    |

Resume here: phase 3 (split the plugin-author guide into pages) or short GIF/webm clips for the catalog (Playwright
`recordVideo` + ffmpeg); deploy only when asked.

Sources: `docs/` at this revision (generator, tests, README), the yumcss checkout (`~/dev/yumcss`, read 2026-11-25), the
installed `@alchemy.run/cloudflare` 2.0.0-beta.87 (source read), and the Starlight documentation pages linked below.

## Why

Today's site is `pnpm run docs:build|serve|check` over `docs/` (2026-11-25): one dependency (`marked` 18.2.1), 582
lines in `docs/src` (`collect` 147, `reference` 169, `site` 162, `main` 104), 59 pages written to 569 files, 3 checked-in
reference pages (`operations.md` 137 KB, `commands.md` 72 KB, `config.md` 38 KB), `docs/dist/` ignored build output, and
no deploy anywhere.

What we want later, and do not have:

1. Search over every page, including the generated reference tables.
2. Versioned docs: a released plugin API stays readable while the plugin-author guide and the operations reference move.
3. A plugin-author guide as several navigable pages (manifest and grants, operations, config schema, exposure and CLI
   naming, conformance tests, packs), not [one long page](../docs/guide/plugin-author.md).
4. Preview deploys per branch, so a docs change is reviewable at a URL before merge.
5. Theming, dark mode, mobile navigation, an edit link and page metadata that we do not write ourselves.

The current generator stays the fallback and the evidence (its design decisions are in [docs/README.md](../docs/README.md)):
`marked` renders it, ~150 lines add layout, heading anchors and link rewriting, and `docs:check` keeps the reference pages
current. Astro Starlight trades that for a framework, a Vite build and a second toolchain — this plan prices that trade.

## What yumcss does (read 2026-11-25)

1. **Config.** `docs/site/astro.config.mjs`: Astro 7.3.1 + `@astrojs/starlight` 0.42.0; `site` from `SITE_URL` (default its
   `*.workers.dev` URL), `base: "/"`; `plugins: [starlightLinksValidator()]`, so broken internal links fail the build;
   `title`, `description`, `favicon`, `head` favicon links; `components: { SiteTitle: "./src/components/SiteTitle.astro" }`;
   `routeMiddleware: "./src/route-data.ts"`; `social` (GitHub); `editLink.baseUrl` pointing at the GitHub docs directory;
   `customCss: ["./src/styles/theme.css"]`; `expressiveCode` with two themes and small style overrides (radius, code
   background/font from CSS variables); `tableOfContents` H2–H3; `sidebar` imported from `sidebar.mjs`.
2. **Content layout.** Pages are `src/content/docs/<section>/*.mdx` with frontmatter `title`, `description`,
   `sidebar.order`; `src/content.config.ts` is Starlight's own loader and schema:
   `defineCollection({ loader: docsLoader(), schema: docsSchema() })`. Sections: `start`, `css`, `design-system`,
   `components`, `tailwind`, `migrate`, `tools`, `guides`, `reference`, `contributing`, plus `index.mdx`.
3. **API pages: hand-written, not generated.** `reference/api.mdx` is authored MDX with signature tables
   (`createCss(preset, options?)`, instance members, option/effect tables); so are `reference/cli.mdx`,
   `reference/vite.mdx` and `reference/class-name-strategies.mdx`. `docs/package.json` has no TypeDoc, no
   `starlight-typedoc`; `docs/README.md` says samples are checked against the packages by hand. So yumcss is a model for
   the shell and the deploy, **not** for our generated reference — that stays ours.
4. **Sidebar.** The sidebar is a plain module shared by the Astro config and the OG generator: groups of
   `label` + `items` (`"start/why"`), one `collapsed: true` group for internals (yumcss documents no version selector).
5. **Search.** Starlight's default full-text search, Pagefind, with no configuration in `astro.config.mjs`; per-page
   opt-out is `pagefind: false`, per-element `data-pagefind-ignore` (Starlight's
   [Site Search](https://starlight.astro.build/guides/site-search/) page).
6. **Theme.** `docs/src/styles/theme.css` imports three `@fontsource-variable` fonts and overrides Starlight's `--sl-*`
   variables (colors, hues, fonts, `--sl-content-width`, `--sl-sidebar-width`, code size), with a
   `:root[data-theme="light"]` block. Only `SiteTitle.astro` is a component override; the rest is CSS variables.
7. **Page metadata.** Route middleware pushes `og:image` and Twitter meta pointing at PNG
   cards generated ahead of the build into `public/og/` by `docs/og/generate.mjs`, validated by `og/check.mjs`.
8. **Hosting.** The root `alchemy.run.ts` stack `yumcss-sites` declares two `Cloudflare.Website.StaticSite` resources:
   `Playground` (SPA) and `Docs` — `{ name, command: "pnpm --filter yumcss-docs run build", outdir: "docs/dist",
   env: { PUBLIC_PLAYGROUND_URL }, assets: { htmlHandling: "auto-trailing-slash", notFoundHandling: "404-page" } }`.
   Deployed with `alchemy plan|deploy --stage production` (`package.json` scripts `sites:plan|deploy`); one production
   stage only, so yumcss has **no per-branch preview deploys** — that part is ours to design.
9. **Versioning.** yumcss has none. For ours the community plugin is `starlight-versions` (listed on
   [Starlight's plugins page](https://starlight.astro.build/resources/plugins/) along with
   `starlight-links-validator`, `starlight-typedoc` and `starlight-llms-txt`).

Toolchain note: yumcss pins `alchemy` 2.0.0-beta.74 and imports `alchemy/Cloudflare`; this repo pins 2.0.0-beta.87 and
imports `@alchemy.run/cloudflare`. `Cloudflare.Website.StaticSite` exists in the installed beta.87 with `command`,
`outdir`, `assets` (`htmlHandling`, `notFoundHandling`, `runWorkerFirst`), `env` and `dev` (`Website/StaticSite.ts`
read), and `alchemy` exposes `--stage` (as [deploy/README.md](../deploy/README.md) already uses for the Worker).

## Target design

1. **The generator stays the data layer, not the renderer.** `docs/src/collect.ts` and `docs/src/reference.ts` keep
   producing the reference markdown from the real `notre` JSON on a scratch installation; only the container changes.
2. **A new Astro app at `docs/site/`**, workspace member `@notrecode/docs-site`: `astro.config.mjs`,
   `src/content.config.ts` (`docsLoader`/`docsSchema`), a generated sidebar manifest (Reference, Packages, Plugins, Apps
   generated; Start and Guides hand-written), `src/styles/theme.css` over the notrecode/YumCSS tokens, one `SiteTitle`.
3. **Prebuild step feeds content collections.** `docs/src/starlight.ts` writes MDX before `astro build`:
   `reference/*.mdx` from the generated `docs/reference/*.md` (frontmatter + `sidebar.order`),
   `packages|plugins|apps/*.mdx` from each README (what the generator does today),
   `start/{overview,principles,golden-rules}.mdx` from `README.md`, `PRINCIPLES.md` and the golden-rules section of
   `AGENTS.md`, and `guide/*.mdx` from `docs/guide/plugin-author.md` with includes turned into imports of
   `docs/guide/hello-plugin/**`, so the code the guide shows is the code its test runs. Generated pages are build output,
   and so is `docs/reference/*.md` (git-ignored, written by `docs:build`).
4. **Search.** Starlight's Pagefind build: no configuration; hide the per-schema JSON pages from the index; measure the
   index size with the 250 KB of reference tables included.
5. **Links.** Keep GitHub heading anchors. Repository-file links stop being checkout-relative (`../../<path>`, which is a
   404 on a deployed origin) and become forge URLs (`https://github.com/astahmer/NOTREcode/blob/main/<path>`).
   `starlight-links-validator` then fails the build on a broken internal link, replacing today's printed warnings.
6. **Versions.** `starlight-versions` with `next` + the latest release, only once a release exists: each version's
   reference pages are generated from that tag's CLI, so an old version documents the operations it served. Cap at two
   versions to bound build time and index size.
7. **Deploy.** A docs-only Alchemy stack (so a docs deploy never redeploys the Worker) with
   `Cloudflare.Website.StaticSite("Docs", { command: "pnpm run docs:build", outdir: "docs/site/dist", assets:
   { htmlHandling: "auto-trailing-slash", notFoundHandling: "404-page" }, dev: { command: "pnpm run docs:dev" } })` and
   the URL as its output. Plan only: no deploy in this plan, and this machine has no Cloudflare credentials.
8. **Preview deploys per branch.** One Alchemy stage per branch (`--stage preview-<sanitized branch>`), so each stage has
   its own Worker and assets; a CI job runs `alchemy plan` + `deploy --yes` for the docs stack only and posts the stage
   URL, and a destroy runs when the branch is deleted. Credentials live in CI secrets (`CLOUDFLARE_ACCOUNT_ID`,
   `CLOUDFLARE_API_TOKEN`), never in the repo; stage names are sanitized to Alchemy's naming rules.
9. **Docs for agents too.** Adopt `starlight-llms-txt` so the same content is served as `llms.txt`/`llms-full.txt`; the
   site becomes a better URL to hand an agent than a checkout-relative README.

## Steps (proposed order)

1. **Phase 0 — spike (1 day).** `docs/site` package with Starlight, five hand pages, Pagefind and the links validator;
   measure install size, lockfile churn, build time and `pnpm run typecheck` under the repo's pins. Exit criteria: the
   proof that the toolchain coexists (Astro's Vite vs the repo's Vite 8.3, TypeScript 6 in yumcss vs the repo's 7) and a
   build time the maintainer accepts. The existing site is untouched.
2. **Phase 1 — reference through Starlight (1–2 days).** `docs/src/starlight.ts` + frontmatter; confirm the 137 KB
   operations page builds and indexes; keep `docs:check` able to regenerate and verify `docs/reference/*.md`; port
   `docs/test/reference.test.ts` to the generated MDX.
3. **Phase 2 — source pages (1 day).** README/PRINCIPLES/AGENTS and package/plugin/app README pages through the prebuild;
   the golden-rules extraction and include expansion move into it; stale-link warnings become build errors.
4. **Phase 3 — plugin-author guide (0.5–1 day).** Split the guide into pages (first plugin, manifest and grants,
   operations and exposure, config schema, conformance, pack) with the same imported snippets.
5. **Phase 4 — versioning (0.5–1 day).** `starlight-versions`, `next` + latest tag, reference pages per version,
   redirects from the old paths.
6. **Phase 5 — deploy and previews (1 day).** a docs-only Alchemy stage, a local `alchemy plan` (no
   credentials here, so this becomes a plans/17 entry until a real deploy runs), the CI preview job and stage cleanup.

Total ≈5–7 working days; phases 0–2 alone (≈2 days) are the minimum that replaces today's site.

## Risks and mitigations

1. **Toolchain weight.** Astro 7 + Starlight 0.42 bring Vite and hundreds of transitive packages into a repo whose
   golden rule 10 is "fast and lean" and whose pins are TypeScript 7 / Vite 8.3. Measure before deciding; keep one
   lockfile, exact versions and a workspace member; if the spike's build is much slower than the generator's, stay.
2. **Large generated reference.** 137 KB of table-heavy markdown on one page inflates the Pagefind index and the build.
   Mitigation: split Reference per operation group in the prebuild, or keep one page with `data-pagefind-ignore` on the
   biggest tables; measure both.
3. **Deployed links.** Moving repository links to forge URLs is a behavior change: today they open the checkout, after
   migration they open GitHub. The `docs:serve` note in [docs/README.md](../docs/README.md) then goes away.
4. **Versions multiply everything.** Two versions double build time and index size; add them only when a release exists
   to keep readable, and cap at current + next.
5. **Deploy is unverified.** No Cloudflare credentials on this machine and nothing in `deploy/` has ever run against a
   real account (VISION 12.3/12.4). The StaticSite API exists in the installed Alchemy, but the deploy and the preview
   stages land as plans/17 debts until one runs.
6. **Preview stage cost and naming.** One Worker version per branch; clean up on branch end, sanitize stage names, never
   echo env values (config keeps `secret:ALIAS` references).
7. **Tests must move, not vanish.** `docs/test/reference.test.ts`, `docs/test/docs-current.system.test.ts`,
   `docs/test/serve.system.test.ts` and `docs/test/hello-plugin.system.test.ts` encode today's claims; the port keeps
   them (or proves the equivalent), and `marked` + `Site.render` are deleted only after that.

## What stays from the current generator

1. `docs/src/collect.ts`: the registry read from the real `notre` JSON (`ops --json`, `tools.list`, `tools.exposed`,
   `guide commands --json`, `config schema --json`) on a scratch installation — unchanged.
2. `docs/src/reference.ts`: the operations/commands/config tables and the per-operation JSON Schema files — same text,
   new container.
3. `docs/reference/*.md` generated and git-ignored, and `node --run docs:check` (`regen --check`) failing when the
   generator's output and its check disagree, with the fix command.
4. `docs/guide/hello-plugin/**` and its tests (`docs/test/hello-plugin.system.test.ts`): the executable guide, its
   snippets imported so they cannot drift.
5. Deterministic output: sorted tables, the scratch home scrubbed to `<home>`. (Pagefind emits hashed assets; the HTML
   stays deterministic and the index hash is accepted.)
6. `pnpm run docs:serve` (added 2026-11-25): during the migration it serves whatever `docs/dist` the generator writes;
   after it, `astro dev`/`astro preview` replace it, and the tiny static server either moves to the Astro output or is
   deleted with a pointer to `pnpm run docs:dev`.
7. No duplicated content: every page still renders from its source of truth (README, PRINCIPLES, AGENTS, guide,
   registry), never a hand-copied page.

## Open questions

1. One site for product docs, the plugin-author guide and the reference, or the guide on its own site? (yumcss keeps its
   contributing and reference pages on one site: precedent for one.) Answered 2026-11-25: one site.
2. Version the reference pages per release, or serve only `next` + latest?
3. Which Astro/Starlight versions, and does Astro's Vite conflict with the repo's Vite 8.3 catalog pin? (yumcss:
   astro 7.3.1, starlight 0.42.0, TypeScript 6.) Answered 2026-11-25: the yumcss pair; no conflict (Astro resolves its
   own Vite; the root typecheck does not include `docs/site`).
4. Docs inside the existing `notrecode-cloudflare` stack or its own `notrecode-docs` stack (previews then never touch the
   production Worker)?
5. Ship per-page OG images (yumcss generates them) or start without them?

## Promotion criteria

Promote to `DECIDED` when the Phase 0 spike shows all of: build time (measured, reference pages included) within the
maintainer's budget, `docs:check`'s guarantee unchanged, the links validator green on every page, and a one-command
deploy plus preview stage that a person can run. Until then the current site remains the product.
