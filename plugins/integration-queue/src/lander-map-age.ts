/**
 * The note a gate's verdict adds when the test map main-check records falls behind (one-landing-path P16): no sha, a sha
 * the clone lacks, or more than the stale count of commits behind origin/main.
 */

const shaColumns = 12

export const LanderMapAge = {
  note: (input: {
    readonly recorded: string | undefined
    readonly inClone: boolean
    readonly behind: number | undefined
    readonly stale: number
    readonly date: string
  }) => {
    if (input.recorded === undefined || input.recorded === '') return '; test map has no sha: main-check never recorded one, every unit file is unrecorded'
    const sha = input.recorded.slice(0, shaColumns)
    if (!input.inClone) return `; test map sha ${sha} is not in this clone: main-check is not refreshing it`
    if (input.behind === undefined || input.behind <= input.stale) return ''

    return `; test map ${input.behind} commits behind main (${sha}, ${input.date}): main-check is not refreshing it`
  },
}
