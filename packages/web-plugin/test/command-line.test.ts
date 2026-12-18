import { assert, describe, it } from '@effect/vitest'
import { CommandLines } from '../src/command-line.ts'

/** Owner 2026-12-17: a command reads as its chained commands, split where the shell splits them and nowhere else. */
describe('a command line split into its chained commands', () => {
  it('splits on top-level ;, |, || and && and keeps each joiner', () => {
    assert.deepStrictEqual(CommandLines.parts('cd web && pnpm build || echo failed; git status | head -3'), [
      { joiner: '', text: 'cd web' },
      { joiner: '&&', text: 'pnpm build' },
      { joiner: '||', text: 'echo failed' },
      { joiner: ';', text: 'git status' },
      { joiner: '|', text: 'head -3' },
    ])
  })

  it('leaves quotes, $(…) and escapes whole', () => {
    assert.deepStrictEqual(CommandLines.parts(String.raw`echo "a && b" 'c | d' $(ls; pwd) e\;f && done`), [
      { joiner: '', text: String.raw`echo "a && b" 'c | d' $(ls; pwd) e\;f` },
      { joiner: '&&', text: 'done' },
    ])
  })

  it('reads a line break as a split, and one after && as the same chain', () => {
    assert.deepStrictEqual(CommandLines.parts('pnpm install &&\n  pnpm test\necho ok'), [
      { joiner: '', text: 'pnpm install' },
      { joiner: '&&', text: 'pnpm test' },
      { joiner: '\n', text: 'echo ok' },
    ])
  })

  it('keeps a heredoc body as text', () => {
    assert.deepStrictEqual(CommandLines.parts("python3 - <<'EOF'\na = 1; b = 2\nEOF"), [{ joiner: '', text: "python3 - <<'EOF'\na = 1; b = 2\nEOF" }])
  })
})
