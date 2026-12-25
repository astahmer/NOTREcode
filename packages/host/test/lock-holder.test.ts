import { assert, describe, it } from '@effect/vitest'
import { LockHolder } from '../src/index.ts'

describe('who holds a lock', () => {
  it('reads the age `ps` prints, from seconds to days', () => {
    const seconds = (text: string) => (LockHolder.ageOf(text) ?? Number.NaN) / 1000
    assert.deepStrictEqual(['00:07', '42:43', '03:00:01', '2-01:00:00'].map(seconds), [7, 2563, 10_801, 176_400])
    assert.isUndefined(LockHolder.ageOf('ELAPSED'))
  })

  it('knows a `notre serve` by its title and by its command line, and nothing else', () => {
    const serves = [
      'notre serve :7340',
      'notre serve :7340 draining for pid 12',
      '/usr/bin/node --max-old-space-size=4096 /opt/notre/apps/cli/src/main.ts serve --port 7340',
      '/opt/notre/notre.mjs --profile team serve',
      '/usr/local/bin/notre --safe serve',
    ]
    const others = [
      'notre mcp serve',
      'node /opt/notre/main.ts mcp serve',
      'notre keeper',
      'python3 -m http.server',
      'vite serve',
      '/Applications/Notes.app/Notes',
    ]
    assert.deepStrictEqual(
      serves.filter(command => !LockHolder.isServe(command)),
      [],
    )
    assert.deepStrictEqual(others.filter(LockHolder.isServe), [])
  })
})
