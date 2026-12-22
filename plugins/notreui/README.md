# NOTREui

An agent answers with an interactive card instead of a wall of text. A hidden `<!--notreui … -->` comment in an answer
holds a tiny declarative program; the page hides the comment and draws the program as a card where it stands (layout,
text, metrics, charts, tables, fields, buttons, kanban…) whose presses set local state or reply in the thread as
the person.

A port of [rune-betterui](https://github.com/anak1n-twelf/rune-betterui) v0.7.3 (MIT, © 2026 Anak1n, TWELF Tech and Design;
licence in `NOTICE-betterui-upstream.LICENSE`). The language, the catalog and every component's behaviour are
upstream's; the look is NOTREcode's: Effect UI, `@effect/ui-kit` controls and the tokens of `@notrecode/design`. One
renderer, one look: upstream's 17 palettes and per-card themes are not ported.

On by default. With the plugin off the comment stays hidden, as any named comment nobody draws does.

## The comment

```text
<!--notreui
root = Card("Weekly revenue", "Dec 14 – Dec 20", "chart", [stats, trend])
stats = Metrics([Metric("Revenue", money(48210, "$"), "+12.4%", [31, 34, 38, 44, 48]), Metric("Orders", 1284, "+5.1%")])
trend = AreaChart("By day", ["Mon", "Tue", "Wed"], [Series("This week", [52, 61, 58])])
-->
```

The Markdown renderer hands the comment to the card through `markdown.comment:notreui` (upstream's transport, a
block-level `<!--name … -->` comment any plugin can draw). The program ends at the first `-->`, so a program never holds one: in a
string `--\>` reads as `-->`, and Copy program writes it that way.

One statement per line, `name = expression`; `root` is the card. Names resolve lazily, so order does not matter. A
line that does not parse, an unknown name or a cycle is left out and listed under the card (`2 lines left out`, each
with its line number and why); the rest still draws. A program that draws nothing shows its code.

While the comment still streams, the card fills in where it stands: the statement being written is cut back to its last
whole value (`src/lang/open-statement.ts`), so a table grows row by row and a chart point by point, over a "Building
view…" line. A number, a name, an address, a table row or a helper call (`money(…`) waits until it is whole, and
a computed value waits for every name it reads. A chart's own total, shares and axis follow the entries that have
arrived. Until `-->` arrives nothing can be pressed, nothing is read or stored, and no line is reported as
left out. A program with nothing to draw yet keeps the "Building view…" placeholder.

Agents learn the language from the `notreui` skill (`skill/notreui/SKILL.md`, read on demand) and one short paragraph
in every thread's instructions. `notreui.check` validates a program before it is sent: the components it draws, names
outside the catalog, every line left out, and every value that would draw wrong (`problems`, `src/values.ts`: a chart figure
that reads as no number, data in no shape the component reads). Each rule asks the renderer's own parser, so a shape a
card accepts passes the check. The skill's Catalog section is written by hand; `test/skill-catalog.effect.test.ts`
fails when it and the registry disagree, on a component, an alias, a tone or an icon.

## Catalog

