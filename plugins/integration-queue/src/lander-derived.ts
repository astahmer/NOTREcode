/**
 * Which red gates the lander's derived repair owns (one-landing-path P16): fmt, regen and map are generated output and
 * derived_fix regenerates them. A features red is theirs only beside one of them (a scene index regen rewrites), and a
 * tests red only when every new failure is a test that reads generated output. Any other red step, or one that never
 * wrote its rc, refuses as it is.
 */

const steps = ['typecheck', 'lint', 'fmt', 'regen', 'map', 'features', 'tests', 'system'] as const

const generatedSteps = new Set<string>(['fmt', 'regen', 'map'])

const generatedReaders = new Set([
  'apps/cli/test/generated.test.ts',
  'apps/cli/test/help-tiers.test.ts',
  'apps/cli/test/command-aliases.test.ts',
  'apps/cli/test/exposed-flag-descriptions.test.ts',
  'packages/sdk/test/codegen.test.ts',
  'packages/sdk/test/codegen-ref-escaping.test.ts',
])

const readsGenerated = (file: string) => generatedReaders.has(file) || (file.startsWith('tooling/regen/test/') && file.endsWith('.test.ts'))

const onlyGeneratedReaders = (newTests: ReadonlyArray<string>) => newTests.length > 0 && newTests.every(id => readsGenerated(id.split(' ')[0] ?? id))

export const LanderDerived = {
  steps,
  readsGenerated,
  owned: (input: { readonly rcs: Readonly<Partial<Record<(typeof steps)[number], string | undefined>>>; readonly newTests: ReadonlyArray<string> }) => {
    const red = steps.filter(step => input.rcs[step] !== '0')
    const generated = red.some(step => generatedSteps.has(step))
    const owned = red.every(
      step => generatedSteps.has(step) || (step === 'features' && generated) || (step === 'tests' && onlyGeneratedReaders(input.newTests)),
    )

    return owned && red.some(step => step !== 'features')
  },
  /** The files a derived repair reruns: each one a new red names (`<file> > <test>`), once. */
  rerunFiles: (newTests: ReadonlyArray<string>) => [...new Set(newTests.map(id => id.split(' > ')[0] ?? '').filter(file => file !== ''))].toSorted(),
  note: (input: { readonly files: number; readonly seconds: number }) =>
    input.files === 0
      ? `; derived checks re-ran in ${input.seconds}s, no file changed`
      : `; derived ${input.files} file(s) regenerated and committed in ${input.seconds}s`,
}
