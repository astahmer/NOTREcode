import { secretReferenceFormat } from '@notrecode/runtime-contracts/secret-reference'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

const MiB = 1024 * 1024

/** `secret:ALIAS`, resolved server-side through the runtime's Secrets (`NOTRECODE_SECRET_<ALIAS>` by default). */
const SecretRef = Schema.String.check(
  Schema.isPattern(/^secret:[A-Za-z0-9_]+$/, {
    message: 'the credential is a secret reference such as secret:R2_ACCESS_KEY_ID, never the credential itself',
  }),
).annotate({ format: secretReferenceFormat, [settingKindKey]: 'secret' })

/**
 * Where one S3-compatible bucket's bytes live: `<endpoint>/<bucket>/<prefix><sha256 hex>`, or with the bucket as a host
 * when `pathStyle` is off. Every S3 API store (AWS, MinIO, R2, a garage or Ceph gateway) reads this one block.
 */
const S3Options = Schema.Struct({
  /** The S3 API endpoint: `http://127.0.0.1:9000`, `https://s3.eu-west-3.amazonaws.com`, another S3-compatible store. Required, except under the `r2` preset. */
  endpoint: Schema.optionalKey(Schema.NonEmptyString),
  /** The SigV4 region: `us-east-1` for AWS, whatever a self-hosted store expects. Default `us-east-1`, and `auto` under the `r2` preset. */
  region: Schema.optionalKey(Schema.NonEmptyString),
  /** The Cloudflare account id, R2 only: it gives the endpoint `https://<accountId>.r2.cloudflarestorage.com`. */
  accountId: Schema.optionalKey(Schema.NonEmptyString),
  bucket: Schema.NonEmptyString,
  /** Key prefix inside the bucket. Default `artifacts/`. */
  prefix: Schema.optionalKey(Schema.NonEmptyString),
  /** Put the bucket in the path (`<endpoint>/<bucket>/<key>`) instead of in the host (`<bucket>.<endpoint>/<key>`). Default true. */
  pathStyle: Schema.optionalKey(Schema.Boolean),
  /** The access key id as a reference. Default none: the store then fails setup with a hint. */
  accessKeyId: SecretRef,
  /** The secret access key as a reference. */
  secretAccessKey: SecretRef,
})
export type S3Options = typeof S3Options.Type

/** One bucket, with its preset's defaults applied: what `s3ArtifactStore` needs to address an object. */
export interface S3Target {
  /** The API endpoint, without a trailing slash. */
  readonly endpoint: string
  readonly region: string
  readonly bucket: string
  /** Key prefix inside the bucket, as written. */
  readonly prefix: string
  readonly pathStyle: boolean
}

/** The region a store signs in when the config names none: R2's `auto`, AWS's default region otherwise. */
const defaultRegion = (preset: 's3' | 'r2') => (preset === 'r2' ? 'auto' : 'us-east-1')

/**
 * The bucket a `store: 's3'` or `store: 'r2'` installation writes to, with the preset's defaults applied. `undefined` when no
 * endpoint resolves: a generic S3 store names one, and the `r2` preset needs `accountId` or `endpoint` (setup says which).
 */
export const s3TargetOf = (block: S3Options, preset: 's3' | 'r2'): S3Target | undefined => {
  const endpoint = block.endpoint ?? (block.accountId === undefined ? undefined : `https://${block.accountId}.r2.cloudflarestorage.com`)
  if (endpoint === undefined) return undefined
  return {
    endpoint: endpoint.replace(/\/+$/u, ''),
    region: block.region ?? defaultRegion(preset),
    bucket: block.bucket,
    prefix: block.prefix ?? 'artifacts/',
    pathStyle: block.pathStyle ?? true,
  }
}

/**
 * Copying the pictures and videos an agent's message names (`![](/tmp/shot.png)`) into the store as the message is posted,
 * so a browser on another machine is served them over HTTP and they outlive the path.
 */
