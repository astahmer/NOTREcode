import { satisfiesRange } from '@notrecode/runtime'
import { Changelog } from '@notrecode/runtime-contracts/changelog'
import { Clock, Config, DateTime, Effect, FileSystem, Option, Path, Schema, Semaphore } from 'effect'
import { ChangeNote, type NoteCursor, type PluginManagerError, PluginOperationFailed, type PluginSummary } from './contracts.ts'
import type { InstalledHistory } from './checkout-update.ts'
import { Store } from './store.ts'

/**
 * Change notes are authored, not observed: one markdown file per plugin under `docs/catalog/changes`, written when a
 * release lands and read by `plugins.whatsNew`. A host generation event is not a release note — it says which plugin
 * versions loaded in this process, which is neither what changed nor what a person can act on.
 *
 * A file holds every release's note, newest section first:
 *
 * ```markdown
 * ---
 * plugin: watchtower
 * ---
 *
 * ## 0.2.0 — 2026-11-29
 *
 * - A panel lists the watched projects, the gaps and the changes since the last report.
 * ```
 *
 * Reading is once per plugin: `<home>/whats-new.json` holds the newest version each plugin's notes were read through,
 * per participant. An installation's first boot records the versions its lockfile installed, so a fresh install is
 * never told about changes it never had, while a plugin that appears (or updates) afterwards shows its note once.
 */

/** The directory the authored notes live in unless the environment names another one (a test's fixture, a packaged install). */
const notesDirectoryVariable = 'NOTRECODE_WHATS_NEW_DIR'

/** The participant an installation's own read cursor belongs to; a server keys one row per caller. */
const localParticipant = 'local'

/** `<home>/whats-new.json`: read cursors only, so losing it costs a repeated note and nothing else. */
const Cursors = Schema.Struct({
  whatsNewVersion: Schema.Literal(1),
  builds: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** Per participant id, per plugin id: the newest note version that participant has read. */
  participants: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
  /** Per participant id: the changes above the cursors that were already seen one by one. */
  seen: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
})
type Cursors = typeof Cursors.Type

const CursorFile = Schema.fromJsonString(Cursors)

const emptyCursors: Cursors = { whatsNewVersion: 1, participants: {} }

/** How far back a read with `seen` lists notes already read. */
const seenWindow = 14 * 86_400_000
/** The most unread changes the CLI and an agent get at once; the panel asks for all of them. */
const unreadLimit = 200

const noteId = (note: Pick<ChangeNote, 'plugin' | 'version' | 'date'>) => `${note.plugin}@${note.version}@${note.date}`

/** One release section's heading: `## 0.2.0 — 2026-11-29`. */
const headingOf = /^## (\S+) — (\d{4}-\d{2}-\d{2})$/u

/** One user-facing change. */
const bulletOf = /^- (.+)$/u

const noteFileHint =
  'A note file is `---` front matter naming its `plugin:`, then one `## <version> — <date>` section per release with a `- ` line per change a person can see.'

const invalid = (file: string, message: string) => new PluginOperationFailed({ message: `${file}: ${message}`, hint: noteFileHint })

const decodeChangeNotes = Schema.decodeUnknownEffect(Schema.Array(ChangeNote))

/**
 * One authored note file, decoded: the front matter names the plugin the file is for, and every `## <version> — <date>`
 * section holds at least one `- ` line. Anything else in the file is an error naming the line, so a typo fails here
 * instead of showing a note with no text or a section with no version.
 */
export const parseChangeNotes = Effect.fn('change notes parse')(function* (options: { readonly plugin: string; readonly file: string; readonly text: string }) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(options.text)
  if (front === null) return yield* invalid(options.file, 'has no `---` front matter')
  const declared = /^plugin:\s*(\S+)\s*$/mu.exec(front[1] ?? '')
  if (declared === null) return yield* invalid(options.file, 'front matter names no `plugin:`')
  if (declared[1] !== options.plugin) return yield* invalid(options.file, `describes ${declared[1] ?? ''}, but the file is named for ${options.plugin}`)
  const sections: Array<{ readonly plugin: string; readonly version: string; readonly date: string; readonly lines: Array<string> }> = []
  for (const raw of options.text.slice(front[0].length).split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const heading = headingOf.exec(line)
    if (heading !== null) {
      sections.push({ plugin: options.plugin, version: heading[1] ?? '', date: heading[2] ?? '', lines: [] })
      continue
    }
    const bullet = bulletOf.exec(line)
    const current = sections.at(-1)
    if (bullet !== null && current !== undefined) {
      current.lines.push(bullet[1] ?? '')
      continue
    }
    return yield* invalid(options.file, `“${line}” is neither a “## <version> — <date>” heading nor a “- ” line`)
  }
  if (sections.length === 0) return yield* invalid(options.file, 'holds no release section')
  return yield* decodeChangeNotes(sections).pipe(Effect.mapError(issue => invalid(options.file, issue.message)))
})

