import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Config, Console, Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { QueueConfRules } from './conf.ts'

/**
 * `node tooling/land-queue/deploy-lander.ts [--dry-run] [--when-idle] [--drift]`: put main@origin's
 * `tooling/land-queue/land-git.sh` on every lander. The queue consumer runs `--drift` before it picks a lander and the
 * plain deploy when no candidate runs main's copy (`landing-host-steps.ts`); this file is the one place that knows the
 * sha256 and where each lander's copy lives.
 *
 * Source: `jj file show` at main@origin in LANDER_DEPLOY_REPO, else `git cat-file origin/main:` when that is a bare repo.
 * A source that fails `bash -n` refuses the whole deploy (exit 2) before any host is touched. Each lander keeps
 * `land-git.sh.bak-<stamp>` and gets the new file through a same-directory temp file and `mv`.
 *
 * A busy lander is skipped, never interrupted: a batch `running` on it (`<fleet>/landq.sh status`) or a live
 * `/tmp/land-git.lock/pid` on it. `--when-idle` waits for those to clear instead (poll LANDER_DEPLOY_POLL_MS, at most
 * LANDER_DEPLOY_MAX_WAIT_MS). An unreachable host is skipped at once. A reached host whose sha256 then differs exits 1.
 *
 * `--drift` is read-only: `main <sha>`, then `ok <host>` or `skip <host>: <why>` per host. Exit 0 when one lander
 * matches, 3 when none does, 4 when none answered, 2 when main is unreadable.
 *
 * Every location comes from the environment, nothing names a machine:
 *   LANDER_DEPLOY_REPO     jj checkout or bare repo main@origin is read from (required)
 *   LANDER_DEPLOY_FLEET    folder holding landq.sh, for the running-batch check (required)
 *   LANDER_DEPLOY_HOSTS    space separated `name[,ssh=<alias>][,dest=<path>|,cmd=bash <path>]`; else the `host` lines of
 *                          LANDQ_CONFIG minus its `never=` hosts
 */

const sourcePath = 'tooling/land-queue/land-git.sh'
const sshOptions = ['-o', 'ConnectTimeout=6', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15']
const usage = 'usage: deploy-lander.ts [--dry-run] [--when-idle] [--drift]'

export interface LanderHost {
  readonly name: string
  readonly ssh: string
  readonly dest: string
}

type Busy = { readonly kind: 'batch' | 'down'; readonly why: string }

export class DeployLanderRules {
  /** One host spec; undefined for a host with no destination or a placeholder name. */
  static spec = (spec: string): LanderHost | undefined => {
    const host = QueueConfRules.host(spec)
    const dest = spec
      .split(',')
      .slice(1)
      .find(pair => pair.startsWith('dest='))
      ?.slice('dest='.length)
    const path = dest ?? host.command.replace(/^bash\s+/u, '').split(/\s+/u)[0] ?? ''
    if (host.name === '' || host.name === 'local' || path === '') return undefined

    return { name: host.name, ssh: host.ssh, dest: path }
  }

  /** The hosts to compare: LANDER_DEPLOY_HOSTS when set, else landq.conf's host lines minus `never=`. Last spec wins. */
  static hosts = (input: { readonly specs: string; readonly conf: string }): ReadonlyArray<LanderHost> => {
    const fromEnv = input.specs.trim() === '' ? [] : input.specs.trim().split(/\s+/u)
    const conf = QueueConfRules.parse(input.conf)
    const never = (conf.get('never') ?? '').split(/\s+/u).filter(name => name !== '')
    const specs = fromEnv.length > 0 ? fromEnv : conf.hosts
    const byName = new Map<string, LanderHost>()
    for (const spec of specs) {
      const host = DeployLanderRules.spec(spec)
      if (host !== undefined && (fromEnv.length > 0 || !never.includes(host.name))) byName.set(host.name, host)
    }

    return [...byName.values()]
  }

  /** The landers `landq.sh status` shows a batch running on (`… running … on <host> mode=…`). */
  static running = (status: string): ReadonlyArray<string> =>
    status.split('\n').flatMap(line => {
      const host = line.includes(' running ') ? / on ([A-Za-z0-9_.@-]+)(?: \(lane \d+\))? mode=/u.exec(line)?.[1] : undefined
      return host === undefined ? [] : [host]
    })

  static driftCode = (input: { readonly matched: number; readonly answered: number }): number => (input.matched > 0 ? 0 : input.answered > 0 ? 3 : 4)

  static stamp = (millis: number): string =>
    new Date(millis)
      .toISOString()
      .replace(/[-:]/gu, '')
      .replace(/\.\d+Z$/u, '')
      .replace('T', '-')

  static sha256 = (text: string) =>
    Effect.promise(() => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).pipe(
      Effect.map(digest => Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')),
    )
}

const exec = Effect.fnUntraced(function* (command: string, args: ReadonlyArray<string>, options: { readonly cwd?: string; readonly stdin?: string } = {}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, [...args], { cwd: options.cwd, extendEnv: true, stdin: options.stdin === undefined ? 'ignore' : 'pipe' }),
      )
      const stdin = options.stdin === undefined ? Effect.void : Stream.run(Stream.encodeText(Stream.make(options.stdin)), handle.stdin)
      const [stdout, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode, Stream.runDrain(handle.stderr), stdin],
        { concurrency: 'unbounded' },
      )

      return { code: Number(exitCode), stdout }
    }),
  ).pipe(Effect.orElseSucceed(() => ({ code: 127, stdout: '' })))
})

