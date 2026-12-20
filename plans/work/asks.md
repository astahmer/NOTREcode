---
work: plan
id: wsasks01
workstream: rcjhw814
short: Asks
audience: internal
---
# Asks

A plan of the one repository workstream: every ask the 2026-12-07 audit found (outside the repository,
`research/lead-tools/owner-asks-audit-2026-12-07.md` §2), the state the audit gives, the message it came from and the commit when
one exists. Only the person closes or declines. Re-read 2026-12-13 01:15 on `main@origin` `16360c30`: a `built` ask whose
commit reached trunk is `landed` with that commit (`ask00001`, `ask00002`: `954da03ac8`; `ask00017`: `82fc651d26`;
`ask00031`: `8b3781c50e`); its old branch id stays in the history, not in the line.

- [ ] Open-where menu with a chevron beside each panel icon, and the header panel-icon column ^ask00001 state:landed seen:#43179 rev:954da03ac8 owner:agent
- [ ] Review panel TRASH to a GitHub-style view, syntax colour, and status meters off by default ^ask00002 state:landed seen:#43179 rev:954da03ac8 owner:agent
- [ ] The comment popover idea is loved but its layout feels weird ^ask00003 state:closed-by-owner seen:#42033 answer:#42067 rev:5676b538 owner:person reason:"all 3 already landed, tick its box for me this time"
- [ ] Reveal in Finder and open in editor from Files ^ask00004 state:landed seen:#42851 rev:ae2d2fb9c4 owner:agent
- [ ] An image link with a brace path hangs on Reading the image ^ask00005 state:answered seen:#42851 owner:agent
- [ ] Multiplayer comments on diffs and messages, and annotations by role ^ask00006 state:answered seen:#43179 owner:agent
- [ ] Enable flicker, About spacing, Tasks black flash and backlog item layout shift ^ask00007 state:answered owner:agent
- [ ] Discover Core filter, filters rehydrated from the URL, and the whole card as the link ^ask00008 state:landed rev:08a1cbc241 owner:agent
- [ ] A disabled plugin settings collapsed with Enable, and the filter field over the section list ^ask00009 state:decided owner:agent
- [ ] Wider or narrower Settings content ^ask00010 state:landed seen:#41828 rev:b898e968d6 owner:agent
- [ ] Compare dshfiles always-visible tools such as render HTML ^ask00011 state:answered seen:#41828 owner:agent
- [ ] Remember where each panel kind was last placed ^ask00012 state:closed-by-owner rev:13f8aad2c5 owner:person reason:"all 3 already landed, tick its box for me this time"
  - question: Where does a plain click open a panel?
  - option A: Where that panel kind was last placed, remembered per device, with a reset in the chevron
  - option B: At the view's declared default every time, with the chevron for the five places
  - option C: One shared last place for every panel kind, not per kind
  - recommended: A
  - decision: A by owner on 2026-12-08
