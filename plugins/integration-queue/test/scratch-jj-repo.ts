import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Effect, FileSystem, Path } from 'effect'
import { readyFolder } from '@notrecode/kernel-test/ready-folder'

const run = Effect.fn('scratch repo run')(function* (command: string, args: ReadonlyArray<string>, cwd: string) {
  const path = yield* Path.Path
  const env = { JJ_CONFIG: path.join(cwd, '..', 'jj-config.toml'), JJ_USER: 'Scratch', JJ_EMAIL: 'scratch@example.invalid' }
  const ran = yield* captureProcess({ command, args, cwd, env, timeout: '30 seconds', maxBytes: 64 * 1024 })
  if (ran.exitCode !== 0) return yield* Effect.die(new Error(`${command} ${args.join(' ')}: ${ran.stderr}`))

  return ran.stdout.trim()
})

const updateRef = Effect.fn('scratch repo ref')(function* (repo: string, ref: string, commit: string) {
  yield* run('git', ['--git-dir', yield* run('jj', ['git', 'root'], repo), 'update-ref', ref, commit], repo)
})

const copyRepository = readyFolder(
  root =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repo = path.join(root, 'repo')
      const commitFile = Effect.fn('scratch repo commit')(function* (file: string, text: string, message: string) {
        yield* fs.writeFileString(path.join(repo, file), text)
        yield* run('jj', ['commit', '-m', message], repo)

        return yield* run('jj', ['log', '-r', '@-', '--no-graph', '-T', 'commit_id'], repo)
      })
      yield* fs.writeFileString(path.join(root, 'jj-config.toml'), '')
      yield* fs.makeDirectory(repo)
      yield* run('jj', ['git', 'init'], repo)
      const base = yield* commitFile('a.txt', 'one\n', 'base')
      const clean = yield* commitFile('b.txt', 'clean\n', 'clean line')
      yield* run('jj', ['new', base], repo)
      const main = yield* commitFile('a.txt', 'main\n', 'main moved')
      yield* run('jj', ['new', base], repo)
      const conflicting = yield* commitFile('a.txt', 'line\n', 'conflicting line')
      yield* updateRef(repo, 'refs/remotes/origin/main', main)
      yield* fs.writeFileString(path.join(root, 'lines.txt'), `${clean}\n${conflicting}`)
    }),
  { onFirstUse: true },
)

/**
 * A real jj repo in a temp folder whose main@origin moved after two lines forked from it: `clean` touches a file main
 * left alone, `conflicting` rewrites the line main rewrote. main@origin is the git ref a fetch would write.
 */
export const scratchJjRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-merge-' })
  yield* copyRepository(directory)
  const repo = path.join(directory, 'repo')
  const [clean = '', conflicting = ''] = (yield* fs.readFileString(path.join(directory, 'lines.txt'))).split('\n')

  /** Writes `<branch>@origin` at the clean line, as a push would, so the line reads as pushed. */
  const pushClean = (branch: string) => updateRef(repo, `refs/remotes/origin/${branch}`, clean)

  return { repo, clean: clean.slice(0, 12), conflicting: conflicting.slice(0, 12), pushClean }
})
