// Test-only adapter: fixture setup, generated child scripts and module constants run synchronously, where Effect's
// promise-based platform services cannot answer. The plugin's own code uses Effect services throughout.
// oxlint-disable-next-line no-restricted-imports -- synchronous fixture setup has no Effect service
import * as fsSync from 'node:fs'
// oxlint-disable-next-line no-restricted-imports -- synchronous fixture setup has no Effect service
import * as fsp from 'node:fs/promises'
// oxlint-disable-next-line no-restricted-imports -- synchronous fixture setup has no Effect service
import { spawn as spawnChild, spawnSync as spawnSyncChild, execFileSync as execFileSyncChild } from 'node:child_process'
// oxlint-disable-next-line no-restricted-imports -- synchronous fixture setup has no Effect service
import * as nodePath from 'node:path'
// oxlint-disable-next-line no-restricted-imports -- synchronous fixture setup has no Effect service
import * as os from 'node:os'
// oxlint-disable-next-line no-restricted-imports -- synchronous fixture setup has no Effect service
import * as url from 'node:url'
// oxlint-disable-next-line no-restricted-imports -- synchronous fixture setup has no Effect service
import * as crypto from 'node:crypto'

export const {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} = fsSync
export const { access, chmod, copyFile, mkdir, mkdtemp, readFile, readdir, readlink, stat, writeFile } = fsp
export const { spawn, spawnSync, execFileSync } = { spawn: spawnChild, spawnSync: spawnSyncChild, execFileSync: execFileSyncChild }
export const { basename, dirname, isAbsolute, join, resolve, win32 } = nodePath
export const { tmpdir } = os
export const { fileURLToPath } = url
export const { createHash } = crypto