const NamedMediaOptions = Schema.Struct({
  /** Copy them. Default true. */
  enabled: Schema.optionalKey(Schema.Boolean),
  /** Largest file copied, in bytes. Default 50 MiB. */
  maxBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1024 * MiB }))),
  /** Files copied from one message; the rest stay paths. Default 20. */
  maxPerMessage: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  /**
   * Folders an agent's named media is copied from besides its thread's workspace and `tools.readRoots`: the system temp
   * folders where screenshots land. Default `/tmp`, `/var/tmp` and macOS's `/var/folders`.
   */
  extraRoots: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /**
   * Also copy from any other folder the server process reads, hidden folders and files and `.env` files excepted: an agent
   * already reads them with its own tools, and a screenshot it saved under its notes folder otherwise shows as a path.
   * Default false: an agent's message only copies from its workspace, `tools.readRoots` and the temp folders.
   */
  anyFolder: Schema.optionalKey(Schema.Boolean),
})
type NamedMediaOptions = typeof NamedMediaOptions.Type

/** `plugins.builtin.artifacts.config`. Every bound has a default, so the plugin works with `{}`. */
export const ArtifactsOptions = Schema.Struct({
  /**
   * Where bytes live: files under `<home>/artifacts` (default when it has a home), the SQLite database, an S3
   * bucket (`s3`), or a Cloudflare R2 bucket (`r2`, the S3 preset: `region: 'auto'` and the account's endpoint).
   */
  store: Schema.optionalKey(Schema.Literals(['filesystem', 'sqlite', 's3', 'r2'])).annotate({
    description:
      "Where bytes live: files under `<home>/artifacts` (default when it has a home), the SQLite database, an S3 bucket (`s3`), or a Cloudflare R2 bucket (`r2`, the S3 preset: `region: 'auto'` and the account's endpoint).",
  }),
  /** The bucket `store: 's3'` writes to: endpoint, region, bucket, path style. Its credentials are references, never values. */
  s3: Schema.optionalKey(S3Options).annotate({
    description: "The bucket `store: 's3'` writes to: endpoint, region, bucket, path style. Its credentials are references, never values.",
  }),
  /** The bucket `store: 'r2'` writes to: the same block as `s3`, with `region: 'auto'` and `https://<accountId>.r2.cloudflarestorage.com` defaulted. */
  r2: Schema.optionalKey(S3Options).annotate({
    description:
      "The bucket `store: 'r2'` writes to: the same block as `s3`, with `region: 'auto'` and `https://<accountId>.r2.cloudflarestorage.com` defaulted.",
  }),
  /** Largest single artifact in bytes. Default 200 MiB. */
  maxBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1024 * MiB }))).annotate({
    description: 'Largest single artifact in bytes. Default 200 MiB.',
  }),
  /**
   * The web composer sends a file of up to 10 MiB as soon as it is attached, so a send does not wait for it. The server
   * holds it in memory, never in the store, until the message goes; a file taken out of the draft is dropped. Default true.
   */
  uploadEarly: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Send a file of up to 10 MiB to the server as soon as it is attached in the web composer, so sending the message does not wait for it. The server holds it in memory until the message goes and drops it when the file is taken out. Off: files go with the message. Default true.',
    default: true,
  }),
  /** Bytes all artifacts may take together; a put past it fails until `artifacts.prune` or a removal frees room. Default 10 GiB. */
  maxTotalBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1024 * 1024 * MiB }))).annotate({
    description: 'Bytes all artifacts may take together; a put past it fails until `artifacts.prune` or a removal frees room. Default 10 GiB.',
  }),
  /** Days an unpinned artifact (a tool's text output) is kept. Pictures, recordings, pages, reports, patches, data files and message attachments stay. Default 30. */
  retentionDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 36_500 }))).annotate({
    description:
      "Days an unpinned artifact (a tool's text output) is kept. Pictures, recordings, pages, reports, patches, data files and message attachments stay. Default 30.",
  }),
  /** Seconds a read handle from `artifacts.get` stays valid. Default 300. */
  handleTtlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 86_400 }))).annotate({
    description: 'Seconds a read handle from `artifacts.get` stays valid. Default 300.',
  }),
  /**
   * Characters of a text attachment inlined into a model prompt; past it the agent is told the artifacts.get call that
   * reads on. Default 400000 (about 100k tokens).
   */
  maxInlineTextChars: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 2_000_000 }))).annotate({
    description:
      'Characters of a text attachment inlined into a model prompt; past it the agent is told the artifacts.get call that reads on. Default 400000 (about 100k tokens).',
  }),
  /**
   * Images sent with one model request (the most recent ones); older images are described instead. Every image of the
   * newest message is sent anyway, up to 100; 0 sends none. Default 8.
   */
  maxImagesPerRequest: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))).annotate({
    description:
      'Images sent with one model request (the most recent ones); older images are described instead. Every image of the newest message is sent anyway, up to 100; 0 sends none. Default 8.',
  }),
  /** Let `url` sources reach loopback and private networks. Off by default: a model could otherwise probe the LAN. */
  allowPrivateUrls: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Let `url` sources reach loopback and private networks. Off by default: a model could otherwise probe the LAN.',
  }),
  /** Network names, IP addresses or CIDR ranges a `url` source may reach although they are private (an intranet, a local dev server). */
  allowHosts: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: 'Network names, IP addresses or CIDR ranges a `url` source may reach although they are private (an intranet, a local dev server).',
  }),
  /** Redirects a `url` source may follow; every hop passes the address guard. Default 5. */
  maxRedirects: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 }))).annotate({
    description: 'Redirects a `url` source may follow; every hop passes the address guard. Default 5.',
  }),
  /**
   * Let remote callers (MCP clients, transport tokens, relay devices: anyone but the installation's own participant and
   * local agents) attach files by `path`, inside the workspace root only, like agents. Off by default.
   */
  allowRemotePaths: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Let remote callers (MCP clients, transport tokens, relay devices: anyone but the installation's own participant and local agents) attach files by `path`, inside the workspace root only, like agents. Off by default.",
  }),
  /** Seconds a `url` source may take to download. Default 15. */
  fetchTimeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 }))).annotate({
    description: 'Seconds a `url` source may take to download. Default 15.',
  }),
  /**
   * Draw a stored `text/html` page or `text/vnd.mermaid` diagram as a sandboxed card under its `artifacts.put` tool row in
   * the web timeline. Default true. A diagram loads the pinned Mermaid build from jsDelivr inside the sandbox.
   */
  namedMedia: Schema.optionalKey(NamedMediaOptions).annotate({
    description:
      "Copy the pictures and videos an agent's message names (`![](/tmp/shot.png)`, a link to a video, a `file://` URL) into the store as it is posted, so a browser on another machine sees them and they outlive the file. Default on, files up to 50 MiB, 20 per message, from the thread's workspace, `tools.readRoots`, the temp folders (`extraRoots`), and with `anyFolder: true` (off by default) any other folder the server process reads; a bare name sits under the folder the message names before it; hidden folders and files and .env files stay closed.",
  }),
  cards: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Draw a stored `text/html` page or `text/vnd.mermaid` diagram as a sandboxed card under its `artifacts.put` tool row in the web timeline. Default true. A diagram draws through the diagrams plugin, and shows its source while that plugin is off.',
    default: true,
  }),
  codeTables: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Draw a closed `csv` or `tsv` code block as a table, its code one press away. Default true; false keeps it as code.',
    default: true,
  }),
  /** Tool operation ids or model tool names whose results may attach the artifact images they carry; artifact-like objects in any other tool output are ignored. Default `artifacts.put`, `artifacts.get`, `artifacts.list`, `tweets.context`, `animations.frames`. */
  toolAttachments: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description:
      'Tool operation ids or model tool names whose results may attach the artifact images they carry; artifact-like objects in other tool outputs are ignored. Default: artifacts.put, artifacts.get, artifacts.list, tweets.context, animations.frames.',
  }),
  /**
   * Materialize each uploaded attachment into the calling thread's workspace under `.notrecode/uploads/<hash>-<name>`
   * (gitignored) as a model call resolves it, and tell the model the workspace-relative path so shell and file tools
   * reach the same bytes. Off by default: it writes into the thread's tree.
   */
  materializeUploads: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Write each uploaded attachment into the thread workspace under `.notrecode/uploads/<hash>-<name>` (with its own .gitignore) when a model call reads it, and name that relative path in the prompt so shell and file tools reach the same bytes. Off by default: it writes into the thread’s tree.',
  }),
  /**
   * Tell the agent of a thread at its next step what a page in one of its cards reported today (script errors, promises
   * nobody caught, blocked loads), quoted as the page's own text, without anybody pressing Tell the agent. Off by default:
   * the page's count still shows under its card, and Tell the agent still posts it.
   */
  agentHearsPageErrors: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Tell the agent of a thread at its next step what a page in one of its cards reported today (script errors, promises nobody caught, blocked loads), quoted as the page’s own text, without anybody pressing Tell the agent. A new notice only after a new report, at most one per page per 30 seconds. Off by default: the card still counts the errors, and Tell the agent still posts them.',
    default: false,
  }),
})
export type ArtifactsOptions = typeof ArtifactsOptions.Type

