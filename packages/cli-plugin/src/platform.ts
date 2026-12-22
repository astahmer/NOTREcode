import type { FileSystem, Path, Stdio, Terminal } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'

/**
 * What the CLI entry point provides once (`NodeServices.layer`), beside a command's own services: a command that reads
 * stdin, writes the file it is asked for, opens the user's editor on one, asks a question on the terminal or draws a
 * full-screen surface takes these from the context. A screen's command reaches them through its caller's context too, and
 * `CliHost.withRuntime` hands its own boot the same set, so this type lives where both can name it.
 */
export type PlatformServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Stdio.Stdio | Terminal.Terminal
