import { cliBootModule } from '@notrecode/cli-testing/boot-module'

/** Vitest setup: the CLI a test of this repository drives is `cli-boot.ts`, loaded by the first command a file runs. */
cliBootModule.load = () => import('./cli-boot.ts')
