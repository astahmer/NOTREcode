import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path } from 'effect'
import { writeFixtureHome } from '../../../plugins/sessions/test/fixtures.ts'
import { fixtureClis } from '@notrecode/cli-testing/fixture-clis'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'
import { spawnPty, type PtySession } from './pty.ts'
import { platform } from './shared-server.ts'

/**
 * The end of `notre setup` on a terminal (QA 2026-11-29, setup on Linux): a person walked the wizard, left the two
 * required steps for later, and the last thing the run printed was `hint: Do the next one: … Run `notre setup` on a
 * terminal to be walked through them in order` — on a terminal, about the walk they had just finished. The hint the
 * pipe needs (where nothing was walked) is not the hint a terminal gets: there, `notre setup` continues where it stopped.
 */

/** The pty merges stdout and stderr and wraps lines itself, so the text is compared with its spacing and colour gone. */
// A terminal's colour has to match the escape character.
// oxlint-disable-next-line eslint/no-control-regex
const colour = /\u001b\[[0-9;?]*[A-Za-z]/gu
const flat = (text: string) => text.replaceAll(colour, '').replaceAll(/\s/gu, '')

/** Two steps down a three-option `Prompt.Select`, then Enter: the last option, "Later". */
const LATER = '\u001b[B\u001b[B\r'

// The steps this walk does not need, so it stops at the two the person leaves: the run settles them before these.
const skipped = [
  'ai-accounts/import-dsh',
  'harness/recommended-plugins',
  'harness/first-thread',
  'sessions/session-sources',
  'sessions/import-recent',
  'config/profile',
  'config/own-profile',
  'harness/model-account',
  'harness/serve-web',
  'ai-accounts/adopt-logins',
].flatMap(step => ['--skip', step])

/**
 * What the terminal received with its control sequences removed: the prompts' colors, cursor moves and the bell are how
 * the prompt draws, not what it said, and the pty turns every newline into a carriage return plus one (`ONLCR`).
 */
const plain = (text: string) =>
  text
    // oxlint-disable-next-line eslint/no-control-regex -- the escape that starts every drawing sequence is the point
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\r/gu, '')
    // oxlint-disable-next-line eslint/no-control-regex -- the bell a prompt rings on a refused key is the point too
    .replace(/\u0007/gu, '')