const ssh = (host: string, command: string, stdin?: string) => exec('ssh', [...sshOptions, host, command], stdin === undefined ? {} : { stdin })

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const argv = process.argv.slice(2)
  const flags = new Set(argv)
  const dryRun = flags.has('--dry-run')
  const whenIdle = flags.has('--when-idle')
  const drift = flags.has('--drift')
  if (argv.some(flag => !['--dry-run', '--when-idle', '--drift'].includes(flag)) || (drift && (dryRun || whenIdle))) {
    yield* Console.error(usage)
    return 64
  }

  const repo = yield* Config.String('LANDER_DEPLOY_REPO').pipe(Config.withDefault(''))
  const fleet = yield* Config.String('LANDER_DEPLOY_FLEET').pipe(Config.withDefault(''))
  if (repo === '' || fleet === '') {
    yield* Console.error('deploy-lander: set LANDER_DEPLOY_REPO and LANDER_DEPLOY_FLEET (the queue consumer passes both)')
    return 78
  }
  const pollMs = yield* Config.Number('LANDER_DEPLOY_POLL_MS').pipe(Config.withDefault(30_000))
  const maxWaitMs = yield* Config.Number('LANDER_DEPLOY_MAX_WAIT_MS').pipe(Config.withDefault(2 * 60 * 60 * 1000))
  const specs = yield* Config.String('LANDER_DEPLOY_HOSTS').pipe(Config.withDefault(''))
  const confPath = yield* Config.String('LANDQ_CONFIG').pipe(Config.withDefault(''))
  const conf = confPath === '' ? '' : yield* fs.readFileString(confPath).pipe(Effect.orElseSucceed(() => ''))
  const hosts = DeployLanderRules.hosts({ specs, conf })
  const stamp = DeployLanderRules.stamp(yield* Clock.currentTimeMillis)

  const fromJj = yield* exec('jj', ['--no-pager', '--color=never', '--ignore-working-copy', 'file', 'show', sourcePath, '-r', 'main@origin'], { cwd: repo })
  const fromGit =
    fromJj.code === 0 && fromJj.stdout.trim() !== '' ? fromJj : yield* exec('git', ['--git-dir', repo, 'cat-file', 'blob', `origin/main:${sourcePath}`])
  if (fromGit.code !== 0 || fromGit.stdout.trim() === '') {
    yield* Console.error(`deploy-lander: cannot read ${sourcePath} at main@origin from ${repo}`)
    return 2
  }
  const source = fromGit.stdout
  const mainSha = yield* DeployLanderRules.sha256(source)

  const reachable = (host: LanderHost) => Effect.map(ssh(host.ssh, 'true'), result => result.code === 0)
  const remoteSha = (host: LanderHost) =>
    Effect.map(
      ssh(host.ssh, `command -v sha256sum >/dev/null 2>&1 && sha256sum -- '${host.dest}' || shasum -a 256 -- '${host.dest}'`),
      result => result.stdout.trim().split(/\s+/u)[0] ?? '',
    )

  if (drift) {
    yield* Console.log(`main ${mainSha}`)
    let matched = 0
    let answered = 0
    for (const host of hosts) {
      if (!(yield* reachable(host))) {
        yield* Console.log(`skip ${host.name}: unreachable`)
        continue
      }
      answered += 1
      const sha = yield* remoteSha(host)
      if (sha === '') yield* Console.log(`skip ${host.name}: cannot read the sha256 of ${host.dest}`)
      else if (sha === mainSha) {
        matched += 1
        yield* Console.log(`ok ${host.name}`)
      } else yield* Console.log(`skip ${host.name}: land-git.sh ${sha.slice(0, 12)} != main ${mainSha.slice(0, 12)}`)
    }

    return DeployLanderRules.driftCode({ matched, answered })
  }

  const work = yield* fs.makeTempDirectoryScoped({ prefix: 'deploy-lander-' })
  const src = path.join(work, 'land-git.sh')
  yield* fs.writeFileString(src, source)
  if ((yield* exec('bash', ['-n', src])).code !== 0) {
    yield* Console.error(`deploy-lander: ${sourcePath} at main@origin fails bash -n; nothing deployed`)
    return 2
  }

  if (dryRun) {
    yield* Console.log(`deploy-lander: plan (dry-run), source ${sourcePath} at main@origin`)
    yield* Console.log(`  source sha256 ${mainSha}`)
    for (const host of hosts) {
      yield* Console.log(`  ${host.name}: would copy to ${host.dest} (backup land-git.sh.bak-${stamp}) after the reachability and busy checks`)
    }
    if (whenIdle) yield* Console.log(`  busy hosts: waited for (poll ${String(pollMs / 1000)}s, max ${String(maxWaitMs / 3_600_000)} h)`)
    yield* Console.log('deploy-lander: dry-run: nothing copied')
    return 0
  }

  const landq = path.join(fleet, 'landq.sh')
  const runningHosts = Effect.gen(function* () {
    if (!(yield* fs.exists(landq).pipe(Effect.orElseSucceed(() => false)))) return []

    return DeployLanderRules.running((yield* exec('bash', [landq, 'status'])).stdout)
  })
  const busy = (host: LanderHost, running: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (running.includes(host.name)) return Option.some<Busy>({ kind: 'batch', why: 'a batch is running on it (landq.sh status)' })
      if (!(yield* reachable(host))) return Option.some<Busy>({ kind: 'down', why: `unreachable (${host.ssh})` })
      const gate = yield* ssh(host.ssh, 'p=$(cat /tmp/land-git.lock/pid 2>/dev/null) && [ -n "$p" ] && kill -0 "$p" 2>/dev/null')

      return gate.code === 0 ? Option.some<Busy>({ kind: 'batch', why: 'its land-git gate is running (/tmp/land-git.lock)' }) : Option.none<Busy>()
    })

  /** Re-checks busy right before the write, so a gate that started since the poll keeps the host pending. */
  const deployHost = (host: LanderHost, running: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const held = yield* busy(host, running)
      if (Option.isSome(held)) {
        yield* Console.log(`skip ${host.name}: ${held.value.why}`)
        return held.value.kind === 'batch' ? 'busy' : 'skip'
      }
      const tmp = `${host.dest}.tmp.${String(process.pid)}`
      if ((yield* ssh(host.ssh, `mkdir -p '${path.dirname(host.dest)}'`)).code !== 0) {
        yield* Console.log(`skip ${host.name}: cannot create ${path.dirname(host.dest)}`)
        return 'fail'
      }
      if ((yield* ssh(host.ssh, `cat > '${tmp}'`, source)).code !== 0) {
        yield* Console.log(`fail ${host.name}: copying to ${tmp} failed`)
        return 'fail'
      }
      if ((yield* ssh(host.ssh, `cp -p '${host.dest}' '${host.dest}.bak-${stamp}' 2>/dev/null; mv -f '${tmp}' '${host.dest}'`)).code !== 0) {
        yield* Console.log(`fail ${host.name}: mv over ${host.dest} failed`)
        return 'fail'
      }
      const sha = yield* remoteSha(host)
      if (sha === '') {
        yield* Console.log(`fail ${host.name}: cannot read the sha256 of ${host.dest}`)
        return 'fail'
      }
      if (sha !== mainSha) {
        yield* Console.log(`${host.name}: ${sha} MISMATCH (main ${mainSha})`)
        return 'fail'
      }
      yield* Console.log(`${host.name}: ${sha} OK`)

      return 'ok'
    })

  yield* Console.log(`main: ${mainSha} (${sourcePath} at main@origin)`)
  let failed = false
  const pending = new Map<string, LanderHost>()
  const running = yield* runningHosts
  for (const host of hosts) {
    const held = yield* busy(host, running)
    if (Option.isNone(held)) {
      if ((yield* deployHost(host, running)) === 'fail') failed = true
      continue
    }
    yield* Console.log(`skip ${host.name}: ${held.value.why}`)
    if (whenIdle && held.value.kind === 'batch') pending.set(host.name, host)
  }
  if (pending.size > 0) {
    yield* Console.log(
      `waiting for ${[...pending.keys()].join(', ')} (poll ${String(Math.round(pollMs / 1000))}s, max ${String(Math.round(maxWaitMs / 60_000))} min): deploy at its next gap`,
    )
    const deadline = (yield* Clock.currentTimeMillis) + maxWaitMs
    while (pending.size > 0 && (yield* Clock.currentTimeMillis) < deadline) {
      yield* Effect.sleep(pollMs)
      const now = yield* runningHosts
      for (const host of pending.values()) {
        const held = yield* busy(host, now)
        if (Option.isSome(held) && held.value.kind === 'batch') continue
        pending.delete(host.name)
        if (Option.isSome(held)) {
          yield* Console.log(`skip ${host.name}: ${held.value.why}`)
          continue
        }
        yield* Console.log(`${host.name}: idle, deploying`)
        const result = yield* deployHost(host, now)
        if (result === 'busy') pending.set(host.name, host)
        else if (result === 'fail') failed = true
      }
    }
    for (const host of pending.values()) {
      yield* Console.log(`skip ${host.name}: still busy after ${String(Math.round(maxWaitMs / 60_000))} min (--when-idle)`)
      failed = true
    }
  }

  return failed ? 1 : 0
})

if (import.meta.main) {
  NodeRuntime.runMain(
    program.pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.map(code => {
        process.exitCode = code
      }),
    ),
  )
}
