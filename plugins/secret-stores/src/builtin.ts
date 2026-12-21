import { Schema } from 'effect'
import { SecretStoresOptions } from './settings.ts'

/**
 * `secrets.set` / `secrets.remove` / `secrets.backends` (`notre secrets set`, Settings › Secrets): a pasted key stored on
 * this machine behind one backend contract, resolved after the environment. On by default: the plain 0600 file ships
 * here, and the OS keyring and vault backends register themselves when their plugins load; `doctor` names the store a
 * new key lands in, and says so when that is a plain file.
 */
export const secretStoresBuiltin = {
  id: 'secret-stores',
  description:
    'Store a pasted key on this machine and resolve secret:ALIAS from it after the environment: the plain 0600 file on every platform, the OS keyring and other vaults as their plugins load.',
  enabledByDefault: true,
  config: SecretStoresOptions,
  manifest: {
    tags: ['security'] as const,
    area: 'data' as const,
    name: 'Secret stores',
    capabilities: {
      operations: ['secrets.backends', 'secrets.set', 'secrets.remove', 'secrets.lookup', 'secrets.backend.*'],
      permissions: ['fs', 'secrets'] as const,
    },
  },
  // The decoded config decides the lookup order and where a new key is written (`secret-stores.order`, `secret-stores.writeTo`).
  load: async (config: SecretStoresOptions) => {
    const { secretStoresPlugin } = await import('./plugin.ts')
    return [secretStoresPlugin({ order: config.order, writeTo: config.writeTo })]
  },
}

/**
 * `secrets.list` (`notre secrets`, Settings › Secrets): the aliases the configuration and plugins reference, the variable
 * each reads, whether that variable is set, and where each alias is written. On by default: it costs nothing until
 * called, and its module is imported only when enabled.
 */
export const secretsBuiltin = {
  id: 'secrets',
  description: 'List the secret references the configuration and plugins use and whether each is set; values never leave the server.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  manifest: { tags: ['security'] as const, area: 'data' as const, capabilities: { operations: ['secrets.list'], permissions: ['fs'] as const } },
  load: async () => [(await import('./secrets-catalog.ts')).secretsPlugin],
}
