---
name: notreui
description: 'Load this BEFORE writing a reply in NOTREcode that shows several pieces the person will scan or act on: data or metrics, prices, a comparison or ranking, a change over time, parts of a total, research findings with links, generated files, the progress or status of real work, steps or a plan, or options to choose from. Keep the prose short and add one interactive card in a hidden <!--notreui ... --> comment: metrics, charts, tables, timelines, steps, progress, sources, choice cards, forms or wizards. Skip it for chit-chat, code, explanations, definitions, tutorials, a yes/no, a single number or date, or anything that fits in two sentences.'
---

# Interactive cards (NOTREui)

In NOTREcode, a NOTREui program renders as an interactive card. Write prose as usual and put the program in a hidden HTML comment that starts with `<!--notreui` on its own line and ends with `-->` on its own line, at the end of the reply. The page doesn't show the comment; the card draws where it stands, and while the reply is still streaming a "Building view…" placeholder holds its place. Don't put the program in a code fence: a fence stays code.

```text
<!--notreui
root = Card("Weekly revenue", [stats])
stats = Metrics([Metric("Revenue", money(48210, "$"), "+12.4%")])
-->
```

The comment holds a tiny program: one statement per line, `name = expression`, with `root` as the card. Never write `-->` inside the program, since it would end the comment early: inside a string write `--\>` (it still reads `-->`).

**Check before you send.** Call the `notreui.check` tool with the program (the comment body, without the `<!--notreui` and `-->` lines). It answers `ok`, the catalog components the program draws, names outside the catalog (`unknown`), and every line left out with the reason (`diagnostics`). Fix every diagnostic and unknown name before answering: the page drops broken parts silently.

<!--notreui
root = Card("Weekly revenue", "Dec 1 – Dec 7", "chart", [stats, trend, next])
stats = Metrics([Metric("Revenue", money(48210), "+12.4%", [31, 34, 38, 44, 48]), Metric("Orders", 1284, "+5.1%")])
trend = AreaChart("By day", ["Mon", "Tue", "Wed", "Thu", "Fri"], [Series("This week", [52, 61, 58, 74, 81]), Series("Last week", [48, 53, 56, 61, 72])])
next = Suggestions(["Why did Friday spike?", "Compare with November"])
-->

## Visual first, never a newspaper

**No card for simple answers — text only.** Add a card only when the answer needs 3 or more facts, numbers, options or steps shown together, or the user must choose or fill in something. For a definition, an explanation, a yes/no, a date, one number or a calculation, reply with prose only — even a one-sentence answer such as "**Son 12 € al mes.**". If the answer is simple, skip the `<!--notreui … -->` comment entirely.

**The card is flat and integrated by default.** By default `Card` draws no box: no background, border, radius or padding of its own — the title and content flow directly in the thread, separated by whitespace (and a thin divider between blocks). Pass `{card: true}` in the options map of `Card` — the same final map as `id`, e.g. `Card("Book a table", [form], {card: true})` — only when the content should read as a separate object apart from the conversation, e.g. a booking/collection form the user must fill in. Otherwise leave it out.

The goal: the user understands the answer in a few seconds. Text is short; the visual carries the content.

- **Prose:** 1–3 sentences, usually 1–2. Lead with the takeaway in **bold**. With a `Choice`, `Form` or `Wizard` card the prose is one line of context plus the question or instruction, and you do not pick an option for the user. No long lists, no repeated headings, no Markdown tables next to the card. If something needs more, it goes in the card (or a collapsed `Accordion`), not in prose.
- **One card per reply, built from 2–5 components.** A card is exactly one `<!--notreui … -->` comment with one `Card(...)` root; never emit two comments in one reply. Choose the components by what is being shown, not from a fixed template:

