import { JjFailureCause } from '@notrecode/runtime-contracts/workspace-operations'

/** Each cause jj's first error line names, and the one step that fixes it. */
const known: ReadonlyArray<{ readonly cause: JjFailureCause; readonly pattern: RegExp; readonly step: (subject: string) => string }> = [
  {
    cause: 'immutable',
    pattern: /^Commit \S+ is immutable/u,
    step: () =>
      'it is on the trunk, a tag or another workspace’s working copy: `jj workspace list` names the workspace holding it; run `jj new main` there, then retry.',
  },
  {
    cause: 'missing-revision',
    pattern: /^Revision [`"](?<subject>[^`"]+)[`"] doesn't exist/u,
    step: subject => `\`${subject}\` is not in this repository: \`jj git fetch\` first, or create the bookmark.`,
  },
  {
    cause: 'conflicted-bookmark',
    pattern: /^(?:Name|Revset) [`"](?<subject>[^`"]+)[`"] (?:is conflicted|resolved to more than one revision)/u,
    step: subject =>
      `\`${subject}\` points at several revisions: pick one with \`jj bookmark set ${subject} -r <revision>\` (often \`${subject}@origin\`), then retry.`,
  },
  { cause: 'stale-working-copy', pattern: /working copy is stale/iu, step: () => 'run `jj workspace update-stale` in the workspace, then retry.' },
]

/** The first line that says something: jj's `Error:` line, else the first line that is not a hint or a warning. */
const firstMeaningfulLine = (stderr: string): string => {
  const lines = stderr
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
  const error = lines.find(line => line.startsWith('Error:'))
  if (error !== undefined) return error.slice('Error:'.length).trim()
  return lines.find(line => !/^(?:Hint|Warning):/u.test(line)) ?? ''
}

/**
 * A failed command's stderr read once into what the person sees: jj's own first error line and the one step that fixes
 * it. A message no pattern knows keeps `fallback` as its step.
 */
export const explainJjStderr = (input: { readonly stderr: string; readonly fallback: string }) => {
  const message = firstMeaningfulLine(input.stderr)
  const unknown: JjFailureCause = 'other'
  for (const entry of known) {
    const match = entry.pattern.exec(message)
    if (match !== null) return { cause: entry.cause, message, hint: entry.step(match.groups?.subject ?? '') }
  }
  return { cause: unknown, message, hint: input.fallback }
}
