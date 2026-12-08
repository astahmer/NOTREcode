import { LentModules } from '@maocode/web-plugin/shared-modules'
import { pluginWebApi } from '../plugin-web-api.gen.ts'

/** Lends the page's modules to prebuilt plugin islands: loaded with the first such island, never with the page. */
export const lendPageModules = (): void => LentModules.lend(pluginWebApi)
