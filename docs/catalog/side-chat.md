---
readme: plugins/side-chat/README.md
---

A side thread about the current thread: it reads that thread's transcript as read-only context, answers in its own thread, and never posts into the parent unless one answer is copied over. It opens in the web side panel (the right dock) and as the TUI's `/side` screen.

## Use cases

1. **Ask about a long thread without derailing it**: `notre threads side ask <thread> "where should I look?"` puts the question and a bounded transcript into the side thread, and the answer stays there; the parent gains no message.
2. **Check a suspicion first**: open the panel, put a question that would be noise in the thread, and read the answer beside the thread you are reading.
3. **Keep one answer**: `notre threads side promote <thread> <message>` copies that answer into the thread as a note, attributed to whoever promoted it and marked `side-chat.note`.

## Key settings

1. `side-chat.transcriptChars`: how much of the parent transcript one question carries, in characters (default 12000); older lines are dropped first.
2. `side-chat.transcriptMessages`: how many of the parent's newest messages one question reads (default 40).
3. `side-chat.enabled`: turn the built-in off; the three `threads.side.*` operations then answer as unknown, and the panels hide.