/** Whether `version` is a released version: the only case in which comparing a note against an install means anything. */
const isRelease = (version: string) => satisfiesRange({ version, range: version })

/** Whether `right` is a newer release than `left`; an unparseable side is never newer. */
const newer = (left: string, right: string) => isRelease(left) && isRelease(right) && satisfiesRange({ version: right, range: `>${left}` })

/**
 * Where a person's reading stands for one plugin: a version and, since owner round 33, the day of the newest note of that
 * version read (`0.1.0@2026-11-29`). Before a first release every plugin stays at one version, so a cursor of versions
 * alone read every later note of it as read. A cursor without a day (an older file, a lockfile's version at first boot)
 * reads its whole version.
 */
const parseCursor = (cursor: string) => {
  const [version = '', date = ''] = cursor.split('@')
  return { version, date }
}

const unread = (cursor: { readonly version: string; readonly date: string }, note: Pick<ChangeNote, 'version' | 'date'>) =>
  newer(cursor.version, note.version) || (cursor.version === note.version && cursor.date !== '' && note.date > cursor.date)

/** The cursor after reading through `to`: never moved back; a cursor of the same version without a day takes the day. */
const later = (current: string | undefined, to: { readonly version: string; readonly date: string }): string => {
  const next = `${to.version}@${to.date}`
  if (current === undefined) return next
  const at = parseCursor(current)
  return unread(at, to) || (at.version === to.version && at.date === '') ? next : current
}

export class NoteCursors {
  static readonly parse = parseCursor
  static readonly unread = unread
  static readonly later = later
}

/** A note still applies to the version this installation runs: a rollback hides the note of the version it left. */
const applies = (installed: string | null, note: ChangeNote) => installed === null || !isRelease(installed) || !newer(installed, note.version)

/**
 * The notes directory: `docs/catalog/changes` beside the plugin source this checkout runs, or the directory
 * `NOTRECODE_WHATS_NEW_DIR` names (a test's fixture, a packaged installation that ships the notes elsewhere). Neither
 * present is not an error: a plugin that authored no notes simply has none.
 */
const notesDirectory = Effect.gen(function* () {
  const path = yield* Path.Path
  const override = yield* Effect.orElseSucceed(Config.option(Config.String(notesDirectoryVariable)), () => Option.none<string>())

  return Option.getOrElse(override, () => path.join(import.meta.dirname, '..', '..', '..', 'docs', 'catalog', 'changes'))
})

/** Every note file, keyed by plugin id; a missing directory answers none. */
const readNotes = Effect.fn('notes read')(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (!(yield* fs.exists(directory))) return new Map<string, ReadonlyArray<ChangeNote>>()
  const files = (yield* fs.readDirectory(directory)).filter(name => name.endsWith('.md') && name !== 'README.md').sort()
  const parsed = yield* Effect.forEach(files, name =>
    Effect.gen(function* () {
      const plugin = name.slice(0, -'.md'.length)
      const file = path.join(directory, name)
      return [plugin, yield* parseChangeNotes({ plugin, file, text: yield* fs.readFileString(file) })] as const
    }),
  )

  return new Map(parsed)
})

/**
 * The read cursors. A file this version cannot read fails with the fix rather than silently re-showing every note: the
 * file holds nothing but cursor positions, so deleting it costs a repeated note and no setting.
 */
const readCursors = Effect.fn('cursors read')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(file))) return emptyCursors
  return yield* Schema.decodeUnknownEffect(CursorFile)(yield* fs.readFileString(file)).pipe(
    Effect.mapError(
      issue =>
        new PluginOperationFailed({
          message: `${file}: ${issue.message}`,
          hint: 'Delete `whats-new.json` from the NOTREcode home to start the read cursors over: it holds only which notes were read, so the notes show once more.',
        }),
    ),
  )
})

