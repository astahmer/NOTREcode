---
work: plan
id: hth29d7p
workstream: rcjhw814
short: Health
audience: internal
---

# Health in Settings

The owner asked why Run doctor appeared to do nothing (ccjp7yv2) and how to start a thread from a warning (fqawsy29).

| Status | Decision |
| --- | --- |
| DECIDED | Run doctor shows progress, failure or a dated report above the list. Passed checks fold together. |
| DECIDED | Start a thread opens an unsent, editable draft for one problem. Keep the Work panel's empty thread if the person leaves. Open thread returns to it without replacing edits. |
| DECIDED | For 2nvcjp8x, offer one thread beside Run doctor for all unresolved failures and fresh Doctor warnings and failures. Reuse its open thread without replacing the person's draft. |
| DECIDED | Compare plugin requirements by plugin id. Doctor ignores a missing declaration only when the store records that exact account as removed. |
| DECIDED | A failure last seen before the present server started stays current until that server has run for one reporting interval. Without an interval, the last report must be more than 24 hours old. Show these older failures separately, with the last report time. Only a success means recovered. |

## Progress

| Slice | State |
| --- | --- |
| Run doctor | On main in `7cf983e724fe`. The many-row regression failed in `7a95c9e8ff4357d3` and passed in `e1d80e86cef6cfbb`. |
| Start a thread | Work and Health passed on the fleet in `8871b232fc83e1ba`. Health passed again with pictures in `fe3b87e5b58b3aca`. Before pictures are from `5bf1050474fdfae5`. |
| Restart and error details | The original code failed in `0fdee9f5dbacba9c`. Both restart cases, redaction and copy actions passed with the bundle checks in `b3b6a161bc00b4e4`. |
| Baseline | Unchanged main at `fbcbdbe75e2c` reproduced the read-growth failure in `827cb63758428ef7` and the exposure check in `0dfb9578c3614272`. |

- [x] For fqawsy29, the lead approved the pictures and the individual actions landed in `85ff1b0e8e8b` after the browser proof in `fe3b87e5b58b3aca`. ^hth29thr
- [x] For 2nvcjp8x, the visual lead approved the pictures and the combined action landed in `953549396ed4`. `plugins/health/test/health-threads.test.ts` verifies that all current problems share one thread separate from the individual threads. ^hth30grp
- [x] For ccjp7yv2, prove the REPL and removed-account fixes in `877334bc6abe` and `4e125aa72f9c`. Red in `30c9678ed409a04a` and `0fdee9f5dbacba9c`, green in `b3b6a161bc00b4e4`. Scratch CLI recording refreshed in `a75c148719888490`. ^hth29drs
- [ ] For ccjp7yv2, add a command to remove an account declaration from a profile without deleting the account or its login. The doctor repair is read-only. Resume when profile edits are in scope and the rule for inherited declarations is settled. ^hth29acc
- [ ] For ccjp7yv2, group storage and retention only when both reports identify the same cause. Storage currently reports a threshold alone. Resume when the backup work supplies evidence for both reports. ^hth29sts
- [ ] For ccjp7yv2, hold the clean-up action until the backup work can confirm a verified backup and enough free space. Explain any missing prerequisite and keep deletion under the person's control. ^hth29prn

Every line left here waits on other work: the profile-edit rule (hth29acc), the backup work (hth29sts, hth29prn), a provider profile (rk7tx3a9) and a scratch keeper that survives a server restart (b8m3kj6v).

## Managed storage retention

- [x] xjh739nn Build automatic clean-up and compress old transcripts through Leftovers. [Managed retention](../managed-retention.md) records 48 focused unit passes and m1 compile-cache.system.test.ts 262707f18fa4cad7 green. ^rtn7dk3m
- [ ] rtn7dk3m Verify real managed Claude resume from a compressed transcript when an authorized disposable provider profile is available. ^rk7tx3a9
- [ ] rtn7dk3m Restart and crash the scratch server with a surviving keeper and prove retention respects its lease. ^b8m3kj6v
- [x] rtn7dk3m A process killed at any step of a transcript conversion no longer blocks the next resume or clean-up. A lock or reader marker records its owner's pid; a dead owner's lock is taken over under a second marker that rechecks it, a dead reader marker no longer blocks Leftovers, the lock holder removes a killed conversion's temporary link, and a resume keeps the plain copy when a kill left both. Before the fix, each of the four cases of `plugins/agent-runtimes/test/transcript-files.test.ts` ("a process killed at any step…") failed on main `f1760e239fe8`; after it, the file passed 5 of 5. Interruption before linking was already safe: the temporary folder is scoped and the source stays. ^p9s6w4cz
