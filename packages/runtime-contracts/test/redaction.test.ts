import { describe, expect, it } from 'vitest'
import { credentialKindsIn, redactText } from '../src/text.ts'

describe('redaction', () => {
  it('removes common credential shapes', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
    const input = [
      'key sk-ant-api03-abcdefghijklmnopqrstuv',
      'gh ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      `jwt ${jwt}`,
      'aws AKIAABCDEFGHIJKLMNOP',
      'Authorization: Bearer abcdefghijklmnop1234',
      'password = "hunter22hunter"',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----',
    ].join('\n')
    const result = redactText(input, [])
    for (const secret of ['sk-ant-api03', 'ghp_abc', jwt, 'AKIAABCD', 'abcdefghijklmnop1234', 'hunter22hunter', 'MIIabc'])
      expect(result.text).not.toContain(secret)
    expect(result.text).toContain('password = "[REDACTED:secret]"')
    expect(result.count).toBe(7)
  })

  it('names the kinds of credential a text holds, and none for a documented password', () => {
    expect(credentialKindsIn('aws AKIAABCDEFGHIJKLMNOP and AKIAABCDEFGHIJKLMNOQ\ngh ghp_abcdefghijklmnopqrstuvwxyz0123456789').toSorted()).toEqual([
      'aws-key',
      'github-token',
    ])
    expect(credentialKindsIn('Set `password: "hunter22hunter"` in config.yml.')).toEqual([])
  })

  it('redacts caller-supplied literals and ignores too-short ones', () => {
    const result = redactText('db pass is c0rrect-h0rse and id abc', ['c0rrect-h0rse', 'abc'])
    expect(result.text).toBe('db pass is [REDACTED:secret] and id abc')
    expect(result.count).toBe(1)
  })

  it('leaves ordinary code alone', () => {
    const code = 'const token = parseToken(input)\nfunction tokenize(source) { return source.split(" ") }'
    const result = redactText(code, [])
    expect(result.text).toBe(code)
    expect(result.count).toBe(0)
  })

  it('redacts tokenized URLs', () => {
    const result = redactText('open https://example.test/run?token=s3cr3t-value&job=42', [])
    expect(result.text).toBe('open https://example.test/run?token=[REDACTED]&job=42')
    expect(result.count).toBe(1)
  })

  it('redacts verification and one-time codes named by their label', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['verification code 123456', 'verification code [REDACTED:verification-code]'],
      ['one-time code: ABCD-1234', 'one-time code: [REDACTED:verification-code]'],
      ['enter this device code WXYZ-2345 now', 'enter this device code [REDACTED:verification-code] now'],
      ['code: ABCD-1234', 'code: [REDACTED:verification-code]'],
      ['login code is 654321', 'login code is [REDACTED:verification-code]'],
    ]
    for (const [input, expected] of cases) {
      const result = redactText(input, [])
      expect(result.text).toBe(expected)
      expect(result.count).toBe(1)
    }
  })

  it('never redacts bare PR and issue numbers', () => {
    for (const input of ['fixes #1234', 'PR 1234 merged', 'see pull/1234', 'issue #123456 closed', 'commit 123456'])
      expect(redactText(input, [])).toEqual({ text: input, count: 0 })
  })
})
