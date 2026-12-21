import { describe, it } from '@effect/vitest'
import { expect } from 'vitest'
import { Preflight } from '../main.ts'

/**
 * The preflight must answer as the landing gate would: every red step named at once, and the steps the lander repairs
 * itself (fmt, regen, map, and features beside one of them) never failing it — otherwise it refuses lines the gate lands.
 */

const outcome = (name: string, code: number) => ({ name, code, millis: 1000, stdout: '', stderr: '' })

describe('the preflight verdict', () => {
  it('names every red step, not the first one', () => {
    const verdict = Preflight.judge([outcome('typecheck', 1), outcome('lint', 1), outcome('fmt', 0), outcome('features', 1)])
    expect(verdict.failing).toEqual(['typecheck', 'lint', 'features'])
    expect(verdict.repaired).toEqual([])
  })

  it('leaves fmt, regen and map to the lander, and features beside them', () => {
    const verdict = Preflight.judge([outcome('typecheck', 0), outcome('regen', 1), outcome('features', 1), outcome('fmt', 1)])
    expect(verdict.failing).toEqual([])
    expect(verdict.repaired).toEqual(['regen', 'features', 'fmt'])
  })

  it('ends with one line naming the red steps and the repaired ones', () => {
    const lines = Preflight.report([outcome('typecheck', 1), outcome('regen', 1)])
    expect(lines).toEqual([
      'red typecheck 1.0 s',
      'fix regen 1.0 s',
      'preflight: red typecheck; fix them all, then run it again; the lander regenerates and commits regen at landing',
    ])
  })

  it('shows a green step its own summary line, so a lint that read files says how many', () => {
    const lint = { ...outcome('lint', 0), stdout: 'Finished in 9s on 6612 files.\nlint: all 6 steps green; oxlint read 6612 files\n' }
    expect(Preflight.report([lint, outcome('fmt', 0)])).toEqual([
      'ok  lint 1.0 s (lint: all 6 steps green; oxlint read 6612 files)',
      'ok  fmt 1.0 s',
      'preflight: green',
    ])
  })

  it('runs the gate static steps, then the whole-tree guards the gate would otherwise only run as tests', () => {
    expect(Preflight.steps.map(step => step.name)).toEqual(['typecheck', 'lint', 'fmt', 'regen', 'map', 'features', 'agents', 'guards'])
  })

  it('typechecks the affected packages like the gate, instead of forcing the whole repository', () => {
    expect(Preflight.steps.find(step => step.name === 'typecheck')?.command).toEqual(['node', 'tooling/typecheck/main.ts'])
  })
  it('keeps the head of a long red output, where a ratchet names the rule over its cap', () => {
    const output = ['over cap: rule-a 3 > 2', ...Array.from({ length: 60 }, (_, index) => `  finding ${index}`), 'lint: 1 of 6 steps red: ratchet'].join('\n')
    const lines = Preflight.excerpt(output).split('\n')
    expect(lines).toHaveLength(41)
    expect(lines[0]).toBe('over cap: rule-a 3 > 2')
    expect(lines.at(-1)).toBe('lint: 1 of 6 steps red: ratchet')
  })
})
