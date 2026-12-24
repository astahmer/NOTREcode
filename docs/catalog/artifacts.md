---
readme: plugins/artifacts/README.md
screenshots: apps/web/artifacts/desktop-attachments-01-composer.png, plugins/artifacts/artifacts/desktop-attachments-02-timeline.png, plugins/artifacts/artifacts/phone-attachments-02-timeline.png
recordings: plugins/artifacts/artifacts/artifacts-list.txt, apps/cli/artifacts/chat-attach.txt
---

Files and images as content-addressed artifacts: message attachments, tool screenshots, size limits and retention; images reach vision models.

## Use cases

1. **Paste a screenshot of the bug**: attach it to a message; the agent's vision model sees it.
2. **Keep disk use bounded**: `artifacts.retentionDays` and `artifacts.maxTotalBytes` prune old files automatically; pictures and recordings stay until you delete them.
3. **Show the agent the design you want**: paste a mockup image into the composer; it is stored once by content, reaches the vision model, and the same image attached twice costs no extra disk.

## Key settings

1. `artifacts.retentionDays`: days an unreferenced artifact is kept before pruning (never a picture or recording).
2. `artifacts.maxBytes`: largest single file accepted, 200 MiB by default and 1 GiB at most (`notre config set artifacts.maxBytes 314572800` for 300 MiB). The web composer follows it up to 380 MiB, the most a page can hold.
