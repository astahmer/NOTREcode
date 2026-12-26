import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Clock, Effect, type FileSystem, type Path } from 'effect'
import { assistList, AssistListFailed } from './contracts.ts'
import { AssistSessions } from './sessions.ts'

/** `assist.list`: what `notre assist list` shows, for an agent. It reads the session files and changes none. */
export const assistListPlugin = () =>
  definePlugin({
    id: 'assist',
    version: '0.1.0',
    operations: [assistList],
    setup: Effect.gen(function* () {
      const { home } = yield* RuntimeConfig
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()

      return [
        whenLoaded(
          exposeTools({
            name: 'assist',
            entries: [
              {
                _tag: 'Tool',
                operation: assistList.id,
                title: 'Open help sessions',
                render: { _tag: 'Text', lines: [{ each: '', lines: ['{sessionId}\t{name}\t{scope}\t{tools} tools'], empty: 'no open help session.' }] },
              },
            ],
          }),
        ),
        contribute(assistList).impl({
          name: 'session-files',
          run: () =>
            Effect.gen(function* () {
              const open = yield* AssistSessions.open({ home, now: yield* Clock.currentTimeMillis })

              return open.map(({ sessionId, installation, name, scope, minutes, startedAt, expiresAt, tools }) => ({
                sessionId,
                installation,
                name,
                scope,
                minutes,
                startedAt,
                expiresAt,
                tools,
              }))
            }).pipe(
              Effect.provideContext(services),
              Effect.mapError(
                () =>
                  new AssistListFailed({
                    message: 'the help sessions could not be read',
                    hint: 'Run `notre assist list` in a terminal on this machine: it names the file and the reason.',
                  }),
              ),
            ),
        }),
      ]
    }),
  })
