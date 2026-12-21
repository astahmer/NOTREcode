import { PairedServers, WebServer } from '@notrecode/runtime-contracts/servers'
import type { NotrecodeConfig } from '@notrecode/runtime'
import { Effect, Schema } from 'effect'
import { cliErrors, type CliFailure } from './errors.ts'

/**
 * The servers this installation paired, from the `paired-servers` plugin's own config: the one list `notre servers add` writes and
 * `--server` reads, so a server paired on the CLI also shows in `web.servers` in the web UI. Name, address and a
 * `secret:ALIAS` reference; never a token value.
 *
 * The shape comes from `@notrecode/runtime-contracts/servers`, so a `--server` call decodes a pairing without loading the
 * paired-servers plugin: the plugin owns the setting, the contract owns the shape.
 */
export const serversOf = (config: NotrecodeConfig): Effect.Effect<ReadonlyArray<WebServer>, CliFailure> =>
  Schema.decodeUnknownEffect(PairedServers)(config.plugins.builtin['paired-servers']?.config ?? {}).pipe(
    Effect.map(options => options.servers ?? []),
    Effect.mapError(error =>
      cliErrors.failure(
        `the configured servers are not a list of {name, url, token}: ${error.message}`,
        "Fix `paired-servers.servers` with `notre config set paired-servers.servers '[]'`, then pair the server again with `notre servers add <name> <url> --code <code>`.",
        'config_invalid',
      ),
    ),
  )
