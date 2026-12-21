import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { PairedServers, WebServer, WebUrl } from '@notrecode/runtime-contracts/servers'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * The servers pairing is the paired-servers plugin's own setting, and the CLI reads it for `--server` on every remote call: that read
 * costs the whole plugin unless the shape lives in a contract anybody may import. These two cases are the seam.
 */
describe('the servers setting, read without the paired-servers plugin', () => {
  it('decodes a pairing from the contract subpath alone, refusing an address that is not http(s) and a token that is not a reference', () => {
    const paired = Schema.decodeUnknownSync(WebServer)({ name: 'vps', url: 'https://box.tail1234.ts.net:7340', token: 'secret:SERVER_VPS' })
    assert.strictEqual(paired.name, 'vps')
    assert.isFalse(Schema.is(WebUrl)('javascript:alert(1)'), 'a stored address is an http(s) URL')
    assert.isFalse(Schema.is(WebServer)({ name: 'vps', url: 'https://box.tail1234.ts.net:7340', token: 'mws_a_token' }), 'a token is only a reference')
    // An installation that never paired a server is not malformed: the field is optional, and the answer is none.
    assert.deepStrictEqual(Schema.decodeUnknownSync(PairedServers)({}), {})
  })

  // reason: reads one source file of the CLI app, in a suite that otherwise loads no application code
  it.effect('the CLI plumbing that decodes a pairing imports no paired-servers module', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
      const text = yield* fs.readFileString(path.join(root, 'apps/cli/src/servers-config.ts'))
      const pluginImports = [...text.matchAll(/from '(?<specifier>[^']*@notrecode\/paired-servers[^']*)'/gu)].map(match => match.groups?.specifier ?? '')
      assert.deepStrictEqual(
        pluginImports,
        [],
        'the setting is decoded from @notrecode/runtime-contracts/servers: a `--server` call must not need the paired-servers plugin loaded',
      )
      assert.include(text, '@notrecode/runtime-contracts/servers', 'and it decodes the shape from that one subpath')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
