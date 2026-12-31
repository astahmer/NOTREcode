# @notrecode/fabric

Reads an app that speaks the [Fabric protocol](https://fabric.stevekrouse.com/protocol): finds it from its address, says what it offers, lists the files of a version and copies its source and shared data into a new folder. It only reads. Nothing it downloads is run, installed or loaded as a plugin.

A built-in, **off by default**: it talks to addresses other people control. Turn it on with `notre plugins enable fabric`.

```sh
notre fabric look https://example.com/notes                  # what it offers, its live version, its licence
notre fabric files https://example.com/notes --version 12    # the files of one version, each with its SHA-256
notre fabric copy https://example.com/notes --to notes-copy  # a checked copy in a new folder of the workspace
```

Recorded output, against the test app: [look](../../plugins/fabric/artifacts/fabric-look.txt), [files](../../plugins/fabric/artifacts/fabric-files.txt), [copy](../../plugins/fabric/artifacts/fabric-copy.txt), [copy without a licence](../../plugins/fabric/artifacts/fabric-copy-no-licence.txt).

## Operations

| Operation      | Kind     | Exposed                     | Notes                                                                                                                                                                                                                                        |
| -------------- | -------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fabric.look`  | query    | tool, MCP, `notre`, palette | `address` → `app`, `version`, `offers`, `files` (how many), `licence`, `fork`                                                                                                                                                                |
| `fabric.files` | query    | tool, MCP, `notre`, palette | `address`, `version?` → each file's path and SHA-256                                                                                                                                                                                         |
| `fabric.copy`  | mutation | tool, MCP, `notre`, palette | `address`, `version?`, `to?`, `sourceOnly?`, `acceptNoLicence?` → `folder`, `files`, `bytes`, `data`, `licence`, `renamed`. Runs only when the person asked for the copy. An agent asks first, like for a file edit: once for the whole copy |

Every result carries `untrusted: true`; every failure is a `FabricFailed` with a `reason` and what to do next. "Not offered" is the app's own answer; `could-not-check` means nothing is known.

## What keeps a copy safe

1. **Addresses.** Every request goes out through `web.request` of [web-tools](../web-tools/README.md), so its address guard holds: this machine, private networks and names that resolve there are refused, on every redirect too. A host you put in `web-tools.fetch.allowHosts` is reached here as well. The app's links must stay on its own site.
2. **Nothing about you leaves.** A request carries what it accepts, web-tools' user agent and the plain headers the connection needs. No sign-in, cookie, token or trace id; what follows `?` in the address you typed is dropped.
3. **File names.** A name that is absolute, has `..`, a backslash, invisible characters or a reserved device name stops the copy, and so do two names that are one file on some disks. Only plain files are written, never links, and none can be started.
4. **Checksums.** A source file whose SHA-256 is not the stated one stops the copy. A match means the file is the one the app lists, not that the app is honest. The protocol states none for the shared data, so the result says it has no checksum; `origin.json` records the one it had when it arrived.
5. **All or nothing.** Files go to a scratch folder beside the target, moved into place at the end, outside the time limit. A copy that stops leaves nothing, not even the folders on the way. An existing folder is never changed.
6. **Nothing picks it up by itself.** A name with a leading dot is saved as `dot-…` (`.git`, `.claude`) and an agent's instruction file as `….txt` (`AGENTS.md`, `CLAUDE.md`, `SKILL.md`). `renamed` lists them.
7. **Licence.** A licence file that is not empty, or the `license` field of `package.json`, counts as stated; what it allows is for you to read. An app without one is refused before any of its source is copied (only those files are read, to look for it), until `acceptNoLicence` is set. Ask its author before you reuse anything.

A folder holds `source/`, `data.json` or `data.txt` when data was shared, and `origin.json` (address, version, time, licence, checksums).

## What a real app answers

Read once on 2026-12-27, `https://fabric.stevekrouse.com/_fabric`: it leaves out `app` and `inbox`, which the protocol allows. Without `app`, the app starts where its `/_fabric` is. A name with a wrong value is still refused, and the message says which one. With that fixed, `look` and `files` both worked on it the same day: version 29, 54 files, no licence found. Copying a real app's files is not tried yet.

## Configuration

`plugins.builtin.fabric.config`:

| Field              | Default | Meaning                                           |
| ------------------ | ------- | ------------------------------------------------- |
| `maxFiles`         | 2000    | Files one copy may have.                          |
| `maxFileMegabytes` | 5       | Megabytes one file, or the shared data, may have. |
| `maxMegabytes`     | 50      | Megabytes one copy may have in all.               |
| `maxSeconds`       | 300     | Seconds one copy may take.                        |

Which hosts may be reached, and how long one request may take, is `web-tools.fetch`. Without web-tools the three operations fail and nothing else changes.

## Not here

Sending a change or a question to an app, answering `/_fabric` ourselves and running what was copied: see [plans/work/fabric.md](../../plans/work/fabric.md).

## Provenance

Inspired by [Fabric](https://stevekrouse.com/fabric) by Steve Krouse and written from its public protocol page alone. No licence was found for Fabric's source, so none of its code, names of internals or comments is here.

## Tests

`pnpm exec vitest run plugins/fabric/test`
