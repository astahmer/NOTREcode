import { Schema } from 'effect'

/** What `plugins.builtin.secret-stores.config` holds: a settings module, so the runtime's entry imports no plugin code. */
export const SecretStoresOptions = Schema.Struct({
  /** Backend ids in lookup order; ids it does not name follow by their own number (OS keyring 10, vaults 20, file 90). */
  order: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description: 'Secret store ids in lookup order; stores it does not name follow by their own number (OS keyring 10, vaults 20, file 90).',
  }),
  /** Where `secrets.set` writes: a backend id, or `auto` (default) for the first ready writable one. */
  writeTo: Schema.optionalKey(Schema.String).annotate({
    description: 'Where `notre secrets set` stores a secret: a secret store id, or `auto` (default) for the first ready writable one.',
  }),
})
export type SecretStoresOptions = typeof SecretStoresOptions.Type
