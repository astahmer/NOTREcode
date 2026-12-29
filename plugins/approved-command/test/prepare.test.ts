import { renderOutput } from '@notrecode/runtime-contracts/render'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Ref } from 'effect'
import { prepareMachine } from '../src/contracts.ts'
import { approvedCommandExposures } from '../src/exposures.ts'
import { runOnce } from '../src/child.ts'
import { installCommand } from '../src/install-command.ts'
import { boot, type ConfigWrite, live, programsOf, scratch, script, word } from './harness.ts'

const constantSum = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const goodFolder = '/home/demo/notrecode-approved-command-install.AB12cd34'

interface WorldOptions {
  readonly system?: string
  readonly folderReply?: string
  readonly failCopyOn?: string
  readonly unreadableRepository?: boolean
}

/** The Mac's programs, all stand-ins that log their starts and keep what ssh was sent on stdin. */
const makeWorld = (options: WorldOptions = {}) =>
  Effect.gen(function* () {
    const dir = yield* scratch
    const fs = yield* FileSystem.FileSystem
    const log = dir.path('starts.log')
    const capture = dir.path('captured')
    const sources = dir.path('sources')
    yield* fs.makeDirectory(capture, { recursive: true })
    yield* fs.makeDirectory(`${sources}/mac`, { recursive: true })
    yield* fs.makeDirectory(`${sources}/native/systemd`, { recursive: true })
    yield* fs.makeDirectory(`${sources}/install`, { recursive: true })
    yield* fs.writeFileString(`${sources}/mac/main.swift`, 'let window = 1\n')
    yield* fs.writeFileString(`${sources}/mac/build.sh`, '#!/bin/sh\nexit 0\n')
    yield* fs.writeFileString(`${sources}/native/systemd/notrecode-approved-command.socket`, '[Socket]\nSocketUser=@USER@\n')
    yield* fs.writeFileString(`${sources}/native/systemd/notrecode-approved-command.service`, 'SERVICE BYTES\n')
    yield* fs.writeFileString(`${sources}/install/install.sh`, 'INSTALL SH\n')
    yield* fs.writeFileString(`${sources}/install/remove.sh`, 'REMOVE SH\n')
    const windowSource = yield* script(
      dir,
      'window-source',
      [
        `printf 'window %s\\n' "$*" >> ${word(log)}`,
        'case "$1" in',
        'create-key)',
        `  printf 'public-key: PUBKEY\\n'`,
        `  printf 'code: CODE 1234\\n'`,
        '  ;;',
        'esac',
      ].join('\n'),
    )
    const sh = yield* script(
      dir,
      'fake-sh',
      [`printf 'sh %s\\n' "$*" >> ${word(log)}`, `cp ${word(windowSource)} "$2/approve-command"`, `chmod 0755 "$2/approve-command"`].join('\n'),
    )
    // What Go does when a folder above the sources holds a repository git cannot read.
    const unreadableRepository =
      options.unreadableRepository === true
        ? ['case " $* " in', '*" -buildvcs=false "*) ;;', `*) printf 'error obtaining VCS status: exit status 128\\n' >&2; exit 1 ;;`, 'esac']
        : []
    const go = yield* script(
      dir,
      'fake-go',
      [
        `printf 'go\\n' >> ${word(log)}`,
        ...unreadableRepository,
        'out=',
        'while [ $# -gt 0 ]; do',
        '  if [ "$1" = "-o" ]; then out=$2; shift 2; continue; fi',
        '  shift',
        'done',
        `printf 'HELPERBYTES' > "$out"`,
      ].join('\n'),
    )
    const hash = yield* script(
      dir,
      'fake-hash',
      [`printf 'hash\\n' >> ${word(log)}`, 'for file in "$@"; do', `  printf '${constantSum}  %s\\n' "$file"`, 'done'].join('\n'),
    )
    const folderReply = options.folderReply ?? goodFolder
    const failCopy = options.failCopyOn === undefined ? [] : [`  if [ "$base" = ${word(options.failCopyOn)} ]; then printf 'copy refused\\n' >&2; exit 1; fi`]
    const ssh = yield* script(
      dir,
      'ssh',
      [
        'last=',
        'for arg in "$@"; do last=$arg; done',
        'case "$last" in',
        '"id -un; id -u; uname -s; uname -m")',
        `  printf 'ssh read\\n' >> ${word(log)}`,
        `  printf 'demo\\n4242\\n${options.system ?? 'Linux'}\\nx86_64\\n'`,
        '  ;;',
        '*"mktemp -d"*)',
        `  printf 'ssh newFolder\\n' >> ${word(log)}`,
        `  printf '%s\\n' ${word(folderReply)}`,
        '  ;;',
        '*"cat > "*)',
        '  dest=${last##*cat > }',
        `  dest=$(printf '%s' "$dest" | tr -d "'")`,
        '  base=${dest##*/}',
        `  printf 'ssh copy %s\\n' "$base" >> ${word(log)}`,
        ...failCopy,
        `  cat > ${word(capture)}/"$base"`,
        '  ;;',
        '*"rm -rf -- "*)',
        `  printf 'ssh cleanup\\n' >> ${word(log)}`,
        '  ;;',
        '*)',
        `  printf 'ssh unexpected: %s\\n' "$last" >> ${word(log)}`,
        '  exit 2',
        '  ;;',
        'esac',
      ].join('\n'),
    )
    const programs = programsOf(dir, { ssh, sh, go, hash: [hash], sources, data: dir.path('data') })

    return { dir, fs, log, capture, programs }
  })

