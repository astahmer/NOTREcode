# @notrecode/browser-cdp

One more browser for the [Browser panel](../agent-browser/README.md): a Chrome that already runs, reached over the Chrome
DevTools Protocol (CDP). It can be the Chrome of your own computer, one in a container, or a hosted browser that gives you a
`wss://` address. The live view, the hand-off and the questions before a page leaves the machine are those of the Browser
plugin; this one only says where the browser is.

Off by default. Turn it on with `notre plugins enable browser-cdp`; it needs `agent-browser`.

## Set it up

1. Start Chrome with a debugging port and a folder of its own. Chrome refuses the port on your everyday profile.

   ```sh
   google-chrome --remote-debugging-port=9222 --user-data-dir="$HOME/.chrome-notrecode"
   ```

2. When NOTREcode runs on another machine, bring the port there from your computer:

   ```sh
   ssh -R 9222:127.0.0.1:9222 you@your-server
   ```

3. Give the address: `notre plugins configure browser-cdp`, endpoint `http://127.0.0.1:9222`. An address that holds a token
   goes in a secret: `notre secrets set`, then `secret:ALIAS`.
4. Pick "Your Chrome (CDP)" in the Browser panel before you open a page, or `notre browser navigate <thread> <url> --engine cdp`.
   To make it the default, set `agent-browser.engine` to `cdp`.

## What to know

1. **`localhost` is the browser's machine.** Through the tunnel above, `http://localhost:3000` is your computer's port 3000,
   not the server's. To see the server's pages, use the default Chromium.
2. **The debugging port has no password.** Whoever reaches it drives that browser and reads its cookies. Keep it on
   `127.0.0.1`, and close the tunnel when you are done.
3. **A private window by default.** Each thread gets its own, without the sign-ins of that Chrome. With `profile` set to `own`
   the pages open among your tabs, signed in as you: agents can then act on every site in your name.
4. Closing a thread's browser closes its pages, never the Chrome or your tabs.

## Settings

1. `browser-cdp.endpoint`: `http://127.0.0.1:9222`, a `wss://…` address, or `secret:ALIAS`. Read each time a thread opens.
2. `browser-cdp.profile`: `fresh` (default) or `own`.
3. `browser-cdp.label`: what the panel calls this browser.

Only a person can turn it on or change the first two.