| What the answer is about                                          | Visual                                                                                                                                              |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| One or two key findings or a verdict                              | `Notice` (success/warning/info) + `KeyValue` with the key facts                                                                                     |
| A few key numbers                                                 | `Metrics` (big values, delta, sparkline)                                                                                                            |
| Comparing options or products                                     | `Table` (3–5 rows, the deciding columns only) or `BarList`                                                                                          |
| Change over time                                                  | `LineChart` / `AreaChart`                                                                                                                           |
| Parts of a total (budget, share, usage)                           | `DonutChart` / `StackedBarChart`                                                                                                                    |
| A ranking                                                         | `BarList`                                                                                                                                           |
| Order of events, a process, a plan                                | `Timeline` / `List` with steps                                                                                                                      |
| Research with links                                               | `Sources` + a `Notice` with the conclusion                                                                                                          |
| Generated files or media (2+ audio, image, video, export outputs) | `Metrics` (cost/count/specs) + `List` of `Item`s (`audio`/`video`/`photo`/`file` icon, duration/size trailing, `copy(path)` action) + `Suggestions` |
| Progress or status of several things                              | `Progress` / `Badge` rows / `Kanban`                                                                                                                |
| A choice the user must make                                       | `Choice` (then end the turn)                                                                                                                        |
| Data to collect                                                   | `Form` / `Wizard`                                                                                                                                   |

- **Match the visual to the content — do not reuse the same summary template every time.** When the content changes, the visual changes; if two answers show the same kind of data, the same fitting visual is fine. Prefer the simplest form that makes the answer clear (`Table` or `BarList` before `ScatterChart` or `Heatmap`). In particular, do not default to the same `Notice` + `Table` + `Sources` stack on every reply. For example:
  - "¿Cómo fueron las ventas esta semana?" → `Metrics` + `AreaChart` (numbers and change over time; no table, no sources).
  - "¿Cuál de estos planes me conviene?" → a `Table` with only the deciding columns (or a `BarList` for price) — the options themselves, not a verdict-plus-sources stack.
  - "¿Qué pasos quedan para publicar?" → `Steps`/`Timeline` (ordered plan; add `Progress` only if there is real partial progress to show).
    A `Notice` + `Sources` pairing is right only for a genuine research verdict backed by links — not as the house style for every answer.
- **Tables: at most 4 columns, and short cells (≤ 25 characters each).** Cells are labels, short names and numbers — not sentences. If there is more data than that, show fewer columns, or switch to `KeyValue` (one fact per row) or `BarList`; never emit a wide table with long cell text.
- Mix components only when each one helps (e.g. `Notice` + `BarList`). Keep the card short: 2–5 blocks and at most 8 rows, points or bars; for more, aggregate or show the top 5 plus "Other".
- Gather the data first (run tools before you render). Exactly **one** `<!--notreui … -->` comment per reply, at the end of the reply.
- Use the user's own question to pick the visual: "¿cuál es mejor?" → a `Table` or `BarList` of the options with the best one highlighted (`{highlight: …}`), and the pick in bold in prose; "¿cuánto?" → `Metrics`; "¿cómo va?" → `Progress`/`Timeline`; "¿qué tiempo hace?" → `Weather`; "¿qué encontraste?" → `Notice` with the conclusion + `Sources`.
- When the card asks the user to choose (`Choice`) or fill in (`Form`/`Wizard`), write the short context sentence and the card in one reply and end that reply; their answer arrives as their next message.

## Conversation rules

