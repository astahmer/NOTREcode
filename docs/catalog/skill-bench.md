---
readme: plugins/skill-bench/README.md
---

Find out whether a skill is any good. Play it against no skill, an older version or a rival on the same tasks, and a judge that does not know which is which picks the better answer in both orders. The Skill arena shows the match live, who is ahead and whether the lead is real. Every run gets a scratch home of its own, and nothing starts before you accept the estimate. Off by default.

## Use cases

1. **Is this skill worth its tokens**: open the Skill arena, press New match, pick the skill and leave the other side as no skill.
2. **Did my edit help**: play the edited folder against the installed version; the leaderboard ranks each version.
3. **Check a skill for free**: `notre skill-bench lint` reads its description, size and the files it names, and calls no model.
4. **No tasks yet**: `notre skill-bench draft` writes task files from the skill for you to review before a match.

## Key settings

Skill arena has no settings of its own. A match uses the tasks and the accounts of [evals](evals.md).
