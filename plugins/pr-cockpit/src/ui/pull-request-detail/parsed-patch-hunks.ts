import { processState } from '@notrecode/kernel/process-state'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import { parseUnifiedPatch } from '../../domain/unified-patch.ts'
import type { PatchHunk } from '../../domain/unified-patch.ts'

const parsedPatches = processState({
  key: '@notrecode/pr-cockpit/ui/pull-request-detail/parsed-patch-hunks#parsedPatches',
  make: () => new WeakMap<object, ReadonlyArray<PatchHunk>>(),
})

export const parsedHunksOf = (file: Pick<PullRequestFile, 'path' | 'patch'>, patch: string): ReadonlyArray<PatchHunk> => {
  const held = parsedPatches.get(file)
  if (held !== undefined) {
    return held
  }
  const hunks = parseUnifiedPatch(patch)
  parsedPatches.set(file, hunks)
  return hunks
}
