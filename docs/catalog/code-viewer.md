---
readme: plugins/code-viewer/README.md
---

Read any change as code: a thread's change set, a revision, a range, a pull request or a file at a revision, with a filterable file tree, split or unified layout, and go to definition and references at the exact commit you are reading. Agents open it for you with `viewer.open`.

## Use cases

1. **Review what an agent changed**: from a thread's menu, "Open changes in viewer" lists every changed file; `j` and `k` step through them, `v` marks each one viewed and `u` jumps to the next one left.
2. **Follow a call into code you did not write**: on a pull request, `gd` goes to the definition at the pull request's head commit, `gr` lists its references, and `Alt+Left` comes back.
3. **Let an agent show you the place it means**: an agent answers "the bug is here" with `viewer.goto`, and your open panel moves to that file and line.
