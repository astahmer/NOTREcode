import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Effect, FileSystem, Path } from 'effect'

/**
 * A real jj repo in a temp folder whose main@origin moved after two lines forked from it: `clean` touches a file main
 * left alone, `conflicting` rewrites the line main rewrote. main@origin is the git ref a fetch would write.
 */
export const scratchJjRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-merge-' })
  const repo = path.join(directory, 'repo')
  const config = path.join(directory, 'jj-config.toml')
  yield* fs.writeFileString(config, '')
  const env = { JJ_CONFIG: config, JJ_USER: 'Scratch', JJ_EMAIL: 'scratch@example.invalid' }
  const run = Effect.fn('scratch repo run')(function* (command: string, args: ReadonlyArray<string>, cwd = repo) {
    const ran = yield* captureProcess({ command, args, cwd, env, timeout: '30 seconds', maxBytes: 64 * 1024 })
    if (ran.exitCode !== 0) return yield* Effect.die(new Error(`${command} ${args.join(' ')}: ${ran.stderr}`))

    return ran.stdout.trim()
  })
  const commitFile = Effect.fn('scratch repo commit')(function* (file: string, text: string, message: string) {
    yield* fs.writeFileString(path.join(repo, file), text)
    yield* run('jj', ['commit', '-m', message])
    return yield* run('jj', ['log', '-r', '@-', '--no-graph', '-T', 'commit_id'])
  })
  yield* run('jj', ['git', 'init', 'repo'], directory)
  const base = yield* commitFile('a.txt', 'one\n', 'base')
  const clean = yield* commitFile('b.txt', 'clean\n', 'clean line')
  yield* run('jj', ['new', base])
  const main = yield* commitFile('a.txt', 'main\n', 'main moved')
  yield* run('jj', ['new', base])
  const conflicting = yield* commitFile('a.txt', 'line\n', 'conflicting line')
  const gitDir = yield* run('jj', ['git', 'root'])
  yield* run('git', ['--git-dir', gitDir, 'update-ref', 'refs/remotes/origin/main', main])

  /** Writes `<branch>@origin` at the clean line, as a push would, so the line reads as pushed. */
  const pushClean = (branch: string) => run('git', ['--git-dir', gitDir, 'update-ref', `refs/remotes/origin/${branch}`, clean])

  return { repo, clean: clean.slice(0, 12), conflicting: conflicting.slice(0, 12), pushClean }
})
