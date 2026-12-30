# @notrecode/agent-browser

A browser per thread, on the machine NOTREcode runs on, that you and your agents share. The Browser panel shows its page
live: you click, type and scroll in it from any device, so a dev server on `localhost:3000` of that machine opens without
a tunnel. Agents read the same page as roles, names and refs (`g<generation>e<n>`) and act on what a snapshot saw rather
than on a selector they guessed.

Off by default (`notre plugins enable agent-browser`): a browser is a process and machine time this installation chooses to
spend, and the isolation the plan owes (OS sandbox, egress and portal grants) is not proven yet.

## Three browsers

`notre browser engines` lists the browsers a thread can open in, and the panel offers them before one is open.

| Browser            | Plugin                                                | Whose sign-ins                                      |
| ------------------ | ----------------------------------------------------- | --------------------------------------------------- |
| Chromium (default) | this one                                              | none: a fresh profile per thread                    |
| Chrome over CDP    | [browser-cdp](../browser-cdp/README.md)               | none, or those of that Chrome when you say so       |
| Your own Chrome    | [browser-use](../browser-use/README.md), its own card | yours, through an extension; not shown in the panel |

A plugin adds a browser with `registerEngine` (`@notrecode/agent-browser/engine`): a row in `browser.engines`, and an impl of
the `browser.engine.open` seam that says what to launch or where to attach.

## The Browser panel

1. Open it from the Browser button at the foot of the left rail (in More on a phone), a thread's header, or the palette
   (⌘K, "Browser"). From the rail and the palette it opens beside the thread and shows the browser of the thread in front;
   a panel opened for one thread stays on it. It starts nothing by being opened. The dev servers that run on the machine
   are listed: press one, or type an address (`3000` and `localhost:3000/shop` both work) or words to search for.
2. The page is live. Clicks, keys, the wheel and paste go to it, tabs can be opened, shown and closed, and on a phone the
   Keyboard button brings up the keyboard.
3. The bar is a browser's: back, forward, reload and the address, then **Device size**, **DevTools** and **More** (a new
   tab, forget the visited pages, close the browser).
4. The page is laid out at the size of the panel. **Device size** opens a second row to lay it out as a desktop, a tablet
   or a phone, to type a width and a height, to turn it on its side, and to show it at 100, 75 or 50 %.
5. **DevTools** opens Chrome's own under the page, on its console.
6. **Take over** keeps agents out, to type a password for example: until **Give back** they can neither read nor drive the
   page.
7. **Close the browser** asks once more, then ends the browser and removes its profile.

### The address

1. While you type, the pages you saw in the panel are offered under it: those whose title or address has every word typed,
   the closest first, then the latest. Arrow keys and Enter, a click or a tap open one.
2. Enter opens what is typed when it reads as an address (`localhost:5173`, `:8080/docs`, `example.com`), and searches
   Google for it when it does not (`coffee`, `flat white`, `node.js`). The last line of the list always searches. Nothing
   you type leaves NOTREcode before that: there are no suggestions from Google.
3. The pages are kept on your server, 500 for each person, and only that person's panel gets them: no agent and no command
   line. An address with a password or a token in it is never kept. **More › Forget visited pages…** deletes yours.

What it does not do: a native `<select>` opens a list the picture does not show (use the arrow keys), a page's `alert` and
`confirm` are dismissed, downloads are blocked, text cannot be copied out of the page, and two fingers do not zoom.

## What it may open

1. Only `http:` and `https:` addresses.
2. An agent that leaves this machine asks a person first (`Verdict.ask`); a host once approved stays approved until the
   thread's browser closes. The address is checked again after each of its calls and before the next one: when a redirect, a
   link or a script took the page to a host nobody approved, the browser goes to an empty page and the call is refused.
3. A person who types an address in the panel or clicks a link has decided, so the host they reach is approved.
4. The check looks at where the page is, so the request that led there was already sent. What a page loads by itself
   (images, frames, scripts) is not checked.

