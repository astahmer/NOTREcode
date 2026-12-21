import { assert, describe, it } from '@effect/vitest'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeKernel } from '@notrecode/kernel/kernel'
import { processesPlugin } from '@notrecode/processes'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { shellGuard } from '@notrecode/tools-core/contracts'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Layer } from 'effect'
import { liveStoreGuardContributions, liveStoreRemovalOf } from '../src/live-store-guard.ts'

const home = '/Users/someone/.notrecode'
const userHome = '/Users/someone'
const removalOf = (command: string, cwd?: string) => liveStoreRemovalOf({ command, home, userHome, cwd })?.store

describe('liveStoreRemovalOf', () => {
  it('refuses the command that emptied the artifacts store on 2026-12-20, however the path is spelled', () => {
    assert.strictEqual(removalOf('rm -rf ~/.notrecode/artifacts'), 'artifacts')
    assert.strictEqual(removalOf('nice -n 19 rm -rf "$HOME/.notrecode/artifacts"'), 'artifacts')
    assert.strictEqual(removalOf('rm -r -f ${HOME}/.notrecode/artifacts/'), 'artifacts')
    assert.strictEqual(removalOf('sudo rm -rf /Users/someone/.notrecode/artifacts/sha256/ab'), 'artifacts')
    assert.strictEqual(removalOf('cd ~/.notrecode && rm -rf cache artifacts'), 'artifacts')
    assert.strictEqual(removalOf('rm -rf artifacts', home), 'artifacts')
  })

  it('refuses removing the home itself, a glob over it, or another irreplaceable store', () => {
    assert.strictEqual(removalOf('rm -rf ~/.notrecode'), 'home')
    assert.strictEqual(removalOf('rm -rf ~/.notrecode/*'), 'home')
    assert.strictEqual(removalOf('rm ~/.notrecode/data/notrecode.sqlite'), 'data')
    assert.strictEqual(removalOf('find ~/.notrecode/backups -name "*.tar.gz" -delete'), 'backups')
    assert.strictEqual(removalOf('mv ~/.notrecode/artifacts /tmp/old-artifacts'), 'artifacts')
    assert.strictEqual(removalOf('echo start; rm -rf $NOTRECODE_HOME/secrets'), 'secrets')
  })

  it('allows what is rebuildable, outside the home, or only read', () => {
    assert.isUndefined(removalOf('rm -rf ~/.notrecode/cache'))
    assert.isUndefined(removalOf('rm -rf ~/.notrecode/cache/*'))
    assert.isUndefined(removalOf('rm -rf apps/tui/artifacts'))
    assert.isUndefined(removalOf('rm -rf /Users/someone/dev/project/artifacts'))
    assert.isUndefined(removalOf('ls ~/.notrecode/artifacts && du -sh ~/.notrecode/artifacts'))
    assert.isUndefined(removalOf('find ~/.notrecode/artifacts -type f | wc -l'))
    assert.isUndefined(removalOf('cp -R ~/.notrecode/artifacts /tmp/copy'))
    assert.isUndefined(removalOf('rg "rm -rf ~/.notrecode/artifacts" notes.md'))
  })
})

describe('the live-store guard on shell.guard', () => {
  it.live('refuses the removal before a launched session runs it, and lets a read through', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'live-store-guard-' })
        const processesHome = yield* fs.makeTempDirectoryScoped({ prefix: 'live-store-guard-home-' })
        const guard = definePlugin({ id: 'live-store-guard', version: '1.0.0', setup: Effect.succeed(liveStoreGuardContributions({ home, userHome })) })
        const kernel = yield* makeKernel([processesPlugin({ home: processesHome }), toolsCorePlugin(), guard]).pipe(
          Effect.provide(yield* Layer.build(Layer.merge(Workspace.layer(root), ShellJobs.layer))),
        )
        const refused = yield* kernel.invoke(shellGuard, { _tag: 'Claim', command: 'rm -rf ~/.notrecode/artifacts', key: 'call-1' }).pipe(Effect.flip)
        assert.include(JSON.stringify(refused), 'artifacts')
        const read = yield* kernel.invoke(shellGuard, { _tag: 'Claim', command: 'du -sh ~/.notrecode/artifacts', key: 'call-2' })
        assert.strictEqual(read._tag, 'Allowed')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})
