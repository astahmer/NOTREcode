import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeWorkService } from '@notrecode/work-service-contract/client'
import { Config, Console, Effect, Layer, Stdio } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { BackupFailed, WorkBackup } from './backup.ts'

/** `node --run backup -- <export|restore> <file>`, as the maintainer whose token is in `WORK_TOKEN`. */

const program = Effect.gen(function* () {
  const [action, file, ...more] = yield* (yield* Stdio.Stdio).args
  if ((action !== 'export' && action !== 'restore') || file === undefined || more.length > 0)
    return yield* new BackupFailed({
      message: 'Say what to do and with which file: `node --run backup -- export <file>` or `node --run backup -- restore <file>`.',
    })
  const host = yield* Config.String('WORK_SERVICE_DOMAIN')
  const workspace = yield* Config.String('WORKSPACE')
  const token = yield* Config.Redacted('WORK_TOKEN')
  const service = yield* makeWorkService({ url: `https://${host}/workspaces/${workspace}`, token, timeout: '60 seconds' })
  if (action === 'export') {
    const saved = yield* WorkBackup.save(service, file)

    return yield* Console.log(`Exported ${String(saved.items)} items and ${String(saved.people)} people to ${saved.file}. It names people: keep it private.`)
  }
  const restored = yield* WorkBackup.bringBack(service, file)
  yield* Console.log(`Restored ${String(restored.items)} items. Only you have access now.`)
  if (restored.toInvite.length > 0) yield* Console.log(`Invite again: ${restored.toInvite.map(each => `${each.name} (${each.role})`).join(', ')}.`)
})

program.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)), NodeRuntime.runMain)