- [ ] Round 33 questions: minimise the bottom panel, and a right split counts as docked right ^ask00013 state:closed-by-owner rev:754cfab312 owner:person reason:"all 3 already landed, tick its box for me this time"
  - question: What do the bottom panel's controls do?
  - option A: Keep the shipped Maximize/Restore and Hide (VS Code's Panel)
  - option B: Minimise to its strip, then a tab click restores it (JetBrains' stripe)
  - option C: Add VS Code's Maximize Panel Size on top
  - recommended: A
  - decision: A by owner on 2026-12-08
  - question: Does a split or a floating window on the right count as "docked right"?
  - option A: No: the right sidebar alone (VS Code's secondary side bar)
  - option B: Yes: a split or a float on the right counts too
  - recommended: A
  - decision: A by owner on 2026-12-08
- [ ] The status chip focuses the open panel ^ask00014 state:answered owner:agent
- [ ] Platform line: toolchain as its own built-in, distribution defaults, namespace owners, collision guard ^ask00015 state:answered owner:agent
- [ ] Landing checks under three minutes with a smarter affected-test selector ^ask00016 state:answered owner:agent
- [ ] Store every landing time and which checks ran ^ask00017 state:landed seen:#46451 rev:82fc651d26 owner:agent
- [ ] Turn learnings into deterministic fixes: lint rules, skills and rules ^ask00018 state:built rev:91969cc65dc4 owner:agent
- [ ] Config autosave versus draft, undo, and history with Revert ^ask00019 state:landed seen:#41679 rev:e8976d7889 owner:agent
- [ ] Ship less: runtime boots every built-in, web carries every screen, SDK and TUI tables for all operations ^ask00020 state:answered seen:#39298 owner:agent
- [ ] Registry sources from shadcn and tachimanga style URLs ^ask00021 state:answered seen:#39298 owner:agent
- [ ] Themes export, base on another, diff, previews, light and dark at 60 fps, and animated themes ^ask00022 state:answered seen:#39112 owner:agent
- [ ] Solo-first and multiplayer-first by profile, with minimal kept ^ask00023 state:answered seen:#39149 owner:agent
- [ ] Shell UI moves into slots ^ask00024 state:answered seen:#39298 owner:agent
- [ ] Chat bridge channels from a list, an agent profile per channel, and a links braindump channel ^ask00025 state:answered seen:#36081 owner:agent
- [ ] Chat bridge on Cloudflare live: owner to Discord mapping, relay, control from any host, no lock ^ask00026 state:answered owner:agent
- [ ] Secret sharing slice 2 with persistent grants ^ask00027 state:answered seen:#35034 owner:agent
- [ ] WebMCP native registration ^ask00028 state:decided seen:#38737 owner:person
  - question: Should the page register its tools natively on document.modelContext?
  - option A: No: `notre page` stays the page channel (nothing is registered by default, a native callback cannot authenticate a session, and the stub that registers refuses every call)
  - option B: Register natively as the README describes
  - option C: Both, plus a narrow page-tools-only bridge mode
  - recommended: A
  - decision: A by lead (owner delegation) on 2026-12-08
- [ ] Iroh as a share route ^ask00029 state:answered seen:#41679 owner:agent
- [ ] tsrs memory: newer tsrs, shared cache, project references ^ask00030 state:landed seen:#42728 rev:3938eaee12 owner:agent
- [ ] notre serve slow after a reboot, and slow one-shot commands ^ask00031 state:landed rev:8b3781c50e owner:agent
- [ ] Harnesses view, ordered account fallback, and the executor stopping on spent quota ^ask00032 state:landed seen:#46765 rev:b232fa6a4c owner:agent
- [ ] Progressive takeover, several workstream backends, a mocked share, and changelog quality ^ask00033 state:landed seen:#46765 rev:771cccb064 owner:person
  - question: Do we mock a share of the slow tests?
  - option A: No mocks; ship the scheduling queue, the >40 s file splits, boot-once-per-file and the template home, and a contract-checked fake runner only if the gate still exceeds 180 s
  - option B: Mock a percentage of the process-bound tests now
  - recommended: A
  - decision: A by owner on 2026-12-08
  - question: Which workstream tracker backend goes first?
  - option A: Linear first
  - option B: GitHub Issues first
  - option C: Both at once
  - recommended: A
  - decision: C by owner on 2026-12-08
- [ ] Memory actions as reviewed proposals plus archive, and DSH sessions live through a plugin ^ask00034 state:landed rev:1733d18f8f owner:agent
- [ ] flake.nix, remote branch cleanup, and deleting the branch on land ^ask00035 state:answered seen:#46765 owner:agent
- [ ] CLI harness threads versus t3code and dshfiles, and Discover grid sizes and list images ^ask00036 state:landed seen:#46935 rev:08a1cbc241 owner:agent
- [ ] Build ask00012: each panel kind remembers its last place per device, with a reset in the chevron ^ask00037 state:landed rev:13f8aad2c5 owner:agent
- [ ] A Copy / Run split button for CLI commands: run in the integrated terminal in the right folder, or in Ghostty, or copy ^ekhmzxqr state:open seen:#1797457002000
- [ ] Remove the result cache plugin, since it barely pays off ^f5t7tjn4 state:open seen:#1797466895000
- [ ] Move test:remote and the land queue onto the server fleet (SSH compute) if that is better long term ^y7d9an7r state:open seen:#1797466895000
- [ ] Prompt cache hit at least as good as dshfiles per model, benchmarked, root cause fixed ^t13bqr5w state:open seen:#1797467405000
- [ ] Add diri to the watchtower, compare its HMR and Claude driving with ours, and plan what to replicate ^hrwtabxj state:open seen:#1797467405000
- [ ] Finish the composition plan and the landing plan, build every plugin the same modern way, fix the outdated plugins create generator, and clear the tech debt ^d0k5ghrx state:open seen:#1797467405000
- [ ] Fix the four gaps: settings History with Revert, the decide callers list, budgets held runs, and past sessions ^s93rwe70 state:open seen:#1797467405000
- [ ] Watchtower scan of the last 60 days of releases across every watched repo, then compare, replicate the best and validate with the council ^6w79296t state:open seen:#1797469616000
- [ ] Keep the workstream current: clean the stale in-progress rows, and capture every owner ask and question consistently ^26mntgts state:open seen:#1797469616000
- [ ] Finished subagents stay listed on the thread row and the right cards, with an easy running-only view ^khhqaxvh state:open seen:#1797469616000
- [ ] Opening a new tab focuses its search, and views focus their first relevant input by default ^0s0c5y1k state:open seen:#1797469616000
- [ ] A custom rendering for mail tool calls such as mail:xxx ^nha0zz64 state:open seen:#1797469616000
- [ ] Enable the Discord chat bridge on channel 1578827168488628244 ^yw7faf5z state:open seen:#1797469616000
- [ ] A sync engine for the web client: a cache, diffs only, pagination, replicate-best from local.fm and Starboard ^n31anv3z state:open seen:#1797469616000
- [ ] Run serve --hot on the remote hosts too ^5qktndj4 state:open seen:#1797470769000
- [ ] Right floating cards for the workstream and the questions, and decide which other plugins should contribute one ^va68gz7d state:open seen:#1797508163000
- [ ] Make sure the serve OOM and CPU churn from whole-tree reads can never happen again ^rsp719ch state:open seen:#1797528030000
- [ ] Export the notre package types, in a dedicated package or from package.json, with isolated declarations, without publishing ^eg4c8fz9 state:open seen:#1797529578000
- [ ] The branch map parks everything even while threads and subagents are active ^vfhqzw67 state:open seen:#1797529578000
- [ ] Opening the subagent of a subthread does not work ^qqr0hvsg state:open seen:#1797529578000
- [ ] Branch map: explain the unclear display option, and show where main and main@origin sit ^2q31sjn6 state:open seen:#1797529578000
- [ ] Branch map: with the details drawer open, the map can still be dragged and zoomed behind it ^5rnmcjta state:open seen:#1797529578000
- [ ] Branch map: Fit with the parked branches hidden gives a useless view ^p3qsmrr8 state:open seen:#1797529578000
- [ ] Branch map: the drag bounds hide the full text of workspaces and bookmarks ^czgw8m72 state:open seen:#1797529578000
- [ ] Land or drop every branch older than two days ^ss5t731y state:open seen:#1797529578000
- [ ] Turn the last seven days of session learnings into actionable changes: AGENTS.md, skills, scripts or plugins ^f1rqamse state:open seen:#1797529578000
- [ ] List every owner question of the last seven days with its answer, deduplicated ^fvw57mhj state:open seen:#1797529578000
- [ ] Merge the six open GitHub pull requests into the landings ^gaba3zsd state:open seen:#1797529578000
- [ ] Keep a running notre process (mcp serve, keeper, supervisor) able to import its lazy chunks after installation update rebuilds dist several times, instead of failing with Cannot find module. ^kma5nhqt state:open seen:#1 reason:"owner message c88ef8f5 and 2a73e745"
- [ ] Fix the four reds on main: exposed-flag-descriptions 580>579, exposure-audiences, exposure-channels, replay no-projector. ^b1mdjjxf state:open seen:#2 reason:"owner message c88ef8f5 and 2a73e745"