const linesOf = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(`${dir}/starts.log`).pipe(Effect.orElseSucceed(() => ''))

    return text.split('\n').filter(line => line !== '')
  })

describe('approved-command prepare good path', () => {
  it.live(
    'starts each program in order, sends the right bytes, saves the machine and prints the install command',
    () =>
      live(
        Effect.gen(function* () {
          const world = yield* makeWorld()
          const writes = yield* Ref.make<ReadonlyArray<ConfigWrite>>([])
          const kernel = yield* boot({ dir: world.dir, programs: world.programs, machines: {}, writes })

          const prepared = yield* kernel.invoke(prepareMachine, {
            machine: 'box',
            ssh: 'me@box',
            services: ['nginx.service'],
          })

          assert.strictEqual(prepared.machine, 'box')
          assert.strictEqual(prepared.ssh, 'me@box')
          assert.strictEqual(prepared.folder, goodFolder)
          assert.strictEqual(prepared.approverCode, 'CODE 1234')
          assert.deepStrictEqual(yield* Ref.get(writes), [{ key: 'approved-command.machines', value: { box: { ssh: 'me@box' } } }])

          const starts = yield* linesOf(world.dir.root)
          const firstSix = starts.slice(0, 6).map(line => (line.startsWith('sh ') ? 'sh' : line))
          assert.deepStrictEqual(firstSix, ['ssh read', 'sh', 'window create-key', 'go', 'ssh newFolder', 'hash'])
          assert.deepStrictEqual(starts.slice(6), [
            'ssh copy notrecode-approved-command',
            'ssh copy notrecode-approved-command.service',
            'ssh copy notrecode-approved-command.socket',
            'ssh copy approver.pub',
            'ssh copy install.sh',
            'ssh copy remove.sh',
          ])

          const read = (name: string) => world.fs.readFileString(`${world.capture}/${name}`)
          assert.strictEqual(yield* read('notrecode-approved-command'), 'HELPERBYTES')
          assert.strictEqual(yield* read('notrecode-approved-command.service'), 'SERVICE BYTES\n')
          assert.strictEqual(yield* read('notrecode-approved-command.socket'), '[Socket]\nSocketUser=demo\n')
          assert.strictEqual(yield* read('approver.pub'), 'PUBKEY\n')
          assert.strictEqual(yield* read('install.sh'), 'INSTALL SH\n')
          assert.strictEqual(yield* read('remove.sh'), 'REMOVE SH\n')
          assert.strictEqual(yield* world.fs.readFileString(`${world.dir.path('data')}/approver.code`), 'CODE 1234\n')

          const expectedInstall = [
            "sudo sh -c 'set -eu",
            'd=$(mktemp -d /var/tmp/notrecode-approved-command.XXXXXXXX)',
            'trap "rm -rf $d" EXIT',
            'trap "exit 129" HUP',
            'trap "exit 130" INT',
            'trap "exit 143" TERM',
            `cp ${goodFolder}/notrecode-approved-command "$d"/`,
            `cp ${goodFolder}/notrecode-approved-command.service "$d"/`,
            `cp ${goodFolder}/notrecode-approved-command.socket "$d"/`,
            `cp ${goodFolder}/approver.pub "$d"/`,
            `cp ${goodFolder}/install.sh "$d"/`,
            `cp ${goodFolder}/remove.sh "$d"/`,
            'cd "$d"',
            'sha256sum -c - <<SUMS',
            `${constantSum}  notrecode-approved-command`,
            `${constantSum}  notrecode-approved-command.service`,
            `${constantSum}  notrecode-approved-command.socket`,
            `${constantSum}  approver.pub`,
            `${constantSum}  install.sh`,
            `${constantSum}  remove.sh`,
            'SUMS',
            `sh install.sh --machine box --user demo --uid 4242 --unit nginx.service' && rm -rf -- ${goodFolder}`,
          ].join('\n')
          assert.strictEqual(prepared.install, expectedInstall)

          const entry = approvedCommandExposures.find(each => each._tag === 'Tool' && each.operation === 'approvedCommand.prepare')
          assert.isDefined(entry)
          if (entry?._tag !== 'Tool' || entry.render === undefined) return
          const rendered = renderOutput({ spec: entry.render, output: prepared })
          assert.isDefined(rendered)
          const text = (rendered?.lines ?? []).map(line => line.text).join('\n')
          assert.include(text, `1. ${prepared.next[0]}`)
          assert.include(text, '2. Compare its `approver-key`')
          assert.include(text, '3. On this Mac run `notre approved-command add-machine --machine box --public-key <the machine-public-key line>`')
          assert.include(text, '4. Then ask with `notre approved-command restart --machine box --service nginx.service --reason "…"`')
          assert.notInclude(text, 'approvedCommand.addMachine')
          assert.notInclude(text, 'approvedCommand.restart')
        }),
      ),
    30_000,
  )

  it.live(
    'builds the helper when a repository above the sources cannot be read',
    () =>
      live(
        Effect.gen(function* () {
          const world = yield* makeWorld({ unreadableRepository: true })
          const writes = yield* Ref.make<ReadonlyArray<ConfigWrite>>([])
          const kernel = yield* boot({ dir: world.dir, programs: world.programs, machines: {}, writes })

          yield* kernel.invoke(prepareMachine, { machine: 'box', ssh: 'me@box', services: ['nginx.service'] })

          assert.strictEqual(yield* world.fs.readFileString(`${world.capture}/notrecode-approved-command`), 'HELPERBYTES')
        }),
      ),
    20_000,
  )

  it.live(
    'refuses a machine that is not Linux before anything is built or copied',
    () =>
      live(
        Effect.gen(function* () {
          const world = yield* makeWorld({ system: 'Darwin' })
          const kernel = yield* boot({ dir: world.dir, programs: world.programs, machines: {} })

          const failed = yield* kernel.invoke(prepareMachine, { machine: 'box', ssh: 'me@box', services: ['nginx.service'] }).pipe(Effect.flip)

          assert.include(failed.message, 'reports the system "Darwin"')
          assert.include(failed.message, 'only on Linux')
          const starts = yield* linesOf(world.dir.root)
          assert.deepStrictEqual(starts, ['ssh read'])
          assert.isFalse(yield* world.fs.exists(world.dir.path('data')))
        }),
      ),
    20_000,
  )

  it.live(
    'refuses the folder name the machine answers unless it is one prepare made',
    () =>
      live(
        Effect.gen(function* () {
          for (const folderReply of ['/home/demo/notrecode-approved-command-install.AB12cd3', '/home/demo/other.AB12cd34', '/home/demo/../evil']) {
            const world = yield* makeWorld({ folderReply })
            const kernel = yield* boot({ dir: world.dir, programs: world.programs, machines: {} })

            const failed = yield* kernel.invoke(prepareMachine, { machine: 'box', ssh: 'me@box', services: ['nginx.service'] }).pipe(Effect.flip)

            assert.include(failed.message, 'is not a notrecode-approved-command-install folder with 8 letters or digits')
            const starts = yield* linesOf(world.dir.root)
            assert.isFalse(starts.some(line => line === 'hash' || line.startsWith('ssh copy') || line === 'ssh cleanup'))
          }
        }),
      ),
    30_000,
  )

  it.live(
    'deletes the folder it made when a copy fails and keeps the first error',
    () =>
      live(
        Effect.gen(function* () {
          const world = yield* makeWorld({ failCopyOn: 'approver.pub' })
          const writes = yield* Ref.make<ReadonlyArray<ConfigWrite>>([])
          const kernel = yield* boot({ dir: world.dir, programs: world.programs, machines: {}, writes })

          const failed = yield* kernel.invoke(prepareMachine, { machine: 'box', ssh: 'me@box', services: ['nginx.service'] }).pipe(Effect.flip)

          assert.include(failed.message, 'Copying approver.pub to box')
          assert.notInclude(failed.message, 'Removing')
          const starts = yield* linesOf(world.dir.root)
          assert.deepStrictEqual(
            starts.filter(line => line === 'ssh cleanup' || line.startsWith('ssh copy')),
            [
              'ssh copy notrecode-approved-command',
              'ssh copy notrecode-approved-command.service',
              'ssh copy notrecode-approved-command.socket',
              'ssh copy approver.pub',
              'ssh cleanup',
            ],
          )
          assert.deepStrictEqual(yield* Ref.get(writes), [])
          assert.isFalse(yield* world.fs.exists(`${world.capture}/install.sh`))
        }),
      ),
    30_000,
  )
})

