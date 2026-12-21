import { describe, expect, it } from '@effect/vitest'
import { Scratch } from '../src/scratch/instance.ts'

/**
 * `up --project <dir>`: the dev entry boots without a project unless told one, and the project-scoped built-ins (the
 * file and shell tools, their Files panel, the palette's Files tab) then load nothing. Opt-in, so every other scratch
 * capture keeps the instance it had.
 */
describe('scratch up --project', () => {
  it('hands the dev entry the project folder only when one is named', () => {
    const base = { dev: '/repo/apps/web/src/dev.ts', home: '/tmp/s/home', keepConfig: false }
    expect(Scratch.devArguments({ ...base, project: undefined })).toEqual(['/repo/apps/web/src/dev.ts', '--port', '0', '--home', '/tmp/s/home'])
    expect(Scratch.devArguments({ ...base, keepConfig: true, project: '/tmp/demo' })).toEqual([
      '/repo/apps/web/src/dev.ts',
      '--port',
      '0',
      '--home',
      '/tmp/s/home',
      '--keep-config',
      '--project',
      '/tmp/demo',
    ])
  })
  it('binds loopback unless --host names an address, such as the Tailscale IP', () => {
    const base = { dev: '/repo/apps/web/src/dev.ts', home: '/tmp/s/home', keepConfig: false, project: undefined }
    expect(Scratch.devArguments(base)).not.toContain('--host')
    expect(Scratch.devArguments({ ...base, host: '100.64.0.7' }).slice(-2)).toEqual(['--host', '100.64.0.7'])
  })
})