const defaults = {
  maxBytes: 200 * MiB,
  maxTotalBytes: 10 * 1024 * MiB,
  retentionDays: 30,
  handleTtlSeconds: 300,
  maxInlineTextChars: 400_000,
  maxImagesPerRequest: 8,
  fetchTimeoutSeconds: 15,
  maxRedirects: 5,
} as const

export type ResolvedOptions = { readonly [K in keyof typeof defaults]: number } & {
  readonly allowPrivateUrls: boolean
  readonly allowRemotePaths: boolean
  readonly materializeUploads: boolean
  readonly agentHearsPageErrors: boolean
  readonly allowHosts: ReadonlyArray<string>
  readonly toolAttachments: ReadonlyArray<string>
  readonly namedMedia: {
    readonly enabled: boolean
    readonly maxBytes: number
    readonly maxPerMessage: number
    readonly extraRoots: ReadonlyArray<string>
    readonly anyFolder: boolean
  }
}

const namedMediaDefaults = { enabled: true, maxBytes: 50 * MiB, maxPerMessage: 20, extraRoots: ['/tmp', '/var/tmp', '/var/folders'], anyFolder: false } as const
const defaultToolAttachments = ['artifacts.put', 'artifacts.get', 'artifacts.list', 'tweets.context', 'animations.frames'] as const

