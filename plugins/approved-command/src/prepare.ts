import { runOnce } from './child.ts'
import { ApprovedCommandFailure } from './contracts.ts'
import { installCommand } from './install-command.ts'
import { keyOwnerOf, recordKeyOwner } from './owner.ts'
import { pathsOf, remoteFolderName, type ApprovedCommandPrograms, type ProgramPaths } from './programs.ts'
import { requireSuccess, runSsh, shellWord } from './ssh.ts'
import { Effect, FileSystem, Option } from 'effect'

/**
 * Setting one machine up from the Mac: build the window when its sources changed, make the approver key when there is
 * none, build the Linux helper for that machine's processor, and copy all of it into a new private folder in the
 * person's home there. Nothing that needs administrator rights is touched here: the person gets one command to run as
 * root, which checks every file's SHA-256 sum before it installs anything.
 */

const windowMs = 300_000
const helperMs = 300_000
const copyMs = 120_000
const probeMs = 60_000

const buildHint = 'Install Xcode’s command line tools (`xcode-select --install`) so `swiftc` exists, then run `notre approved-command prepare …` again.'
const goHint = 'Install Go (`brew install go`, or https://go.dev/dl/) or Nix, then run `notre approved-command prepare …` again.'
const sshHint = (target: string) =>
  `Check that ssh ${target} logs in without a prompt (a key in your agent or in ~/.ssh/config), then run \`notre approved-command prepare …\` again.`

/** The processor names Linux reports, and the Go name for each. */
const linuxProcessors = new Map([
  ['x86_64', 'amd64'],
  ['amd64', 'amd64'],
  ['aarch64', 'arm64'],
  ['arm64', 'arm64'],
  ['armv7l', 'arm'],
  ['armv6l', 'arm'],
  ['i386', '386'],
  ['i686', '386'],
])

const failure = (message: string, hint: string) => new ApprovedCommandFailure({ message, hint })

/** The source folders this setup builds from that are not in `programs.sources`: `mac`, `native`, `install`, or none. */
export const missingSourceFolders = Effect.fn('approved-command source folders')(function* (programs: ApprovedCommandPrograms) {
  const fs = yield* FileSystem.FileSystem
  const paths = pathsOf(programs)
  const folders = [
    ['mac', paths.macSources],
    ['native', paths.nativeSources],
    ['install', paths.installSources],
  ] as const
  const absent = yield* Effect.forEach(folders, ([name, folder]) =>
    fs.exists(folder).pipe(
      Effect.orElseSucceed(() => false),
      Effect.map(present => (present ? null : name)),
    ),
  )

  return absent.filter(name => name !== null)
})

const fsFailure = (what: string) => (error: { readonly message: string }) =>
  failure(`${what}: ${error.message}`, 'Check that folder’s permissions and that the disk has room.')

/** One file the installer needs, on this Mac and under the name it has in the machine's folder. */
interface InstallFile {
  readonly name: string
  readonly from: string
}

export interface PrepareInput {
  readonly programs: ApprovedCommandPrograms
  readonly machine: string
  readonly target: string
  readonly services: ReadonlyArray<string>
}

