import { Schema } from 'effect'

export const SecretSharingOptions = Schema.Struct({
  owners: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isNonEmpty()))).annotate({
    description: 'The participants a run on another machine must be rooted at to resolve a secret here. Default: ["local"], the owner on each machine.',
  }),
  leaseTtlMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 604_800_000 }))).annotate({
    description: 'How long one run resolution stays live before the worker must ask again. Default: 24 hours.',
  }),
  retryMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 600_000 }))).annotate({
    description: 'How often a worker asks again while the owner machine is unreachable. Default: 5 seconds.',
  }),
  waitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 86_400_000 }))).annotate({
    description: 'How long a worker waits for an unreachable owner machine before the run fails. Default: 10 minutes.',
  }),
  leaseCheckMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3_600_000 }))).annotate({
    description: 'How often a running process checks that its lease is still live; a revoked grant stops it at the next check. Default: 30 seconds.',
  }),
  ownerMachine: Schema.optionalKey(
    Schema.Struct({
      url: Schema.String.check(Schema.isNonEmpty()).annotate({ description: 'The owner machine’s peer URL, as `notre federation peers` lists it.' }),
      secrets: Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/), Schema.isMaxLength(120)))
        .check(Schema.isMinLength(1), Schema.isMaxLength(20))
        .annotate({ description: 'The aliases read from the owner (`DISCORD_BOT_TOKEN`); any other alias never asks it.' }),
      scope: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9.-]*$/), Schema.isMaxLength(64))).annotate({
        description: 'The run kind the owner’s grants must name. Default: bridge.',
      }),
    }),
  ).annotate({
    description:
      'Read these secret:ALIAS values from the owner machine when no local store holds them: each read is sealed to a key made for it, needs an approved grant there, and is kept nowhere here. Unset: no owner-machine store.',
  }),
})
export type SecretSharingOptions = typeof SecretSharingOptions.Type
