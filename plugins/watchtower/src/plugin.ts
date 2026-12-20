import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { modelsInvoke } from '@notrecode/models/contracts'
import { migrate } from '@notrecode/storage'
import { Clock, Config, Effect, FileSystem, Option, Path, PubSub, Schema, Stream } from 'effect'
import { HttpClient } from 'effect/http'
import { SqlClient } from 'effect/sql'
import { catalog } from './catalog.ts'
import {
  type FeatureMap,
  ReportWriteFailed,
  type ScanResult,
  type Signal,
  type Source,
  type SourceScan,
  UnknownSource,
  type WatchtowerChange,
  watchtowerDiff,
  watchtowerFeaturemap,
  watchtowerOperations,
  watchtowerReport,
  watchtowerRuns,
  watchtowerScan,
  watchtowerSources,
  watchtowerWatch,
} from './contracts.ts'
import { entries as catalogRows } from './exposures.ts'
import { Extractors } from './extract.ts'
import { buildFeatureMap } from './featuremap.ts'
import { makeGit, makeRunner } from './git.ts'
import { defaultSources, defaultSummaryModel, WatchtowerOptions } from './options.ts'
import { expandHome, readSource } from './read-source.ts'
import { Comparison } from './render.ts'
import { makeStore, migrations, type Snapshot } from './store.ts'
import { watchtowerPanel, watchtowerStatus } from './ui-metadata.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const summaryPrompt = (source: Source, scan: SourceScan) =>
  [
    `Summarize in at most five short bullet points what changed in ${source.name} that matters to someone building a competing coding-agent harness.`,
    'Name concrete user-visible features; skip refactors, CI and dependency bumps. Reply with the bullets only.',
    '',
    ...(scan.changelog.length > 0 ? ['Changelog:', ...scan.changelog.map(entry => `- ${entry}`), ''] : []),
    'Commits:',
    ...scan.commits.slice(0, 80).map(commit => `- ${commit.subject}`),
  ].join('\n')

/**
 * Watchtower. Setup needs `SqlClient` (scans, snapshots and reports), `FileSystem`, `Path` and `ChildProcessSpawner`
 * (git and `--help`); an `HttpClient` is used for `docsUrls` when the entry point provides one. The durable weekly run
 * is the separate `watchtowerWeeklyPlugin`, so this plugin loads without `@notrecode/runs`.
 */
