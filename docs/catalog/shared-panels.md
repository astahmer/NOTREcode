---
readme: plugins/shared-panels/README.md
---

Panels in a thread keep what people set in them: a ticked box is still ticked after a reload, on your phone and for everybody who has the thread open. On by default; `notre plugins disable shared-panels` turns it off.

## Use cases

1. **Pack for a trip together**: an agent writes a packing list as a page; you tick things on the desktop, a friend ticks things on the phone, and both of you see all ticks.
2. **Go on after a change**: ask the agent to add something to the list; the ticks stay on the things that were already there.
3. **Let the agent read what you chose**: you tick the parts you want in its page, and the agent reads the ticks when you ask it to go on.
4. **Share a panel of your own plugin**: one declaration on the server and one call in the browser, and its values are saved and live.

## Key settings

1. `shared-panels.ceiling`: the most keys and bytes that one panel may keep, whatever its plugin asks for.
