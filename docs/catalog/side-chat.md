---
readme: plugins/side-chat/README.md
---

A side chat about the current thread: a fork that knows everything the thread knew, answers in its own thread, and never posts into the main one unless one answer is copied over. It opens in the web side panel (the right dock) and as the TUI's `/side` screen.

## Use cases

1. **Ask about a long thread without derailing it**: `notre threads side ask <thread> "where should I look?"` asks in a fork of the thread, which reads the shared part from the provider's cache where it can; the answer stays there and the thread gains no message.
2. **Check a suspicion first**: open the panel, put a question that would be noise in the thread, and read the answer beside the thread you are reading.
3. **Keep one answer**: `notre threads side promote <thread> <message>` copies that answer into the thread as a note, attributed to whoever promoted it and marked `side-chat.note`.

## Key settings

1. `side-chat.enabled`: turn the built-in off; the three `threads.side.*` operations then answer as unknown, and the panels hide.
2. `side-chat.onlyReads`: every new side chat only reads. Off by default.

A side chat may change files where its thread may. One opened from a thread that only reads, or by an agent, only reads: that is a setting of its own thread, and a person may lift it there.
