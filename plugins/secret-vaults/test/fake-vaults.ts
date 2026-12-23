import { Effect, FileSystem, Path } from 'effect'

/** A scratch `bin/` of fake vault CLIs, and the environment that makes them answer like the real ones. */
export interface FakeVaults {
  /** The scratch directory: `<home>/bin` holds the programs, `locked`/`name`/`value`/`argv.log` the state. */
  readonly home: string
  readonly bin: string
  readonly env: Readonly<Record<string, string>>
}

/** The shell helpers every fake shares: argv logging, lock state, and the one configured item and value. */
const preamble = (binary: string) => `#!/bin/sh
DIR="$FAKE_DIR"
BIN=${binary}
log() { printf '%s %s\\n' "$BIN" "$*" >> "$DIR/argv.log"; }
locked() { [ -f "$DIR/locked" ]; }
hang() { [ -f "$DIR/hang" ] && exec /bin/sleep 30; return 0; }
slow() { [ -f "$DIR/slow-$BIN" ] && /bin/sleep 1; return 0; }
want() { IFS= read -r expected < "$DIR/name" || return 1; [ "$1" = "$expected" ]; }
val() { IFS= read -r line < "$DIR/value" || return 1; printf '%s\\n' "$line"; }
log "$@"
`

/** Answers like the user's Bitwarden-backed `secret` CLI (2.7.0): `status --check` exits non-zero when locked. */
const secretScript = `${preamble('secret')}case "$1" in
  --version) printf 'secret 2.7.0\\n' ;;
  status) slow; locked && { printf 'locked - run: secret unlock\\n' >&2; exit 1; }; printf 'unlocked - ready.\\n' ;;
  get) hang; locked && { printf 'the vault is locked\\n' >&2; exit 1; }; want "$2" && { val; exit 0; }; printf 'no such alias\\n' >&2; exit 1 ;;
  *) printf 'unknown command\\n' >&2; exit 2 ;;
esac
`

/** Answers like 1Password CLI 2.40.0: `whoami` prints a JSON account, `read` takes an `op://` reference. */
const opScript = `${preamble('op')}case "$1" in
  --version) printf '2.40.0\\n' ;;
  whoami) slow; locked && { printf 'not signed in\\n' >&2; exit 1; }; printf '{"account":{"url":"notrecode.1password.com"},"user":{"email":"user@example.com"}}\\n' ;;
  read) locked && { printf 'not signed in\\n' >&2; exit 1; }; want "$2" && { val; exit 0; }; printf 'item not found\\n' >&2; exit 1 ;;
  *) printf 'unknown command\\n' >&2; exit 2 ;;
esac
`

/** Answers like Bitwarden CLI 2026.9.1: `status` is JSON, so a locked vault still exits 0. */
const bwScript = `${preamble('bw')}case "$1" in
  --version) printf '2026.9.1\\n' ;;
  status) slow; if locked; then printf '{"status":"locked"}\\n'; else printf '{"status":"unlocked","serverUrl":"https://bitwarden.example.com"}\\n'; fi ;;
  get) hang; locked && { printf 'Vault is locked.\\n' >&2; exit 1; }; want "$3" && { val; exit 0; }; printf 'Not found.\\n' >&2; exit 1 ;;
  *) printf 'unknown command\\n' >&2; exit 2 ;;
esac
`

/** Answers like pass 1.7.4: a version banner, and `show` prints the value then its metadata lines. */
const passScript = `${preamble('pass')}case "$1" in
  --version) printf '============================================\\n= pass: the standard unix password manager =\\n=                                          =\\n=                  v1.7.4                  =\\n=                                          =\\n=             http://passwordstore.org     =\\n============================================\\n' ;;
  show) locked && { printf 'gpg: decryption failed\\n' >&2; exit 1; }; want "$2" && { val; printf 'url: https://example.com\\nusername: user\\n'; exit 0; }; printf 'Error: notrecode/unknown is not in the password store.\\n' >&2; exit 1 ;;
  *) printf 'unknown command\\n' >&2; exit 2 ;;
esac
`

