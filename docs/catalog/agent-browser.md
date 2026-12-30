---
readme: plugins/agent-browser/README.md
recommended: yes
---

A browser per thread, on the machine NOTREcode runs on, live in a panel. You see the pages of your dev servers from any device and click and type in them, while agents read and drive the same page. It runs in a fresh profile without your sign-ins, and closes with the thread. Off by default, because a browser is a process and machine time, and because its isolation (OS sandbox, egress and portal grants) is not proven yet.

## Use cases

1. **See a local page from anywhere**: open Browser from a thread's header and press the dev server you want, or type `localhost:3000`. The page is live: click, type, scroll, and switch to a phone size.
2. **Watch an agent check its work**: `notre browser navigate <thread> http://127.0.0.1:3000/` then `notre browser snapshot <thread>` reads the page as `button "Say hello"`, `textbox "Name"`, so the agent clicks what it saw. You follow it in the panel.
3. **Do the private step yourself**: press Take over, type the password, then Give back. Agents can neither read nor drive the page in between.
4. **Find why a page fails**: `notre browser console <thread>` and `notre browser network <thread>` show the console and the requests (never a body).
5. **Pick another browser**: `notre browser engines` lists them. The plugin Browser over CDP adds a Chrome that already runs.

## Key settings

1. `agent-browser.engine`: the browser a thread opens in when nobody names one. `chromium` by default.
2. `agent-browser.profileRoot`: the directory the per-thread profiles are made in. System temp by default, and a directory of a browser people sign in to is refused.
3. `agent-browser.idleMinutes`: how long a browser nobody uses stays open. 30 by default; 0 keeps it until the thread is archived.
