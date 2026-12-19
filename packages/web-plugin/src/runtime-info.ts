import type { KernelClient } from './client.ts'

/**
 * `runtime.info` by id: the runtime's contract module is not a page's to load for one field. A read, so the views that
 * mount together share one request, and the next ones reuse its answer for a while: the server's address, project and
 * uptime do not change between two views of one page.
 */
export const runtimeInfo = (client: KernelClient['Service']) => client.invokeById('runtime.info', {}, { readOnly: true, maxAge: 10_000 })
