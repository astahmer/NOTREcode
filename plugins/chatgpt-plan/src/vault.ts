import { Participants } from '@notrecode/kernel/invocation'
import { type KernelNotReady, type KernelShape } from '@notrecode/kernel/kernel-service'
import { secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { Effect, Layer, Option, Redacted, Schema } from 'effect'
import { PlanError, PlanSession, planSecretAlias, PlanVault } from './shared.ts'

const encode = Schema.encodeSync(Schema.fromJsonString(PlanSession))
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(PlanSession))

const notStored = () =>
  new PlanError({
    reason: 'not-stored',
    message: 'The ChatGPT sign-in could not be written to the secret store.',
    hint: 'Check where secrets are kept with `notre secrets backends`, then try again.',
  })

const notReadable = () =>
  new PlanError({
    reason: 'not-readable',
    message: 'The secret store could not be read, so it is not known whether a ChatGPT sign-in is saved.',
    hint: 'Unlock it, or see what is wrong with `notre secrets backends`, then try again.',
  })

/**
 * The plan session as one secret entry (`CHATGPT_PLAN_SESSION`), a JSON value holding the tokens. It is the only place
 * that encodes them: reads go through `Secrets.resolve` (a `Redacted` value, decoded here), writes through `secrets.set`
 * with `replace`, so the whole entry is replaced and nothing of the earlier set stays behind. Writes run inside the
 * plugin's name, so a person's `secrets.set` guard decides the call, not a second prompt for the plugin's own write.
 * `kernel` is asked at each write: a plugin's setup runs before its kernel is there.
 */
export const secretVault = (kernel: Effect.Effect<KernelShape, KernelNotReady>) =>
  Layer.effect(
    PlanVault,
    Effect.gen(function* () {
      const secrets = yield* Secrets

      return PlanVault.of({
        read: secrets.resolve(`secret:${planSecretAlias}`).pipe(
          Effect.map(value => Option.some(value)),
          // Nothing found is "no sign-in" only when every store that may hold it was read. The store's own text can name a path.
          Effect.catchTag('SecretNotFound', missing =>
            missing.unreadable === true ? Effect.fail(notReadable()) : Effect.succeed(Option.none<Redacted.Redacted<string>>()),
          ),
          Effect.flatMap(found =>
            Option.match(found, {
              onNone: () => Effect.succeed<PlanSession | null>(null),
              onSome: value =>
                Option.match(decode(Redacted.value(value)), {
                  onNone: () =>
                    Effect.fail(
                      new PlanError({
                        reason: 'signed-out',
                        message: 'The saved ChatGPT sign-in cannot be read.',
                        hint: 'Please sign in again: the saved registration is replaced.',
                      }),
                    ),
                  onSome: session => Effect.succeed<PlanSession | null>(session),
                }),
            }),
          ),
        ),
        write: session =>
          // An encoding that fails (a value no session can hold) is a refusal to store, not a throw.
          Effect.try({ try: () => encode(session), catch: notStored }).pipe(
            Effect.flatMap(json =>
              Participants.asPartOf('chatgpt-plan')(
                Effect.flatMap(kernel, live => live.invoke(secretsSet, { value: Redacted.make(json), alias: planSecretAlias, replace: true })),
              ),
            ),
            Effect.asVoid,
            // The store's own message can name a path: only the reason is kept, never the text.
            Effect.mapError(notStored),
          ),
      })
    }),
  )