/** Answers like Doppler CLI 3.77.0: `me` needs a login, `secrets get --plain` prints the value alone. */
const dopplerScript = `${preamble('doppler')}case "$1" in
  --version) printf 'v3.77.0\\n' ;;
  me) slow; locked && { printf 'Doppler Error: you must be logged in\\n' >&2; exit 1; }; printf 'You are authenticated as user@example.com\\n' ;;
  secrets) locked && { printf 'Doppler Error: you must be logged in\\n' >&2; exit 1; }; [ "$2" = get ] && want "$3" && { val; exit 0; }; printf 'Could not find secret\\n' >&2; exit 1 ;;
  *) printf 'unknown command\\n' >&2; exit 2 ;;
esac
`

/** The gpg-agent probe `pass` needs: an unlocked agent answers OK, a stopped one exits 1. */
const gpgScript = `${preamble('gpg-connect-agent')}case "$1" in
  /bye) slow; locked && { printf 'ERR 67109139 No agent running\\n' >&2; exit 1; }; printf 'OK\\n' ;;
  --version) printf 'gpg-connect-agent (GnuPG) 2.4.8\\n' ;;
  *) printf 'unknown command\\n' >&2; exit 2 ;;
esac
`

const scripts = {
  secret: secretScript,
  op: opScript,
  bw: bwScript,
  pass: passScript,
  doppler: dopplerScript,
  'gpg-connect-agent': gpgScript,
} satisfies Readonly<Record<string, string>>

/**
 * A scratch directory of executable fake vaults: they answer version, readiness and read commands like the real CLIs,
 * log their argv (never a value: values only come out on stdout, read from a file) and take their state from files, so
 * no real vault or network is touched. `HOME`/`PATH` of this process are never changed.
 */
export const fakeVaults = (options: { readonly locked?: boolean } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-secret-vaults-' })
    const bin = path.join(home, 'bin')
    yield* fs.makeDirectory(bin, { recursive: true })
    yield* Effect.forEach(Object.entries(scripts), ([name, script]) => fs.writeFileString(path.join(bin, name), script, { mode: 0o755 }), {
      concurrency: 'unbounded',
    })
    if (options.locked === true) yield* fs.writeFileString(path.join(home, 'locked'), '')

    return { home, bin, env: { PATH: bin, FAKE_DIR: home } } satisfies FakeVaults
  })

/** The one item the fakes can read, and the value they print for it: both live in files, never in argv. */
export const configureFake = (fake: FakeVaults, options: { readonly name: string; readonly value: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.join(fake.home, 'name'), `${options.name}\n`)
    yield* fs.writeFileString(path.join(fake.home, 'value'), `${options.value}\n`)
  })

/** Lock or unlock every fake vault: the readiness commands read this file on every probe. */
export const lockFake = (fake: FakeVaults, locked: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (locked) {
      yield* fs.writeFileString(path.join(fake.home, 'locked'), '')
      return
    }
    yield* fs.remove(path.join(fake.home, 'locked'), { force: true })
  })

/** Make every fake's read sit like a CLI waiting on an unlock prompt (the `secret` CLI over a locked Bitwarden). */
export const hangFake = (fake: FakeVaults) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.join(fake.home, 'hang'), '')
  })

/** Make one fake's readiness command answer a second late: a vault that is installed and alive on a loaded machine. */
export const slowProbe = (fake: FakeVaults, name: keyof typeof scripts) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.join(fake.home, `slow-${name}`), '')
  })

/** What the fakes were asked, one line per invocation: the assertion that no value reached an argv. */
export const fakeArgv = (fake: FakeVaults) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return yield* fs.readFileString(path.join(fake.home, 'argv.log')).pipe(Effect.orElseSucceed(() => ''))
  })