export const prepareMachine = Effect.fn('approved-command prepare machine')(function* (input: PrepareInput) {
  if (input.programs.platform !== 'darwin')
    return yield* failure(
      `Setting a machine up starts from the Mac that approves its requests, and this server is not one (${input.programs.platform})`,
      'Run `notre approved-command prepare …` from this installation on the Mac: the helper and the installer it copies are what the Linux machine runs.',
    )

  // Before anything is built, written or connected to: the folders this setup builds from come with the build.
  const absent = yield* missingSourceFolders(input.programs)
  if (absent.length > 0)
    return yield* failure(
      `The files this setup builds from are missing from ${input.programs.sources} (${absent.map(name => `${name}/`).join(', ')})`,
      'This `notre` has no approved-command folder beside it. Run `notre approved-command prepare …` from a source checkout, or use a build that ships the folder beside `notre` (`node apps/cli/build.ts --no-binaries` puts it beside `dist/notre.mjs`).',
    )

  const paths = pathsOf(input.programs)
  const machine = yield* readMachine({ programs: input.programs, machine: input.machine, target: input.target })
  const fs = yield* FileSystem.FileSystem
  yield* fs
    .makeDirectory(input.programs.data, { recursive: true })
    .pipe(Effect.mapError(fsFailure(`Could not make this plugin’s data folder (${input.programs.data})`)))

  yield* ensureWindow(input.programs, paths)
  const approverCode = yield* ensureApprover(input.programs, paths)
  yield* renderSocketUnit(paths, machine.user)
  yield* buildHelper({ programs: input.programs, paths, processor: machine.processor })

  const folder = yield* newFolder(input)
  const files = installFiles(paths)
  const prepared = yield* Effect.gen(function* () {
    const sums = yield* sumsOf(input.programs, files)
    yield* Effect.forEach(files, file => copy({ input, file, folder }), { discard: true })

    return sums
  }).pipe(
    Effect.catch(failed =>
      Effect.gen(function* () {
        yield* cleanupFolder(input, folder).pipe(Effect.ignore)
        return yield* Effect.fail(failed)
      }),
    ),
  )

  return {
    machine: input.machine,
    ssh: input.target,
    folder,
    install: installCommand({
      machine: input.machine,
      user: machine.user,
      uid: machine.uid,
      services: input.services,
      folder,
      files: files.map(file => file.name),
      sums: prepared,
    }),
    approverCode,
    next: [
      `Run that command on ${input.machine} as root. It prints \`machine-key\`, \`approver-key\` and \`machine-public-key\`, and starts the socket.`,
      `Compare its \`approver-key\` with ${approverCode}: they must be the same. If they differ, that machine was installed with another Mac’s key.`,
      `On this Mac run \`notre approved-command add-machine --machine ${input.machine} --public-key <the machine-public-key line>\`; its \`code\` must equal the \`machine-key\` line.`,
      `Then ask with \`notre approved-command restart --machine ${input.machine} --service ${input.services[0] ?? 'nginx.service'} --reason "…"\`: it asks you for a fingerprint and restarts one of these services: ${input.services.join(', ')}.`,
    ],
  }
})

/** Builds the window when it is missing or one of its sources is newer, so a Swift fix reaches the next approval. */
const ensureWindow = Effect.fn('approved-command ensure window')(function* (programs: ApprovedCommandPrograms, paths: ProgramPaths) {
  const fs = yield* FileSystem.FileSystem
  const sources = (yield* fs.readDirectory(paths.macSources).pipe(Effect.mapError(fsFailure(`Could not read ${paths.macSources}`)))).filter(name =>
    name.endsWith('.swift'),
  )
  if (!(yield* isStale(fs, paths.window, [...sources.map(name => `${paths.macSources}/${name}`), `${paths.macSources}/build.sh`]))) return

  const built = yield* runOnce({
    program: programs.sh,
    args: [`${paths.macSources}/build.sh`, programs.data],
    timeoutMs: windowMs,
    what: 'Building the approval window',
    hint: buildHint,
  })
  yield* requireSuccess(built, { what: 'Building the approval window (mac/build.sh)', hint: buildHint })
  if (!(yield* fs.exists(paths.window).pipe(Effect.orElseSucceed(() => false))))
    return yield* failure(`mac/build.sh finished but ${paths.window} is not there`, buildHint)
})

/** Whether the built file is missing, or older than one of its sources. */
const isStale = Effect.fn('approved-command window is stale')(function* (fs: FileSystem.FileSystem, built: string, sources: ReadonlyArray<string>) {
  const target = yield* fs.stat(built).pipe(Effect.option)
  if (Option.isNone(target)) return true
  const when = Option.getOrUndefined(target.value.mtime)
  if (when === undefined) return true
  const checked = yield* Effect.forEach(sources, source =>
    fs.stat(source).pipe(
      Effect.option,
      Effect.map(info =>
        Option.match(info, {
          onNone: () => false,
          onSome: stat => Option.match(stat.mtime, { onNone: () => false, onSome: time => time.getTime() > when.getTime() }),
        }),
      ),
    ),
  )

  return checked.some(changed => changed)
})