describe('notre setup on a terminal', () => {
  it.live(
    'ends by saying how to continue here, not how to run it on a terminal',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const terminal = yield* Effect.acquireRelease(
          spawnPty({
            args: ['setup', ...skipped],
            cwd: dirs.project,
            env: { HOME: dirs.home, DSH_HOME: path.join(dirs.home, '.dsh'), NOTRECODE_HOME: dirs.home, PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin' },
            pidFile: path.join(dirs.root, 'setup.pid'),
          }),
          session => session.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
        )
        yield* terminal.waitFor('Connect a model?', 'the walk offered the model connection it still needs')
        yield* terminal.type(LATER)
        yield* terminal.waitFor('Choose what agents may do unasked?', 'the walk offered the approval mode')
        yield* terminal.type(LATER)
        // The ending prints in more than one write: the last clause of the hint is written last, so the text is read
        // only once the whole sentence is on the terminal.
        yield* terminal.waitFor('for the whole list', 'the run ended with its one next step and the list command')
        const text = flat(yield* terminal.text())
        // `pty.spawn` always reports 0, so the run's own exit code is `notre setup` piped's to prove; here the terminal
        // only has to say what it did.
        const exit = yield* terminal.exitWithin('60 seconds')
        assert.isTrue(Option.isSome(exit), 'the run ended')
        assert.include(text, flat('setup is not complete: 2 required steps left'), 'both required steps are still owed')
        assert.notInclude(text, flat('Run `notre setup` on a terminal to be walked through'), 'not a walk that already happened')
        assert.include(text, flat('Run `notre setup` again'), 'the hint says what a terminal does next: continue here')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'refuses signed-out profiles, skips model setup, leaves approvals for later and resumes at the interrupted prompt',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // A HOME where Claude Code, Codex and OpenCode have been used, so the account steps have something to adopt,
        // and fixture CLIs on PATH so a real install on this machine never decides what the run settles.
        yield* writeFixtureHome(dirs.home)
        yield* fs.makeDirectory(path.join(dirs.home, '.codex'), { recursive: true })
        const bin = yield* fixtureClis({
          root: dirs.root,
          home: dirs.home,
          // The directories outlive a logout. Their presence alone must not create accounts.
          profiles: { claude: { loggedIn: false }, codex: { loggedIn: false }, opencode: { loggedIn: false } },
        })
        // python3 and the shell stay reachable: only the CLIs a step probes by name are the fixtures (they come first).
        const environment = {
          HOME: dirs.home,
          DSH_HOME: path.join(dirs.home, '.dsh'),
          NOTRECODE_HOME: dirs.home,
          PATH: `${bin}:${globalThis.process?.env?.PATH ?? '/usr/bin:/bin'}`,
        }
        const release = (session: PtySession) => session.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds'))
        const detected = yield* Effect.acquireRelease(
          spawnPty({ args: ['accounts', 'detect'], cwd: dirs.project, env: environment, pidFile: path.join(dirs.root, 'detect.pid') }),
          release,
        )
        yield* detected.waitFor('signed out; run claude auth login', 'detection reports the sign-out and how to recover')
        assert.isTrue(Option.isSome(yield* detected.exitWithin('15 seconds')))
        assert.notInclude(yield* detected.text(), 'next: notre accounts adopt')
        let terminals = 0
        const setup = Effect.acquireRelease(
          Effect.gen(function* () {
            terminals += 1
            return yield* spawnPty({
              args: ['setup', '--skip', 'ai-accounts/import-dsh'],
              cwd: dirs.project,
              env: environment,
              pidFile: path.join(dirs.root, `setup-${terminals}.pid`),
            })
          }),
          release,
        )

        const first = yield* setup
        yield* first.waitFor('Use the CLI logins already on this machine?', 'the walk offered local profiles')
        yield* first.type('\r')
        yield* first.waitFor('No new CLI login to adopt', 'no signed-out profile became an account')
        yield* first.waitFor('Connect a model?', 'the model still needs connecting')
        yield* first.type('j\r')
        yield* first.waitFor('skipped (notre setup --unskip harness/model-source offers it again)', 'Skip recorded the choice instead of connecting')
        yield* first.waitFor('Choose what agents may do unasked?', 'the walk offered approvals')
        yield* first.type('jj\r')
        yield* first.waitFor('· left for later', 'Later left the step for the next run')

        yield* first.waitFor('Recommended plugins?', 'the walk reached the step after the one left for later')
        yield* first.type('\u0003')
        yield* first.waitFor('error: setup stopped', 'Ctrl-C on a prompt quit the walk instead of the terminal dying')
        yield* first.waitFor('Run `notre setup` again to continue where you left off', 'the quit names the one next action')
        const quit = yield* first.exitWithin('15 seconds')
        assert.isTrue(Option.isSome(quit), 'the terminal left after the quit')
        const walked = yield* first.text()

        // The saved place takes priority over earlier steps left for later.
        const second = yield* setup
        yield* second.waitFor('↷ Connect a model (skipped)', 'the re-run listed the skipped model connection')
        yield* second.waitFor('Recommended plugins?', 'the re-run resumed at the interrupted step')
        const resumedAt = yield* second.text()
        assert.notInclude(resumedAt, 'Connect a model?', 'a skipped step is not offered again')
        assert.notInclude(resumedAt, 'Choose what agents may do unasked?', 'the saved place comes first')
        assert.notInclude(walked, 'Pick a default model')
        yield* second.type('\u0003')
        yield* second.waitFor('error: setup stopped', 'the re-run quit where it was told to')
        yield* second.exitWithin('15 seconds')
        const resumed = yield* second.text()

        const replace = [
          [dirs.home, '<home>'],
          [dirs.project, '<project>'],
          [dirs.root, '<scratch>'],
        ] as const
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'setup-pty-detect',
          command: 'notre accounts detect',
          text: plain(yield* detected.text()),
          replace,
        })
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'setup-pty-walk',
          command: 'notre setup --skip ai-accounts/import-dsh',
          text: plain(walked),
          replace,
        })
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'setup-pty-resume',
          command: 'notre setup --skip ai-accounts/import-dsh  # the same scratch home, after Skip, Later and a quit',
          text: plain(resumed),
          replace,
        })
      }).pipe(Effect.scoped, Effect.provide(platform)),
    180_000,
  )
})