const writeCursors = (file: string, cursors: Cursors) => Store.writeJson(file, cursors)

/** A platform failure reads as `PluginOperationFailed`, with the one hint that fixes a home the manager can read. */
const orFailed = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, PluginOperationFailed, R> =>
  Effect.mapError(effect, error =>
    error instanceof PluginOperationFailed
      ? error
      : new PluginOperationFailed({
          message: error.message,
          hint: 'Check that the NOTREcode home and the change notes folder are readable, then retry.',
        }),
  )

/**
 * The what's-new engine: reads and acknowledgements over the authored notes, plus the baseline an installation starts
 * from. A read and an acknowledgement answer the same report, so the panel replaces its state instead of guessing.
 */
export const makeWhatsNew = Effect.fn('whats new make')(function* <Requirements = never>(options: {
  readonly history: (input: { readonly cursor: string | undefined; readonly seen: boolean }) => Effect.Effect<InstalledHistory>
  readonly home: string
  /** The plugins this installation runs and the version each serves (`plugins.list`). */
  readonly plugins: () => Effect.Effect<ReadonlyArray<PluginSummary>, PluginManagerError, Requirements>
}) {
  const path = yield* Path.Path
  const cursorsFile = path.join(options.home, 'whats-new.json')
  const lockFile = path.join(options.home, 'plugins.lock.json')
  // Two lines seen a moment apart, or in two panels, must not write over each other's cursors.
  const writing = yield* Semaphore.make(1)

  const answer = (input: { readonly since?: string | undefined; readonly seen?: boolean | undefined }) =>
    orFailed(
      Effect.gen(function* () {
        const { since } = input
        const installed = yield* options.plugins()
        const notes = yield* readNotes(yield* notesDirectory)
        const cursors = yield* readCursors(cursorsFile)
        const own = cursors.participants[localParticipant] ?? {}
        const seen = new Set(cursors.seen?.[localParticipant])
        const history =
          since === undefined
            ? yield* options.history({ cursor: cursors.builds?.[localParticipant], seen: input.seen === true })
            : { changes: [], build: null, historyHint: '' }
        const oldest = (yield* Clock.currentTimeMillis) - seenWindow

        const unreadNotes: Array<ChangeNote> = []
        const changes = history.changes.map(change => ({ ...change, unread: change.unread && !seen.has(change.id) }))
        const read: Array<NoteCursor> = []
        for (const plugin of installed) {
          // A plugin this installation turned off is not one whose changes are news here.
          if (plugin.status === 'disabled') continue
          const mine = (notes.get(plugin.id) ?? []).filter(note => applies(plugin.version, note))
          if (mine.length === 0) continue
          const through = own[plugin.id] ?? ''
          const floor = parseCursor(since !== undefined && isRelease(since) ? since : through)
          for (const note of mine) {
            const isUnread = floor.version === '' || unread(floor, note)
            if (isUnread) unreadNotes.push(note)
            // A note names a day, not a time: noon UTC is that same day for nearly every reader.
            const at = Date.parse(`${note.date}T12:00:00Z`)
            if (isUnread || at >= oldest)
              for (const [line, text] of note.lines.entries()) {
                const id = `${noteId(note)}.${line}`
                changes.push({
                  id,
                  text: Changelog.sentence(text),
                  area: Changelog.areaName(plugin.id),
                  at,
                  unread: isUnread && (since !== undefined || !seen.has(id)),
                })
              }
          }
          read.push({ plugin: plugin.id, through: through === '' ? null : floor.version })
        }
        // Newest first by the day it was written; the version breaks a tie between two notes of one day, then the plugin.
        unreadNotes.sort(
          (left, right) =>
            right.date.localeCompare(left.date) ||
            left.plugin.localeCompare(right.plugin) ||
            (newer(left.version, right.version) ? 1 : newer(right.version, left.version) ? -1 : 0),
        )
        const listed = changes.filter(change => input.seen === true || change.unread).sort((left, right) => right.at - left.at)
        const whole = input.seen === true || listed.length <= unreadLimit
        return {
          build: history.build,
          changes: whole ? listed : listed.slice(0, unreadLimit),
          historyHint: whole ? history.historyHint : `The latest ${unreadLimit} of ${listed.length} unread changes. The What’s new panel lists them all.`,
          notes: unreadNotes,
          read: read.sort((left, right) => left.plugin.localeCompare(right.plugin)),
        }
      }),
    )

  return {
    read: answer,
    /**
     * Moves every cursor that has a note at or below `through` up to it, never down: marking one plugin's note read
     * does not re-show another's, and answering with the state after the write means the caller never reloads. `seen`
     * marks single changes; once a build or a plugin has none left unread its cursor moves and its ids are dropped.
     */
    ack: (input: { readonly through?: string | undefined; readonly build?: string | undefined; readonly seen?: ReadonlyArray<string> | undefined }) =>
      writing.withPermit(
        orFailed(
          Effect.gen(function* () {
            const cursors = yield* readCursors(cursorsFile)
            const own = { ...cursors.participants[localParticipant] }
            const builds = { ...cursors.builds }
            const seen = new Set([...(cursors.seen?.[localParticipant] ?? []), ...(input.seen ?? [])])
            if (input.through === 'all') {
              const report = yield* answer({})
              if (input.build !== undefined && report.build !== input.build)
                return yield* new PluginOperationFailed({
                  message: 'The running build changed.',
                  hint: 'Reopen What’s new and mark the changes you see as read.',
                })
              if (input.build !== undefined) builds[localParticipant] = input.build
              for (const note of report.notes) own[note.plugin] = later(own[note.plugin], note)
              seen.clear()
            } else if (input.through !== undefined) {
              for (const [plugin, versions] of yield* readNotes(yield* notesDirectory)) {
                const covered = versions.filter(note => !newer(input.through ?? '', note.version))
                if (covered.length === 0) continue
                // Through a version means through its newest note: a later note of that version (before a release) is news again.
                const newest = covered.filter(note => note.version === input.through).reduce((day, note) => (note.date > day ? note.date : day), '')
                own[plugin] = later(own[plugin], { version: input.through, date: newest === '' ? '0000-00-00' : newest })
              }
            }
            if (input.seen !== undefined) {
              const report = yield* answer({ seen: true })
              const left = report.changes.filter(change => change.unread && !seen.has(change.id)).map(change => change.id)
              const drop = (mine: (id: string) => boolean) => {
                for (const id of seen) if (mine(id)) seen.delete(id)
              }
              const ofBuild = (id: string) => !id.includes('@')
              if (report.build !== null && !left.some(ofBuild)) {
                builds[localParticipant] = report.build
                drop(ofBuild)
              }
              for (const plugin of new Set(report.notes.map(note => note.plugin))) {
                const ofPlugin = (id: string) => id.startsWith(`${plugin}@`)
                if (left.some(ofPlugin)) continue
                for (const note of report.notes) if (note.plugin === plugin) own[plugin] = later(own[plugin], note)
                drop(ofPlugin)
              }
            }
            yield* writeCursors(cursorsFile, {
              whatsNewVersion: 1,
              builds,
              participants: { ...cursors.participants, [localParticipant]: own },
              seen: { ...cursors.seen, [localParticipant]: [...seen] },
            })
            return yield* answer({})
          }),
        ),
      ),
    /**
     * Records where a fresh installation stands: the version its lockfile installed for each plugin. Runs at boot and
     * writes only when a plugin has no cursor yet, so a plugin that appears later (or updates) still has unread notes,
     * while the notes of what was already installed stay historical.
     */
    baseline: () =>
      orFailed(
        Effect.gen(function* () {
          const lock = yield* Store.readLock(lockFile)
          const cursors = yield* readCursors(cursorsFile)
          const own = { ...cursors.participants[localParticipant] }
          const missing = Object.entries(lock.plugins).filter(([id]) => own[id] === undefined)
          const builds = { ...cursors.builds }
          if (builds[localParticipant] === undefined) {
            const { build } = yield* options.history({ cursor: undefined, seen: false })
            if (build !== null) builds[localParticipant] = build
          }
          if (missing.length === 0 && builds[localParticipant] === cursors.builds?.[localParticipant]) return
          // The installed version through today: a note of that version written later (before a first release) is news.
          const today = DateTime.formatIso(yield* DateTime.now).slice(0, 10)
          for (const [id, entry] of missing) own[id] = `${entry.version}@${today}`
          yield* writeCursors(cursorsFile, {
            whatsNewVersion: 1,
            builds,
            participants: { ...cursors.participants, [localParticipant]: own },
            ...(cursors.seen === undefined ? {} : { seen: cursors.seen }),
          })
        }),
      ),
  }
})