/** The approver key, and the code a person compares with the `approver-key` line the installer prints. */
const ensureApprover = Effect.fn('approved-command ensure approver')(function* (programs: ApprovedCommandPrograms, paths: ProgramPaths) {
  const fs = yield* FileSystem.FileSystem
  const record = recordKeyOwner(paths, programs.support).pipe(
    Effect.mapError(fsFailure(`Could not record in ${programs.support} which installation the approver key belongs to`)),
  )
  if (yield* fs.exists(paths.keyBlob).pipe(Effect.orElseSucceed(() => false))) {
    const owner = yield* keyOwnerOf(paths)
    const key = yield* fs.readFileString(paths.approverKey).pipe(Effect.option)
    const code = yield* fs.readFileString(paths.approverCode).pipe(Effect.option)
    if (Option.isSome(key) && Option.isSome(code)) {
      if (owner._tag !== 'other') yield* record

      return code.value.trim()
    }
    if (owner._tag === 'other')
      return yield* failure(
        `The approver key on this Mac was made by another installation (its data is in ${owner.data})`,
        'Set the machine up from that installation, or run `notre approved-command remove --everything --yes` there first.',
      )
    return yield* failure(
      `The approver key exists (${paths.keyBlob}) but the public key it copies or its code does not (${paths.approverKey}, ${paths.approverCode})`,
      owner._tag === 'this'
        ? 'Run `notre approved-command remove --everything --yes` to take the window and its key away, then `notre approved-command prepare …` again: the new key’s code is the one to compare.'
        : `If no other installation on this Mac uses that key, delete the folder ${programs.support} yourself, then run \`notre approved-command prepare …\` again: the new key’s code is the one to compare.`,
    )
  }
  yield* record

  const made = yield* runOnce({
    program: paths.window,
    args: ['create-key'],
    timeoutMs: windowMs,
    what: 'Making the approver key',
    hint: 'The key lives in the Secure Enclave, which needs a Mac with Touch ID and at least one enrolled fingerprint (System Settings › Touch ID & Password); then run `notre approved-command prepare …` again.',
  })
  yield* requireSuccess(made, {
    what: 'Making the approver key (create-key)',
    hint: 'Check that this Mac has Touch ID with an enrolled fingerprint, then run `notre approved-command prepare …` again.',
  })
  const publicKey = /^public-key: (\S+)$/mu.exec(made.stdout)?.[1]
  const code = /^code: (.+)$/mu.exec(made.stdout)?.[1]
  if (publicKey === undefined || code === undefined)
    return yield* failure(`create-key printed no public key or code: ${made.stdout.trim().slice(-300) || 'no output'}`, buildHint)

  const kept = yield* fs.writeFileString(paths.approverKey, `${publicKey}\n`).pipe(
    Effect.andThen(fs.writeFileString(paths.approverCode, `${code.trim()}\n`)),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )
  if (!kept)
    return yield* failure(
      `The approver key was made but could not be written into ${programs.data}`,
      `Make ${programs.data} writable and run \`notre approved-command prepare …\` again.`,
    )

  return code.trim()
})

/** The socket unit with this person's name in `SocketUser=`: the socket belongs to the account that asks. */
const renderSocketUnit = Effect.fn('approved-command render socket unit')(function* (paths: ProgramPaths, user: string) {
  const fs = yield* FileSystem.FileSystem
  const template = yield* fs
    .readFileString(`${paths.nativeSources}/systemd/notrecode-approved-command.socket`)
    .pipe(Effect.mapError(fsFailure('Could not read the socket unit')))
  const rendered = template.replaceAll('@USER@', user)
  if (rendered.includes('@USER@'))
    return yield* failure(
      'The socket unit still holds a placeholder after rendering',
      'The unit file’s placeholder is `@USER@`; check plugins/approved-command/native/systemd.',
    )
  yield* fs
    .writeFileString(`${paths.data}/notrecode-approved-command.socket`, rendered)
    .pipe(Effect.mapError(fsFailure(`Could not write ${paths.data}/notrecode-approved-command.socket`)))
})

