---
readme: plugins/disk/README.md
screenshots: plugins/disk/artifacts/generated/panel-disk-desktop.png, plugins/disk/artifacts/generated/panel-disk-phone.png
recordings: plugins/disk/artifacts/generated/disk.headroom.txt, plugins/disk/artifacts/generated/disk.preview.txt, plugins/disk/artifacts/generated/disk.reclaim.txt, plugins/disk/artifacts/generated/disk.scan.txt
---

What this installation's threads and shared caches cost on disk, what reclaiming them would really free, and a preview a
person confirms first. The Storage panel shows the volume bar with its warning floor, the threads ranked by what
reclaiming them would free, the shared stores and the folders nobody claims; the same numbers answer from `notre disk`, so
an agent gets the headroom check before it starts a heavy install or build.

## Use cases

1. **Find out what ate the disk**: open the Storage panel and read the threads ranked by reclaimable bytes, each row split into the bytes only it holds and the bytes it shares, after which one click gives the receipt before anything is removed.
2. **Start a heavy install without filling the volume**: `notre disk headroom` says whether the build fits above the floor, and the one reclaim that would make room.
3. **Clean up a shared package store**: preview the store's own prune first; the receipt lists the bytes its prune would free and what a later install re-downloads, and only a person confirms it.

## Key settings

1. `disk.floorBytes`: the free-space floor the warning and the headroom check hold the volume to (15 GiB by default).
2. `disk.percentFloor`: the same floor as a share of the volume, so a bigger disk deserves a bigger margin (5 % by default).
3. `disk.warn`: publish one notification when free space crosses the floor, resolved when the volume recovers (on by default).
4. `disk.staleAfterMs`: how old the numbers may get before a read schedules a new walk (10 minutes by default).
5. `disk.liveWriteMs`: a workspace written within this window is blocked from reclaim, because a thread may still be running there (10 minutes by default).
