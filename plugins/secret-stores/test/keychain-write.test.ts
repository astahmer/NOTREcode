import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Redacted, type Scope } from 'effect'
import { keychainBackend } from '../src/keychain.ts'

/**
 * A stand-in for `/usr/bin/security`, so the keychain write runs on any host. It keeps items in a JSON file, logs the
 * argv and the raw stdin of each `add-generic-password`, and behaves as the real tool does where it matters here: a
 * bare `-w` reads the value as a password prompt and keeps its first 128 characters (exit 0), while `-i` reads whole
 * commands from stdin, with double-quoted arguments in which a backslash escapes the next character.
 */
const fakeSecurity = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const directory = path.dirname(process.argv[1])
const itemsFile = path.join(directory, 'items.json')
const items = fs.existsSync(itemsFile) ? JSON.parse(fs.readFileSync(itemsFile, 'utf8')) : {}
const save = () => fs.writeFileSync(itemsFile, JSON.stringify(items))
const option = (args, name) => args[args.indexOf(name) + 1]
const key = args => option(args, '-s') + '\u0000' + option(args, '-a')
const stdin = () => { try { return fs.readFileSync(0, 'utf8') } catch { return '' } }
const tokens = line => {
  const out = []
  let i = 0
  while (i < line.length) {
    while (line[i] === ' ') i++
    if (i >= line.length) break
    let token = ''
    if (line[i] === '"') {
      i++
      while (i < line.length && line[i] !== '"') { if (line[i] === '\\') i++; token += line[i++] }
      i++
    } else while (i < line.length && line[i] !== ' ') token += line[i++]
    out.push(token)
  }
  return out
}
const add = (args, value) => { items[key(args)] = value; save() }
const args = process.argv.slice(2)
if (args[0] === '-i') {
  const input = stdin()
  fs.appendFileSync(path.join(directory, 'log.jsonl'), JSON.stringify({ args, stdin: input }) + '\n')
  for (const line of input.split('\n').filter(Boolean)) {
    const command = tokens(line)
    if (command[0] === 'add-generic-password') add(command, option(command, '-w'))
  }
} else if (args[0] === 'add-generic-password') {
  const input = stdin()
  fs.appendFileSync(path.join(directory, 'log.jsonl'), JSON.stringify({ args, stdin: input }) + '\n')
  if (args.at(-1) === '-w') add(args, input.split('\n')[0].slice(0, 128))
  else add(args, option(args, '-w'))
} else if (args[0] === 'find-generic-password') {
  const value = items[key(args)]
  if (value === undefined) process.exit(44)
  process.stdout.write(value + '\n')
} else if (args[0] === 'delete-generic-password') {
  if (items[key(args)] === undefined) process.exit(44)
  delete items[key(args)]
  save()
}
`

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), 20_000)

const session = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-keychain-write-' })
  const bin = path.join(home, 'bin')
  yield* fs.makeDirectory(bin)
  const binary = path.join(bin, 'security')
  yield* fs.writeFileString(binary, `#!${globalThis.process.execPath}\n${fakeSecurity}`)
  yield* fs.chmod(binary, 0o755)
  const backend = yield* keychainBackend({ home, namespace: 'notrecode-test', binary })
  const set = backend.set
  if (set === undefined) return yield* Effect.die('the keychain backend is writable')
  const store = (alias: string, secret: string) => set({ alias, value: Redacted.make(secret) })
  const read = (alias: string) => Effect.map(backend.get(alias), found => Option.map(found, Redacted.value))
  const log = Effect.map(fs.readFileString(path.join(bin, 'log.jsonl')).pipe(Effect.orElseSucceed(() => '')), text =>
    text
      .split('\n')
      .filter(line => line.length > 0)
      // SAFETY: every line of the log is written by the fake above as `{ args, stdin }`.
      .map(line => JSON.parse(line) as { readonly args: ReadonlyArray<string>; readonly stdin: string }),
  )

  return { store, read, log }
})

describe('the keychain write', () => {
  live('gives back an OAuth-sized token whole, sent as one `security -i` command on stdin', () =>
    Effect.gen(function* () {
      const { store, read, log } = yield* session
      // 128 characters is where the prompt of a bare `security add-generic-password … -w` cut a value, with exit 0.
      const token = `Bearer ${'aB3-_.'.repeat(250)}`
      yield* store('TOKEN', token)
      assert.deepStrictEqual(yield* read('TOKEN'), Option.some(token))

      const writes = yield* log
      assert.deepStrictEqual(
        writes.map(write => write.args),
        [['-i']],
      )
      assert.strictEqual(writes[0]?.stdin, `add-generic-password -U -s "notrecode-test" -a "TOKEN" -l "notrecode TOKEN" -w "${token}"\n`)
    }),
  )

  live('escapes quotes and backslashes, and gives the value back unchanged', () =>
    Effect.gen(function* () {
      const { store, read, log } = yield* session
      const secret = String.raw`a b"c\d'e $x {"k":"v"}\ `
      yield* store('QUOTED', secret)
      assert.deepStrictEqual(yield* read('QUOTED'), Option.some(secret))
      assert.isTrue((yield* log)[0]?.stdin.endsWith(String.raw`-w "a b\"c\\d'e $x {\"k\":\"v\"}\\ "` + '\n'))
    }),
  )

  live('refuses a value it cannot give back whole, names the file store and writes nothing', () =>
    Effect.gen(function* () {
      const { store, read, log } = yield* session
      yield* store('KEPT', 'short-value')
      for (const secret of ['x'.repeat(5000), 'two\nlines', 'clé', 'tab\there']) {
        const refused = yield* Effect.flip(store('KEPT', secret))
        assert.include(refused.hint, 'notre config set secret-stores.writeTo file')
        assert.notInclude(refused.message, secret)
      }
      assert.deepStrictEqual(yield* read('KEPT'), Option.some('short-value'))
      assert.lengthOf(yield* log, 1, 'only the first, accepted value reached `security`')
    }),
  )
})
