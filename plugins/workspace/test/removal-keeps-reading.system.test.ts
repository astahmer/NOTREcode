import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, FileSystem, Path, Schema } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'
import { initRepo, jjEnvironment } from './harness.ts'

/**
 * What a person may still want to read in a finished thread's folder, on a real server: a page with its picture and
 * styles, a report, a patch and measurements under `.tmp`, beside a commit nothing landed. Each way to remove the thread
 * is tried in turn, and the page is opened in a real browser afterwards.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const reading = [
  '.tmp/review/index.html',
  '.tmp/review/styles/page.css',
  '.tmp/review/pictures/before.png',
  '.tmp/report.md',
  '.tmp/fix.patch',
  '.tmp/numbers.json',
]
const texts = reading.filter(file => !file.startsWith('.tmp/review/'))

const Created = Schema.Struct({ id: Schema.String })
const Folder = Schema.Struct({ path: Schema.String })
const Removed = Schema.Struct({ outcomes: Schema.Array(Schema.Struct({ removed: Schema.Boolean, message: Schema.NullOr(Schema.String) })) })
const Rescued = Schema.Struct({ saved: Schema.Array(Schema.Struct({ path: Schema.String, to: Schema.String })) })

describe('removing a thread whose folder holds something to read', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'every removal without force keeps the page, its picture, the notes and the commit; saved files open from their copy',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { root, jj } = yield* initRepo
          yield* fs.writeFileString(path.join(root, '.gitignore'), '.tmp/\n')
          yield* jj.text(['describe', '-m', 'ignore the notes'], { cwd: root })
          yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
          yield* jj.text(['new'], { cwd: root })
          const { invoke, open } = yield* openSession(JSON.stringify([{ text: ['Nothing to run here.'] }]), {
            devArgs: ['--project', root],
            // Saving files answers the owner alone, as on the server `notre serve` starts.
            env: { ...jjEnvironment, NOTRECODE_WEB_OWNER: '1' },
          })
          const page = yield* open(desktop)

          /** The page as a person sees it: its picture decoded and its stylesheet applied. */
          const opens = (file: string) =>
            Effect.promise(async () => {
              await page.goto(`file://${file}`)

              return page.evaluate(() => ({
                picture: (document.querySelector('img')?.naturalWidth ?? 0) > 0,
                styled: getComputedStyle(document.body).color === 'rgb(1, 2, 3)',
              }))
            })
          const whole = { picture: true, styled: true }

          const seed = Effect.fn('seed')(function* (title: string, files: ReadonlyArray<string>, commit: boolean) {
            const { id } = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title, project: root }))
            const folder = Schema.decodeUnknownSync(Folder)(yield* invoke('workspaces.create', { thread: id, project: root })).path
            const picture = Uint8Array.from(atob(pixel), character => character.charCodeAt(0))
            const html = '<link rel="stylesheet" href="styles/page.css"><h1>Before</h1><img src="pictures/before.png">'
            for (const file of files) {
              const full = path.join(folder, file)
              yield* fs.makeDirectory(path.dirname(full), { recursive: true })
              if (file.endsWith('.png')) yield* fs.writeFile(full, picture)
              else yield* fs.writeFileString(full, file.endsWith('.html') ? html : file.endsWith('.css') ? 'body { color: rgb(1, 2, 3) }' : `${file}\n`)
            }
            let revision = ''
            if (commit) {
              yield* fs.writeFileString(path.join(folder, 'work.txt'), `${title}\n`)
              yield* jj.text(['commit', '-m', `feat: ${title}`], { cwd: folder })
              revision = yield* jj.text(['log', '--no-graph', '-r', '@-', '-T', 'commit_id'], { cwd: folder })
            }
            yield* invoke('threads.archive', { thread: id })

            return { id, folder, revision }
          })

          const kept = (folder: string, files: ReadonlyArray<string>) => Effect.filter(files, file => fs.exists(path.join(folder, file)))
          const subject = (revision: string) =>
            jj.text(['log', '--no-graph', '-r', revision, '-T', 'description.first_line()'], { cwd: root, ignoreWorkingCopy: true })
          const cleanUp = (id: string) =>
            invoke('leftovers.remove', { ids: [`workspace:${id}`], confirm: true, olderThanDays: 0 }).pipe(
              Effect.map(answer => Schema.decodeUnknownSync(Removed)(answer).outcomes[0]),
            )
          // A removal answers once its run ended: the folder is gone when the answer is.
          const direct = (id: string, force: boolean) =>
            invoke('workspaces.remove', { thread: id, confirm: true, wait: true, ...(force ? { force } : {}) }).pipe(Effect.exit)

          // Both removals a person has, over the whole folder, then over the notes alone, then over the commit alone.
          const folders: ReadonlyArray<readonly [name: string, files: ReadonlyArray<string>, commit: boolean]> = [
            ['whole', reading, true],
            ['notes only', texts, false],
            ['page only', reading.filter(file => file.startsWith('.tmp/review/')), false],
            ['commit only', [], true],
          ]
          for (const [name, files, commit] of folders) {
            const { id, folder, revision } = yield* seed(name, files, commit)
            const swept = yield* cleanUp(id)
            const asked = yield* direct(id, false)
            assert.strictEqual(swept?.removed, false, `${name}: the clean-up`)
            assert.isTrue(Exit.isFailure(asked), `${name}: the direct removal`)
            assert.deepStrictEqual(yield* kept(folder, files), files, name)
            if (commit) assert.strictEqual(yield* subject(revision), `feat: ${name}`)
            if (files.includes('.tmp/review/index.html')) assert.deepStrictEqual(yield* opens(path.join(folder, '.tmp/review/index.html')), whole, name)
          }

          // The thread itself deleted: its folder is still judged by what it holds.
          const purged = yield* seed('purged', reading, true)
          yield* invoke('threads.purge', { threads: [purged.id], confirm: true })
          const afterPurge = yield* cleanUp(purged.id)
          assert.strictEqual(afterPurge?.removed, false)
          assert.deepStrictEqual(yield* kept(purged.folder, reading), reading)

          // Save files, then the commit landed on main: the copies count, the commit still blocks until it has landed.
          const saved = yield* seed('saved', reading, true)
          const { saved: copies } = Schema.decodeUnknownSync(Rescued)(
            yield* invoke('leftovers.rescue', { ids: [`workspace:${saved.id}`], confirm: true, olderThanDays: 0 }),
          )
          assert.deepStrictEqual(copies.map(copy => copy.path).sort(), [...reading].sort())
          const afterSave = yield* cleanUp(saved.id)
          yield* jj.text(['bookmark', 'create', 'kept-work', '-r', saved.revision], { cwd: root })
          const onBookmark = yield* cleanUp(saved.id)
          yield* jj.text(['bookmark', 'set', 'main', '-r', saved.revision], { cwd: root })
          const last = yield* cleanUp(saved.id)
          const copy = copies.find(entry => entry.path.endsWith('index.html'))?.to ?? ''
          assert.strictEqual(afterSave?.removed, false, 'its commit is not landed')
          assert.strictEqual(onBookmark?.removed, false, 'a bookmark alone is not landed')
          assert.strictEqual(last?.removed, true, last?.message ?? '')
          assert.isFalse(yield* fs.exists(saved.folder))
          assert.lengthOf(yield* Effect.filter(copies, entry => fs.exists(entry.to)), reading.length)
          assert.deepStrictEqual(yield* opens(copy), whole)
          assert.strictEqual(yield* subject(saved.revision), 'feat: saved')

          // `force` by a person is the one call that deletes them.
          const forced = yield* seed('forced', reading, true)
          assert.isTrue(Exit.isSuccess(yield* direct(forced.id, true)))
          assert.deepStrictEqual(yield* kept(forced.folder, reading), [])
          assert.strictEqual(yield* subject(forced.revision), 'feat: forced')
        }).pipe(Effect.scoped),
      // Boots a server and a browser, then makes and judges seven jj workspaces.
      120_000,
    )
  })
})
