---
readme: plugins/draft-names/README.md
---

Names in drafts: as you type a message, the drawer above the message box asks which file or thread you mean, so an agent gets the right path or thread id without you pasting it. Off by default (owner, 2026-12-28). Once you turn it on in Plugins it asks about files by itself; threads wait for you unless you change the setting.

## Use cases

1. **Name a file without pasting its path**: you type "the billing module", the drawer offers the one file that matches, and you confirm it with one click.
2. **Point at a thread**: with the default setting you press **Check names** to ask about a thread; nothing reads your draft for threads before that.
3. **Turn it off or change how it asks**: disable the plugin in the Plugins panel, or set `ask` to `all` to get threads asked by themselves too.

## Key settings

1. `draft-names.enabled`: the switch. Off removes the drawer from every composer; the draft and the caret stay.
2. `draft-names.ask`: `files` (default) asks about files by itself and threads when you press Check names; `all` asks about files and threads by itself; `press` asks only when you press Check names.
