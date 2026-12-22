import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, type Schema } from 'effect'
import { loadConfig } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

/**
 * Owner 2026-12-14: after fleet, compute and federation became built-in entries (d01f656f), `notre serve --restart`
 * refused the home's config.json ("Expected no excess property — at ["fleet"]") and the update never took over.
 */
describe('a config written before fleet, compute and federation became built-in entries', () => {
  it.effect('reads a profile, and a snapshot it embeds, that name a built-in by its former id under its current one, leaving the file as written', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const profileFile = `${dirs.home}/profiles/publisher.json`
      const profile: Schema.Json = {
        format: 'notrecode.profile',
        version: 1,
        name: 'publisher',
        use: ['team/team-default'],
        imports: {
          'team/team-default': {
            format: 'notrecode.profile',
            version: 1,
            name: 'team-default',
            config: { plugins: { builtin: { discovery: { config: { publish: ['agent'] } } } } },
          },
        },
        config: { plugins: { builtin: { discovery: { enabled: true } } } },
      }
      yield* dirs.writeJson(profileFile, profile)
      const config = yield* loadConfig({ project: null, profile: 'publisher' }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))
      assert.notProperty(config.plugins.builtin, 'discovery')
      assert.deepInclude(config.plugins.builtin['federation-discovery'], { enabled: true, config: { publish: ['agent'] } })
      assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(profileFile)), profile)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('reads a project file that names a built-in by its former id under its current one, leaving the file as written', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* dirs.writeJson(dirs.projectFile, { plugins: { builtin: { discovery: { enabled: true, config: { publish: ['skill'] } } } } })
      const config = yield* loadConfig({ project: dirs.project }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))
      assert.notProperty(config.plugins.builtin, 'discovery')
      assert.deepInclude(config.plugins.builtin['federation-discovery'], { enabled: true, config: { publish: ['skill'] } })
      assert.include(yield* fs.readFileString(dirs.projectFile), '"discovery"')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('starts with each value moved into plugins.builtin, and keeps the old file beside it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* dirs.writeJson(dirs.installationFile, {
        fleet: { enabled: true, listen: { host: '100.64.0.1' }, compute: { enabled: true, idleTtlMs: 60_000, local: { enabled: true, homeRoot: '/tmp/m' } } },
        federation: { enabled: false, peerTimeoutMs: 5_000 },
        plugins: { builtin: { compute: { config: { idleTtlMs: 120_000 } } } },
      })
      const config = yield* loadConfig({ project: null }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))
      assert.deepInclude(config.plugins.builtin['fleet'], { enabled: true, config: { listen: { host: '100.64.0.1' } } })
      // A value already set at the new place wins over the legacy one.
      assert.deepInclude(config.plugins.builtin['compute'], { enabled: true, config: { idleTtlMs: 120_000 } })
      assert.deepInclude(config.plugins.builtin['compute-local'], { enabled: true, config: { homeRoot: '/tmp/m' } })
      assert.deepInclude(config.plugins.builtin['federation'], { enabled: false, config: { peerTimeoutMs: 5_000 } })
      const written = JSON.parse(yield* fs.readFileString(dirs.installationFile))
      assert.notProperty(written, 'fleet')
      assert.notProperty(written, 'federation')
      assert.include(yield* fs.readFileString(`${dirs.installationFile}.before-builtin-entries.bak`), '"fleet"')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('moves an entry stored under a built-in former id to its current one, where a value already set wins', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* dirs.writeJson(dirs.installationFile, {
        plugins: {
          builtin: {
            discovery: { enabled: true, config: { publish: ['agent'], peers: ['http://127.0.0.1:7341'] } },
            'federation-discovery': { config: { peers: ['http://10.0.0.2:7341'] } },
          },
        },
      })
      const config = yield* loadConfig({ project: null }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))
      assert.deepInclude(config.plugins.builtin['federation-discovery'], {
        enabled: true,
        config: { peers: ['http://10.0.0.2:7341'], publish: ['agent'] },
      })
      assert.notProperty(config.plugins.builtin, 'discovery')
      const written = JSON.parse(yield* fs.readFileString(dirs.installationFile))
      assert.notProperty(written.plugins.builtin, 'discovery')
      assert.include(yield* fs.readFileString(`${dirs.installationFile}.before-builtin-entries.bak`), '"discovery"')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect(
    'moves a compute-docker entry to compute-microvm’s docker engine on this machine, drops one that never ran, and leaves one whose move would widen plain docker',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const migrated = (builtin: Schema.Json) =>
          Effect.gen(function* () {
            const dirs = yield* scratch
            yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin } })
            const config = yield* loadConfig({ project: null }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))

            return { builtin: config.plugins.builtin, written: JSON.parse(yield* fs.readFileString(dirs.installationFile)).plugins.builtin }
          })
        const docker = {
          enabled: true,
          config: {
            dockerPath: '/usr/local/bin/docker',
            image: 'ghcr.io/me/worker:1',
            runArgs: ['--network', 'host'],
            hostAlias: null,
            command: ['notre', 'worker', 'join', '{url}'],
          },
        }

        const moved = yield* migrated({ 'compute-docker': docker, 'compute-microvm': { config: { workerHome: '/w' } } })
        assert.deepStrictEqual(moved.written['compute-microvm'], {
          enabled: true,
          config: {
            workerHome: '/w',
            hosts: [
              {
                name: 'docker',
                transport: 'local',
                binaries: { docker: '/usr/local/bin/docker' },
                image: 'ghcr.io/me/worker:1',
                engineArgs: { docker: ['--network', 'host'] },
                hostAlias: null,
              },
            ],
            engines: ['docker'],
            allowPlainDocker: true,
            workerCommand: ['notre', 'worker', 'join', '{url}'],
          },
        })
        assert.notProperty(moved.builtin, 'compute-docker')

        const neverRan = yield* migrated({ 'compute-docker': { enabled: false } })
        assert.notProperty(neverRan.written, 'compute-docker')
        assert.notProperty(neverRan.written, 'compute-microvm')

        const kept = yield* migrated({ 'compute-docker': docker, 'compute-microvm': { config: { hosts: [{ name: 'pi', target: 'me@pi' }] } } })
        assert.deepStrictEqual(kept.written['compute-docker'], docker)
        assert.deepStrictEqual(kept.written['compute-microvm'], { config: { hosts: [{ name: 'pi', target: 'me@pi' }] } })
      }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

