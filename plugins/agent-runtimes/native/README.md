# The native keeper

The process that holds an agent's CLI while servers come and go (`src/keeper/keeper-main.ts`), written in Blood 0.0.19 with
the same messages, files and behavior. **Off by default**, not in our releases, and it replaces nothing: the built-in
keeper stays, and takes over when this one does not start.

- `helper.blood`: the keeper, one thread that waits on its sockets and pipes. Printed lines stay on disk; memory holds only their places.
- `gate.blood`: the NOTREcode tools' address it holds for its CLI (`src/keeper/mcp-gate.ts`), kept across a server restart.
- `package.blood`: the C functions it may call.

## Why

A keeper mostly waits, and one lives per open session. Linux x86-64, 10 sessions each, 2026-12-24, busy host:

|                                   | Built-in, run from source | Native  |
| --------------------------------- | ------------------------- | ------- |
| Memory, quiet                     | 1010.6 MB                 | 2.5 MB  |
| Memory after 20 MB of output each | 1822.9 MB                 | 10.7 MB |
| Started until it answers a server | 1030 ms                   | 18 ms   |
| Launch until the CLI's first line | 75 ms                     | 6 ms    |

An installation runs the built-in keeper from a bundle, which is smaller: about 50 MB a session on a Mac. So expect about 50 MB
saved per open session there, not 100.

## Use one

```sh
notre config set agent-runtimes.keeperProgram /path/to/native-keeper
notre config unset agent-runtimes.keeperProgram   # back to the built-in one
```

New sessions follow the setting; a running one keeps the keeper it has. When the program does not start, or speaks an
older protocol than the server, the session runs under the built-in keeper, and `notre health list` and a notification (at
most one a day) say so and why. The entry closes by itself with the next session the native keeper starts.

## Build it

The Blood compiler is not trusted here: run it only on Linux, in a sandbox without network, home or secrets.

```sh
blood build helper.main -o native-keeper                                      # Linux x86-64
blood build helper.main --emit ir -o mac-ir --target arm64-apple-macos15      # Mac: code to compile with clang, on Linux
```

On Linux, `clang -c` with the flags in `mac-ir/MANIFEST.txt` and `ld64.lld` turn that code into the Mac program; no Mac and
no Apple SDK is needed. Two builds from one source are the same byte for byte, as long as the output file has the same name:
the signature the linker adds carries it.

## Hold it against the built-in one

```sh
node verification/bench/native-keeper/bench.ts compare node /path/to/native-keeper
node verification/bench/native-keeper/bench.ts measure node /path/to/native-keeper
```

`compare` plays 25 scenarios on both and wants the same frames and files. The built-in keeper's own system tests were run
with this one in its place too, by hand: nothing in CI builds it.

A change to a frame, the spec or the spool changes both. `test/keeper-wire.test.ts` fails until `keeperProtocol` and
`PROTOCOL` in `helper.blood` move together, and a keeper refuses a version it does not speak, so an old program falls back.
A field only some turns need can stay out of it instead: `src/keeper/client.ts` then keeps those turns under the built-in one.

What a keeper keeps and deletes is no frame, so the same test also holds a fingerprint of the built-in keeper's rules for
it. It fails when they change, until `helper.blood` follows and names the new fingerprint above `PROTOCOL`.

## Differences

- It does not start OpenCode's own server beside its CLI (`steerServer`) nor stop a command Antigravity waits for
  (`leftover`), so those turns never run under it.
- A CLI ended by a signal is reported by that signal's name; one that cannot start gets its own wording. Nobody parses either.
- Told to stop, it exits 0 instead of 130.
- A log that something else removes or cuts short while it runs is not written again, and the thread is not told.
- Its process shows as `<path> <run> for <home>` instead of `notre keeper <run> for <home>`.

## Not proven

- On a Mac: a real CLI, macOS's own `ps` (a stand-in took its place), and memory over a day. The tests and scenarios were
  green on one ([what ran there](../../../plans/work/native-keeper.md#runs-on-a-mac-so-far)).
- Linux arm64 and Intel Mac builds. Windows is not covered.
- A week of real use. [plans/work/native-keeper.md](../../../plans/work/native-keeper.md) has what must happen before it can be the default.