/** The text inside `sudo sh -c '…'` from the printed command, asserted to hold no single quote. */
const installScriptOf = () => {
  const command = installCommand({
    machine: 'box',
    user: 'demo',
    uid: '4242',
    services: ['nginx.service'],
    folder: goodFolder,
    files: ['one', 'two'],
    sums: [
      { name: 'one', sum: constantSum },
      { name: 'two', sum: constantSum },
    ],
  })
  const start = "sudo sh -c '"
  assert.isTrue(command.startsWith(start))
  const end = command.indexOf("' && rm -rf -- ")
  assert.isAbove(end, start.length)
  const body = command.slice(start.length, end)
  assert.notInclude(body, "'")

  return body
}

const signalTable = [
  { name: 'INT', code: 130 },
  { name: 'HUP', code: 129 },
  { name: 'TERM', code: 143 },
] as const

describe('the printed install command signals', () => {
  it.live(
    'stops at once on INT, HUP and TERM, removing its folder and running no later step',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const stubDir = dir.path('bin')
          const log = dir.path('steps.log')
          const made = dir.path('made-dir')
          yield* fs.makeDirectory(stubDir, { recursive: true })
          yield* script(dir, 'bin/mktemp', [`rm -rf ${word(made)}`, `mkdir -p ${word(made)}`, `printf '%s\\n' ${word(made)}`].join('\n'))
          yield* script(dir, 'bin/cp', [`printf 'cp\\n' >> ${word(log)}`, 'kill -s "$STUB_SIGNAL" "$PPID"', 'exit 0'].join('\n'))
          yield* script(dir, 'bin/sha256sum', [`printf 'sha256sum\\n' >> ${word(log)}`, 'exit 0'].join('\n'))
          const body = installScriptOf()

          for (const signal of signalTable) {
            yield* fs.remove(log, { force: true })
            yield* fs.remove(made, { recursive: true, force: true })
            const outcome = yield* runOnce({
              program: '/bin/sh',
              args: ['-c', body],
              env: { PATH: `${stubDir}:/bin:/usr/bin`, STUB_SIGNAL: signal.name },
              timeoutMs: 10_000,
              what: `the install script on ${signal.name}`,
              hint: 'the signal test stand-in',
            })
            const steps = (yield* fs.readFileString(log).pipe(Effect.orElseSucceed(() => ''))).split('\n').filter(line => line !== '')
            assert.deepStrictEqual(steps, ['cp'], signal.name)
            assert.isFalse(yield* fs.exists(made), signal.name)
            assert.strictEqual(outcome.exitCode, signal.code, `${signal.name}: ${outcome.stderr}`)
          }
        }),
      ),
    30_000,
  )
})

