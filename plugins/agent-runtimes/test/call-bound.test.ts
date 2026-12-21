import { describe, expect, it } from 'vitest'
import { callBound } from '../src/call-bound.ts'

/** What a tool call's own input says about how long the hung-call watchdog should wait on it. */
describe('callBound', () => {
  it('a call run in the background is never waited on', () => {
    expect(callBound({ command: 'pnpm dev', run_in_background: true })).toEqual({ background: true })
  })

  it("a call's own timeout field, in milliseconds", () => {
    expect(callBound({ command: 'pnpm test', timeout: 600_000 })).toEqual({ timeoutMillis: 600_000 })
  })

  it('a command under coreutils timeout is bound by its duration', () => {
    expect(callBound({ command: 'timeout 3500 /Users/me/landq.sh wait 2469' })).toEqual({ timeoutMillis: 3_500_000 })
    expect(callBound({ command: 'cd /repo && timeout -k 10 --foreground 2h make' })).toEqual({ timeoutMillis: 7_200_000 })
    expect(callBound({ command: ['bash', '-lc', 'timeout 90m ./gate.sh'] })).toEqual({ timeoutMillis: 5_400_000 })
  })

  it('the longer of both bounds wins', () => {
    expect(callBound({ command: 'timeout 3500 landq.sh wait 1', timeout: 600_000 })).toEqual({ timeoutMillis: 3_500_000 })
  })

  it('a call that says nothing has no bound', () => {
    expect(callBound({ command: 'ls' })).toEqual({})
    expect(callBound({ file_path: '/a' })).toEqual({})
    expect(callBound('not an object')).toEqual({})
    expect(callBound({ command: 'echo timeout 30' })).toEqual({})
  })
})
