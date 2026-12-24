# How long a new workspace makes the others wait

In a repository jj shares with git, every `jj` command that records a working copy takes one lock for the whole
repository. `jj workspace add` held it until the last file of the new workspace was written, so every agent's
`jj status`, `describe` or `new` waited for that. A workspace is now registered empty, and `jj sparse reset` writes its
files under the new workspace's own lock.

```sh
node verification/bench/workspace-lock/run.ts                          # 16,000 files, 3 rounds, a neighbour asks `jj status`
node verification/bench/workspace-lock/run.ts --files 4000 --runs 2    # shorter
node verification/bench/workspace-lock/run.ts --alone                  # the creation itself, no neighbour
```

Each round creates one workspace the old way and one the new way, in turn, in a scratch repository. The bench prints
numbers and asserts nothing; `plugins/workspace/test/checkout.system.test.ts` proves the order.

## Numbers (2026-12-24, M1 Mac, jj 0.48.0, 16,000 files of 4 KiB, load 14 to 32)

| what                                                | before | after  | samples                                                              |
| --------------------------------------------------- | ------ | ------ | -------------------------------------------------------------------- |
| the neighbour's slowest `jj status` in one creation | 18.9 s | 0.49 s | 18.9, 16.3, one not recorded; 0.29, 0.49, 0.85                       |
| creation, with that neighbour asking                | 19.9 s | 30.6 s | 19.9, 17.3, one not recorded; 22.9, 30.6, 33.4                       |
| creation, no neighbour, this bench                  | 27.5 s | 34.1 s | 18.3, 27.5, 29.8; 32.4, 34.1, 41.7                                   |
| creation, no neighbour, the jj commands by hand     | 23.6 s | 26.9 s | 18.1, 22.6, 24.5, 36.6; 17.8, 23.0, 30.7, 33.7 (two runs overlapped) |

The creation itself did not get faster, and may be a few seconds slower: the medians say so every time, but single
runs of the same command differ by a factor of two on this busy machine. The processor time is the same (about 7 s both
ways); the rest is waiting for the file system to make 16,000 files.