96 component names (upstream's set without its question components, aliases included), registered in `src/ui/registry.ts`:

| Group                                                | Components                                                                                                                                                                                                                                                              |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Layout (`ui/components/layout.ts`)                   | Card, Section, Row, Columns, Grid, Stack, Group, Surface, Divider, Spacer, Tabs, Accordion, Panel, Disclosure, Kanban / Board                                                                                                                                           |
| Content (`content*.ts`)                              | Text, Title, Heading, Header, Caption, Markdown, Rich, Code, DiffCard, Quote, Notice, Alert, Callout, Badge, Status, Tags, KeyValue, Facts, Comparison, List, Item, Timeline, Event, Steps, Step, Avatar, Image, Gallery, Carousel, Video, Link, Sources                |
| Data and charts (`data.ts`, `charts.ts`, `table.ts`) | Metric(s), Stat(s), Progress, Meter, Ring, Gauge, LineChart, AreaChart, BarChart, ColumnChart, StackedBarChart, DonutChart / Donut / PieChart, FunnelChart, ScatterChart, Heatmap, Sparkline, BarList, ShareBar, Series, Table, DataTable, ProductCard, Ticker, Weather |
| Input (`input.ts`, `forms.ts`)                       | Suggestions, FollowUps, Chips, Button, Actions, Submit, Input, TextField, TextArea, Select, MultiSelect, Segmented, Radio, RadioGroup, Toggle, Switch, Checkbox, Checklist, Stepper, Slider                                                                             |

Charts are inline SVG with a `viewBox`, a `<title>` and a visually hidden table of their numbers; series take the
`graph-1…6` tokens and positive / negative / warning the status tokens, so light and dark both read. Tables and boards
scroll inside their own box at phone width.

## State, replies and locking

- `$name = value` declares card state, `@name = value` state shared by every card of the thread. A press or a field
  writes through its binding; the card stores its state with `notreui.state.put` (revision-checked: a write another
  page beat is refused with the current state, which the card adopts) and reads it back with `notreui.state.get`, so a
  card keeps what was typed and picked across reloads and pages. A card is keyed by its `Card({id: "…"})` or, without
  one, by the hash of its program.
- Actions: `set`, `toggle`, `push`, `toggleIn`, `remove`, `reset()`, `copy`, `open(https URL)`, `seq`, and
  `reply(text, mode)`. A reply posts the text as the person's next message (`messages.send`) and starts a turn
  (`agent.run`). In `once` mode (the default) the card locks first: controls disable, the answer shows in a strip with
  **Change**, which unlocks it; a refused post unlocks it again. `"multi"` never locks; `reset()` also unlocks.
- **Closed** (Rune's `retired`): once the person writes their own message in the thread, a card nobody answered before
  it turns read-only and shows a muted "Closed" where the answer strip would be; Expand, Pin and Copy program still
  work, and an answered card keeps its strip. A card's reply carries a `notreui.reply` part, so it closes neither its
  card nor the others. Decided from the thread's messages, nothing stored: one `notreui.closed.watch` per thread view
  (every card on the page shares it) reads the history once, then follows `messages.watch`.
- **Unsent**: what the person changed on a card and never sent is not lost when their own message closes it. That
  message carries one line per such card for the agent alone (`audience: 'agent'`, not drawn in their bubble),
  `[NOTREui card "Title", changed but not sent: n = 3]` (only values that
  differ from the program's start; passwords are never stored, so never listed), plus a `notreui.unsent` part. A
  `messages.send` prepare step does it, for human senders only, and skips card replies.
- A button says what a press would do before it: its tip is the exact reply it sends (`Sends: …`, when that differs
  from its label), and an `open()` button shows the link's host beside its label. Both come from running the action
  against the card's current state and throwing the result away.
- A program over 40,000 characters is refused with one diagnostic instead of being evaluated on every draw.
- Presentation state (tab, page, search, open accordion, drafts) stays on the page, so tabs, accordions and pagination
  still work on a locked card.
- Password fields are masked, never replied as text, never stored and never pinned.

## Saved cards

Under every card: **Expand** (the same live card in a wide dialog), **Pin / Unpin** (`notreui.saved.save` /
`notreui.saved.remove`: title, program, public `$` variables, thread) and **Copy program** (the program in its
`<!--notreui … -->` comment). The **Saved cards** panel (`notreui-saved`) lists pinned and imported cards across
threads, searches them on the server, opens one read-only, copies its program, deletes after asking, and imports a pasted program (bare, in its
comment, or in a ` ```notreui ` or ` ```ui ` fence); a paste that draws nothing is refused.

## Options

`plugins.builtin.notreui.config`:

- `instructions` (default `true`): the paragraph in every thread's instructions. Off, the cards still draw.
- `componentAdvice` (default `off`): `decide` asks the installation's judge (`decide.ask`: a rule, Jev when `decide.jev`
  is on, else a cheap model) which components suit the answer to each message a person sends (`src/component-advice.ts`).
  First whether a card suits it at all, so an ordinary message costs one call; on a yes, five more, one per kind of
  data (headline figures, a trend, a split by category, records, stages). The picks reach the agent as one line of its
  own beside the message (`audience: 'agent'`) and are only a suggestion. The send waits for the judge, at most
  8 seconds; no judge, a fault or a late answer sends the message as it was. The judge reads the first 2,000 characters
  of the message, so with Jev on that text goes to its endpoint. It needs Jev or a model account `decide.ask` can call:
  with CLI subscriptions alone no judge answers, and nothing is suggested.

  Trial, 2026-12-22, Haiku through the Claude CLI on 20 made-up messages labelled beforehand: the card question was
  right on 19 (one missed card, no needless one on the 9 ordinary messages); the expected kind was among the picks for
  9 of the 10 it passed, often with one or two extra kinds.

  Same day, same messages, Jev (`jev-latest`): the card question was right on all 20 and the expected kind was always
  picked, in 0.1 to 0.2 s without a card and 0.3 to 0.4 s with one. At its default 0.5 threshold it also picked 12 extra
  kinds over the 11 cards; `threshold: 0.8` in `decide.jev` leaves 6 and loses nothing, but it applies to every question
  Jev answers, not only this one.

- `maxSaved` (default `500`): saved cards kept; pinning past it is refused with a hint to delete some.

## Operations

`notreui.check`, `notreui.state.get`, `notreui.state.put`, `notreui.saved.list`, `notreui.saved.save`,
`notreui.saved.remove` (`src/contracts.ts`), stored in the plugin's own SQLite tables (`src/store.ts`).

## Not ported

- Palettes, per-card themes and the style stores. A megacook with three seats (2026-12-21) agreed: a card is part of
  the thread, so it inherits the app theme, and authors choose meaning, not colour, with status tones and the chart
  inks `graph-1` … `graph-6`. A per-card palette would clash with the reader's theme and with the cards around it.
  `notreui.check` warns about a `theme` option or a hex colour.
- `Choice`, `Option(s)`, `OptionList`, `Form` and `Wizard`. A card shows; it does not ask. NOTREcode already asks with
  `questions.ask`: the turn waits for the answer, the question reaches the inbox and notifications, it can time out,
  carries a recommended option and relays a subagent's question. A choice card did none of that, so agents ask there
  and `notreui.check` points a program that uses one of these names to `questions.ask`.
- Upstream's Spanish locale: the chrome is in English, the card's own text is whatever the program says.

## Proof

`test/lang.test.ts` (the language, and all 52 upstream sample programs evaluate clean), `test/layout-content.test.ts`,
`test/data.test.ts`, `test/input.test.ts` (renderers through `previewOf`), `test/card.effect.test.ts` (the island on a
real kernel: replies, locking, Change, pin, copy), `test/card-closed.effect.test.ts` (Closed, with the real threads
plugin), `test/store.test.ts`, `test/host.test.ts` (Saved cards panel),
`test/streaming.effect.test.ts` (every cut of the 52 programs, and one card from the first characters to its stored
state), `test/skill-catalog.effect.test.ts` (the skill against the registry), `test/scenes.test.ts` (the sandbox scenes in `ui/scenes.ts`, mounted on their fake kernel).

Captures from the running app: `artifacts/live-notreui-*` (a dashboard, dark and light, desktop and a 390 px
phone) and `artifacts/showcase-*` (revenue, traffic, deploy, table, calendar, phone).
