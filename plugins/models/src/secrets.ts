import { SecretNotFound, Secrets, type SecretsShape } from '@notrecode/runtime-contracts/secrets'
import { Config, Effect, Layer, Redacted } from 'effect'

/** The credential contract lives in the runtime; one `Secrets` layer serves models, transport tokens and the tools. */
export { Secrets, type SecretsShape }

const prefix = 'secret:'

const aliasOf = (reference: string): string | undefined =>
  reference.startsWith(prefix) && reference.length > prefix.length ? reference.slice(prefix.length) : undefined

/**
 * `secret:ALIAS` reads the `ALIAS` variable from the current `ConfigProvider` (the process environment by default), so the
 * same code reads `.env` files or a test provider when the entry point installs one. A runtime installation resolves
 * `NOTRECODE_SECRET_<ALIAS>` instead; use that layer in a running installation, this one in a test or a script.
 */
export const envSecrets: Layer.Layer<Secrets> = Layer.succeed(Secrets, {
  resolve: reference => {
    const alias = aliasOf(reference)
    if (alias === undefined)
      // The value may be a key pasted where a reference belongs: never echo it.
      return Effect.fail(
        new SecretNotFound({
          ref: '<not a reference>',
          variable: '',
          message: 'expected a secret reference; write it as secret:ENV_VAR_NAME',
          hint: 'Replace the pasted value with a reference such as `secret:ANTHROPIC_API_KEY`, and keep the key out of the config.',
        }),
      )
    return Config.Redacted(alias).pipe(
      Effect.filterOrFail(
        value => Redacted.value(value).length > 0,
        () =>
          new SecretNotFound({
            ref: reference,
            variable: alias,
            message: `${alias} is empty; set it in the environment`,
            hint: `Export ${alias} with a non-empty value before starting, or point the alias at another variable under "secrets" in the config.`,
          }),
      ),
      Effect.catchTag('ConfigError', () =>
        Effect.fail(
          new SecretNotFound({
            ref: reference,
            variable: alias,
            message: `${alias} is not set; export ${alias}=… before starting`,
            hint: `Export ${alias} before starting, or store the key once with \`notre secrets set ${alias}\`.`,
          }),
        ),
      ),
    )
  },
})
