import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelOptions } from '@notrecode/kernel/kernel-service'
import { type Plugin } from '@notrecode/kernel/plugin'
import { freshDatabase } from '@notrecode/storage/fresh-database'
import { Effect } from 'effect'
import { EventBus, EventBuses } from './bus.ts'

/**
 * `makeKernel` with the one in-process `EventBus` a runtime profile would provide: every plugin of this kernel publishes
 * and subscribes on the same feed, and two kernels never share one. For tests and tools that build a kernel without the
 * runtime. In a test run, an empty database in context first gets the plugins' migrated tables (`freshDatabase.boot`).
 */
// oxlint-disable-next-line typescript/no-explicit-any -- accepts plugins with any requirements, like makeKernel
export const makeKernelWithBus = <const P extends ReadonlyArray<Plugin<any>>>(plugins: P, options?: KernelOptions) =>
  Effect.suspend(() => {
    const boot = Effect.provideServiceEffect(makeKernel(plugins, options), EventBus, EventBuses.inProcess())

    return (
      freshDatabase.boot?.(
        plugins.map(plugin => plugin.id),
        boot,
      ) ?? boot
    )
  })