/** The paired servers left `web-app` for the `paired-servers` built-in: a home paired before keeps its pairing. */
describe('a config written while web-app kept the paired servers', () => {
  const pairing = { name: 'vps', url: 'https://box.tail1234.ts.net:7340', token: 'secret:SERVER_VPS' }

  it.effect('moves web-app.servers and serverThreads to paired-servers, and keeps the old file beside it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* dirs.writeJson(dirs.installationFile, {
        plugins: { builtin: { 'web-app': { enabled: true, config: { servers: [pairing], serverThreads: false } } } },
      })
      const config = yield* loadConfig({ project: null }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))
      assert.deepStrictEqual(config.plugins.builtin['paired-servers']?.config, { servers: [pairing], serverThreads: false })
      assert.deepStrictEqual(config.plugins.builtin['web-app'], { enabled: true })
      const written = JSON.parse(yield* fs.readFileString(dirs.installationFile))
      assert.notProperty(written.plugins.builtin['web-app'], 'config')
      assert.include(yield* fs.readFileString(`${dirs.installationFile}.before-paired-servers.bak`), '"web-app"')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('keeps the paired-servers list when both places name one', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const current = { name: 'box', url: 'https://box-b.tail1234.ts.net:7340', token: 'secret:SERVER_BOX' }
      yield* dirs.writeJson(dirs.installationFile, {
        plugins: { builtin: { 'web-app': { config: { servers: [pairing] } }, 'paired-servers': { config: { servers: [current] } } } },
      })
      const config = yield* loadConfig({ project: null }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))
      assert.deepStrictEqual(config.plugins.builtin['paired-servers']?.config, { servers: [current] })
      assert.notProperty(config.plugins.builtin['web-app'] ?? {}, 'config')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

/** The `toolchain.*` operations left the `doctor` built-in, and their setting with them. */
describe('a config that let toolchain upgrades run through the doctor entry', () => {
  it.effect('moves doctor.toolchainUpgrade to the toolchain entry, and keeps the old file beside it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { doctor: { enabled: true, config: { toolchainUpgrade: true } } } } })
      const config = yield* loadConfig({ project: null }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))
      assert.deepStrictEqual(config.plugins.builtin['toolchain']?.config, { toolchainUpgrade: true })
      assert.deepStrictEqual(config.plugins.builtin['doctor'], { enabled: true })
      const written = JSON.parse(yield* fs.readFileString(dirs.installationFile))
      assert.notProperty(written.plugins.builtin['doctor'], 'config')
      assert.include(yield* fs.readFileString(`${dirs.installationFile}.before-toolchain-setting.bak`), '"toolchainUpgrade"')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('keeps the value the toolchain entry already holds', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, {
        plugins: { builtin: { doctor: { config: { toolchainUpgrade: true } }, toolchain: { config: { toolchainUpgrade: false } } } },
      })
      const config = yield* loadConfig({ project: null }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))
      assert.deepStrictEqual(config.plugins.builtin['toolchain']?.config, { toolchainUpgrade: false })
      assert.notProperty(config.plugins.builtin['doctor'] ?? {}, 'config')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
