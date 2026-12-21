---
readme: plugins/backlog/README.md
screenshots: plugins/backlog/artifacts/backlog-desktop-01-board.png, apps/web/artifacts/backlog-desktop-02-item.png, apps/web/artifacts/backlog-desktop-03-in-review.png, plugins/backlog/artifacts/backlog-phone-01-board.png
recordings: plugins/backlog/artifacts/backlog-list.txt, plugins/backlog/artifacts/backlog-move.txt
recommended: yes
---

A kanban board shared by people and agents: items, claims, item → thread + workspace + agent run → review → done, `b:<id>` references and GitHub/Linear sync. Off by default.

## Use cases

1. **Let agents pick up the next ticket**: an agent claims an item, works in its own workspace, and the item moves to review when the run ends.
2. **Keep GitHub issues and the board in sync**: `backlog.sync` mirrors issues both ways through `gh`.
3. **Reference work in chat**: `b:k3f9` in a message links the item and moves it to doing.
4. **Split work and start what is ready**: `backlog.split` breaks a large item into children, `backlog.ready` says which items an agent can start now and why the rest wait, and a parent rolls up to review once its children finish.

## Key settings

1. `backlog.reviewMode`: whether a finished item goes through a review gate before done.
2. `backlog.leaseMinutes`: how long a claim holds before another agent may take the item.
3. `backlog.parentWhenChildrenDone`: what a parent does once its children finish (`review` by default).
