import { lazyDns } from '@notrecode/runtime-contracts/lazy-dns'

/** The platform resolver, built on first use. */
export const nodeDns = lazyDns(() => import('@effect/platform-node/NodeDns').then(module => module.layer))
