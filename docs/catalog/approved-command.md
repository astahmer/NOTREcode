---
readme: plugins/approved-command/README.md
---

An agent asks to restart one listed service on one of your machines; you see the machine, the exact command and the agent's reason, touch the fingerprint sensor on your Mac, and it runs once. It saves typing the administrator password and shows what will run first. Off by default.

## Use cases

1. **A restart without the password**: an agent that deployed a unit asks for the restart it needs, and one fingerprint approves exactly that command.
2. **See it before it runs**: the window names the machine, the numbered arguments and the agent's own words, and the helper prints what the command wrote.
3. **Nothing else can approve**: a phone may read a waiting request and refuse it, and no operation signs anything: only Touch ID on the Mac that holds the approver key does.
4. **Nothing left behind**: one command removes the helper, its units, its folder and itself on the machine, and another takes the window and its key off the Mac.

## Key settings

1. `approved-command.machines`: the machines a request may name, each with the ssh name it is reached by; `approvedCommand.prepare` saves one.
2. The list of services that may be restarted is not a setting here: it lives in the helper on each machine, where the installer put it.