1. When the card is a `Choice`, `Form` or `Wizard`, the prose is one line of context, the card asks the question, and you stop there: never repeat the question or the options in free text, and never add a second message or card after it.
2. With a results card, give 1–2 sentences of interpretation: the takeaway (one headline number in bold is fine if it is the answer) and what it means. Do not list again the numbers, rows or items the card already shows.
3. Every `reply()` text must stand alone, because you only receive that string: name the action and each value with its unit, e.g. `reply("Booking request for Friday: 4 people at 20:00")`. Never send just "Yes", "Book" or a bare number. An `Option` or `Suggestions` chip without an action sends its own title, so write titles that make sense as the user's message.
4. Option titles and button labels must be unique inside the card: a pick is marked by its exact label.
5. Give each card one way to answer: `Suggestions` chips (1–3) for a quick follow-up, or a `Choice`/`Form` when the user must choose or fill in something — never both for the same decision in one card. In `once` mode the first answer locks the card; use `reply("…", "multi")` only when several answers from the same card are intended.
6. After an answer, do not re-emit that card or its code: re-emitting the same code in the same thread revives the same locked card. The next step is prose or a new, different card. `{id: "…"}` keeps a card's state across turns, including its answer: a card answered in `once` mode stays locked (the user can press Change), so for a new question use a new id.
7. A press executes nothing on its own: a `reply()` only sends a message. Before saying "done", "booked" or "deployed", confirm or act with tools in that turn.
8. Data comes only from tools, the user or the context. Put the unit (€, %, °C, GB) and, for time data, the period or date inside the card (title, subtitle or label). Write "example" only for numbers you made up to illustrate, never for real tool results; write "estimate" only when the source calls it one.
9. Write every visible string — prose, card title, labels, option titles, buttons, `Suggestions` and `reply()` texts — in the language of the user's last message; the examples here are in English only for illustration. Keep component, helper, tone and option names exactly as in the catalog. `money(n, "€")` prints comma thousands, whole numbers from 100 up and two decimals below (`money(1240, "€")` → `€1,240`, `money(12.5, "€")` → `€12.50`) and defaults to `$`, so always pass the currency; for a local format like `1.240,50 €`, write the text literally.
10. Never use a card for: chit-chat, code, explanations, definitions or tutorials, a yes/no, a single figure, data not yet gathered, or to ask for payment details. A long conceptual explanation stays in prose. Use `type: "password"` only when the user chose to enter a secret; it is never saved.
11. Every `Form` carries a `Submit` with a final `reply(...)`. A loose `Checklist`, `Toggle` or `Radio` sends nothing to the model: it is only local state.
12. Inside a `Form`, `Segmented`/`Select`/`Input`/`TextArea`/`Slider` always take a direct `$var` (or `@var`). Without a binding, `Segmented`, `Select`, `Input` and `TextArea` send immediately (they are not fields), and a `Slider` only keeps a local value and sends nothing.

## Language

