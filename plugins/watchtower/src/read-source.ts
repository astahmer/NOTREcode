import { Effect, FileSystem, Option, Path, Result, Stream } from 'effect'
import type { HttpClient } from 'effect/http'
import type { Signal, Source } from './contracts.ts'
import { Extractors } from './extract.ts'
import type { makeGit, Runner } from './git.ts'

/** Large generated docs add noise, not features. */
const maxFileBytes = 256 * 1024
const maxDocFiles = 150

interface SourceContent {
  readonly root: string | null
  readonly head: string | null
  readonly signals: ReadonlyArray<Signal>
  readonly changelog: ReadonlyArray<string>
  readonly warnings: ReadonlyArray<string>
}

export interface ReaderContext {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly runner: Runner
  readonly git: ReturnType<typeof makeGit>
  readonly http: Option.Option<HttpClient.HttpClient>
  /** `$HOME`, for `~` in configured paths. */
  readonly userHome: string
  /** `<home>/watchtower/sources`. */
  readonly cacheDirectory: string
}

export const expandHome = (value: string, userHome: string, path: Path.Path): string =>
  value === '~' ? userHome : value.startsWith('~/') ? path.join(userHome, value.slice(2)) : value

const isMarkdown = (file: string) => /\.(md|mdx)$/i.test(file)

/**
 * Reads one source: picks its directory (the local checkout as is, else watchtower's git cache, cloned or fetched
 * unless offline), then runs every extractor the source configures. Nothing here fails the scan: a missing path, a
 * failed fetch or a CLI that is not installed becomes a warning that says what to change.
 */