It never falls back to the browser you are signed into: the profile is a fresh directory under the system temp directory (or
`profileRoot`), and a browser it cannot start is a refusal that names the fix.

## How it runs

The browser runs in a child, `src/sidecar.ts`: a checkout starts that file, an installed `notre` starts itself again as
`notre __browser-sidecar <profile>`. Both load `playwright-core` when the first page opens, and an ended child refuses the
call at once with its last line of stderr.

The live view is a video: AV1, or VP9 where a viewer has no AV1. A viewer who is slow skips pictures and gets the newest: the
next picture is made once the last ones were drawn. The quality follows the line, and once the page rests the picture is sent
again nearly without loss. What makes the video runs while somebody looks and ends 10 s after the last one, or with its thread.

**A browser started here makes the video itself** (`src/tab-video.ts`). It is the full Chromium without a window, and a small
extension in its profile captures the tab and encodes it with WebCodecs, in a page that is nobody's tab: neither you nor an
agent finds it among theirs. The picture goes from the page to the encoder as it was drawn.

**For a Chrome over CDP a second Chromium makes it** (`src/video.ts`, `<profile>/encoder`), because a browser that was only
attached to gets no extension. The same happens when only the small Chromium (`chromium-headless-shell`) is installed, and
once Chromium refuses to capture a tab, as it does for good when the tab changed its process at the wrong moment. The page's pictures reach that encoder as JPEGs of quality 100: a lower one leaves noise that makes the video several times
heavier, and does not make Chromium capture faster. They go over a port on `127.0.0.1`, behind a path only the encoder is
told, because the debugging connection takes too long for 1 MB sixty times a second.

Both ways on a Ryzen 9 9955HX without a graphics card, a page of text that scrolls without end, on a sharp screen, the middle
one of three runs:

| Panel     | Who makes the video | Pictures a second | To encode one | Its age by then | Processor time for one |
| --------- | ------------------- | ----------------- | ------------- | --------------- | ---------------------- |
| 700×900   | a second Chromium   | 49                | 23 ms         | 61 ms           | 125 ms                 |
| 700×900   | the browser itself  | 59                | 5 ms          | 38 ms           | 48 ms                  |
| 1200×1401 | a second Chromium   | 20                | 55 ms         | 176 ms          | 333 ms                 |
| 1200×1401 | the browser itself  | 23                | 17 ms         | 149 ms          | 136 ms                 |

The full Chromium takes about 310 MB at rest where the small one takes 77, and 170 ms to start instead of 70. In a large panel
what is left is Chromium drawing the page on the processor: capturing it at half the size gives no more pictures.
With more busy processes than the machine has threads, both ways fall to 2 to 6 pictures a second most of the time.

On Linux a graphics card draws the page when the account may open one (`src/graphics.ts`, `agent-browser.gpu`). The same page on
the same machine, drawn by the small card inside that Ryzen (Radeon, 2 compute units, Mesa 26.2), the middle one of five runs
while other work kept the machine busy (load 30 to 64 on 32 threads):

| Panel     | Who draws the page | Pictures a second | Its age once encoded | Processor time for one |
| --------- | ------------------ | ----------------- | -------------------- | ---------------------- |
| 700×900   | the processor      | 48                | 71 ms                | 65 ms                  |
| 700×900   | the graphics card  | 60                | 48 ms                | 42 ms                  |
| 1200×1401 | the processor      | 19                | 173 ms               | 158 ms                 |
| 1200×1401 | the graphics card  | 45                | 93 ms                | 109 ms                 |

With less other work (load 15 to 20) the large panel went from 29 to 60. The video is still encoded on the processor, and so are
videos in a page decoded: a page that reads a picture this card decoded gets a black one. A driver that draws on the processor
after all, or a browser that does not start with the card, means the browser starts again without it. After three crashes of its
graphics process Chromium goes over to the processor by itself.

