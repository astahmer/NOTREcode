import { assert, describe, it } from '@effect/vitest'
import { successorArguments } from '../src/serve-successor.ts'

describe('the successor a restart starts', () => {
  it('binds what the config names when this server was given no --host, so the Wi-Fi press reaches the LAN', () => {
    const words = successorArguments({ port: '7340', host: undefined, hot: false })
    assert.isFalse(words.includes('--host'), `the successor pinned the old bind: ${words.join(' ')}`)
    assert.deepStrictEqual(words.slice(0, 4), ['serve', '--successor', '--port', '7340'])
  })

  it('keeps a --host this server was started with', () => {
    const words = successorArguments({ port: '7340', host: '100.64.0.7', hot: false })
    assert.deepStrictEqual(words.slice(words.indexOf('--host'), words.indexOf('--host') + 2), ['--host', '100.64.0.7'])
  })
})
