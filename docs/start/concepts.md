# Concepts

The words the rest of these docs use. Each one is something you can list or change from the command line, so every
section ends with the command that shows it.

## Operation

One behavior with a typed input, output and errors: `threads.list`, `runs.approve`, `models.invoke`. It is the only way
anything happens, and the same operation is a CLI command, an agent tool, an MCP tool and a web palette action. Plugins
replace, guard, decorate or observe it without callers changing.

<!-- doc-run -->

```sh
notre ops list
```

## Plugin

A bundle of contributions: operations, guards, settings, commands, panels. The agent loop, storage, the web UI and `notre`
itself are plugins on the same public API as third-party code, and a built-in is one you can switch off.

<!-- doc-run -->

```sh
notre plugins list
```

## Thread

A durable conversation in a project: messages from people, agents and tools, in order. The REPL, `notre -p` and the web UI
read and write the same threads, so a turn started in one channel continues in another.

<!-- doc-run -->

```sh
notre threads list
```

## Run

Durable work with a journal: an agent turn is a run of kind `agent.turn`. It parks when a tool call needs approval and
resumes when someone answers, from any process, so closing the terminal loses nothing.

<!-- doc-run -->

```sh
notre runs list
```

## Agent, model, account

An **agent** is a configured role: system prompt, model, tool allowlist, approval mode. A **model** is a provider and a
model id. An **account** is who pays: an official CLI login (Claude Code, Codex, OpenCode, Copilot) or an API key stored
as `secret:ALIAS` and resolved server-side.

<!-- doc-run -->

```sh
notre accounts list
```

## Workspace

With the workspace built-in, a thread can own a Jujutsu workspace beside the project, so parallel agents edit separate
checkouts and their file and shell tools resolve inside it. `notre landing enqueue --thread <id>` queues the work on its
base.

<!-- doc-run -->

```sh
notre workspaces list
```

## Profile

One person's saved settings and plugin switches, with a name. `minimal` is the defaults every installation runs; `full`
turns on every first-party plugin that makes sense for one person; your own (`mine`) is what you saved. It layers
`defaults → installation → profile → project → thread`. `extends` builds one profile on another, and `use` composes several (`"full"`, `"web"`, or `"strict[plugins]"` for only that profile's plugin switches).

<!-- doc-run -->

```sh
notre profiles list
```

## Project trust

A project's `.notrecode/` config, plugins and hooks load only once you trust it, so cloning a repository cannot run its
code. Trust is per project; `trust.reaskOnChange` asks again when that project's config, hooks or plugin files change.
Trust fingerprints files by their raw bytes, caps a file at 4 MiB (larger ones by size, mtime and their edges), never
follows a symbolic link, and refuses a `.notrecode/` above 512 files. A project holding a binary file or a large file asks
for trust once after this update; granting it settles the new fingerprint.

<!-- doc-run -->

```sh
notre trust
```

## Installation and home

One installation is one home: `$NOTRECODE_HOME`, `~/.notrecode` by default, holding `config.json`, the SQLite database,
plugin history and logs. Every command, the web UI and `notre serve` on that home act as the same installation, with its
own identity.

<!-- doc-run -->

```sh
notre status
```

## Server and peers

`notre serve` runs the server profile: the transport other clients connect to, plugin hot reload, and the relay connection
when one is configured. Peers are other installations you share a thread, an agent or a worker with through signed,
revocable capabilities.

<!-- doc-run -->

```sh
notre serve --help
```

## Next

1. [Quick start](quick-start.md): these words put to work in five minutes.
2. [What you can do](../guide/what-you-can-do.md): one task per section, with its command.
3. [Operations](../reference/operations.md) and [Commands](../reference/commands.md): every contract and every command.