export const readSource = (context: ReaderContext, source: Source, options: { readonly offline: boolean; readonly previousSignals: ReadonlyArray<Signal> }) =>
  Effect.gen(function* () {
    const { fs, path } = context
    const warnings: Array<string> = []
    const signals: Array<Signal> = []
    const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))
    const isDirectory = (file: string) =>
      fs.stat(file).pipe(
        Effect.map(info => info.type === 'Directory'),
        Effect.orElseSucceed(() => false),
      )
    const readSmall = (file: string) =>
      fs.stat(file).pipe(
        Effect.flatMap(info => (Number(info.size) > maxFileBytes ? Effect.succeed(null) : fs.readFileString(file))),
        Effect.orElseSucceed(() => null),
      )
    // The newest changelog section is at the top, so a long changelog (Claude Code's is >1 MB) is read from its head.
    const readHead = (file: string) => Stream.mkString(Stream.decodeText(fs.stream(file, { bytesToRead: maxFileBytes }))).pipe(Effect.orElseSucceed(() => null))

    const root = yield* Effect.gen(function* () {
      if (source.localPath !== undefined) {
        const local = expandHome(source.localPath, context.userHome, path)
        if (yield* exists(local)) {
          const movable =
            source.refreshLocal === true && !options.offline && (yield* exists(path.join(local, '.git'))) && !(yield* exists(path.join(local, '.jj')))
          if (movable)
            yield* context.git.refresh(local).pipe(
              Effect.catch(error =>
                Effect.sync(() => {
                  warnings.push(
                    error.message === 'has uncommitted changes'
                      ? `${source.localPath} has uncommitted changes, so it is read as it stands; commit or remove them, or unset sources[${source.id}].refreshLocal`
                      : `\`${error.command}\` failed (${error.message}), so ${source.localPath} is read as it stands; check the network, or unset sources[${source.id}].refreshLocal`,
                  )
                }),
              ),
            )
          return local
        }
        if (source.repo === undefined) {
          warnings.push(`${source.localPath} does not exist; set sources[${source.id}].localPath to an existing checkout, or add a \`repo\` to clone`)
          return null
        }
      }
      if (source.repo === undefined) return null
      const cached = path.join(context.cacheDirectory, source.id)
      const cachedExists = yield* exists(path.join(cached, '.git'))
      if (options.offline) {
        if (cachedExists) return cached
        warnings.push(`${source.repo} is not cached yet and the scan is offline; run watchtower.scan without \`offline\` once to clone it`)
        return null
      }
      yield* fs.makeDirectory(context.cacheDirectory, { recursive: true }).pipe(Effect.ignore)
      // A clone killed by the command timeout leaves its directory behind without `.git`, and git refuses to clone
      // into a non-empty directory: that source would never be read again. It is watchtower's own cache, so clear it.
      if (!cachedExists) yield* fs.remove(cached, { recursive: true, force: true }).pipe(Effect.ignore)
      const synced = yield* context.git.sync({ repo: source.repo, directory: cached, exists: cachedExists }).pipe(
        Effect.as(true),
        Effect.catch(error =>
          Effect.sync(() => {
            warnings.push(`\`${error.command}\` failed (${error.message}); check the URL and network, or set sources[${source.id}].localPath to a checkout`)
            return false
          }),
        ),
      )

      return synced || cachedExists ? cached : null
    })

    // Only a checkout root has `.git` (a directory, or a file in a worktree); a plain directory needs no git process.
    const head = root !== null && (yield* exists(path.join(root, '.git'))) ? yield* context.git.head(root) : null
    const relative = (file: string) => (root === null ? file : path.relative(root, file))

    const changelog: Array<string> = []
    const noNames = (): ReadonlyArray<string> => []
    if (root !== null) {
      const docEntries = yield* Effect.forEach(source.docs ?? ['README.md', 'docs'], entry =>
        Effect.gen(function* () {
          const target = path.resolve(root, entry)
          if (yield* isDirectory(target)) {
            const names = yield* fs.readDirectory(target, { recursive: true }).pipe(Effect.orElseSucceed(noNames))
            return names
              .filter(isMarkdown)
              .sort()
              .map(name => path.join(target, name))
          }
          if (yield* exists(target)) return [target]

          if (source.docs !== undefined) warnings.push(`docs entry ${entry} is missing in ${root}; fix sources[${source.id}].docs`)
          return []
        }),
      )
      const docTexts = yield* Effect.forEach(docEntries.flat().slice(0, maxDocFiles), file => Effect.map(readSmall(file), text => ({ file, text })), {
        concurrency: 8,
      })
      for (const doc of docTexts) if (doc.text !== null) signals.push(...Extractors.markdownHeadings({ text: doc.text, location: relative(doc.file) }))

      const packages = yield* Effect.forEach(source.packageDirs ?? ['packages', 'plugins', 'apps', 'extensions'], entry =>
        Effect.gen(function* () {
          const directory = path.resolve(root, expandHome(entry, context.userHome, path))
          if (!(yield* isDirectory(directory))) return []
          const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(noNames))
          const scoped = yield* Effect.forEach(
            names.filter(name => name.startsWith('@')),
            scope => fs.readDirectory(path.join(directory, scope)).pipe(Effect.orElseSucceed(noNames)),
          )

          return Extractors.packageSignals({ names: [...names.filter(name => !name.startsWith('@')), ...scoped.flat()], location: relative(directory) })
        }),
      )
      signals.push(...packages.flat())

      const changelogFile = source.changelog === undefined ? path.join(root, 'CHANGELOG.md') : path.resolve(root, source.changelog)
      const changelogText = (yield* exists(changelogFile)) ? yield* readHead(changelogFile) : null
      if (changelogText !== null) {
        const newest = Extractors.changelogEntries({ text: changelogText })
        if (newest.version !== null) changelog.push(newest.version, ...newest.entries)
        signals.push(...newest.entries.map((text): Signal => ({ kind: 'changelog', text, location: relative(changelogFile) })))
      } else if (source.changelog !== undefined) warnings.push(`changelog ${source.changelog} is missing or unreadable; fix sources[${source.id}].changelog`)

      const configs = yield* Effect.forEach(source.configSchemas ?? [], schemaFile =>
        Effect.gen(function* () {
          const text = yield* readSmall(path.resolve(root, schemaFile))
          if (text === null) {
            warnings.push(`config schema ${schemaFile} is missing; fix sources[${source.id}].configSchemas`)
            return []
          }
          return yield* Extractors.configKeys({ text, location: schemaFile }).pipe(
            Effect.catch(() =>
              Effect.sync((): ReadonlyArray<Signal> => {
                warnings.push(`config schema ${schemaFile} is not a JSON Schema with object properties; fix sources[${source.id}].configSchemas`)
                return []
              }),
            ),
          )
        }),
      )
      signals.push(...configs.flat())
    }

    const helpFiles = yield* Effect.forEach(source.helpFiles ?? [], file =>
      Effect.gen(function* () {
        const expanded = expandHome(file, context.userHome, path)
        const resolved = root === null ? path.resolve(expanded) : path.resolve(root, expanded)
        const text = yield* readSmall(resolved)

        if (text !== null) return Extractors.helpSignals({ text, location: path.basename(resolved), cli: path.basename(resolved).replace(/\.[^.]+$/, '') })
        warnings.push(`help file ${file} is missing; fix sources[${source.id}].helpFiles`)
        return []
      }),
    )
    signals.push(...helpFiles.flat())

    const helps = yield* Effect.forEach(source.help ?? [], help =>
      Effect.gen(function* () {
        const args = help.args ?? ['--help']
        const line = `${help.command} ${args.join(' ')}`
        const result = yield* context.runner
          .run(help.command, args)
          .pipe(Effect.result, Effect.withSpan('watchtower help read', { attributes: { command: help.command } }))

        const output = Result.match(result, { onFailure: () => '', onSuccess: value => `${value.stdout}\n${value.stderr}` })
        if (output.trim().length > 0) return Extractors.helpSignals({ text: output, location: line, cli: path.basename(help.command) })
        const reason = Result.isFailure(result) ? result.failure.message : 'it printed nothing'
        warnings.push(`\`${line}\` gave no help text (${reason}); install ${help.command} or remove it from sources[${source.id}].help`)
        return []
      }),
    )
    signals.push(...helps.flat())

    const pages = yield* Effect.forEach(source.docsUrls ?? [], url =>
      Effect.gen(function* () {
        const cached = () => options.previousSignals.filter(signal => signal.location === url)
        if (options.offline) return cached()
        if (Option.isNone(context.http)) {
          warnings.push(
            `${url} was not read: this entry point provides no HttpClient; provide one (FetchHttpClient.layer) or remove sources[${source.id}].docsUrls`,
          )
          return cached()
        }
        const page = yield* context.http.value.get(url).pipe(
          Effect.flatMap(response =>
            Effect.gen(function* () {
              if (response.status >= 200 && response.status < 300) return yield* response.text

              warnings.push(`${url} returned HTTP ${response.status}; check the URL or the upstream service`)
              return null
            }),
          ),
          Effect.option,
          Effect.withSpan('watchtower page fetch', { attributes: { source: source.id } }),
        )

        if (Option.isNone(page)) {
          warnings.push(`${url} could not be fetched; check the URL or the network`)
          return cached()
        }
        if (page.value === null) return cached()
        const text = page.value
        return /<h[1-3][\s>]/i.test(text) ? Extractors.htmlHeadings({ text, location: url }) : Extractors.markdownHeadings({ text, location: url })
      }),
    )
    signals.push(...pages.flat())

    // A release feed is the changelog of a project that publishes one; its titles and release-note items are changelog
    // lines either way.
    const feeds = yield* Effect.forEach(source.feeds ?? [], url =>
      Effect.gen(function* () {
        // Kept lines carry no entry boundaries, so their changelog section is the newest few lines in document order.
        const cached = () => {
          const kept = options.previousSignals.filter(signal => signal.location === url)
          return { signals: kept, section: kept.slice(0, 6).map(signal => signal.text) }
        }
        if (options.offline) return cached()
        if (Option.isNone(context.http)) {
          warnings.push(
            `${url} was not read: this entry point provides no HttpClient; provide one (FetchHttpClient.layer) or remove sources[${source.id}].feeds`,
          )
          return cached()
        }
        const body = yield* context.http.value.get(url).pipe(
          Effect.flatMap(response =>
            Effect.gen(function* () {
              if (response.status >= 200 && response.status < 300) return yield* response.text

              warnings.push(`${url} returned HTTP ${response.status}; check the URL or the upstream service`)
              return null
            }),
          ),
          Effect.option,
          Effect.withSpan('watchtower feed fetch', { attributes: { source: source.id } }),
        )

        if (Option.isNone(body)) {
          warnings.push(`${url} could not be fetched; check the URL or the network`)
          return cached()
        }
        if (body.value === null) return cached()
        const entries = Extractors.feedEntries({ text: body.value })
        if (entries.length === 0) {
          warnings.push(`${url} is not an Atom or RSS feed with entries; fix sources[${source.id}].feeds`)
          return cached()
        }
        const newest = entries[0]
        return {
          signals: entries.flatMap((entry): ReadonlyArray<Signal> => [entry.title, ...entry.items].map(text => ({ kind: 'changelog', text, location: url }))),
          // The newest release's notes under its title; a release with no notes (Codex's alpha tags) gives the newest titles.
          section:
            newest !== undefined && newest.items.length > 0 ? [newest.title, ...newest.items.slice(0, 12)] : entries.slice(0, 6).map(entry => entry.title),
        }
      }),
    )
    for (const feed of feeds) signals.push(...feed.signals)
    // A checkout with no changelog section still gets one: the first feed's.
    if (changelog.length === 0) changelog.push(...(feeds[0]?.section ?? []))

    return { root, head, signals, changelog, warnings } satisfies SourceContent
  }).pipe(Effect.withSpan('watchtower source read', { attributes: { source: source.id, offline: options.offline } }))
