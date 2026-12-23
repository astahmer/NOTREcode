import { assert, describe, it } from '@effect/vitest'
import { devConfig, layDevConfig } from '../src/server/dev-config.ts'

/**
 * A dev or test home is scratch (golden rule 18): it never reads the owner's DSH credentials, so a screenshot of its
 * secrets lists none of their names. `NOTRECODE_WEB_ENABLE=ai-accounts` keeps that off too.
 */
const base = { serverPort: 0, reviewMode: undefined, enable: [], modelsAccounts: undefined, defaultModel: undefined }

describe('web dev config', () => {
  it('turns the DSH credential backend off', () => {
    assert.deepStrictEqual(devConfig(base).plugins.builtin['ai-accounts'], { config: { dshCredentials: false } })
  })

  it('keeps it off when the session switches ai-accounts on', () => {
    assert.deepStrictEqual(devConfig({ ...base, enable: ['ai-accounts'] }).plugins.builtin['ai-accounts'], { enabled: true, config: { dshCredentials: false } })
  })

  it('turns presence on with a heartbeat, which the shipped profile leaves off and only an on presence reads', () => {
    assert.deepStrictEqual(devConfig({ ...base, presenceHeartbeatMillis: 1000 }).plugins.builtin['presence'], {
      enabled: true,
      config: { heartbeatMillis: 1000 },
    })
  })

  it('keeps the settings already in the home under the dev config, which wins where both set one (--keep-config)', () => {
    const seed = {
      server: { port: 8123 },
      plugins: { builtin: { 'chat-bridge': { config: { discordGuild: '123456789012345678' } }, 'ai-accounts': { config: { dshCredentials: true } } } },
    }
    const laid = layDevConfig({
      seed,
      dev: { server: { port: 0, host: '127.0.0.1' }, plugins: { builtin: { 'ai-accounts': { config: { dshCredentials: false } } } } },
    })
    assert.deepStrictEqual(laid, {
      server: { port: 0, host: '127.0.0.1' },
      plugins: { builtin: { 'chat-bridge': { config: { discordGuild: '123456789012345678' } }, 'ai-accounts': { config: { dshCredentials: false } } } },
    })
  })
})