Chromium is asked for the next picture only when the last ones came: as many are on their way as keep it busy, and none waits
in line (`src/capture.ts`). Of a page of 1200×1401 in a Chrome over CDP on this machine, a picture is 57 ms old once it is a
video; with ten always on their way, as Playwright's screencast has them, it was 196 ms old. Over 80 ms and 20 Mbit 143 ms
instead of 718. The rate stays about the same (44 instead of 47, 11 instead of 13).

Measured on a Ryzen 9 9955HX, a page of text that scrolls without end, in a panel of 609×801 on a sharp screen (pictures a
second, whole JPEGs → video): same machine 60 → 58, 20 ms and 100 Mbit 59 → 59, 40 ms and 50 Mbit 42 → 56, 80 ms and
20 Mbit 17 → 48, 100 ms and 100 Mbit 54 → 56. On the same machine a click shows about 25 ms later than with JPEGs, which is
what the encoder takes; at 80 ms and 20 Mbit 70 ms sooner. Above about four million pixels Chromium draws fewer pictures: 24
a second in a panel of 1200×1401.

It falls back to JPEGs, whole pictures that weigh more, when a viewer shows no video (a page opened over plain `http` from
another machine has no WebCodecs), when the encoder does not start or the second Chromium is slower than ten pictures a
second, or with `agent-browser.video` off. The server's log says which. After a failure the video is tried again 15 s later,
then after twice as long each time, up to 5 minutes: a machine that was busy for a moment gets its video back.

On a screen with more than one pixel per CSS pixel (Retina, a phone) the pictures have twice the size of the page, so its
text is as sharp as the text around it. As JPEGs they come at a lower quality while a person acts on the page or it keeps
moving, and in full 0.5 s after the last of it. A Chrome reached over CDP sends what its own screen has: one started without a
screen stays at one pixel per CSS pixel. A thread asks it for 1 MB as it opens: when that takes longer than 60 ms the Chrome
is far, and its JPEGs have quality 80, a third of the weight. An agent's screenshot always has the size of the page.

Clicks and keys are sent at once, none waits for the answer to the one before; each call carries a number, and the server
passes them on in that order. A page slower than the hand gets the moves and wheel turns that wait as one.

The page gets up to four turns of the wheel before it answered the first, and a click or a key after the last of them
(`src/on-the-way.ts`). Chromium takes about 50 ms to answer the move and the turn, so one at a time the page followed the hand
in 19 steps a second. Measured on the machine above over 30 ms, scrolled by hand on a sharp screen (steps a second, before →
after): 700×900 19 → 59, 900×1000 20 → 53, 1200×1400 12 → 25. That last one is what drawing without a graphics card allows, and its
pictures come 250 ms after the hand, 35 ms later than before; at the two others they come about 15 to 20 ms sooner.

A single-file `notre` binary cannot carry `playwright-core`. It loads it from `agent-browser/` in the NOTREcode home, and
until it is there `browser.navigate` answers with the one command that installs it and Chromium.

When only the browser program is missing, `browser.navigate` answers with one command that installs exactly the version
this installation uses and leaves the browsers of other projects in place. It needs `npx`, no checkout, and a person's yes.

## No browser is left behind

Every Chromium belongs to one thread and names its own profile, so its processes are found by that and never by the word
"chrome".

1. **Close**, archiving the thread, disabling the plugin and stopping the server end the whole process group and remove the
   profile. A Chromium that hangs gets a few seconds, then it is killed.
2. **A browser nobody uses** closes after `idleMinutes`. One a person watches or holds stays.
3. **A Chromium or a child that dies** takes the other with it. The panel and the next call say so, and opening a page starts
   a new browser.
4. **A server that was killed** cannot clean up. The next one ends the browsers of servers that are gone from this machine
   and removes their profiles; those of a server that still runs are left alone.

## Operations

Fourteen reach agents, MCP, the CLI (`notre browser …`) and the palette from one declaration:

