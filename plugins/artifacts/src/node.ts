import { lazyDns } from '@notrecode/runtime-contracts/lazy-dns'

/** The platform resolver, built on first use. */
export const nodeDns = lazyDns(() => import('@effect/platform-node/NodeDns').then(module => module.layer))

/** A Node client that dials the address a guarded lookup approved. */
export const loadNodeHttpOptions = () => import('@effect/platform-node/NodeHttpClient').then(module => module.layerNodeHttpOptions)