/** Who the person is there and what processor the helper must be built for, read in one connection. */
const readMachine = Effect.fn('approved-command read machine')(function* (input: {
  readonly programs: ApprovedCommandPrograms
  readonly machine: string
  readonly target: string
}) {
  const what = `Reading the account and processor on ${input.machine}`
  const read = yield* runSsh({
    programs: input.programs,
    machine: input.machine,
    target: input.target,
    script: 'id -un; id -u; uname -s; uname -m',
    timeoutMs: probeMs,
    what,
    hint: sshHint(input.target),
  })
  yield* requireSuccess(read, { what, hint: sshHint(input.target) })
  const [user = '', uid = '', system = '', reported = ''] = read.stdout.trim().split('\n')
  if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/u.test(user))
    return yield* failure(
      `${input.machine} answers as ${JSON.stringify(user)}, which is not a plain user name`,
      `Check which account ssh ${input.target} logs in as.`,
    )
  if (!/^\d+$/u.test(uid) || uid === '0')
    return yield* failure(
      `${input.machine} answers with uid ${JSON.stringify(uid)}, and the helper needs the ordinary account that asks`,
      `Log in as the person who will ask, not as root: ssh ${input.target}.`,
    )
  if (system.trim() !== 'Linux')
    return yield* failure(
      `${input.machine} reports the system ${JSON.stringify(system.trim())}, and the helper runs only on Linux`,
      'Set the machine up on a Linux machine with systemd; the helper cannot be installed on another system.',
    )
  const processor = linuxProcessors.get(reported.trim())
  if (processor === undefined)
    return yield* failure(
      `${input.machine} reports the processor ${JSON.stringify(reported.trim())}, which the helper is not built for`,
      'Set the machine up on a Linux machine with an x86_64 or arm64 processor.',
    )

  return { user, uid, processor }
})

/** One static Linux program, with the Go toolchain found here or the one Nix hands over. */
const buildHelper = Effect.fn('approved-command build helper')(function* (input: {
  readonly programs: ApprovedCommandPrograms
  readonly paths: ProgramPaths
  readonly processor: string
}) {
  const what = `Building the helper for linux/${input.processor}`
  // Go otherwise asks git about any repository above the sources, and stops when it cannot be read.
  const args = ['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w', '-o', input.paths.helper, '.']
  const toolchain =
    input.programs.go !== null
      ? { program: input.programs.go, args }
      : input.programs.nix !== null
        ? { program: input.programs.nix, args: ['shell', 'nixpkgs#go', '-c', 'go', ...args] }
        : undefined
  if (toolchain === undefined) return yield* failure('No Go toolchain here, and the helper is a Go program', goHint)

  const built = yield* runOnce({
    program: toolchain.program,
    args: toolchain.args,
    cwd: input.paths.nativeSources,
    env: { CGO_ENABLED: '0', GOOS: 'linux', GOARCH: input.processor },
    timeoutMs: helperMs,
    what,
    hint: goHint,
  })
  yield* requireSuccess(built, {
    what,
    hint: 'The helper’s sources are in plugins/approved-command/native; a compile error there names its line. Fix it and run `notre approved-command prepare …` again.',
  })
})

/** A new folder private to the person, made by the machine itself so its own `$HOME` decides where it goes. */
const newFolder = Effect.fn('approved-command new folder')(function* (input: PrepareInput) {
  const what = `Making a folder for the files on ${input.machine}`
  const made = yield* runSsh({
    programs: input.programs,
    machine: input.machine,
    target: input.target,
    script: `umask 077; mktemp -d "$HOME/${remoteFolderName}.XXXXXXXX"`,
    timeoutMs: probeMs,
    what,
    hint: sshHint(input.target),
  })
  yield* requireSuccess(made, {
    what,
    hint: `Check that your account on ${input.machine} may write to its home folder, then run \`notre approved-command prepare …\` again.`,
  })
  const folder = made.stdout.trim()
  if (!isInstallFolder(folder))
    return yield* failure(
      `${input.machine} named the folder ${JSON.stringify(folder)}, which is not a ${remoteFolderName} folder with 8 letters or digits`,
      `The files are on ${input.machine} under ${remoteFolderName}.* in your home folder; run install.sh there by hand.`,
    )

  return folder
})