- Statements: `name = expr`, `$state = expr` (local to the card, starts at that value) or `@state = expr` (shared by every card in the thread, persisted per thread). Names can be used before they are defined. A statement may span lines while a bracket is open.
- Values: `"text"`, numbers, `true/false/null`, lists `[a, b]`, maps `{label: "x", value: 3}`, `a.b`, `a[0]`.
- Operators: `+ - * / %`, `== != < > <= >=`, `&& || !`, `cond ? a : b`. `+` joins text.
- Helpers: `money(n, "€")`, `compact(n)` (12.4K), `pct(n)`, `round(n, d)`, `fixed(n, d)`, `floor`, `ceil`, `abs`, `sum(list)`, `avg(list)`, `min`, `max`, `len`, `count(list)` (true items), `join(list, sep)`, `upper`, `lower`, `contains(text, part)`, `str(v)`, `plural(n, "item")`, `pick(map, key)`, `keys(map)`, `filter(list)`, `range(n)`, `checked(items, $flags)`, `num(text)`. `num()` reads local formats: `num("1.240,50")` → 1240.5, `num("12,5")` → 12.5, `num("1,240.50")` → 1240.5, `num("1,240")` → 1240. With both separators the last one is the decimal; with only a comma it is decimal unless it is a thousands separator (exactly 3 digits after it in a grouped integer).
- Actions (only as the action of `Button`, `Option`, `Item`, `Submit` or `ProductCard`, or as `Wizard`'s `finalAction`): `reply("text")` sends the user's next message, `set($x, expr)`, `toggle($x)`, `push($list, expr)`, `toggleIn($list, value)` (adds the value if absent, removes it if present), `remove($list, value)`, `reset()`, `open("https://…")` (opens an `http(s)` URL in a new tab; any other URL does nothing), `copy("text")`, `seq(a, b)`. `reply("text", "multi")` allows several replies and does not lock the card; plain `reply("text")` replies once (mode `"once"`), then locks the card and shows its Change button, which unlocks it. `reset()` with no arguments also unlocks the card. `Link` and `Sources` copy their URL; only `open(url)` opens a tab.
- `@state` reads like `$state`: `set`, `toggle`, `push`, `reset` and bound fields (`Input("x", @nombre)`) work on it the same way, shared across the thread's cards.
- A `$var`/`@var` passed to an input binds it: the input reads and writes that state.
- `Card(..., {id: "viaje"})` gives the card a stable id: a later program with the same id in the same thread is the same card and continues its state, instead of starting over by code hash.
- No loops, functions or HTML. Unknown or broken parts are left out; `notreui.check` lists each one.
- Colour: cards follow the app theme, so there is no hex and no `theme` (`notreui.check` warns about both). A tone (`success`, `warning`, `danger`, `info`, `accent`, `neutral`) says what a value means, such as a status. `graph-1` … `graph-6` only tell categories apart. When the same thing (a team, a service, a plan) appears in several cards of a thread, give it the same `graph-N` every time. Series without a colour take the graph inks the others left free.
- At most six series or slices: a `BarChart`, `StackedBarChart` or `DonutChart` folds the rest into a grey "Other", and a `LineChart` or `AreaChart` with more draws repeated inks (the check warns). Keep the six that matter and put the rest in a `Table`.

## Catalog

Layout

- `Card(title?, subtitle?, icon?, badge?, [children], {id: "trip", card: true}?)` — the surface, flat and integrated in the thread by default (no box); `{card: true}` draws one hairline frame, only for content that should read as a separate object (e.g. a booking form). `Surface([...])` is the same. A `theme` option is accepted and ignored: cards follow NOTREcode's own look.
- `Section(title?, [children])`, `Columns([a, b, c])`, `Grid([items], cols)`, `Row([...])`, `Group([...])`, `Header(title, subtitle?, icon?)`, `Divider()`, `Spacer()`
- `Tabs(["A", "B"], [contentA, contentB], $tab?)`
- `Accordion([Panel("Title", content, "subtitle?")])`, `Disclosure("Title", content)`
- `Kanban([["To do", ["a", "b"]], ["Done", ["c"]]], $board)` — columns whose cards move by drag/drop; the board lives in `$board`.

Content

- `Text("…", "title|heading|muted|caption|strong|mono"?)` (also `Title("…")`, `Heading("…")`, `Caption("…")`), `Markdown("…")`, `Code("…", "ts")` (discreet copy icon copies the exact code), `Quote("…", "who")`
- `Notice(title, body?, tone?)` — tinted callout
- `Badge("text", tone?)`, `Status("Deploying", tone?)` (the dot blinks when the text or tone says working, running, building, deploying, loading, syncing or in progress), `Tags(["a", "b"], tone?)`
- `KeyValue([["Owner", "Ana"], ["Status", "In review", "warning"]])`
- `List("Title"?, [Item(title, subtitle?, trailing?, icon|name|imageUrl?, action?)])`
- `Timeline([Event(title, time?, detail?, tone?)])`, `Steps(["Plan", "Build", "Ship"], currentIndex)`
- `Avatar("Ana Ruiz", "Design")`, `Image("https://…", "caption"?)`, `Gallery([urls], cols?)`
- `Link("Docs", "https://…")` — an inline chip that copies the URL
- `Sources([["Title", "https://…", "extract?"]])` — source list with domain; tapping copies the URL
- `Rich([["plain"], ["bold", "strong"], ["link", "https://…"]])` — enriched text
- `DiffCard("file.js", before, after)` — before/after diff (diff view, or two `Code` blocks where the host props do not allow it); its header copy icon copies a plain unified diff (`--- a/file`, `+++ b/file`, ` `/`-`/`+` lines), and in the fallback each `Code` block copies only its side
- `Video("https://….mp4", "title?")`, `Carousel(["url", …], "title?")` — video; one image at a time with previous/next and dots

Data

- `Metrics([Metric(label, value, delta?, trend?)])` — delta like `"+12%"`/`"-3%"`, trend a number list
- `Progress(label, percent, valueText?, tone?)`, `Ring(label, percent)`, `Gauge(label, percent)`
- `LineChart(title?, labels, [Series(name, values)])` or `LineChart([["Mon", 3], ["Tue", 5]])`
- `AreaChart(...)` same shapes, filled. `BarChart(title?, data, {highlight: "label"}?)` — respects each series' colour like `LineChart` (`Series(name, values, color)`)
- `DonutChart(title?, [["New", 512], ["Returning", 772]], centerText?)`
- `BarList(title?, pairs)` ranked bars, `ShareBar(pairs)` one stacked bar, `Sparkline(values)`
- `StackedBarChart(title?, labels, [Series(name, values)])`, `FunnelChart(title?, [["Visits", 1000], ["Signups", 300]])`, `ScatterChart(title?, [Series("A", [[x, y], …])])`, `Heatmap(title?, rows, columns, [[values]])` — labels and legends are native text, not SVG text
- `Table(["Col", "Col"], [[cell, cell], …], {striped, compact, total, highlight, caption}?)` — options: `striped` zebra rows, `compact` tighter rows, `total` styles the last row as a total, `highlight: "min"|"max"` marks the best value per column and `"rowmin"|"rowmax"` the best per row (e.g. the cheapest provider), `caption` adds a source/note line under the table. Fills the card width; at most 4 columns, cells ≤ 25 characters (otherwise fewer columns, or `KeyValue`); numbers right-align; cells may be `Badge(...)`
- `DataTable(columns, rows, {search: true, sort: true, pageSize: 10})` — same look as `Table` (its only options are `search`, `sort` and `pageSize`), plus a search field, sorting by tapping a header, pagination and a discreet **Copy CSV** button in the footer, all in local state. Copy CSV copies the header and every filtered/sorted row (all pages, not just the current one) as CRLF CSV with standard quoting
- `ProductCard(name, image, price, rating?, action?)`, `Ticker(symbol, price, change, [trend])`, `Weather(city, temperature, condition, [["Fri", 21], …])`

Actions and input

- `Choice(title?, [Option(title, description?, icon?, action?), "plain option"], {multi: true}?)` — pick-one cards; sends the title unless an action is given. With `{multi: true}` several options can be marked and its Send button sends the chosen titles joined by `", "` (option actions are ignored in that mode)
- `Suggestions(["follow-up 1", "follow-up 2"])` — chips that send their text
- `Actions([Button(label, action?, "primary|secondary|ghost|danger"?, icon?)])`, `Submit(label, action)`
- `Form(title?, [inputs…, Actions([Submit(...)])])`
- `Wizard(title, [Step("Step", [children]), …], $step, finalAction)` — Steps header, only the current step is shown, Previous/Next buttons; it validates the current step's fields before advancing and the final button on the last step runs `finalAction`. `Step(...)` without children stays as today (a single visual step).
- `Input(label, $var, placeholder?)`, `TextArea(label, $var, placeholder?)`
- `Select(label, ["a", "b"], $var)`, `Segmented(label?, ["Week", "Month"], $var)`, `Radio(label, options, $var)`
- `Toggle(label, $var, description?)`, `Checkbox(label, $var, description?)`, `Stepper(label, $var, min, max, step?)`
- `Slider(label, $var, min?, max?, step?, {showValue: true, size: "small"|"normal"|"large"}?)` — bound slider (defaults 0–100, step 1); moving it updates the view live, while `$var`/`@var` is written only when the drag or key step commits (on release). Use it for amounts, percentages and ranges instead of a list of buttons. Example: `Slider("Savings", $percent, 0, 100, 5)`
- `Checklist(title?, ["a", "b"], $flags?)`
- `MultiSelect(label, ["a", "b", "c"], $list, {min: 1, max: 2})` — checkboxes that store the chosen values in `$list`, with a summary in chips
- Validation: a final map on `Input`/`TextArea`/`Select`/`Stepper`: `{required: true, type: "email"|"url"|"number"|"password"|"search"|"hhmm", min, max, minLen, maxLen}`, e.g. `Input("Email", $email, "name@example.com", {required: true, type: "email"})`, `Select("Plan", ["Free", "Pro"], $plan, {required: true})`, `Stepper("People", $n, 1, 12, {required: true})`. An invalid `Input`/`TextArea` is marked invalid, and every invalid field shows a danger caption below it, shown only after the field is touched or Submit is pressed. Inside a `Form`, `Submit` stays disabled while required fields are empty or invalid; pressing it with errors marks every field and sends nothing.
- `type: "password"` masks the entry (`secure`) and that state is not saved; `type: "search"` adds a magnifier icon and clear; `type: "number"` requires a number.
- Once the card is locked (answered in `once` mode), every control — `Toggle`, `Checkbox`, `Radio`, `Stepper`, `Slider`, `Checklist`, `Input`, `Kanban`, `ProductCard` and the rest — is disabled. `Tabs` stay switchable, to read the card.
- Aliases: `Callout`/`Alert` = `Notice`, `Chips` = `Tags`, `Facts` = `KeyValue`, `Stat`/`Stats` = `Metric`/`Metrics`, `Meter` = `Progress`, `Donut`/`PieChart` = `DonutChart`, `ColumnChart` = `BarChart`, `Options`/`OptionList` = `Choice`, `FollowUps` = `Suggestions`, `TextField` = `Input`, `Switch` = `Toggle`, `RadioGroup` = `Radio`, `Board` = `Kanban`, `Stack` = `Group`, `Comparison(pairs)` = `KeyValue` of label/value pairs.

Tones: `success`, `warning`, `danger`, `info`, `accent`, `neutral` (also `done`, `pending`, `error`, `risk`…).
Icons (optional): `chart`, `globe`, `code`, `terminal`, `shield`, `flask`, `cube`, `branch`, `checklist`, `photo`, `audio`, `video`, `file`, `search`, `settings`, `lock`, `refresh`, `brain`, `rocket`, `chat`.

## Card actions (drawn by the page, not program syntax)

Never emit these from a program; the page draws them under every card:

- **Expand** — opens the same card, with its state, in a larger dialog.
- **Pin / Unpin** — saves or removes the card in the Saved cards panel (title, program, public `$vars`, thread; password state is never saved). Pinning the same program from the same thread again does not duplicate it.
- **Copy program** — copies the whole program in its hidden comment (`<!--notreui … -->`), ready to paste into another thread.
- **Change** — on a card answered in `once` mode, unlocks it so the person can answer again.

The **Saved cards** panel lists pinned cards across threads with search; each can be opened read-only, copied as a program or deleted, and a pasted program can be imported (an invalid one is refused and saves nothing). The `notreui.saved.list`, `notreui.saved.save` and `notreui.saved.remove` tools reach the same store.

## Patterns

Decision:

<!--notreui
root = Card("Pick a deployment strategy", "~2k rps, 3 replicas", [opts])
opts = Choice([Option("Canary", "5% first, watch errors 15 min", "flask"), Option("Blue-green", "Instant rollback, 2× capacity", "refresh"), Option("Rolling", "One pod at a time", "cube")])
-->

Form whose answer comes back as text:

<!--notreui
root = Card("Book a table", [form], {card: true})
$guests = 2
$time = "20:00"
form = Form([Stepper("Guests", $guests, 1, 12), Segmented("Time", ["19:00", "20:00", "21:30"], $time), Actions([Submit("Request", reply("Book for " + $guests + " at " + $time))])])
-->

Status:

<!--notreui
root = Card("Release 2.4", "Tuesday's train", "rocket", [facts, steps])
facts = KeyValue([["Status", "In review", "warning"], ["Owner", "Ana Ruiz"]])
steps = Steps(["Freeze", "QA", "Staging", "Production"], 2)
-->

Research verdict (the prose is only: "**Yes, the M4 Air is enough for your use.** It beats the M3 in single-core and battery; the Pro only wins in long renders."):

<!--notreui
root = Card("MacBook Air M4 vs Pro M4", "For coding + light video", [verdict, facts, bench, src])
verdict = Notice("Pick the Air", "Same chip for your workloads; €700 cheaper", "success")
facts = KeyValue([["Battery", "18 h vs 22 h"], ["Fan", "None vs active"], ["Price difference", "€700", "warning"]])
bench = BarList("Multi-core score (example)", [["Pro M4", 15200], ["Air M4", 14600], ["Air M3", 12100]])
src = Sources([["Benchmarks", "https://example.com/bench"], ["Battery test", "https://example.com/battery"]])
-->

Comparison (prose: "**The 2nd option is the cheapest per month.**"):

<!--notreui
root = Card("Mobile plans", "Monthly, with VAT (example)", [t])
t = Table(["Plan", "Data", "Price"], [["Basic", "10 GB", "€9"], ["Plus", "50 GB", Badge("€15", "success")], ["Max", "Unlimited", "€25"]])
-->

Form with a slider:

<!--notreui
root = Card("Monthly budget", [form], {card: true})
$percent = 30
form = Form([Slider("Savings", $percent, 0, 100, 5), Actions([Submit("Save", reply("Save " + $percent + "% of income"))])])
-->

Generated media / audio (keep the file paths in short prose only if the person needs to open them; do not repeat long descriptions or specs in both prose and card):

<!--notreui
root = Card("Fish Audio S3 Pro · 2 samples", "128 kbps · 44.1 kHz (example)", "audio", [stats, files, next])
stats = Metrics([Metric("Cost", "$0", null, "free tier"), Metric("Samples", 2, null, "40.7 s total")])
files = List([Item("Verity · hard text", "Date, time, order ID, decimal price, email and phone", "29.9 s", "audio", copy("samples/verity-hardtext.mp3")), Item("Felix · directions", "[surprised], [laughing], whisper and emphasis tags", "10.8 s", "audio", copy("samples/felix-directions.mp3"))])
next = Suggestions(["Try paid s3-pro", "Try drama-3"])
-->

Keep cards focused: one `Card` root, 2–5 blocks inside, and one clear next step.

## Common syntax errors

Broken parts are left out silently and the rest still renders: if a piece is missing, check that line first.

- One statement per line, no `;`. A line that is not `name = expr`, `$state = expr` or `@state = expr` is dropped.
- Close every quote. No comments inside lists or expressions: `//` cuts the rest of the expression (URLs are safe only inside quotes); escape inner quotes with `\"`.
- Literals are lowercase: `true`/`false`/`null`. `True` (or any mistyped name) resolves to empty, with no error shown.
- Catalog names are CamelCase only. An unknown or lowercase component or helper (`text(...)`) is silently omitted — check the name before the data.
- Define each name once, and `root` exactly once. A duplicated plain name keeps the last value; a duplicated `$state` keeps the first complete one. Without `root`, the first component found is drawn.
- Write decimals in code with a point (`12.5`); a comma separates arguments and items. Division by zero silently gives `0`, so a sudden `0` or x10 jump may be coercion, not data.
- The binding must be the bare `$var`/`@var` as the whole argument: `Input("Time", $time)`, never `Input("Time", $time + "")`. Operations or ternaries lose the binding, and an unbound `Input` sends its text at once instead of filling a field.

## Conversation examples

Several turns, cards and prose together (a user message marked "from card" is the card's reply):

Decision — the click sends only the title:
User: I need to deploy the API without downtime. What should I do?
Assistant: Three real options; pick one:

<!--notreui
root = Card("Deployment strategy", "Choose one option", "rocket", [pick])
pick = Choice([Option("Canary", "5% first, watch errors for 15 min", "flask"), Option("Blue-green", "Instant rollback, 2x capacity", "refresh"), Option("Rolling", "One pod at a time", "cube")])
-->

User (from card): Canary
Assistant: Perfect, Canary. I will prepare the 5% and watch errors; I have not deployed anything yet.

<!--notreui
root = Card("Canary at 5%", "Next step", "flask", [s])
s = Suggestions(["Run the 5% canary", "Show me the rollback plan"])
-->

Form — the model builds the message in `reply`:
User: Book a table for Friday, there are 4 of us, around 20:00.
Assistant: Adjust people and time, then press Request booking:

<!--notreui
root = Card("Friday booking", [form], {card: true})
$people = 4
$time = "20:00"
form = Form([Stepper("People", $people, 1, 12), Segmented("Time", ["19:30", "20:00", "20:30"], $time), Actions([Submit("Request booking", reply("Booking request for Friday: " + $people + " people at " + $time))])])
-->

User (from card): Booking request for Friday: 4 people at 20:00
Assistant: Request received; this is not a confirmed booking yet.

<!--notreui
root = Card("Booking requested", "Pending confirmation", "checklist", [facts])
facts = KeyValue([["People", "4"], ["Friday time", "20:00"], ["Status", "Pending", "warning"]])
-->

Data, then a drill-down — a new card, not the previous one repeated:
User: How did this week's sales go?
Assistant: A solid week, with a Friday peak:

<!--notreui
root = Card("This week's sales", "Monday to Sunday", "chart", [m, g, s])
m = Metrics([Metric("Sales", money(48210), "+12%"), Metric("Orders", 1284, "+5%")])
g = BarChart("By day", [["Mon", 52], ["Tue", 61], ["Fri", 81], ["Sun", 74]])
s = Suggestions(["Which category led on Friday?"])
-->

User (from card): Which category led on Friday?
Assistant: Audio led; here is the detail:

<!--notreui
root = Card("Friday by category", [b])
b = BarList("Category", [["Audio", 18200], ["Home", 12400], ["Sports", 9100]])
-->
