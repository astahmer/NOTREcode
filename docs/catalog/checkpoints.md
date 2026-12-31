---
readme: plugins/checkpoints/README.md
---

A checkpoint at every agent turn start; rewind the files and the thread together, as one reversible step.

## Use cases

1. **Undo the last two turns**: `notre checkpoints rewind` restores the code and the transcript to where they were.
2. **Compare before and after a turn**: `checkpoints.diff` shows what one turn changed, and `since` starts it from a message
   or the turn itself.
3. **Try an earlier point at no risk**: a rewind is one reversible step, so going back to compare costs nothing.

## Key settings

1. `checkpoints.eachTurn`: take a checkpoint at every agent turn start.