1. `browser.navigate`: open a URL in the thread's browser, in the browser `engine` names. Off this machine it asks a person.
2. `browser.snapshot`: the page as `{generation, url, title, nodes}`, one `{ref, role, name}` per element, at most 200 nodes
   and 160 characters per name. A ref belongs to the snapshot that minted it.
3. `browser.click`, `browser.fill`: act on one ref of the latest snapshot; a stale ref is refused with "take a new snapshot".
4. `browser.screenshot`: the page as a base64 PNG.
5. `browser.console`, `browser.network`: the last 100 console messages and requests, never a body.
6. `browser.history`: back, forward or load again.
7. `browser.tabs`, `browser.tab`: list the tabs; open, show or close one.
8. `browser.viewport`: lay the pages out in another size, 390 by 844 for a phone.
9. `browser.status`, `browser.engines`: whether the thread has a browser, and which browsers there are. Neither starts one.
10. `browser.close`: end the browser and remove its profile. Archiving or purging the thread does the same.

The panel alone uses `browser.view` (the live view), `browser.drawn` (which pictures it has drawn, so the next ones wait for
a slow connection instead of piling up), `browser.input`, `browser.hold`, `browser.devtools`, `browser.devtools.send`,
`browser.suggestions` and `browser.forget`;
all but the first two are for a person only.
`browser.engine.open` is a seam for other plugins.

## DevTools

The DevTools button docks Chrome's own DevTools under the page, open on its console, with Elements, Network, Sources and
the rest beside it. It inspects the tab in front, its frames and its workers.

1. **Where they come from.** From the Chromium Playwright installed, never from the network: the first time, a Chromium is
   opened for a second to hand its DevTools files out, and is closed. The copy stays in the plugin's packages folder until
   Playwright's version changes, as Chromium wrote it but for two files that wait at their top level: Safari and the macOS
   app start DevTools only without that (`devtools-files.ts`). `GET /browser-devtools/<version>/<file>` serves it, without a sign-in: the files are the
   same for everyone.
2. **What they can reach.** The page. There is no debugging port: each message goes through the thread's own browser process,
   which passes on what is about the page and refuses the rest (another tab, the browser, a file of the machine).
3. **Where they run.** In a frame with an origin of its own, because they show what a page wrote. What they remember, such as
   a breakpoint or a setting, goes when they close.
4. **What they need.** A direct connection to the server. A page connected through a relay says so instead. A proxy in front
   of NOTREcode that asks for a cookie on every file keeps them from loading: the frame sends none.

## Settings

1. `agent-browser.engine`: the browser a thread opens in when nobody names one. `chromium` by default.
2. `agent-browser.adapter`: what drives the browser. One adapter today: `playwright`.
3. `agent-browser.idleMinutes`: how long a browser nobody uses stays open. 30 by default; 0 keeps it until the thread is
   archived.
4. `agent-browser.profileRoot`: the directory the per-thread profiles are made in. System temp by default; a directory of a
   browser people sign in to is refused.

5. `agent-browser.searchUrl`: where the address bar looks words up, with `%s` for them. Google by default;
   `https://duckduckgo.com/?q=%s` for example.
6. `agent-browser.video`: send the live view as a video. On by default; off sends JPEGs and starts no second Chromium.
7. `agent-browser.gpu`: let a graphics card draw the pages of a browser that makes its own video. On by default, and used on
   Linux when the account NOTREcode runs as may open the card: `sudo usermod -aG render <account>`, then restart the machine.
   Without one the processor draws. Off, web pages never reach the graphics driver.

## Design

The live view follows [pi-roam-browser](https://github.com/badlogic/pi-roam-browser) (MIT): Chromium's own screencast on a
canvas, a person's input sent back over the DevTools protocol, and one browser that agent and person share. Its code is not
used: it is one Node server with its own page, and this is operations and a panel. The bar takes its order from a browser's
own: tabs, then back, forward and reload, then the address. The device row, the place of the DevTools button
and the list under the address follow Cursor's in-app browser.
