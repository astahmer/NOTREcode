import { TakeInput, HandInInput } from '@notrecode/work-service-contract/contract'
import { isWorkServiceAddress, makeWorkService } from '@notrecode/work-service-contract/client'
import { Effect, FileSystem, Path, Schema, Context, Redacted } from 'effect'
import { type Preview, Connection, SharedWorkFailure } from './contracts.ts'

type Show = (value: Redacted.Redacted<string>) => Effect.Effect<void>
/** Supplied only for the lifetime of a person's protected field, outside command data. */
export const SharedField = Context.Reference<{ readonly show: Show; readonly link?: Redacted.Redacted<string> } | null>('shared-work/SharedField', {
  defaultValue: () => null,
})
const failure = () => new SharedWorkFailure({ message: 'Cannot read shared work.', hint: 'Check the address, workspace and secret alias, then connect again.' })
/** Nothing came back at all: the kept address, workspace and alias may be right, so the reason says only that. */
const unanswered = () =>
  new SharedWorkFailure({ message: 'The shared work service did not answer.', hint: 'Check that it is running and reachable, then try again.' })
export const sharedClient = (directory: string, resolve: (alias: string) => Effect.Effect<Redacted.Redacted<string>, unknown>) => {
  const file = Effect.gen(function* () {
    const path = yield* Path.Path

    return path.join(directory, 'shared-work.json')
  })
  const open = (connection: typeof Connection.Type) =>
    Effect.gen(function* () {
      const { address, workspace, alias } = connection
      if (!isWorkServiceAddress(address) || new URL(address).origin !== address) return yield* Effect.fail(failure())
      const token = yield* resolve(alias)
      const service = yield* makeWorkService({ url: address + '/workspaces/' + workspace, token })
      // A failure with no status is one no answer came back for; a status is the service refusing what was kept.
      const result = yield* service.list().pipe(Effect.mapError(error => (error.status === undefined ? unanswered() : failure())))
      if (result._tag !== 'List') return yield* Effect.fail(failure())

      return { connection, service, result }
    })
  const current = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* file
    if (!(yield* fs.exists(path)))
      return yield* new SharedWorkFailure({
        message: 'Not connected to shared work.',
        hint: 'Paste the invite link a maintainer sent you in Workstreams › Shared.',
        notConnected: true,
      })

    return yield* open(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Connection))(yield* fs.readFileString(path)))
  }).pipe(Effect.mapError(error => (error instanceof SharedWorkFailure ? error : failure())))
  return {
    take: (input: typeof TakeInput.Type) =>
      current.pipe(
        Effect.flatMap(({ service }) => service.send({ ...input, _tag: 'Take' })),
        Effect.mapError(
          () => new SharedWorkFailure({ message: 'Could not confirm the claim.', hint: 'Refresh shared work and retry with the same operation id.' }),
        ),
      ),
    handIn: (input: typeof HandInInput.Type) =>
      Schema.decodeUnknownEffect(HandInInput)(input).pipe(
        Effect.flatMap(valid => current.pipe(Effect.flatMap(({ service }) => service.send({ ...valid, _tag: 'HandIn' })))),
        Effect.mapError(
          () =>
            new SharedWorkFailure({
              message: 'Could not confirm hand-in.',
              hint: 'Check the claim and positive pull request number, then refresh shared work.',
            }),
        ),
      ),
    invite: (name: string, show: Show) =>
      Effect.gen(function* () {
        const { connection, service } = yield* current
        const answer = yield* service.send({ _tag: 'Invite', role: 'contributor', name })
        if (answer._tag !== 'Invited') return yield* failure()
        yield* show(Redacted.make(connection.address + '/workspaces/' + connection.workspace + '#' + answer.invitation))

        return { name, endsAt: answer.endsAt }
      }).pipe(Effect.mapError(() => new SharedWorkFailure({ message: 'Invitation unavailable.', hint: 'Check the sign-in and your maintainer connection.' }))),
    join: <R>(link: Redacted.Redacted<string>, store: (value: Redacted.Redacted<string>) => Effect.Effect<string, unknown, R>, show: Show) =>
      Effect.gen(function* () {
        const url = URL.parse(Redacted.value(link))
        if (!url || !isWorkServiceAddress(url.origin) || url.username || url.password || url.search || !/^#work-invitation-[a-f0-9]{64}$/u.test(url.hash))
          return yield* failure()
        const workspace = /^\/workspaces\/([a-z0-9][a-z0-9-]{0,62})$/u.exec(url.pathname)?.[1]
        if (!workspace) return yield* failure()
        const guest = yield* makeWorkService({ url: url.origin + url.pathname })
        const joined = yield* guest.send({ _tag: 'Join', invitation: url.hash.slice(1) })
        const token = Redacted.make(joined.token)
        yield* show(token)
        const alias = yield* store(token)
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(directory, { recursive: true })
        yield* fs.writeFileString(yield* file, JSON.stringify({ address: url.origin, workspace, alias }), { mode: 0o600 })

        return { workspace, name: joined.name }
      }).pipe(
        Effect.mapError(
          () =>
            new SharedWorkFailure({
              message: 'Could not finish joining shared work.',
              hint: 'Check your secret store and ask the maintainer for a fresh invitation.',
            }),
        ),
      ),
    share: (review: typeof Preview.Type, items: typeof Preview.Type.publicItems) =>
      Effect.gen(function* () {
        const { result, connection, service } = yield* current
        const stale = new SharedWorkFailure({
          message: 'This review no longer matches the shared work.',
          hint: 'Open the preview again and check the public text before sharing.',
        })
        if (
          !items.length ||
          connection.address !== review.address ||
          connection.workspace !== review.workspace ||
          result.version !== review.version ||
          result.epoch !== review.epoch ||
          items.length !== review.publicItems.length ||
          items.some(({ id, title, text }, index) => {
            const approved = review.publicItems[index]
            return approved?.id !== id || approved.title !== title || approved.text !== text
          })
        )
          return yield* stale
        const merged = new Map(result.items.map(({ id, title, text }) => [id, { id, title, text }]))
        for (const item of items) merged.set(item.id, item)
        const answer = yield* service
          .send({ _tag: 'Publish', replaces: review.version, items: [...merged.values()] })
          .pipe(
            Effect.mapError(
              () => new SharedWorkFailure({ message: 'Could not confirm publication.', hint: 'Refresh the shared list and review your selection again.' }),
            ),
          )
        if (answer._tag === 'Moved') return yield* stale

        return { version: answer.version }
      }),
    preview: current.pipe(
      Effect.map(({ connection, result }) => ({ address: connection.address, workspace: connection.workspace, version: result.version, epoch: result.epoch })),
    ),
    list: current.pipe(
      Effect.map(({ connection, result }) => ({
        ...result,
        workspace: connection.workspace,
        items: result.items.map(item => ({
          ...item,
          canTake: !item.done && item.claim === null,
          avatarInitial: item.claim?.holder.slice(0, 1).toUpperCase() ?? null,
        })),
      })),
    ),
    connect: (connection: typeof Connection.Type) =>
      Effect.gen(function* () {
        const { result } = yield* open(connection)
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(directory, { recursive: true })
        yield* fs.writeFileString(yield* file, JSON.stringify(connection), { mode: 0o600 })

        return { workspace: connection.workspace, count: result.items.length }
      }).pipe(Effect.mapError(failure)),
    disconnect: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.remove(yield* file, { force: true })

      return { connected: false as const }
    }).pipe(Effect.mapError(failure)),
  }
}
