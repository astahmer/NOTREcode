import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { ChatLink } from '../src/contracts.ts'
import { ChatLinks } from '../src/links.ts'

/**
 * PR #82 review, smaller item 2: the commands a person pastes to land a drafted plan carried the link and its entry
 * unquoted or in double quotes, so a `$(…)`, a `$VAR` or a `;` in them ran in that person's shell. Each value is now one
 * single-quoted word. Proved by running the commands through a real `/bin/sh` where `git` only prints its arguments and
 * `rm` and `id` only say they were called, with no PATH and a throwaway HOME, so even a regression runs nothing real.
 */
const linkOf = (entry: string, url: string): ChatLink => ({
  entry,
  project: '/nowhere',
  url,
  thread: 't1',
  platform: 'discord',
  postedBy: 'someone',
  postedAt: 0,
  status: 'adopted',
  reason: 'yes',
  summary: null,
})

/** The arguments each `git` call got, as the shell parsed the pasted lines, plus anything else that ran. */
const asTheShellReadsThem = (lines: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-land-' })
      const script = [
        `git() { printf 'git'; for word in "$@"; do printf '\\037%s' "$word"; done; printf '\\036'; }`,
        `rm() { printf 'INJECTED rm\\036'; }`,
        `id() { printf 'INJECTED id\\036'; }`,
        ...lines,
      ].join('\n')
      const shell = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
        ChildProcess.make('/bin/sh', ['-c', script], { env: { PATH: '/nonexistent', HOME: home }, stdin: 'ignore' }),
      )
      const out = yield* shell.stdout.pipe(
        Stream.decodeText(),
        Stream.runFold(
          () => '',
          (all, chunk) => all + chunk,
        ),
      )
      yield* shell.exitCode

      return out
        .split('\u001e')
        .filter(each => each !== '')
        .map(each => each.split('\u001f'))
    }),
  ).pipe(Effect.provide(NodeServices.layer))

describe('the commands that land a drafted plan (PR #82 review)', () => {
  it.effect('quote a hostile entry and link so a shell runs only git, with each value verbatim', () =>
    Effect.gen(function* () {
      const cases = [
        { entry: 'x; rm -rf ~', url: 'https://example.com/$(id)' },
        { entry: '$(id)', url: 'https://example.com/a;rm${IFS}-rf${IFS}~' },
        { entry: "it's`id`", url: "https://example.com/'; id; echo '$HOME" },
        { entry: '-f', url: 'https://example.com/plain' },
      ]
      for (const { entry, url } of cases) {
        const calls = yield* asTheShellReadsThem(ChatLinks.landCommands(linkOf(entry, url)))
        assert.deepStrictEqual(
          calls,
          [
            ['git', 'switch', '-c', `plan/${entry}`],
            ['git', 'add', '--', `plans/inbox/${entry}.md`, `docs/inbox/links/${entry}.md`],
            ['git', 'commit', '-m', `docs(plans): draft a plan from ${url}`],
          ],
          `${entry} ${url}`,
        )
      }
    }),
  )

  /**
   * Quoting stops the shell, not the line editor a person pastes into: without bracketed paste, readline takes a pasted
   * Ctrl-U (`\u0015`) as "erase the line so far", so `https://e.com/\u0015id #` left `id #'` to run. The link pattern stops
   * at whitespace and quotes but not at control characters, so a chat post can carry one into the commands.
   */
  it.effect('carry no control character a line editor would take as a keystroke', () =>
    Effect.gen(function* () {
      const hostile = ['https://example.com/a\u0015id#', 'https://example.com/\u001b[200~x', 'https://example.com/\u0003\u007f\u0085']
      for (const url of hostile) {
        const lines = ChatLinks.landCommands(linkOf('example-com-a', url))
        for (const line of lines) assert.notMatch(line, /\p{Cc}/u, JSON.stringify(line))
        const calls = yield* asTheShellReadsThem(lines)
        assert.deepStrictEqual(calls.at(-1), ['git', 'commit', '-m', `docs(plans): draft a plan from ${url.replaceAll(/\p{Cc}/gu, '')}`])
      }
    }),
  )
})
