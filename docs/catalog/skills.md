---
readme: plugins/skills/README.md
recordings: plugins/skills/artifacts/skills-list.txt
---

Skills are folders with a SKILL.md: installed per installation or per project, listed and read only when a task matches, so they cost no context until needed.

## Use cases

1. **Teach agents your release process**: drop a `release` skill in `.agents/skills/`; agents find it when a task mentions releasing.
2. **Install a skill pack**: packs bring skills with them; `notre skills list` shows what is installed and where.
3. **Keep a skill to one project**: a skill under the project's `.agents/skills/` is found only in that project's threads, so a client's conventions never leak into another project.

## Key settings

1. `skills.projectRoots`: the project folders searched for skills (default `.agents/skills` and `.claude/skills`), read like AGENTS.md, with no trust check.
