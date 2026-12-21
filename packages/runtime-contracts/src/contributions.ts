import { Context, Effect } from 'effect'

/**
 * Values one plugin package hands another without importing it: the owner declares a point (`compositions` its blocks,
 * `chat-bridge` its platforms), a package's built-in entry offers values to it (`BuiltinPlugin.offers`), and the owner's
 * setup reads them. Offers are data the runtime collects from every entry it carries, enabled or not, before any setup
 * runs, so a reader never races the setup of the package that offers.
 */
export interface ContributionOffer {
  readonly point: string
  readonly value: unknown
}

export interface ContributionPoint<A> {
  readonly id: string
  readonly offer: (value: A) => ContributionOffer
}

/** Keyed by id rather than object identity: a point module imported twice (`--hot`, a bundle chunk) still matches. */
export const contributionPoint = <A>(id: string): ContributionPoint<A> => ({ id, offer: value => ({ point: id, value }) })

export interface ContributionsShape {
  readonly offered: <A>(point: ContributionPoint<A>) => Effect.Effect<ReadonlyArray<A>>
}

export class Contributions extends Context.Service<Contributions, ContributionsShape>()('notrecode/runtime/Contributions') {}

/** Reads `offers` once, on the first `offered`: a boot whose setups read no point imports no offering module. */
export const makeContributions = (offers: () => Promise<ReadonlyArray<ContributionOffer>>): ContributionsShape => {
  let all: Promise<ReadonlyArray<ContributionOffer>> | undefined
  return {
    offered: <A>(point: ContributionPoint<A>) =>
      Effect.map(
        Effect.promise(() => (all ??= offers())),
        // SAFETY: only `point.offer` builds an offer with this id, and it takes an `A`.
        each => each.filter(offer => offer.point === point.id).map(offer => offer.value as A),
      ),
  }
}
