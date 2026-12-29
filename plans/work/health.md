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
| DECIDED | Compare plugin requirements by plugin id. Doctor ignores a missing declaration only when the store records that exact account as removed. |
| DECIDED | A failure last seen before the present server started stays current until that server has run for one reporting interval. Without an interval, the last report must be more than 24 hours old. Show these older failures separately, with the last report time. Only a success means recovered. |

## Progress

| Slice | State |
| --- | --- |
| Run doctor | On main in `7cf983e724fe`. The many-row regression failed in `7a95c9e8ff4357d3` and passed in `e1d80e86cef6cfbb`. |
| Start a thread | Work and Health passed on the fleet in `8871b232fc83e1ba`. Health passed again with pictures in `fe3b87e5b58b3aca`. Before pictures are from `5bf1050474fdfae5`. |
| Restart and error details | The original code failed in `0fdee9f5dbacba9c`. Both restart cases, redaction and copy actions passed with the bundle checks in `b3b6a161bc00b4e4`. |
| Baseline | Unchanged main at `fbcbdbe75e2c` reproduced the read-growth failure in `827cb63758428ef7` and the exposure check in `0dfb9578c3614272`. |

- [ ] Finish fqawsy29 after preflight and the lead's picture review. Keep Run doctor, its running state and Start a thread together in the owner's review. ^hth29thr
- [x] For ccjp7yv2, prove the REPL and removed-account fixes in `877334bc6abe` and `4e125aa72f9c`. Red in `30c9678ed409a04a` and `0fdee9f5dbacba9c`, green in `b3b6a161bc00b4e4`. Scratch CLI recording refreshed in `a75c148719888490`. ^hth29drs
- [ ] For ccjp7yv2, add a command to remove an account declaration from a profile without deleting the account or its login. The doctor repair is read-only. Resume when profile edits are in scope and the rule for inherited declarations is settled. ^hth29acc
- [ ] For ccjp7yv2, group storage and retention only when both reports identify the same cause. Storage currently reports a threshold alone. Resume when the backup work supplies evidence for both reports. ^hth29sts
- [ ] For ccjp7yv2, hold the clean-up action until the backup work can confirm a verified backup and enough free space. Explain any missing prerequisite and keep deletion under the person's control. ^hth29prn

Resume here with preflight and the lead's review of the full-size pictures.
