---
readme: plugins/threads/README.md
screenshots: plugins/threads/artifacts/desktop-02-conversation.png, plugins/threads/artifacts/desktop-branches-01-tree.png, apps/web/artifacts/desktop-branches-02-compare.png, plugins/threads/artifacts/phone-02-conversation.png, plugins/threads/artifacts/phone-branches-01-tree.png
recordings: plugins/threads/artifacts/threads-messages.txt, plugins/threads/artifacts/threads-digest.txt
---

A thread is where work happens: people and agents post messages to it, fork it to try another approach, link it to related work, and export it as a file.

## Key settings

1. `threads.autoArchive`: archive a thread after its idle threshold (default on; turn it off per installation with `notre config set threads.autoArchive false`, or per thread).
2. `threads.settleAfterHours`: hours without a write before a thread counts as done, which `threads.housekeeping` reports (default 6).
3. `threads.archiveAfterDays`: days without a write, total idle, before the auto-archive sweep archives the thread (default 7).
4. `threads.sweepEveryMinutes`: how often the sweep looks for idle threads (default 60); the first one runs a minute after boot.

Deletion is never automatic: `notre threads deletable` previews archived threads past `--older-than-days` (default 30) and `notre threads delete <id…> --yes` deletes the ones still archived. Without `--yes` it says what would go and which threads were forked from each. A fork keeps every message it shows; `--forks <id…>` deletes the forks you name as well.

## Use cases

1. **Try two approaches side by side**: fork a thread at any message (`notre threads fork`), let one agent continue each branch, then compare them with `threads.diff` before keeping one.
2. **Find that thread from last week**: `notre threads search "rate limiter"` ranks every message of every thread; the web search shows the same hits.
3. **Move a thread to another machine**: `notre threads export` writes the whole thread with its provenance; `threads import` on the other installation restores it.
