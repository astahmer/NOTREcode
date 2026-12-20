/**
 * M3's static shadow in the lander (one-landing-path P16): which red static steps the comparison is asked about, and
 * how its answer is logged beside the gate's own. land-git.sh excuses a step it answers pass for.
 */

const lineColumns = 140

export const LanderStaticShadow = {
  steps: (steps: ReadonlyArray<{ readonly step: string; readonly rc: string | undefined; readonly killed: boolean }>) =>
    steps.filter(step => !step.killed && step.rc !== '0').map(step => step.step),
  record: (input: { readonly step: string; readonly rc: number; readonly output: string; readonly time: string }) => {
    const line = (input.output.split('\n')[0] ?? '').slice(0, lineColumns)

    return { line, shadowLog: `== ${input.step}\n${input.output}`, note: line === '' ? '' : `${input.time} m3 ${line} rc=${input.rc}\n` }
  },
}