/**
 * Every bound with its default. `named` is the `namedMedia` block, given apart by a caller that decodes the rest from a
 * narrower record (the plugin's own options).
 */
export const resolveOptions = (options: ArtifactsOptions, named: NamedMediaOptions | undefined = options.namedMedia): ResolvedOptions => ({
  maxBytes: options.maxBytes ?? defaults.maxBytes,
  maxTotalBytes: options.maxTotalBytes ?? defaults.maxTotalBytes,
  retentionDays: options.retentionDays ?? defaults.retentionDays,
  handleTtlSeconds: options.handleTtlSeconds ?? defaults.handleTtlSeconds,
  maxInlineTextChars: options.maxInlineTextChars ?? defaults.maxInlineTextChars,
  maxImagesPerRequest: options.maxImagesPerRequest ?? defaults.maxImagesPerRequest,
  fetchTimeoutSeconds: options.fetchTimeoutSeconds ?? defaults.fetchTimeoutSeconds,
  maxRedirects: options.maxRedirects ?? defaults.maxRedirects,
  allowPrivateUrls: options.allowPrivateUrls ?? false,
  allowRemotePaths: options.allowRemotePaths ?? false,
  materializeUploads: options.materializeUploads ?? false,
  agentHearsPageErrors: options.agentHearsPageErrors ?? false,
  allowHosts: options.allowHosts ?? [],
  toolAttachments: options.toolAttachments ?? defaultToolAttachments,
  namedMedia: {
    enabled: named?.enabled ?? namedMediaDefaults.enabled,
    maxBytes: named?.maxBytes ?? namedMediaDefaults.maxBytes,
    maxPerMessage: named?.maxPerMessage ?? namedMediaDefaults.maxPerMessage,
    extraRoots: named?.extraRoots ?? namedMediaDefaults.extraRoots,
    anyFolder: named?.anyFolder ?? namedMediaDefaults.anyFolder,
  },
})
