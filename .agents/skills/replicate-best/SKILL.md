---
name: replicate-best
description: Build a feature by finding the software that already solved it best, studying exactly how, and replicating it in NOTREcode before adding anything of our own. Research the products with the best UX for that need, whoever makes them, write down what each does with screenshots and measurements, pick what to copy, build it, and compare side by side until it holds up. Use for every new panel, page, dashboard, flow or redesign, and whenever the owner says "look at existing software", "replicate", "get inspired" or "this is bad".
---

# Replicate the best

The owner's standing rule: never invent a UI that good software already solved. Most rejected work this project
had skipped this step; the work that landed first time had done it.

## 1. Find the references (before any code)

1. Pick the two to four products with the best UX for this exact need, or whose interface adapts well to it,
   whoever makes them. No source gets priority: DSH and dshfiles are candidates like any other.
2. Prefer the leaders of that category over generic UX darlings. Examples:
   1. board, issues, triage: Linear (then Jira, Height, Plane);
   2. command palette: Raycast, VS Code, Linear;
   3. host performance: Activity Monitor, btop, htop, Stats, Grafana node dashboards;
   4. fleet of machines: Tailscale admin, Coder, Fly.io, Vercel, Buildkite agents;
   5. usage and cost: dshfiles Usage, OpenAI and Anthropic consoles, Vercel usage;
   6. marketplace and onboarding: VS Code Marketplace, Raycast Store, Obsidian plugins, Linear onboarding;
   7. inspector: Chrome and Firefox devtools, React DevTools, Figma Dev Mode.
3. Use real sources: official docs, changelogs, screenshots, the product itself when you can reach it. Cite URLs.
   Mark anything recalled rather than seen as _(recall)_ (golden rule 19).

## 2. Study precisely

Write `research/<topic>-<date>.md`, starting with a `# ` heading that names the question (`node --run regen` indexes it in `research/README.md`; never edit that table):

1. For each reference: the screen's anatomy (regions, hierarchy), measurements (row height, paddings, radii, type
   sizes), states (empty, loading, error, huge, narrow, phone), interactions (keys, hover, drag, undo), and what
   data it shows.
2. A table: element → which product does it best → what notrecode does today → verdict (copy, adapt, skip, and why).
3. What none of them do that notrecode needs, kept short.

## 3. Build the replica first

1. Copy the chosen structure faithfully: same regions, same density, same interactions. Adapt only where
   notrecode's rules require it (plugins, operations on every channel, typed page commands, phone 390 px, 44 px
   targets, DSH's small radii).
2. Reuse what notrecode already has instead of a second copy (golden rule 15): the thread composer, the Settings
   renderer, the kit Popover and Menu, the shared Markdown renderer, `TextKit.age`.
3. Name the references and what you took in each revision description.

## 4. Compare side by side

1. Seed realistic data (never an empty scratch screen for a proof).
2. Screenshot notrecode at 1280 and 390 next to the reference screenshots, look at both, list every visible gap,
   fix, repeat until the remaining gaps are deliberate.
3. Check the hard states: empty, one item, hundreds, very long text, narrow dock, phone, keyboard only.

## 5. Visual council (before landing)

Our own eyes forgive our own screen. Before a UI change lands, a council judges it, and a round the seats could not
actually see is not a round:

1. **Real pictures, saved with their URL.** A reference is an image file the seat can open — a public docs screenshot or
   the product's own screen — stored next to the URL it came from. A link, a URL or a written description does not
   count, and a round where a seat saw no image is invalid.
2. **A reference cell is captured only after it has loaded.** Wait for the page's own content (no spinner, placeholder
   or half-rendered cell), then capture the cell.
3. **Look at every capture before a round.** A stale, unpainted, black or half-loaded picture (a reference whose font
   never loaded, a list with no rows yet) voids the round, and it happened in five councils. Crop to the change, keep
   sandbox chrome out, and match the reference's device pixel ratio.
4. **Our capture shows our screen only.** The panel, not the harness: no sandbox chrome, no harness pill, no devtools,
   nothing that names notrecode or the round. Seed realistic data and capture the hard states of §4 (1280 and 390).
5. Pair each of our captures with the reference capture of the same screen. Name the files neutrally (`a-1280.png`,
   `b-1280.png`) and shuffle which side is ours, so a seat cannot tell where possible.
6. **Seats (owner, 2026-12-08):** Claude Opus 5.5 (always one Opus seat), DeepSeek Flash on two OpenCode Go accounts (the first,
   then the second) and GPT Sol, routed as [ask-council](../ask-council/SKILL.md) says — always at least two providers.
   Every prompt carries the image paths; pictures go to the seat as files, and a link or a text description is no vote.
   For each pair a seat scores each side /10 on layout, density, type, states and polish, names what the weaker side
   should copy, says which side it would ship, lists what lies outside this change apart, and ends with one line
   `MEDIAN <n>` for the pairs.
7. The round folder (captures, references, answers) lives in the repository's ignored `.tmp/<topic>/<date>/`, never
   in `/tmp` (`council:check` refuses it); only the decision lands, as a `plans/` row, the owning README or the
   research doc.
8. Run `node --run council:check -- <round>/round.json`, then unblind and take the median of our side over the seats
   that qualified. Fix what the seats named and run another round until the median is ≥ 8, or the remaining gaps are
   deliberate and written down with their reason.
9. **At most 3 rounds under 8.** Then stop and hand the decision to the owner — an exception (land it with the gaps
   written down) or a rethink. As soon as the asks reverse an earlier round's, stop and send the scores too. Record
   each round's scores and the top findings in the tip's revision description and a
   [plans/17](../../../plans/17-verification-debt.md) row.
10. Record each round's scores in the research doc; the captures stay in the round folder.

## 6. Report

The research doc path, the side-by-side screenshots, the visual council's scores per round, the gaps closed, the gaps
left with their reason, and what was tried and dropped.

## Red flags

1. A panel that only lists raw data (ids, operation names, JSON) with no task it helps finish.
2. A form that asks a person for an opaque id with no picker.
3. A panel openable where its data cannot exist (a thread-scoped panel with no thread).
4. Anything you built without opening the reference first.
