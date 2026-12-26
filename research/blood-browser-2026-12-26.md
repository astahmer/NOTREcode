# Can blood-browser take over some of what we use Chrome for?

**Not yet, for any use: build nothing and add no setting.** Version 0.1.1 passed 2 of 10 of our browser tests where
Chrome passed all 10, drew two parts of our UI wrongly, and took more time and more memory than Chrome on our pages. Look
again when it leaves pre-alpha, with the same test files and pages.

[blood-browser](https://github.com/context-dot-dev/blood-browser) is a headless browser with an engine of its own, written
in Blood (MIT, one file). It answers to Playwright and Puppeteer over CDP, turns pages into Markdown and has an MCP server.
Its README claims a picture in 20 ms against 144 for Chrome, and 29 MB against 1,011 on a crawl of 933 pages. We did not
repeat those two measurements; ours are on our own UI.

## Verdict per use

| Use                        | Verdict            | What is missing                                                                                       |
| -------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------- |
| Browser tests              | not yet            | Room for our pages under its page memory limit, menu and popover placement, the mixed checkbox, speed |
| Pictures that prove our UI | no, Chrome decides | The same drawing as Chrome; proof has to come from a browser people use                               |
| Pages as Markdown          | no                 | It is slower than our converter and returned nothing for a page ours reads                            |
| The threads' own browser   | not yet            | Speed, the memory limit, a security check. Clicking through public sites was not measured             |
| Link previews              | nothing to decide  | We have no such feature; a page's metadata would do without a browser                                 |

## What was measured

On cachyos, in a sandbox without home, secrets or outside network, two threads, one job at a time. **One run each**, so a
small difference says nothing.

### Our browser tests

Six files with ten tests, unchanged. Ten files were picked; three of the others never start a browser and one is not in
the suite, so they are not counted.

| Six files together       | Chrome  | blood-browser |
| ------------------------ | ------- | ------------- |
| Tests passed             | 10 / 10 | 2 / 10        |
| Time                     | 134.8 s | 247.3 s       |
| Browser's processor time | 61.5 s  | 121.7 s       |

Failed waits stretch its time. Peak memory was higher in all five files long enough to measure:

| Peak memory      | Chrome | blood-browser |
| ---------------- | ------ | ------------- |
| boot-titles      | 890 MB | 1,028 MB      |
| phone-menus      | 391 MB | 442 MB        |
| popover-overflow | 614 MB | 650 MB        |
| palette          | 416 MB | 771 MB        |
| thread-header    | 412 MB | 769 MB        |

Why they failed:

1. **palette**: "Page memory limit exceeded".
2. **checkbox-paint**, two tests: the mixed state is not painted.
3. **phone-menus**: the menu sits at 568 px on a screen 568 px high, so below its edge.
4. **popover-overflow**, two tests: the popover never comes to rest inside the page.
5. **boot-titles**, one test, and **thread-header**: a wait ran out.

The three files with a wait that ran out were run again with every wait tripled. boot-titles then passed whole, so that was
only slowness. popover-overflow still failed, and thread-header reached the page memory limit. That makes 3 of 10 at best.

### Our screens

The same six screens (thread, thread list, menu, palette; desktop and phone), compared once they were still.

1. 1.3 to 5.6 % of the pixels differ, 0.3 to 2.6 % by a lot. Most of it is text one to three pixels wider or narrower.
2. Two parts are wrong: the first line of a code block loses its colours, and the phone's turn rail is 44 px high instead of 545. The cause of the first is not confirmed.
3. It starts faster (0.02 s against 0.11 s), but a desktop thread is open and still after 8.6 s against 1.5 s, and the
   phone menu after 5.9 s against 0.1 s.
4. It has no `Highlight`, which our search and quote marks use, no `EyeDropper` and no `startViewTransition`.

### Pages as Markdown

Saved public pages, its `markdown` command against our `web.fetch` converter: 99 ms against 20 ms in the middle. It
returned nothing for react-docs, which ours reads, and fewer usable code blocks for three documentation sites. Pages built
by scripts were only three samples: nothing for docsify, a part of swagger, a short text for a demo app. Ours returns
nothing for these three, a known gap.

## Not measured

1. Agents clicking through public sites.
2. Pages built by scripts, beyond the three samples.
3. How much any number moves from run to run.
4. Its safety against a hostile page. Read in its source: plain commands and a server without a token may open private
   addresses, its MCP server may not.

## Outside view

Claude Opus and Gemini each scored "build nothing" 8.5 of 10 on these numbers, and both dropped their earlier idea of a long
trial beside Chrome. Taken from them: the tripled waits, and leaving pre-alpha as the reason to look again instead of a date.

## When we look again

1. The six test files first, three runs each. If they fail again, stop there.
2. Then the same pages and screens, and agents on public sites.
3. If it wins a use, it goes behind the existing browser seam (BR13 in
   [plans/15-inspiration.md](../plans/15-inspiration.md)) as a choice that is off, with Chrome as fallback.

Ideas that need no second engine, recorded and not started: read the data a page carries in its own source
(`__NEXT_DATA__`, JSON-LD) before starting any browser, and share one Chrome between tests with a fresh context for each.
