# Fleet command: one unit file on the hosts, against the same file here

The owner wants a fleet run to feel like a local one: first output under 1 s, and the verdict within 1 s of a local run.
This bench measures both on the real hosts, and what the shared ssh connection saves per call.

```sh
node verification/bench/fleet-command/run.ts [--file <unit test>] [--runs 3] [--seconds 60] [--waits] [--local]
```

| series         | what it runs                                                                            |
| -------------- | --------------------------------------------------------------------------------------- |
| `connect-new`  | `ssh <host> true` on a connection of its own, per host                                  |
| `connect-kept` | the same on the connection the queue's client keeps for ten idle minutes                |
| `behind-waits` | `connect-kept` while 12 calls stay open on the same connection; only with `--waits`     |
| `beside-waits` | the same, with those 12 on the connection for calls that stay open; only with `--waits` |
| `fleet`        | `test:remote -- run unit --fresh <file>`, with the phases the client reports            |
| `local`        | the same file in Vitest here, only with `--local`, because it loads this machine        |

No new sample starts after `--seconds`; one that has started ends first, so run this while the hosts' queues are short. A sample that did not exit 0 is printed and left out of the medians. For a number from before
this change, run the bench's `fleet` command from a checkout of main at `28440b9846f4`.

## Numbers

Median of 5 on 2026-12-24, from the M4 at load about 21:

| host    | `connect-new` | `connect-kept` |
| ------- | ------------- | -------------- |
| cachyos | 348 ms        | 120 ms         |
| emi     | 389 ms        | 120 ms         |
| m1      | 470 ms        | 143 ms         |

A short call while 12 others stay open to the same host, on their connection (before) or on one of its own (after): `behind-waits` and
`beside-waits`. Median of 9 with `--waits --runs 9`, 2026-12-24 about 11:43, from the M4, on sockets only the bench uses:

| host    | before | after |
| ------- | ------ | ----- |
| cachyos | 231 ms | 29 ms |
| emi     | 305 ms | 55 ms |
| m1      | 283 ms | 60 ms |

In real use the same day, 25 samples per host in about a minute: m1 refused 22, emi 17 and cachyos 4, with 11 to 21 of our calls open per host.

`fleet`, one small unit file, 3 samples on main `9b290cf2da30`, 2026-12-24 about 10:52, the M4 at load 14 to 17, every sample on emi:

| phase                       | sample 1 | sample 2 | sample 3 |
| --------------------------- | -------- | -------- | -------- |
| snapshot                    | 3.9 s    | 0.4 s    | 1.1 s    |
| asking the hosts            | 5.5 s    | 8.5 s    | 5.8 s    |
| sending the run             | 0.3 s    | 0.5 s    | 0.6 s    |
| waiting in the host's queue | 0.8 s    | 5.5 s    | 46.4 s   |
| checkout and packages       | 0.2 s    | 0.8 s    | 1.1 s    |
| Vitest start to first file  | 1.8 s    | 3.4 s    | 2.3 s    |
| **first output**            | 10.8 s   | 9.8 s    | 8.5 s    |
| **verdict**                 | 13.8 s   | 20.3 s   | 59.1 s   |

The `status` verb of `host.sh`, which every command asks of each host, timed on the host without ssh. It went through every kept run about 13
times; now it does so once. Median of 5, old and new in turn, 2026-12-24 about 11:10:

| host    | kept runs | before | after  |
| ------- | --------- | ------ | ------ |
| cachyos | 2,173     | 2.07 s | 0.72 s |
| emi     | 2,717     | 1.58 s | 0.50 s |
| m1      | 2,638     | 1.86 s | 0.48 s |

`fleet` again with that change, same file, 3 samples on `4a4d3da652e6` plus the change, 2026-12-24 about 11:20, the M4 at load 13 to 14, every
sample on emi:

| phase                       | sample 1 | sample 2 | sample 3 |
| --------------------------- | -------- | -------- | -------- |
| snapshot                    | 0.9 s    | 0.9 s    | 1.0 s    |
| asking the hosts            | 1.1 s    | 1.0 s    | 0.9 s    |
| sending the run             | 0.3 s    | 0.5 s    | 0.4 s    |
| waiting in the host's queue | 1.6 s    | 8.8 s    | 6.0 s    |
| checkout and packages       | 0.4 s    | 0.4 s    | 1.2 s    |
| Vitest start to first file  | 3.1 s    | 3.3 s    | 2.3 s    |
| **first output**            | 3.0 s    | 2.7 s    | 2.8 s    |
| **verdict**                 | 8.3 s    | 16.0 s   | 13.0 s   |

The two `fleet` tables are half an hour apart, not in turn, and the connection was faster the second time. The change alone explains 1.1 to
1.4 s per host of the 4.4 to 7.6 s that asking the hosts lost; the rest is not explained. The verdict still depends mostly on the queue.

The `local` series has no numbers yet. The numbers from before the change come from the run records the hosts kept, not from this bench: see
[verification-speed.md, section 6](../../../plans/work/verification-speed.md#6-outside-the-gates-clock).
