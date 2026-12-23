import { assert, describe, it } from '@effect/vitest'
import { HandEdits } from '../hints.ts'

describe('the hand-edit scan', () => {
  it('flags a config.json instruction and a JSON object example, and leaves a command alone', () => {
    const flagged = HandEdits.of({
      path: 'apps/cli/src/x.ts',
      text: [
        'const a = \'Set "federation": { "enabled": true } in ~/.notrecode/config.json, then start a server.\'',
        'const b = \'Add { "token": "secret:ALIAS", "participant": { "id": "me" } } under server.tokens.\'',
        "const c = 'Run `notre config set server.port 8080`, or pass --port.'",
      ].join('\n'),
    })
    assert.deepStrictEqual(
      flagged.map(violation => ({ line: violation.line, rule: violation.rule })),
      [
        { line: 1, rule: 'config-file-edit' },
        { line: 2, rule: 'json-edit' },
      ],
    )
  })

  it('skips comments: a doc comment that names config.json never reaches a person', () => {
    assert.deepStrictEqual(HandEdits.of({ path: 'packages/x/src/y.ts', text: '/** `participant` in config.json. */\nconst a = 1\n' }), [])
  })

  it('keeps a reviewed literal, and reports the entry once the literal is edited away', () => {
    const path = 'plugins/x/src/y.ts'
    const allow = [{ path, match: '"hooks": {', reason: 'the file format it rejected' }]
    const reviewed = HandEdits.review([{ path, text: 'export const why = \'an object with "hooks": { … }\'\n' }], allow)
    assert.deepStrictEqual(reviewed.violations, [])
    assert.deepStrictEqual(reviewed.stale, [])
    const fixed = HandEdits.review([{ path, text: 'export const why = "the hooks file is malformed"\n' }], allow)
    assert.deepStrictEqual(fixed.violations, [])
    assert.deepStrictEqual(fixed.stale, allow)
  })
})
