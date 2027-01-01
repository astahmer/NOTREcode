import { TweetContextConfig } from './config.ts'

/**
 * The `tweet-context` built-in entry, as data (see `@notrecode/drop/builtin`): the runtime builds the registry entry from
 * it, so this module imports no runtime code. Off by default: its three tools would sit in every agent's tool list, and
 * `tweets.context` sends post ids to a third party (FxEmbed). `notre plugins enable tweet-context` turns it on.
 */
export const tweetContextBuiltin = {
  id: 'tweet-context',
  description:
    'Reads a public X post with its photos, quote, same-author thread and sampled video frames (through FxEmbed), saves the video of a public page, and reads the timing and key frames of a local video or GIF; images are stored for vision models. Needs ffmpeg for video.',
  enabledByDefault: false,
  config: TweetContextConfig,
  manifest: {
    tags: ['integrations', 'experimental'] as const,
    area: 'general' as const,
    name: 'Tweet context',
    requires: { plugins: ['artifacts'] },
    capabilities: { operations: ['tweets.*', 'animations.*'], permissions: ['net', 'process', 'fs'] as const, access: { net: true } },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled. A Node host resolves names for the
  // address guard of `animations.save` and dials the address that guard approved; a host without one keeps the
  // guard-then-fetch order and reaches only allow-listed names.
  load: async (config: TweetContextConfig) => {
    const [{ tweetContextPlugin }, { loadNodeHttpOptions, nodeDns }] = await Promise.all([import('./plugin.ts'), import('@notrecode/artifacts/node')])
    const layerNodeHttpOptions = await loadNodeHttpOptions()
    return [tweetContextPlugin({ config, dns: nodeDns, pinnedHttp: lookup => layerNodeHttpOptions({ lookup }) })]
  },
}
