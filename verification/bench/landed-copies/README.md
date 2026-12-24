# Landed copies: what it costs to tell which branches `main` already holds

The branch map, the History view and Land's count ask the same question (`makeLandedCopies`,
[`plugins/workspace/src/landed-copies.ts`](../../../plugins/workspace/src/landed-copies.ts)): which of these revisions does
the base hold under another commit id? This bench asks it about every bookmark of a real repository, and only reads it.

```sh
node verification/bench/landed-copies/run.ts --repo <checkout> [--base <commit>] [--rounds 5]
```

Pin `--base` to a commit id to compare two versions of the code on the same history.

| read    | what it is                                                         |
| ------- | ------------------------------------------------------------------ |
| `first` | an empty memory: the first read after a server start               |
| `again` | the same question, nothing changed                                 |
| `moved` | the memory was filled at the base's parent, the base then moved on |

## Numbers

2026-12-24, this Mac (M4, load average 15 to 18 while running), 1,068 bookmarks on a `main` of 12,530 commits, base
`486dcd85262e`, three rounds of each version in turn. Range over the rounds.

| read               | before    | after       |
| ------------------ | --------- | ----------- |
| `first`            | 2.4–6.1 s | 9.6–17.6 s  |
| `again`            | 1.9–4.0 s | 0.06–0.08 s |
| `moved`            | 2.0–3.3 s | 0.32–0.47 s |
| landed copies told | 16        | 425         |

The first read costs more because it now compares what the old one lost: the answer passed jj's 64 KB output bound, and
the part cut off read as "not a copy". It runs about 420 `jj interdiff` commands, half of which find a copy.
