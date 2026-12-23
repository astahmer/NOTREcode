import { assert, describe, it } from '@effect/vitest'
import { typecheckInputs } from '../inputs.ts'

describe('typecheck inputs', () => {
  it('walks every directory of the tsconfig include list for TypeScript', () => {
    assert.deepStrictEqual(typecheckInputs(['plugins/*/src', 'packages/*/test']), [
      'plugins/*/src/**/*.ts',
      'packages/*/test/**/*.ts',
      'plugins/*/src/**/*.tsx',
      'plugins/*/src/**/*.mts',
      'plugins/*/src/**/*.cts',
      'packages/*/test/**/*.tsx',
      'packages/*/test/**/*.mts',
      'packages/*/test/**/*.cts',
      '**/package.json',
      'package.json',
      'pnpm-lock.yaml',
      'tsconfig.base.json',
      'tsconfig.json',
      'tooling/**/*.ts',
      'tooling/**/*.json',
    ])
  })

  it('keeps a listed file as it is, and never doubles the slash of a directory entry', () => {
    assert.deepStrictEqual(typecheckInputs(['vitest.config.ts', 'docs/guide/']).slice(0, 2), ['vitest.config.ts', 'docs/guide/**/*.ts'])
  })

  it('always reads what pins the compiler and the manifests, so a dependency bump reruns the gate', () => {
    const globs = typecheckInputs([])
    for (const pinned of ['package.json', 'pnpm-lock.yaml', 'tsconfig.base.json', 'tsconfig.json']) assert.include(globs, pinned)
  })

  it('reads the tooling folders the include list leaves out, which its files import from', () => {
    assert.include(typecheckInputs(['vitest.config.ts']), 'tooling/**/*.ts')
  })
})
