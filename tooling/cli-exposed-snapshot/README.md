# The shipped command table

`node --run regen -- --only cli-exposed` writes the generated commands of a default installation, so `notre --help` and a first read need no boot.

`compared.ts` lists the reads that start on their plan's plugins only. A read is listed when `apps/cli/bench/compared-reads.ts` got the same answer, with data in it, from those plugins and from every built-in.

To add a read: give it data in `apps/cli/bench/compared-reads-fixture.ts`, run `node apps/cli/bench/compared-reads.ts <operation>`, and when it prints the read under "Ready to list", add the id to `compared.ts` and regenerate. With no operation the command checks every read and fails when a listed one no longer passes: run it after a change to what a listed read calls.

A read that stores something of its own stays off the list. The command sees a write only under its scratch home, so read the implementation too: `fork.preview` works in the checkout `notre` runs from.