/** The exact folder name `mktemp -d "$HOME/${remoteFolderName}.XXXXXXXX"` makes: 8 letters or digits and nothing else. */
const isInstallFolder = (folder: string) => {
  if (folder.includes('//')) return false
  const segments = folder.split('/')
  if (segments.some(segment => segment === '.' || segment === '..')) return false
  const prefix = `^/[A-Za-z0-9@._/+:-]*/${remoteFolderName}\\.`
  return new RegExp(`${prefix}[A-Za-z0-9]{8}$`, 'u').test(folder)
}

/** The files the installer needs, under the names it reads them by. */
const installFiles = (paths: ProgramPaths): ReadonlyArray<InstallFile> => [
  { name: 'notrecode-approved-command', from: paths.helper },
  { name: 'notrecode-approved-command.service', from: `${paths.nativeSources}/systemd/notrecode-approved-command.service` },
  { name: 'notrecode-approved-command.socket', from: `${paths.data}/notrecode-approved-command.socket` },
  { name: 'approver.pub', from: paths.approverKey },
  { name: 'install.sh', from: `${paths.installSources}/install.sh` },
  { name: 'remove.sh', from: `${paths.installSources}/remove.sh` },
]

/** SHA-256 of every file, in the format `sha256sum -c` reads back. */
const sumsOf = Effect.fn('approved-command sums of files')(function* (programs: ApprovedCommandPrograms, files: ReadonlyArray<InstallFile>) {
  const what = 'Reading the SHA-256 sum of every file'
  const hint = 'Check that `/usr/bin/shasum` exists on this Mac.'
  const [program, ...rest] = programs.hash
  if (program === undefined) return yield* failure('No SHA-256 program is configured', hint)
  const hashed = yield* runOnce({ program, args: [...rest, ...files.map(file => file.from)], timeoutMs: copyMs, what, hint })
  yield* requireSuccess(hashed, { what, hint })
  const byPath = new Map(
    hashed.stdout.split('\n').flatMap((line): ReadonlyArray<readonly [string, string]> => {
      const match = /^([0-9a-f]{64})\s+\*?(.+)$/u.exec(line)
      const sum = match?.[1]
      const path = match?.[2]
      return sum === undefined || path === undefined ? [] : [[path, sum]]
    }),
  )
  const sums = files.map(file => ({ name: file.name, sum: byPath.get(file.from) ?? '' }))
  const missing = sums.filter(each => each.sum === '').map(each => each.name)
  if (missing.length > 0)
    return yield* failure(`${what} answered nothing for ${missing.join(', ')}`, `Check that every file exists: ${files.map(file => file.from).join(', ')}.`)

  return sums
})

/** One file to the machine, its bytes on stdin: nothing about it rides a command line. */
const copy = Effect.fn('approved-command copy file')(function* (input: { readonly input: PrepareInput; readonly file: InstallFile; readonly folder: string }) {
  const fs = yield* FileSystem.FileSystem
  const bytes = yield* fs.readFile(input.file.from).pipe(Effect.mapError(fsFailure(`Could not read ${input.file.from}`)))
  const what = `Copying ${input.file.name} to ${input.input.machine}`
  const wrote = yield* runSsh({
    programs: input.input.programs,
    machine: input.input.machine,
    target: input.input.target,
    script: `umask 077; cat > ${shellWord(`${input.folder}/${input.file.name}`)}`,
    stdin: bytes,
    timeoutMs: copyMs,
    what,
    hint: `Check that your account on ${input.input.machine} still has ${input.folder}, then run \`notre approved-command prepare …\` again.`,
  })
  yield* requireSuccess(wrote, {
    what,
    hint: `Check that your account on ${input.input.machine} may write to ${input.folder}, then run \`notre approved-command prepare …\` again.`,
  })
})

/** Removes the folder this same prepare made when a later step fails, keeping the first error. */
const cleanupFolder = (input: PrepareInput, folder: string) =>
  runSsh({
    programs: input.programs,
    machine: input.machine,
    target: input.target,
    script: `rm -rf -- ${shellWord(folder)}`,
    timeoutMs: probeMs,
    what: `Removing ${folder} on ${input.machine}`,
    hint: `Remove ${folder} by hand on ${input.machine}, then run \`notre approved-command prepare …\` again.`,
  })
