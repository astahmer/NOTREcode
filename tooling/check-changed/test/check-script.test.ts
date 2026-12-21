import * as NodeServices from '@effect/platform-node/NodeServices'
import { it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { expect } from 'vitest'

/**
 * `node --run check` is the focused check AGENTS.md promises, so the root script must be the tool and the sentence that
 * describes it must name the steps it actually runs — nothing else.
 *
 * The tool existed and nothing called it: the root `check` was still `typecheck && lint && fmt:check && test`, the full
 * suites through `pnpm run`, while AGENTS Toolchain 3 told a change to read it as the cheap loop. And the sentence named
 * `test:select`, a script this repository never declared, so the one surface that says what to run named a command that
 * does not exist. Both are read here as data: the manifest's `check` entry, and the script names the sentence backticks.
 */

const root = new URL('../../../', import.meta.url).pathname

/** A script name a sentence backticks: a bare token, or the token a `node --run` / `pnpm run` invocation names. */
const scriptNames = (sentence: string): ReadonlyArray<string> => {
  const names: Array<string> = []
  for (const [, span = ''] of sentence.matchAll(/`([^`]+)`/gu)) {
    const run = /^(?:node --run|pnpm run) ([a-z][\w:-]*)$/u.exec(span)
    if (run !== null) names.push(run[1] ?? '')
    else if (/^[a-z][\w:-]*$/u.test(span)) names.push(span)
  }
  return names
}

/** The parenthesized clause of the Toolchain item that starts at `node --run check`, and nothing else in the file. */
const checkSentence = (agentsMd: string): string => {
  const line = agentsMd.split('\n').find(text => text.includes('(`node --run check`'))
  expect(line, 'AGENTS.md must have a Toolchain item that names `node --run check`').toBeDefined()
  const start = (line ?? '').indexOf('(`node --run check`')
  expect(start, 'the item must open the focused-checks clause with `node --run check` in parentheses').toBeGreaterThan(-1)
  const end = (line ?? '').indexOf(';', start)
  return (line ?? '').slice(start, end === -1 ? undefined : end)
}

interface Read {
  readonly scripts: Readonly<Record<string, string | undefined>>
  readonly sentence: string
  readonly tool: boolean
}

/** The two files the promise lives in, decoded once: the manifest's scripts and the sentence that describes them. */
const read = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const manifest = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) })),
  )(yield* fs.readFileString(path.join(root, 'package.json')))

  return {
    scripts: manifest.scripts ?? {},
    sentence: checkSentence(yield* fs.readFileString(path.join(root, 'AGENTS.md'))),
    tool: yield* fs.exists(path.join(root, 'tooling/check-changed/main.ts')),
  } satisfies Read
}).pipe(Effect.provide(NodeServices.layer))

it.live(
  'the root `check` script is the focused tool, not the full lint and the full suites through pnpm',
  () =>
    Effect.gen(function* () {
      const { scripts, tool } = yield* read
      expect(tool, 'tooling/check-changed/main.ts must be the script the manifest names').toBe(true)
      expect(scripts.check).toBe('node tooling/check-changed/main.ts')
    }),
  10_000,
)

it.live(
  'every script name the focused-checks sentence backticks exists in the manifest',
  () =>
    Effect.gen(function* () {
      const { scripts, sentence } = yield* read
      const missing = scriptNames(sentence).filter(name => scripts[name] === undefined)
      expect(
        missing,
        `AGENTS.md names ${JSON.stringify(missing)} in the \`node --run check\` sentence, and the root manifest declares no such script: name what the tool runs instead.`,
      ).toEqual([])
      // A sentence with no backticked script name would pass the check above vacuously.
      expect(scriptNames(sentence)).toContain('lint:changed')
    }),
  10_000,
)

it.live(
  'the sentence names the three steps in the order the tool runs them',
  () =>
    Effect.gen(function* () {
      const { sentence } = yield* read
      const at = (text: string) => sentence.indexOf(text)
      expect(at('`typecheck`'), 'the tool runs typecheck first').toBeGreaterThan(-1)
      expect(at('`lint:changed`'), 'then the lint on the change').toBeGreaterThan(at('`typecheck`'))
      expect(at('vitest related'), 'then the tests the change selects, through `vitest related`').toBeGreaterThan(at('`lint:changed`'))
      expect(sentence).not.toContain('test:select')
    }),
  10_000,
)