describe('approved-command prepare records whose key it is', () => {
  const setUp = (record: string | undefined, hasPublicKey: boolean) =>
    Effect.gen(function* () {
      const world = yield* makeWorld()
      const { dir, fs, programs } = world
      yield* fs.makeDirectory(programs.support, { recursive: true })
      yield* fs.makeDirectory(programs.data, { recursive: true })
      yield* fs.writeFileString(`${programs.support}/key.blob`, 'key')
      if (record !== undefined) yield* fs.writeFileString(`${programs.support}/installation`, `${record}\n`)
      if (hasPublicKey) {
        yield* fs.writeFileString(`${programs.data}/approver.pub`, 'PUBKEY\n')
        yield* fs.writeFileString(`${programs.data}/approver.code`, 'CODE 1234\n')
      }
      const kernel = yield* boot({ dir, programs, machines: {}, writes: yield* Ref.make<ReadonlyArray<ConfigWrite>>([]) })
      const prepare = kernel.invoke(prepareMachine, { machine: 'box', ssh: 'me@box', services: ['nginx.service'] })

      return { ...world, prepare, recorded: fs.readFileString(`${programs.support}/installation`) }
    })

  it.live(
    'a new key: this installation is recorded in a folder only the person reads',
    () =>
      live(
        Effect.gen(function* () {
          const { dir, fs, programs } = yield* makeWorld()
          const kernel = yield* boot({ dir, programs, machines: {}, writes: yield* Ref.make<ReadonlyArray<ConfigWrite>>([]) })
          yield* kernel.invoke(prepareMachine, { machine: 'box', ssh: 'me@box', services: ['nginx.service'] })
          assert.strictEqual(yield* fs.readFileString(`${programs.support}/installation`), `${programs.data}\n`)
          assert.strictEqual((yield* fs.stat(programs.support)).mode & 0o777, 0o700)
        }),
      ),
    20_000,
  )

  it.live(
    'a key nobody recorded is taken over by the installation that holds its public key',
    () =>
      live(
        Effect.gen(function* () {
          const { prepare, programs, recorded } = yield* setUp(undefined, true)
          yield* prepare
          assert.strictEqual(yield* recorded, `${programs.data}\n`)
        }),
      ),
    20_000,
  )

  it.live(
    'the key of another installation keeps its record, and the refusal names that installation',
    () =>
      live(
        Effect.gen(function* () {
          const other = (yield* scratch).path('')
          const { prepare, recorded, dir } = yield* setUp(other, false)
          const refused = yield* Effect.flip(prepare)
          assert.include(JSON.stringify(refused), other)
          assert.strictEqual(yield* recorded, `${other}\n`)
          assert.notInclude(yield* linesOf(dir.root), 'window create-key')
        }),
      ),
    20_000,
  )
})