export const watchtowerPlugin = (options: WatchtowerOptions = {}) =>
  definePlugin({
    id: 'watchtower',
    version: '0.1.0',
    operations: watchtowerOperations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(WatchtowerOptions)(options)
      const sql = yield* SqlClient.SqlClient
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const http = yield* Effect.serviceOption(HttpClient.HttpClient)
      yield* migrate({ plugin: 'watchtower', migrations })
      const store = makeStore(sql)
      const changes = yield* PubSub.unbounded<WatchtowerChange>()
      const changed = (change: WatchtowerChange['change'], at: number) => PubSub.publish(changes, { change, at })

      const userHome = Option.getOrElse(yield* Config.option(Config.String('HOME')), () => '/')
      const explicitHome = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_HOME')))
      const home = expandHome(settings.home ?? explicitHome ?? path.join(userHome, '.notrecode'), userHome, path)
      const runner = yield* makeRunner({ timeoutMs: settings.commandTimeoutMs ?? 60_000 })
      const context = { fs, path, runner, git: makeGit(runner), http, userHome, cacheDirectory: path.join(home, 'watchtower', 'sources') }
      const sources = settings.sources ?? defaultSources
      const maxCommits = settings.maxCommits ?? 50

      const scanSource = (source: Source, previous: Snapshot | undefined, offline: boolean, scan: { readonly id: string; readonly at: number }) =>
        Effect.gen(function* () {
          const content = yield* readSource(context, source, { offline, previousSignals: previous?.signals ?? [] })
          const warnings = [...content.warnings]
          const previousHead = previous?.head ?? null
          const history =
            content.root === null || content.head === null
              ? { commits: [], rewritten: false }
              : yield* context.git.commitsBetween({ directory: content.root, from: previousHead, to: content.head, max: maxCommits }).pipe(
                  Effect.catch(error =>
                    Effect.sync(() => {
                      warnings.push(`\`${error.command}\` failed (${error.message}); the commit list is empty for this scan`)
                      return { commits: [], rewritten: false }
                    }),
                  ),
                )

          if (history.rewritten)
            warnings.push(`the previous head ${previousHead?.slice(0, 10)} is gone (history rewritten); listing the newest ${maxCommits} commits instead`)
          const detected = Extractors.detectedIds(Extractors.detect(catalog, content.signals))
          const snapshot: Snapshot = {
            scanId: scan.id,
            sourceId: source.id,
            at: scan.at,
            head: content.head,
            previousHead,
            commits: history.commits,
            changelog: content.changelog,
            signals: content.signals,
            detected,
            summary: null,
            warnings,
          }
          return snapshot
        }).pipe(Effect.withSpan('watchtower source scan', { attributes: { source: source.id, offline } }))

      const toSourceScan = (snapshot: Snapshot, previous: Snapshot | undefined): SourceScan => {
        const before = new Set(previous?.detected ?? [])
        const now = new Set(snapshot.detected)
        return {
          sourceId: snapshot.sourceId,
          head: snapshot.head,
          previousHead: snapshot.previousHead,
          commits: snapshot.commits,
          changelog: snapshot.changelog,
          featuresAdded: previous === undefined ? [] : snapshot.detected.filter(id => !before.has(id)),
          featuresRemoved: (previous?.detected ?? []).filter(id => !now.has(id)),
          signalCount: snapshot.signals.length,
          summary: snapshot.summary,
          warnings: snapshot.warnings,
        }
      }

      const scan = (input: typeof watchtowerScan.input.Type) =>
        Effect.gen(function* () {
          const known = sources.map(source => source.id)
          const unknown = (input.sources ?? []).find(id => !known.includes(id))
          if (unknown !== undefined)
            return yield* new UnknownSource({
              sourceId: unknown,
              known,
              message: `no watched source has id ${unknown}; pick one of ${known.join(', ')} or add it to the watchtower sources`,
            })
          const selected = input.sources === undefined ? sources : sources.filter(source => input.sources?.includes(source.id))
          const at = yield* Clock.currentTimeMillis
          const id = `scan-${at.toString(36)}-${WallClock.randomId().slice(0, 8)}`
          const previous = new Map((yield* store.latestSnapshots()).map(snapshot => [snapshot.sourceId, snapshot]))
          const snapshots = yield* Effect.forEach(selected, source => scanSource(source, previous.get(source.id), input.offline ?? false, { id, at }), {
            concurrency: 4,
          })
          yield* store.saveScan({ id, at, snapshots })
          yield* changed('scan', at)

          return { scanId: id, at, sources: snapshots.map(snapshot => toSourceScan(snapshot, previous.get(snapshot.sourceId))) } satisfies ScanResult
        }).pipe(Effect.withSpan('watchtower scan'))

      const readOurs = Effect.gen(function* () {
        if (settings.oursRoot === undefined) return []
        const root = expandHome(settings.oursRoot, userHome, path)
        const groups = yield* Effect.forEach(['plugins', 'packages', 'apps'], directory =>
          Effect.gen(function* () {
            const names = yield* fs.readDirectory(path.join(root, directory)).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
            const readmes = yield* Effect.forEach(
              names,
              name =>
                fs.readFileString(path.join(root, directory, name, 'README.md')).pipe(
                  Effect.map(text => Extractors.markdownHeadings({ text, location: `${directory}/${name}/README.md` })),
                  Effect.orElseSucceed((): ReadonlyArray<Signal> => []),
                ),
              { concurrency: 8 },
            )

            return [...Extractors.packageSignals({ names, location: directory }), ...readmes.flat()]
          }),
        )

        return groups.flat()
      })

      const featuremap = Effect.gen(function* () {
        const kernel = yield* Kernel
        const operations = yield* kernel.operations
        const snapshots = yield* store.latestSnapshots()
        const last = yield* store.lastScan()

        return buildFeatureMap({
          catalog,
          sources,
          snapshots,
          operationIds: operations.map(operation => operation.id),
          oursSignals: yield* readOurs,
          overrides: settings.curated ?? [],
          at: yield* Clock.currentTimeMillis,
          scanId: last?.id ?? null,
        })
      })

      const report = (input: typeof watchtowerReport.input.Type) =>
        Effect.gen(function* () {
          const map = yield* featuremap
          const snapshots = yield* store.latestSnapshots()
          const markdown = Comparison.renderReport({ map, snapshots })
          const id = `report-${map.at.toString(36)}-${WallClock.randomId().slice(0, 8)}`
          const written =
            input.writeTo === undefined
              ? null
              : yield* Effect.gen(function* () {
                  const target = path.resolve(expandHome(input.writeTo ?? '', userHome, path))
                  yield* fs.writeFileString(target, markdown)

                  return target
                }).pipe(
                  Effect.mapError(
                    error =>
                      new ReportWriteFailed({
                        path: input.writeTo ?? '',
                        message: error.message,
                        hint: 'check that the directory exists and is writable, or call watchtower.report without writeTo and save the returned markdown',
                      }),
                  ),
                )
          yield* store.saveReport({ id, at: map.at, scanId: map.scanId, featuremap: map, markdown })
          yield* changed('report', map.at)

          return { reportId: id, at: map.at, markdown, written }
        }).pipe(Effect.withSpan('watchtower report'))

      const diff = Effect.gen(function* () {
        const last = yield* store.lastReport()
        const current = yield* featuremap

        const since = last?.at ?? -1
        return Comparison.diffSince({
          report: last,
          current,
          before: last === null ? [] : yield* store.snapshotsAt(since),
          after: yield* store.snapshotsAfter(since),
        })
      })

      const summarize = settings.summarize?.enabled === true ? settings.summarize : undefined
      const summary =
        summarize === undefined
          ? []
          : [
              contribute(watchtowerScan).finalize({
                name: 'model-summary',
                map: result =>
                  Effect.gen(function* () {
                    const kernel = yield* Kernel
                    const summarized = yield* Effect.forEach(
                      result.sources,
                      sourceScan =>
                        Effect.gen(function* () {
                          const source = sources.find(candidate => candidate.id === sourceScan.sourceId)
                          if (source === undefined || (sourceScan.commits.length === 0 && sourceScan.changelog.length === 0)) return sourceScan
                          const parts = yield* Stream.runCollect(
                            kernel.stream(modelsInvoke, {
                              model: summarize.model ?? defaultSummaryModel,
                              messages: [{ role: 'user', content: summaryPrompt(source, sourceScan) }],
                              maxOutputTokens: summarize.maxOutputTokens ?? 400,
                            }),
                          ).pipe(
                            Effect.map(collected => Array.from(collected)),
                            Effect.option,
                          )
                          if (Option.isNone(parts))
                            return {
                              ...sourceScan,
                              warnings: [
                                ...sourceScan.warnings,
                                `the model summary failed; check the ${summarize.model ?? defaultSummaryModel} account or turn summarize off`,
                              ],
                            }
                          const text = parts.value.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')
                          yield* store.setSummary({ scanId: result.scanId, sourceId: sourceScan.sourceId, summary: text })
                          yield* changed('summary', result.at)

                          return { ...sourceScan, summary: text }
                        }),
                      { concurrency: 2 },
                    )

                    return { ...result, sources: summarized }
                  }),
              }),
            ]

      return [
        whenLoaded(exposeTools({ name: 'watchtower-catalog', defaults: true, entries: catalogRows })),
        DecisionCallers.declare({
          plugin: 'watchtower',
          callers: [
            {
              id: 'weak-detection',
              question: 'Does this source really ship the feature a weak detection found?',
              setting: 'watchtower.advisory',
              active: settings.advisory === 'decide',
            },
          ],
        }),
        contribute(watchtowerSources).impl({
          name: 'config',
          run: () =>
            Effect.map(store.latestSnapshots(), snapshots =>
              sources.map(source => {
                const latest = snapshots.find(snapshot => snapshot.sourceId === source.id)
                return { source, lastScanAt: latest?.at ?? null, lastHead: latest?.head ?? null }
              }),
            ),
        }),
        contribute(watchtowerScan).impl({ name: 'git', run: scan }),
        contribute(watchtowerFeaturemap).impl({
          name: 'catalog',
          run: input =>
            Effect.map(featuremap, (map): FeatureMap =>
              input.group === undefined ? map : { ...map, rows: map.rows.filter(row => row.group === input.group) },
            ),
        }),
        contribute(watchtowerReport).impl({ name: 'markdown', run: report }),
        contribute(watchtowerDiff).impl({ name: 'snapshots', run: () => diff }),
        contribute(watchtowerRuns).impl({ name: 'sqlite', run: input => store.runs(input.limit ?? 50) }),
        contribute(watchtowerWatch).impl({ name: 'pubsub', run: () => Stream.fromPubSub(changes) }),
        // The panel and the status-bar chip (`plans/work/plugin-ui.md`): a kernel without the layout plugin skips them.
        contributeUi({ plugin: 'watchtower', entries: [watchtowerPanel, watchtowerStatus] }),
        ...summary,
      ]
    }),
  })
