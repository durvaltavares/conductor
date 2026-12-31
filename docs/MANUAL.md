# Conductor — user manual

How to run several Claude Code agents across several projects without losing track of them.

§0 covers installing, starting and stopping it. The rest is about *using* it. Why the code
is built the way it is, for anyone changing it: the decision records in [adr/](adr/).

---

## 0. Install, start, stop

### What you need

| | |
|---|---|
| **Node 22+** | Conductor uses Node's built-in `node:sqlite`, so there is no native build step. |
| **pnpm 10+** | The repository is a pnpm workspace. |
| **`claude`**, signed in | The Claude Code CLI. Every agent is a Claude Code session started through the Agent SDK, and it uses your credentials. If `claude` works in your terminal, agents will run. |
| *optional:* a GitHub Copilot login | Only to run agents on Copilot (§2, "Choose the engine"). `copilot login`, `gh auth login` or `GH_TOKEN` all work. |
| *optional:* an OpenRouter key | Only to run agents on OpenRouter. Set `OPENROUTER_API_KEY`, or add it in Settings (`s`). |

```bash
node -v && pnpm -v && claude --version
```

**What agents bring with them from Claude Code.** Conductor starts each agent with Claude
Code's normal settings, so an agent gets what `claude` would get in that folder:
- your user settings (`~/.claude/settings.json`);
- the project's `.claude/settings.json` and `.claude/settings.local.json`, read from the
  folder the agent works in, which is usually its worktree;
- `CLAUDE.md` files, your MCP servers, and your installed plugins and skills.

Conductor adds its own rules on top: the pills, the deny rules, read-only roles and the
budget. An agent's **persona** (§2) can add to Claude Code's system prompt, and can narrow
the skills it's offered to a list.

### Install

```bash
make install
```

This runs `pnpm install`, and also puts a **Conductor icon on your dock**: in the Dock on
macOS (`~/Applications/Conductor.app`), or in the Ubuntu dock's favourites. Clicking the
icon starts Conductor if it isn't running, then opens it. After the first install, the
icon is all you need. `make install DOCK=no` skips the icon, `make dock` adds it later,
and `make undock` takes it off.

### Start

```bash
make start      # starts the daemon and the web app, and waits until both answer
make browser    # opens the app
```

The app is at **`http://localhost:5173`**. Use `localhost`, not `127.0.0.1`. The web
server listens only on IPv6 loopback, so `http://127.0.0.1:5173` refuses the connection
and looks exactly like a crash.

`make start` runs two processes in the background:
- the **daemon**, on `127.0.0.1:7777`, which runs the agents and keeps the records;
- the **web app**, on `localhost:5173`, which is what you look at.

Their logs and process ids are in `.conductor/run/` in the checkout. `make logs` follows
both logs.

Before it starts anything, `make start` checks that `node_modules` is the install
`pnpm-lock.yaml` asks for. After a pull that adds a package it isn't, and `make start` says
**Dependencies are out of date** and starts nothing: run `make install`, then start again.
`CONDUCTOR_AUTO_INSTALL=1 make start` installs by itself instead.

For working on Conductor itself, `pnpm dev` runs both in the foreground instead. Its
daemon restarts whenever its code changes. The daemon `make start` runs doesn't restart
on its own.

### The first start asks where to keep your data

The first time, the page asks **Where should Conductor keep its data?** Answer **Allow**
to keep everything in `~/.conductor/`. Until you answer, the daemon writes nothing under
your home folder. §7 explains the choices, including bringing your history from an older
install.

### Check that it's working

```bash
make status
```

```
  daemon    up on 127.0.0.1:7777  pid 44703
            seq 412 · 1 browser client(s) · up 46s
  web       up on localhost:5173
            127.0.0.1 refuses — Vite is on ::1, use localhost

  projects  2
  jobs      2
  agents    4  (2 working, 1 blocked, 1 queued)
  blocked   1   <-- needs you
            web-ui · uiux · Bash · parked · 760s
  servers   1
  slots     3/7 live
  spend     $4.18 today
```

In the app, press **`d`** for Diagnostics. It shows the raw feed from the daemon. If a
screen ever looks wrong, this tells you whether the problem is the data or the display.
The **Traffic and activity** shortcut opens Metrics. Select a live range or enter a custom
start and end in local time. Use **Pause live** to freeze the chart and **Inspect** to read
an interval's counts. The provider filter applies to the provider charts. The Conductor
chart shows messages, reply events, tool starts, and requests across the fleet.
Click **agent slots** in the status bar to see which agents occupy slots and which are queued.

### Stop and restart

```bash
make stop       # stops both, and frees the ports if a process was left behind
make restart    # stop, then start
```

Stopping is safe at any time, even with agents working or waiting for you. §7 says what
happens to each of them.

**Restart after you pull or change Conductor's code.** The web app reloads itself. The
daemon keeps running the code it started with. **Diagnostics → Build** shows a warning
when the daemon is behind.

### Try it without spending anything

```bash
make fixture     # replays a recorded job, plus an agent on OpenRouter
make attention   # replays the attention queue: a parked request and a question
```

Each of these runs the web app on its own, with no daemon and no API cost. If Conductor
is already running on port 5173, the replay uses the next free port, `5174`, and its
terminal shows the address. They replay recorded data through the
same code as a live session, so what you see is real behaviour. Try clearing the queue in
`make attention` with only `⏎` and `⇥`.

If you want a repository to point real agents at, `bash fixtures/make-scratch-repo.sh`
makes a small one, with some uncommitted changes in it.

### Every make target

| | |
|---|---|
| `make start` / `make stop` / `make restart` | Start or stop the daemon and the web app. `start` and `restart` first check the install is current, and start nothing (stop nothing) when it isn't. |
| `make status` | What's running, plus jobs, agents, who's blocked, slots and today's spend. |
| `make browser` | Opens the app, or refuses if it isn't running. |
| `make logs` | Follows both logs. |
| `make fixture` / `make attention` | Recorded replays, with no daemon and no cost. |
| `make test` | Every test suite. |
| `make clean` | Stops everything, then deletes the database in `~/.conductor/` and the logs. Your settings and worktrees stay. |
| `make backup` / `make restore` | Back the database up now, or bring back the latest backup. `restore` refuses while the daemon runs: `make stop` first. |
| `make zip` | Zips the project as committed into `dist/`. |
| `make manual` | Opens this manual. |
| `make dock` / `make undock` | The dock icon, on or off. |

`make` on its own lists them.

### Where things are kept

| | |
|---|---|
| `~/.conductor/conductor.db` | Projects, jobs, agents, every transcript, open requests, your "allow always" rules and the day's spend. |
| `~/.conductor/backups/` | Backups of the database, `conductor-auto-<date>-<time>.db`, the last 10. |
| `~/.conductor/settings.json` | Settings, panel sizes, folds, open Files tabs and notification choices. They're the same in every browser. |
| `<repo>/.conductor/wt/<jobId>` | Each job's git worktree. These are ordinary worktrees. |
| `.conductor/run/` in the checkout | The daemon's and web app's logs and process ids. |

### Environment variables

You don't need any of these. Set them before `make start`.

| | |
|---|---|
| `CONDUCTOR_PORT` | The daemon's port. Default `7777`. |
| `CONDUCTOR_HOST` | The address the daemon listens on. Default `127.0.0.1`. Don't change it: listening only on this machine is Conductor's main protection. |
| `CONDUCTOR_TOKEN` | Makes the daemon require this token on every request. The web app sends it when `VITE_CONDUCTOR_TOKEN` is set to the same value: as an `Authorization: Bearer` header on HTTP requests, and as `?token=` on the feed and terminal sockets, since a browser cannot set a header on a WebSocket. |
| `CONDUCTOR_DATA` | Where the database and `settings.json` go. Default `~/.conductor`. |
| `CONDUCTOR_DB` | A database file to use instead, which also skips the first-start question. Settings then last only until the daemon stops. `:memory:` keeps nothing at all. |
| `CONDUCTOR_SLOTS` | How many agents run at once, when Settings hasn't said. Default `7`. |
| `CONDUCTOR_DEFER_AFTER_MS` | How long a request is held before it parks. Default `90000` (90 seconds). |
| `CONDUCTOR_QUESTION_DEFER_AFTER_MS` | The same for an agent's question. Unset by default: a question is held until you answer it. Set it to put questions aside after that many milliseconds. |
| `ANTHROPIC_BASE_URL` | Where Conductor asks which models are served. Agents use it too, through Claude Code. |
| `OPENROUTER_API_KEY` | The OpenRouter key. It wins over one saved in Settings, and is never shown, logged or stored. |
| `LOG_LEVEL` | How much the daemon logs. Default `info`. |

---

## 1. The idea

You start **jobs**. A job is one piece of work in one project, carried out by one
or more **agents** working in an isolated git worktree.

Agents run unattended until they hit something only you can decide — a shell
command that looks destructive, or a genuine question about what you want.
Then they stop and wait. Conductor's whole purpose is making sure you find out
quickly and can answer in seconds.

Three things are worth internalising before you start:

**Amber means you.** Every other colour is status: teal working, red broken,
green done, grey idle. Amber appears only when a human is required. If nothing is
amber, nothing needs you. This is the only signal the interface really has, so
it is never used for decoration.

**A flat sparkline means stuck, not idle.** The bars on each agent are real tool
calls per 15 seconds. A busy agent's bars move. Flat grey bars mean it has
stopped doing things — thinking, or wedged.

**Everything you see is derived from one event log.** Nothing in the UI is
guesswork, and nothing is optimistic: if a screen says an agent is blocked, the
daemon has confirmed it.

---

## 2. Your first job

Start Conductor (§0) and open `http://localhost:5173`: `make start` and then
`make browser`, or click its dock icon.

### Add a project

On **Fleet** (`1`), click **+ add project**, or the **+ add a project** tile. The form
asks for the new project's folders:

- **main folder**: where agents work, and where worktrees are cut from. Usually a
  git repository.
- **name**: optional. It defaults to the main folder's name.
- **referenced folders**: optional, as many as you like. Agents can read and edit
  these too, in place. Use them for a shared library, a docs repo or a spec folder the
  work depends on. **+ reference** or `⏎` adds one to the list, and **✕** takes it off.

**add project** sends it all at once. Every folder is checked first, so one typo refuses
the whole project rather than creating half of it. If a project already has that main
folder, nothing is added, and the form says so. That project's folders are on its card.

Spawn lists the projects you have to pick from; its **+ add a project on Fleet…** brings
you here. Folder fields complete as you type, so you don't have to type all of a path or
know it from memory:

| Key | |
|---|---|
| **`⇥`** | Complete. Fills in as far as the matches agree, like a shell. |
| **`↑` `↓`** | Move through the list. |
| **`⏎`** | On a highlighted folder, step into it. Otherwise, add the project (main folder) or the folder (referenced). |
| **`⎋`** | Close the list; again to cancel. |

`~` works, so `~/src/pro⇥` gets there in a few keystrokes. Folders that are git
repositories are marked **⑂ git** in the list, and once you've typed a real folder
the line underneath tells you whether it's a repo — which decides which git choice
you can use, so it's better to learn it here than at launch.

The list only ever shows **folders**, never files, and hides dotfolders until you
type the dot yourself.

Rules that matter:

- The directory must exist.
- For **new branch:** or **new branch per launch** it must be a **git repository**. If it
  isn't, you'll get `not a git repository` when you launch, and no job is created
  — nothing half-made to clean up.
- A non-git directory works with **default branch** — the `⚠ 1 · default branch` pill, which
  works in the folder as it is. You keep the file tree,
  the change badges and in-pane editing; what you lose is anything defined against
  a commit. The branch reads `(no git)`, every changed file counts as new, and
  there's nothing to revert to — so the badges tell you what an agent wrote, not
  how it differs from a known-good state. `git init` first if you want that.

### Describe the work

Give the stack its own **title** if you want a short label in Fleet and workspace lists.
The title is independent from the instruction below it, so it can stay useful even when
the instruction is long.

Write what you'd tell a colleague. Specific beats polite:

> Refresh tokens aren't rotated — a replayed token stays valid until expiry.
> Rotate on every exchange and revoke the ancestor chain. Tests first.

If the work is not ready to describe, tick **wait for instructions**. The stack is created
with its title but no initial instruction, and its agents remain queued instead of starting.
Send the first message from the stack or agent view when you are ready; that message becomes
the initial instruction and starts the waiting agent. If all agent slots are occupied, the
message waits in the normal queue until a slot opens.

### Choose which branch the agents work on

Step 3 is a git methodology, three choices:

| | |
|---|---|
| **1 · `⚠ default branch`** *(in the folder)* | The agents work in the project's own folder, on whatever is checked out there: normally the default branch (the Branches screen can set it and check it out), or no branch when the folder isn't a repo. Nothing is cut off from your own files, and there is nothing to revert to. The only choice that needs no git. |
| **2 · `⑂ new branch:`** *(a name you give)* | A separate worktree on the branch you name. A branch that exists is used as it is, with its commits; one that is only on origin gets a local branch that tracks `origin/<name>`, with origin's commits; a new one is cut from what the folder has checked out. Your folder and your other jobs are untouched. **A name field appears under the pills, and the launch waits until it has a name git accepts.** The field lists the project's branches as you type: local ones first, then those only on origin, marked **on origin**. The default branch and branches checked out somewhere are listed too, marked, because a launch on them is refused. You can still type a new name. |
| **3 · `⑂ new branch per launch`** *(default, recommended)* | A fresh git worktree at `<repo>/.conductor/wt/<jobId>` on a new branch `conductor/<jobId>`. Your own checkout is never touched. |

A "text input command" here means a launch from Spawn. A follow-up message to an agent stays on
its job's branch.

**What choice 2 refuses.** A name git does not take (a space, `..`, a leading `-`, `.lock` at the
end, `@{`, and so on) is a 400 with the reason. The project's **default branch** is refused, and so
is a branch **checked out somewhere already**: in another job's worktree, in a worktree of your own,
or in the project's folder. These are a 409, and the message says where. Nothing is made when a
launch is refused. A branch that exists is never reset: its commits are kept.

**A branch on origin.** Spawn does not fetch. A branch is "on origin" as of the last fetch (the
Branches screen's **fetch**), so a branch pushed since then is not listed, and naming it cuts a new
branch from what the folder has checked out. Fetch first.

**The setting.** **Settings → What Spawn starts from → git branch** offers the same three. If you
make choice 2 the default, Spawn opens on it with the name empty, and will not launch until you
give one. Spawn clears the name after a launch on it, because that branch is taken by the job you
just started.

One worktree per **job**, not per agent — agents in a job share it and are
coordinated, because worktree-per-agent would make merge conflicts the product.

If the project you picked in step 2 has no git in it, choices 2 and 3 are **struck
through** and `default branch` is selected for you, with a line saying which
folder and why. Both of the others create a branch, so there is nothing to argue
about — `git init` the folder and re-add it if you want them.

The older **branch in place** isolation (a new branch in your own checkout) is no longer offered in
Spawn. Jobs that were launched with it are unchanged.

### Choose who works on it

For new development jobs on Claude and Codex, choose a mode in **Spawn**. **Parallel** is the
initial default. **Settings → Launch defaults** lets you save a preference. Spawn follows a
project's saved single-agent role or persona until you choose a mode for that launch.

- **Fast** runs one developer with targeted tests on Claude Sonnet or Codex GPT-6.2 Sol.
- **Parallel** starts a lead developer in a new worktree at high effort, with up to three
  helpers on independent scopes. Claude uses Opus 5.5 for the lead and helpers. Codex uses
  GPT-6.3 Astra for the lead and GPT-6.2 Sol for its helpers. The lead integrates the work
  and runs shared checks once.
- **Thorough** runs an ordered developer, validator, reviewer, and scribe pipeline. The
  lead verifies the integrated result and runs the configured project checks.
- **Manual** opens the usual presets and saved setups.

The launch preview shows models, helper limits, and isolation. Each helper uses a fleet
slot and its own allowance. Choose a listed alternative if a model or the requested effort
is unavailable. The launch keeps your permissions, budgets, and When done choices.

| Preset | |
|---|---|
| **full build pipeline** | architect designs it, then developer builds it, validator tests what was built, reviewer judges it against the plan, and scribe records it, one after another. The reviewer and the scribe are also handed the architect's plan. The default preset in Manual. |
| **orchestrated pipeline** | the **orchestrator** starts developer, validator, reviewer and scribe one at a time, reads what each did, writes the next one's brief, sends work back when a review fails, and asks you when it is unsure. You choose the roles it may start. See "An orchestrated pipeline" below. |
| **bug fix** | debugger finds the root cause, developer fixes it. |
| **review only** | one reviewer. Judges a change; reports findings. |
| **analysis** | analyst explains how the code works, then scribe writes that into the project's docs. |
| **Analysis Only** | analyst explains how the code works, then scribe writes the findings down. |
| **one agent** | a single agent, no structure: a developer unless you pick another. Under its row in the plan, pick its role and persona; Spawn remembers the pick for the project, so its next one agent starts as that. A reading role or persona is read-only, as anywhere. |
| **custom…** | the agents you add yourself. One of them can orchestrate: see "An orchestrated pipeline" below. |

**Who waits for whom.** The plan under the presets lists the agents in the order they run, and
each row waits for the one above it. Move a row with its **↑ ↓** buttons (they work from the
keyboard) or by dragging its **⋮⋮** grip onto another row, and it waits for whatever is above
it in its new place. Under every row but the first, **waits for** has a box for each row above
it: tick several to wait for more than one (the reviewer in the full pipeline waits for three).
Moving a row keeps the ticks that still point above it and drops the rest, and a row that
waited only for the one above it keeps doing that. This is for this launch only. A job launched from a
preset you moved or ticked is labelled **<preset> (changed)**, not the preset's own name. It isn't
saved, and it doesn't turn the preset into a Custom setup. Click the preset again, or **↺ back
to** it in the plan, to put it back. An agent can only wait for one above it.

**custom…** opens an editor with one row per agent:
- Pick a **persona** for the row: it fills in the role name, brief and model, and brings
  its system prompt and skills. Its tool rules no longer change what the row runs with —
  only **write: false** does, pinning the row as a reading row (Amendment 147); the plan row
  then says so underneath, for example "reads only (reviewer): no file edits". A row named
  like a persona, such as the first `developer` row, runs as that persona, and its picker
  says so; pick **no persona** for a plain role.
- Give each row a role: keep the persona's or type your own, like `developer-api`. Two
  rows can share a persona.
- Optionally give it a brief of its own, on top of the job prompt; empty uses the
  persona's. Its model can be changed in the plan preview, for this launch only.
- Tick which agents above it it **waits for**. It's handed their conversations and the
  summary each handed off with, like any agent that waits. A new row waits for the one above it. Move a row with **↑ ↓** or by
  dragging its **⋮⋮**, as in the plan above; its ticks follow the same rule.
- **Remove** a row and the rows that waited for it are re-chained: one that waited for exactly the
  removed row now waits for the row that was above it (for no one, if the removed row was the
  first), and one that waited for it and others keeps the others.
- Tick **orchestrates** on a row to have it run a pipeline, as the **orchestrated pipeline**
  preset's orchestrator does: the roles it may start are listed under it in the plan, edited the
  same way, and saved with the setup. One row at a time: ticking one unticks the others. It is
  offered only on an engine that can start helpers.

**Personas** (Settings → **Personas**) are what each role is. Each one holds a name, a
description, a brief, a **system prompt** (added to Claude Code's own, not replacing it),
a default model, one tool rule — **write files**, on, off or the launch's choice — and
**skills** to preload. Shell, push, network and MCP are the launch's pills alone now,
whatever a persona stores for them (Amendment 147); only **write: false** still acts,
pinning the row as a reading role. With skills listed, the agent is offered only
those skills. The built-ins (architect, developer, validator, reviewer, scribe, debugger,
analyst) can be edited, and **reset** puts one back as it shipped; they can't be deleted.
Builder, documenter and uiux were built-ins until 6 Oct. An edit you made to builder is now
developer's, and one to documenter is now scribe's. A saved setup's row that used builder
or documenter runs as developer or scribe, and one that used uiux runs with no persona. **+ new persona** adds your own, which can be deleted. The **architect** designs before
anyone builds: it reads the code, weighs two or three options, picks one, and writes the
plan and an ADR in `docs/adr/` without changing source code. It runs on opus, may run
shell and write its documents, and never pushes. In a Custom setup, put a developer after
it (waiting for it), and the developer starts from its plan. Presets use the persona of
the same role for its system prompt and skills, and keep their own brief and model. A
persona with **write: off** reads only, and a reading role (reviewer, debugger, analyst,
auditor) never writes, whatever its persona says. When a persona or a reading role pins a row read-
only, the plan says so underneath: "reads only (reviewer): no file edits, read-only shell
only, no MCP, mode ask me." Editing a persona changes what new launches and saved setups
get, and what an agent already launched as it is told from its next run: its system prompt
and skills as Settings has them now (a reset built-in runs as it ships). Its model and tools
stay the agent's own. An agent launched as the builder or documenter is told what the
developer or scribe is now. A persona you delete, or one the agent's id no longer names,
leaves the agent with what it launched with, as does one whose system prompt is over 20,000
characters or that has more than 50 skills (Amendment 178). **Edit Agent** can override
instructions and skills independently for one agent. Each override stays in effect until
you choose **Use inherited instructions** or **Use inherited skills**. Clearing a field
saves an empty override. Only Claude can preload skills.

**What the built-in roles are told** (since 10 Oct, each has a system prompt; the text is in
Settings → **Personas**). Every one is a line of purpose, a few rules about *how* to work, and
a fixed ending, so what the next agent reads has the same shape every time:

| Role | Its job | Its reply ends with |
|---|---|---|
| architect | a design someone can build from: evidence with file and line, options and their cost, a decision, a plan | Context, Options, Decision, Consequences, Plan, Risks and open questions |
| developer | the smallest change that does the job, following the plan and the code around it, run through the project's typecheck and tests | Changed, How I checked, Departures from the plan, Left undone |
| validator | evidence: writes the missing tests, runs the whole suite, and **reports** a bug it finds rather than fixing it | Verdict, Checks, Failures, Not covered |
| reviewer | a verdict you can act on: what was asked first, then correctness and quality, findings ranked blocker, should fix or nit; changes no files | Verdict, Findings, What I checked |
| scribe | documentation that is true today: the code wins over the plan, citations kept; documentation only | Updated, Corrected, Not documented, and why |
| debugger | the root cause, proved in four steps (reproduce, isolate, cause, confirm); writes no fix | Symptom, Reproduction, Root cause, Evidence, Fix belongs at, Regression test, Confidence |
| analyst | a map you can check: starts from the entry points, cites file and line for every claim; changes no files | Overview, Map, Flows, Decisions encoded, Open questions, Not read |

Those headings are the **summary** an agent gives `hand_off` when others wait for it (see
"Handing off to the next agent"), and its last reply when none do. The developer does not
commit, push or rewrite history unless the job says to: its changes stay in the working
tree, where **Files** shows them and the agents after it read them, and you commit them from
**Branches** (**Commit…**). The reviewer's verdict is words in a reply; nothing waits for it or
stops on it. The tools of the built-ins are as they were, and only the architect says
anything about pushing (it never does). Their models changed on 14 Oct (Amendment 148): the
architect and the developer are on opus, the other five on sonnet. A stack's preset keeps its own brief, so the
system prompt is what reaches every stack. If you had edited a built-in, you keep your edit;
**reset** puts back the new text.

**Several agents on one role.** In the plan preview, each row's last picker reads
**1 agent**. Change it to **+ up to N helpers**, and that agent orchestrates:

- It's told it may start up to N helpers with a `start_helper` tool. It splits the work
  into parts that don't touch the same files, starts a helper for each, and ends its turn.
- Each helper is an agent in the same job and folder, with the orchestrator's model,
  permissions and per-agent budget. It takes a slot like any agent, and its lane sits
  under the orchestrator's (**↳ helper of developer**).
- While they work the orchestrator waits, **queued**, and gives its slot back. Once every
  helper has ended (a failed one counts, and it's told which), it starts again in its own
  session with what each one was told and said: its task, its replies and a line for each
  tool it called, within the same share of the model's window an agent in a stack is given
  (below). It can then check, combine, or start more.

The job's budget is the sum of its agents' budgets, so each helper adds one agent's budget. It
works as an agent's does: Needs You warns when the job passes it, and agents still to start
go ahead, however far past it is (§6).

**A new task clears the last one's helpers.** When you send a finished orchestrator a message
(typed, scheduled, or queued for when it's done), the helpers of its last task are removed first,
as **Remove** removes one, so their lanes leave the job. That happens only when every one of them
has ended and the orchestrator has already been told what each did: their whole conversations are
in its own transcript. One still going, one with a message of yours waiting, or one with a shell
of yours still running keeps them all. Its transcript says so, as one line at the end of its
last turn: *2 finished helpers removed: developer-api, reviewer-api*. A message that is refused
(its budget reached, its folder gone) and **re-run from here** remove none. The orchestrator's helper count and send-backs start again
from nothing, so a new task can use its whole allowance and the lane names (`developer-api`) are
free again. The project's spend keeps what they spent; the job's budget, as after any Remove,
counts only the agents it still has.

**Edit a launched agent.** Choose **Edit Agent** beside the **Reply** and **Terminal** tabs. Change the name,
role, persona, model, thinking effort, daily budget, instructions, skills, Guardrails
or When Done steps together. The agent keeps its conversation, job, worktree and
assignments. **Edit shared personas** opens Settings in another tab. Edits there
affect every agent that inherits that persona.

Review the changes to instructions, skills and permissions before saving. Selecting a
persona never adds its default grants. A reading role removes incompatible grants and
automatic steps. Once read-only, the agent needs a replacement to write. Guardrails
control what the agent can do on request. When Done controls automatic steps for
the job, including any steps enabled by another agent.

During work you can save live permissions, model, effort and budget changes here.
The editor reports when changes apply. Release permissions are checked on each request.
Provider tools refresh on the next turn. Name, role, persona and instruction changes
can be saved once the current turn ends. The provider stays with the conversation.
**Cancel** discards the draft. If settings changed elsewhere, reload and review the
latest values before trying again.

### Agent instructions and permissions

**Settings → Agent Instructions → Global operating principles** applies to every role,
provider and stack. Edit and save the text or restore the defaults. The next turn
uses the new guidance, including in an existing conversation. It leaves grants,
automatic steps and local role instructions in place.

Open **Edit Agent** from any bottom tab. **General** and **Behavior** cover identity,
model, interaction mode, effort and budget. **Guardrails** covers tool and network access.
**Release Permissions** controls requested operations. **Enable all** leaves production
deployment, project-wide access, interaction mode and **When Done** automation unchanged.
Below **Instructions and skills**, **Effective Permissions** explains restrictions and
offers **Check deployment access**. **Review Guardrails** opens this editor at Guardrails.

To see sync details, select the status beside **Edit Agent** on a Claude or Codex agent.
You can also focus it with Tab and press Enter. Escape closes the details.

| Status | Meaning |
|---|---|
| **Synced** (green) | The provider confirmed the current revision in this conversation. |
| **Pending refresh** (yellow) | The agent has new instructions, a queued refresh or no confirmed delivery yet. |
| **Out of sync** (red) | Conductor could not confirm delivery. Check the connection and provider login, then retry. |

The details show the current revision, the last confirmed revision and time, and which
settings changed. An older agent starts pending. Upgrading keeps its grants and work.
Conductor checks again at launch and resume, including wakes, helper runs and replies
to parked requests. Changes during a turn can be reported with the next Action.
The next run rebuilds the provider configuration. A refresh never interrupts a deployment.

**Refresh Agent Instructions** queues the current settings for the next run.
**Refresh All Agents** previews the Claude and Codex agents in the current project,
including their jobs. Review the count and names before confirming. A failed row can
be retried separately. Neither button sends a message, starts a paid turn, wakes a
paused agent or runs When Done. After a failed delivery, queue a refresh and check
the status again when you next have work for the agent. Check the command report
before retrying an earlier operation.

**Saved grants** show the switches you set. **Effective permissions** also account
for the role, helper restrictions, provider and scope. A configured tool may be
unavailable in a running session. A pending tool change takes effect when the provider
starts its next run. **Synced** confirms instruction delivery only. For example, an
agent with a deployment grant still needs a configured target and verification.
An environment grant applies only to its assigned Action and approved revisions.
The daemon checks current access again before protected operations. A previous
approval or denial in the conversation cannot grant access.

Claude and Codex can call `get_current_permissions` without arguments. It reads
the same status and prerequisites for the calling agent. It cannot claim an Action
or run a command. Commit uses existing write and tool access. **When Done** lists
automatic steps for the whole job, separately from commands you can request.

### Applying a saved stack edit

In Spawn, open a saved stack, edit its rows and save. **Future agents only** is
the default. **All linked agents** includes matching stack and row IDs across
projects. **Selected linked agents** lets you pick individual jobs and agents.
Check each proposed role, persona, brief and model change. Local overrides are
preserved. Any listed increase in access requires a separate checkbox for that
agent. Unchecked increases skip the agent. A read-only agent cannot become a writer.

Renaming keeps the links. Saving a new copy or recreating a deleted stack creates
new IDs. Conductor assigns older templates stable IDs at startup for future launches. Use
**Edit Agent** for older agents without a verified link. Names never establish
membership. Existing dependencies, helper rosters and assignments stay in place.
New dependencies and helper rosters apply on future launches. If a row is busy,
stale or incompatible, review it after the turn ends and save again. Other rows
can succeed independently. Updates to Conductor’s own rules apply with every choice.

**Rolling back.** Restore the previous persona or local instructions in Settings
or Edit Agent. To undo a stack edit, review the previous values for only the
affected agents, keeping any access you revoked turned off. Queue refresh and
verify the effective permissions on the next run. For a software rollback, stop
new work first, let running deployments settle, and back up the current database
and settings together. Check that the older build supports every restriction in
use before restarting agents. Keep agents paused if it cannot enforce a restriction.
Restoring old grants or replaying completed commands is unnecessary.

**Subagents (helpers).** The agent header shows the saved limit and model for future helpers.
Choose **Edit Agent** to change the agent model or its subagents. Under **Future helpers**,
set the limit to 0 to disable subagents or enter a positive limit to allow them. A blank
default model uses the agent's model. If you add roles, each role has its own model and
brief. Reorder the roles or remove all of them to return to a single default model.
Pause the lead or let its turn finish to change future helpers. Under **Existing helpers**,
edit individual models independently. Choose **Save changes** to apply your edits.

**An orchestrated pipeline.** The other presets fix the order before you launch and have each
agent judge its own work and hand it on (`hand_off`). **orchestrated pipeline** is the other
kind: the **orchestrator** is responsible for the pipeline through completion. Claude and ChatGPT
receive the orchestration instructions on the first turn and again on resume. An existing stack
can resume the same conversation and worktree with its current helper roles and models.

- **The roles it may start are listed under its row before you launch.** Unless you change
  them: developer, validator, reviewer and scribe, each on the tier its persona asks for
  (opus, sonnet, sonnet and sonnet). Change a role's **tier** with its picker, remove one
  with **×**, or add another (architect, debugger, analyst or a persona of your own) with
  **+ add a role…**. A persona whose model is an exact id rather than a tier (set in
  Settings → Personas) is listed on that id: the picker shows it above the tiers, and its helpers
  run on it. Pick a tier to change that for this launch; pick the id to go back to it. The tier
  under an exact id is sonnet, which sets how far down the orchestrator may ask on Claude.
  On **ChatGPT (Codex)** the lead defaults to **gpt-6.2-astra** and each worker to **gpt-6.2-sol**.
  Pick a different model for any role from the Codex catalog. The **↑** and **↓** controls set the
  starting order the lead sees. The lead may revisit a listed role after a failed check.
  It can start only the roles in the list. Select at least one helper role before launching or
  scheduling a pipeline. The list is for this launch only;
  choosing the preset again puts the default back. A Custom setup's row can orchestrate too
  (tick **orchestrates**): the same list goes under that row, and a saved setup keeps it.
- **How it works.** It plans the steps, delegates implementation to the Developer when configured,
  and follows with the configured validation and review roles. It starts one role at a time with `start_helper`,
  giving it a `role` and a `task` it writes in full. Each helper starts in the job's folder and receives
  the original job instruction and the brief. The brief includes acceptance criteria, earlier decisions,
  relevant files or diff, test commands and results, and outstanding issues. It ends its turn and waits,
  **queued**, giving its slot back. When the helper has ended it is woken with that helper's
  **whole conversation**: what it was told, what it said, and a line for each tool it called
  (the same text, within the same share of the window, as for an agent in a stack). It reads
  it before it decides whether the step is ready, and then writes the next brief. `list_helpers`
  shows current helper statuses and the occupied and free slots across all jobs. A failed, stopped or
  interrupted step goes back for correction or an owner decision in **Needs You**.
- **Each helper runs as its role.** It has that persona's system prompt (what the built-in roles
  are told, above) and skills as Settings has them when it starts, its role's tools and model, and its lane is named for the role and the work's
  name (`developer-api`, `reviewer`, …), under the orchestrator's. A reading role (reviewer,
  debugger, analyst, auditor) stays read-only: the write tools are denied outright, whatever the pills
  say. Codex uses its read-only sandbox for those roles. The Claude orchestrator may
  ask for a **cheaper tier** than the one listed for a step that is easy (`tier` on
  `start_helper`); a dearer one than you chose is refused.
- **Each piece of work has a name.** The orchestrator gives each new piece of work its own
  `name` on `start_helper` (`api`, `parser`, `w11-a1`); the role and the name together are that
  work's **lane** (the helper is named for both: `developer-api`). A new name is new work, so
  four developers on four pieces of work all start, as long as the helpers in all allow it.
- **It can send work back**, at most **twice per lane**. After a failed review it starts the
  developer again with the **same name** and a new brief that says what failed; that is the
  first send-back. The second is the last: one role with one name is started at most three
  times in all, and a fourth start is refused with a sentence that names the lane ("You have
  started the developer for “api” 3 times: …") and tells it to ask you with the question tool,
  which puts the question in **Needs You**. Another lane of the same role can still be sent back.
  Starts with no name are one lane together, so they keep the three starts they had. It also asks
  you, in the same way, whenever it is unsure: a choice that is yours, a result it cannot judge,
  a step that keeps failing.
- **Its helpers have no `hand_off`.** The orchestrator's own judgement of each result replaces
  it, so a helper is never **held** as "not handed off" and never waits in Needs You for you to
  hand off for it.
- **Cost.** Each helper takes a slot and one agent's budget, so the job's budget is the sum of
  its agents' budgets, as for helpers above. The launch allows the orchestrator as many helpers
  as the roles listed times three (four roles, twelve helpers) unless you choose another number:
  the head of the listed roles reads **may start up to [12 helpers in all]**, and the select goes
  from one per role up to **48**, for a plan of many lanes. Every start counts against it, new work
  and send-backs alike. It is for this launch, like the list; choosing the preset again puts the
  default back. The orchestrator wakes with a growing conversation each time and is the one
  agent to put on a strong model; a fixed stack costs less. If it misjudges a step the mistake
  runs through every step after it, where a fixed stack's agents each judge their own.
- **How it looks.** The orchestrator wears a **◆ orchestrator** mark and a heavier edge in plain
  ink, no status colour, in the plan, on its Project lane and Fleet card row (◆) and on its
  Agent tab (◆), and the ◆ on its row in the navigator. Only a stack of two or more agents has
  one. Take every role off the list and it is one agent: the plan says so, the mark and the
  helper cap are gone, and it launches as the full pipeline's architect on its own. A Custom
  row with every role taken off launches as the agent you made, plainly.
- **On Copilot or OpenRouter** every role runs on the launch's one model, with no tiers to
  choose between; the rest is the same.
- **Several stacks from one plan.** Beside the helpers, **stacks 1 2 3** launches that many
  orchestrated stacks at once, each its own job, worktree and branch, as wave 11's six jobs were
  launched by hand. Each is told its number by `{track}`: put it in the prompt ("Run track
  **{track}** of `docs/plans/wave-11-tracks.md`") and, if you name the branch, in its name
  (`w12/t{track}`). The launch waits until both are there, and won't run more than one stack on
  the folder's own branch. Under the prompt is each stack's first line with its number filled
  in; the budget line reads *3 stacks × $500 = $1,500*, and the button **launch 3 stacks**.
  Each orchestrator takes a slot, so stacks beyond the free slots wait for one, and the
  control says so. The daemon checks every stack before it makes any: a bad model, a missing
  prompt or two stacks naming one branch start none. A stack git still refuses (its branch
  checked out elsewhere) is listed as **not started** with git's reason, and the others run.
  The most one launch may start is **stacks one orchestrated launch may start** on Settings →
  Agents, 1 to 6, 3 by default. How the stacks' work comes back together is the plan's to say
  (a merge lock, as `wave-11-tracks.md` §0): Spawn doesn't read the plan.

Each row gets its model in the plan preview, like the presets. Each role can appear only
once, and a role that only reads (`reviewer`, `analyst`, …) stays read-only here too. Name
the setup and **save** it, and it appears beside the presets, in every browser; a row that
orchestrates is saved with the roles listed under it. A saved stack has **✎**, and **F2** on
its focused name does the same: type the new name and press **Enter**, or **Escape** to
cancel. The rows and model choices stay with it. **✕** then **forget it** removes a saved one.

**analysis is not review under another name.** A reviewer judges a change and
answers "is this right" — there's a diff, and the output is findings. An analyst is
pointed at code nobody has read yet and answers "how does this work" — no diff, and
the output is a map. Use it on a codebase you've inherited.

The analyst writes nothing. The **scribe** waits for it, is handed its report, and
writes it into the project's documentation: the README, `docs/`, and any architecture or
decision records. So the map outlives the job. The scribe **does write files**, and
it's told to change documentation only. That limit is its brief, not its tools: there's
no tool that can edit `README.md` but not `index.ts`. Check its diff like any other
change. With worktree isolation, the docs land in the job's worktree, not in your
checkout, until you take them.

**The model** is chosen per role by the preset — opus for the roles that design and build
(the architect, the orchestrator and the developer), sonnet for every other role (validator,
reviewer, scribe, debugger, analyst; Amendment 148) — and that's the default. Each row of the plan preview
has its own model picker showing the **exact model id** that role will get, such as
`us.anthropic.claude-opus-5-5`. Change a row to give that role a different model: opus
for the reviewer of a risky change and a cheaper model for the scribe, say. Hover a row to see the tier its
preset gave it.

The **model** picker above the plan sets every row at once. It shows that model while
every row is on it, and `per role` otherwise. Choosing `per role` puts every row back on
its preset's tier. Switching preset keeps a model you gave every row, and drops the
per-row picks.

The list is what your model API serves right now. Conductor asks it (`GET /v1/models` on
`ANTHROPIC_BASE_URL`), and uses Claude Code for the display names. Claude models come
first. Models that aren't Claude are listed under **Other models · may not handle Claude
Code's tools**. They're served, but an agent needs tool calls that work the way Claude's
do, so try one on something small first. `↻` asks again; otherwise the list is kept for
ten minutes.

An agent keeps the exact id it was launched with, never a nickname like `opus`, so the
model can't change under it when your settings do. The preset's `opus` is turned into an
id at launch. If your API serves no model for a tier (no haiku, say), the plan preview
row says `haiku · not served`, and launch waits until you pick a model in that row.

If the model API can't be asked, the list comes from Claude Code instead, with a note
saying so. That's what your settings name, not what's served, so it can include models
that will fail.

You'll see the agent plan before launching — which agents run in parallel and which
wait on others. A `reviewer` typically sits queued until `developer` and `validator`
both finish, and starts itself.

An agent that waited is told what the ones before it said. Its first message is the job
prompt, then each earlier agent's whole conversation under its role (what you told it, what it
replied, and a line for each tool it called, though not what the tools returned), then its own
brief. So the developer in **bug fix** starts with the cause the debugger reported, and the
reviewer in the full pipeline starts with what the architect, developer and validator
concluded. It is sent once, at launch. You can read exactly what the agent was told as the
first turn of its transcript.

The agents further up are passed on too, by their summaries. In a chain architect → developer →
scribe, the scribe hears the developer whole and the architect's summary under **[architect, via
developer]**, though it waits only for the developer. Each one further up is there once, however
many paths lead to it, and the furthest comes first. Only what it said when it handed off goes
on: one that never handed off, or that you ran it without, is left out. These summaries share the amount below with the
conversations, so when there isn't room one is cut, and a line says how much of it was left out.
**↻ re-run after this** (below) tells an agent the same. The files come the other way: every agent in a job works in the
same folder, so what an earlier agent changed is already there.

How much of it is passed on is about a quarter of the next agent's model's context window,
shared between the agents it waited for. The window is the real one when the engine says what
it is (OpenRouter's, Copilot's, a Claude gateway's when it reports one, and for Claude the
window each finished run reports, which wins over a list's); when it doesn't, Conductor
assumes a small one, so an unknown model is given less rather than more. The
amount is counted in characters, at about three to a token: it is an estimate, not a count.
Over it, the oldest goes first and the last reply is always whole. When the agent waits for
several that were each given the same earlier text (three agents that share a parent), that
text is passed on once, and a line says where it went. The windows are kept across a restart
of the daemon, so a resumed stack uses the real ones at once.

Roles that only read — reviewer, debugger, analyst, and auditor (from older analysis
jobs) — are marked
**read-only** in that plan, and it's enforced rather than advertised: the file-writing
tools are denied outright for them, so they stay read-only even if you've set the
autonomy pills wide open, and even if you approve a prompt. They can still run shell
commands — an analyst that can't run `git log` can't tell you how the code got this
way. Since 14 Oct (Amendment 148) the read-only ones run without asking, whatever the shell
pill says: `git status`, `git diff`, `git log`, `git show`, `git blame`, `grep`, `cat`,
`head`, `tail`, `ls`, `wc`, `diff`, `stat` and `pwd`, alone or piped into each other.
`--output` on `git diff`, `log` or `show` is refused, since it writes a file. Every other
command still stops and asks, and so does one of those that writes into a file with `>`.
`sed`, `find`, `rg`, `sort` and the rest are left off on purpose: each has an option that
writes or runs something else (`sed -n '1w f'`, `find -delete`, `rg --pre`, `sort -o`), and
running the tests can write build output. Claude Code itself still lets their plain forms
through. What Claude Code double-checks (a `for` loop, `$VARIABLES`, `cd` into another folder
before `git`) still asks.

### Choose the engine

Under the presets, **engine** chooses what the launch's agents run on. Every agent in one
launch runs on the same engine, and an agent keeps its engine for life.

| Engine | Runs on | Needs |
|---|---|---|
| **Claude** | Claude Code, through the Agent SDK. The default, and everything else in this manual. | `claude`, signed in |
| **Copilot** | GitHub Copilot, through `@github/copilot-sdk`, with Copilot's models. | A Copilot login |
| **OpenRouter** | OpenRouter's models, through the same Copilot SDK, with your key. No GitHub login is needed. | An OpenRouter key |

An engine that can't start agents is struck through, and the line under it says why: no
login, or no key. Settings (`s`) → **Providers** says whether Copilot sees a login, and
takes the OpenRouter key: paste it and **save**, or **clear** it. Once saved, the key is
never shown again. It is kept in `~/.conductor/secrets.json`, readable only by you, and
never in `settings.json`. `OPENROUTER_API_KEY` in the daemon's environment wins over it.

On Copilot or OpenRouter, **model** is one id for every agent in the launch, such as
`anthropic/claude-sonnet-4.5`. The picker lists what the engine offers. If the engine
cannot return a list, it becomes a field where you can type an id; an id the engine
doesn't list is refused at launch.

These agents work like Claude ones: the same transcript, the same Needs you and the same
deny rules. Conductor itself refuses a tool on an agent's deny list, on every engine, even
under **bypass permissions**. Their badge on Fleet cards, Project lanes and the Agent
screen names the engine, and the lettered square beside each agent's dot names who made its
model, such as **O** for OpenAI's `gpt-5` on Copilot (§4). Some things are different:

- **Budgets are in tokens, not dollars.** Neither engine reports what a run cost, and
  Conductor won't estimate it. The budget pill reads **budget per agent per day 5M tokens**
  and counts input plus output tokens, per day. Like a dollar budget it warns at that figure and
  stops nothing (§6). The agent's details, its lane and its
  composer show its tokens, today and in total, where a Claude agent's show dollars.
  Today's spend in the status bar counts dollars. A project shows its tokens beside its dollars.
  Each engine's month, in tokens, is in Metrics' **By provider** table,
  against its own monthly budget if you set one in Settings. OpenRouter still bills you, so
  watch its dashboard.
- **No plan mode.** **plan first** is hidden, and a preset that plans first asks you
  instead.
- **A request they wait on doesn't survive a daemon restart.** Conductor holds the request
  while you decide, with no time limit. A Claude agent parks it and picks it up later,
  but these engines can't. If the daemon stops first, the request shows as **expired**,
  and the agent carries on without it.

### Choose how much rope

**First, how the agents interact with you** — one choice for the whole launch:
**ask me** (every edit and every command the pills don't allow waits for you),
**auto-accept edits** (the default: edits go ahead, commands still ask), **plan first**
(it plans and changes nothing until you approve), **auto** (Claude Code decides what's
worth asking), or **⚠ bypass permissions**, which says plainly that nothing will ask you
and nothing will reach Needs You. The pills below still decide the tool rules in every
mode, so deny rules for git push and the Web tools hold even under bypass, and a reading role stays
read-only whatever you pick — a persona's **write: off** pins a row the same way, and the
plan says so underneath it. The default is in **Settings** → launch defaults, and a
running agent's mode can still be changed in **Edit Agent**.
In **Spawn** and **Edit Agent**, **Guardrails** comes before **When Done**.
Guardrails set permissions. The five finish steps run independently when the job finishes.
Scroll inside the editor to reach each section. Save changes and Cancel stay at the bottom.

For **Codex**, select **Bash** or **Write** to jump to **Interaction mode**. A read-only agent stays
read-only. Launch a new agent to edit files. In either workspace mode, **Shell network** allows
outbound connections from commands. It does not control web search. Codex offers no separate
Web or MCP switch here. With **Full access, no prompts**, shell commands can reach the network
and push or deploy outside Conductor’s release controls. Conductor still checks its own tools.
The GitHub switch also enables reads. Without a writable job branch in its own worktree, only
reads are available through those GitHub tools.

**Custom Git tags.** Ask a Codex lead to tag an existing commit in its project.
For example, “Tag commit 9b33bc21 as releases/2026.12 and verify it on GitHub.”
The lead resolves the full commit SHA and uses `github_publish_tag` with
`mode` (`preview`, `publish` or `verify`), `tag`, `commit` and an optional
annotation in `message`. No Workflow package is needed. Names such as `v1.2.3`,
`production-2026-12-30` and `releases/東京+42` follow Git's tag naming rules.
Supply the name without a `refs/tags/` prefix.

The lead needs GitHub access, Allow Commit, Allow GitHub Push and Allow
Project-Wide Releases. The commit must be on a known GitHub branch. Conductor
checks the source and default branch for unreviewed Actions workflows, creates
only a new annotated tag, verifies the remote tag object and commit, and
installs the verified tag locally. Existing tags and conflicting names stop
creation. Verification can recover a missing local tag without pushing.

**Workflow DEV, US and AU release tags.** On a Codex job with RailPod/Automation as its project
and RailPod/Dashboard as its only additional folder, the lead can use
`github_publish_workflow_tags`. The GitHub switch, Allow Commit, Allow GitHub Push
and Allow Project-Wide Releases must be on. Conductor uses the Automation GitHub
CLI identity for both repositories. It checks the pinned master and development
heads, repository identities and write access. Publication works without
a GitHub tag ruleset. Conductor never replaces an existing tag. GitHub still
enforces any configured rules. Without protection, other users with sufficient
access could later move or delete a tag. Conductor leaves repository settings
and permissions unchanged.

Supply the reviewed tag, the SHA-256 of `build-manifest.json` as `manifestSha256`,
and a mode. For `WF-DEV-20261230-RELEASE-08`, the manifest is in
`~/Downloads/workflow-dev-08/`. Its bundle digest selects the frozen directory
under `~/.local/share/workflow-release/review/`. The publisher accepts the
reviewed manual-dispatch workflow only. A new or changed workflow in the
snapshots or on either default branch stops publication.

To use a custom name for a pair, set `tag` to the name to create in both
repositories and `reviewTag` to the original release identifier from the
manifest. For example, `tag` can be `v1.2.3` while `reviewTag` is
`WF-US-20261230-RELEASE-09`. Omit `reviewTag` to use the original name.
The package determines the destination. A conflicting Workflow region prefix
is rejected. Naming a tag does not change the deployment inventory.

For `WF-US-20261230-RELEASE-09`, use the manifest in
`~/Downloads/workflow-us-09/`. Keep `automation-us-09.patch` beside it.
The US review must identify `workflow` and its inventory must match
`workflow.rail-pod.com`, the production selector and four workers. Conductor
checks the 31 runtime entries and verifies the frozen Automation files against
the pinned source and reviewed patch in an isolated Git index. It never
applies the patch to either checkout. DEV starts at release 08, US and AU at 09.

For `WF-AU-20261231-RELEASE-09`, keep the manifest and `automation-au-09.patch`
in `~/Downloads/workflow-au-09/`. The AU review targets `workflow-au` on
`workflow.au.rail-pod.com` in `ap-southeast-2` with the Australia selector,
two workers and 29 runtime entries.

- `preview` checks the inputs and available tag names and reports the target, host and both trees
  without changing either repository.
- `publish` creates a parentless commit per frozen file index, including executable
  modes, and pushes one new annotated tag per repository. It verifies both remote
  tag objects and peeled commits, installs the verified tags locally without
  changing branches, and returns both pairs of IDs.
- `verify` checks an existing pair against the review and installs missing local
  tags without pushing. No mode replaces a tag. The two pushes are separate.
  If one fails, inspect both origins before proceeding. A single published tag
  stays in place and blocks a repeat publication.

Publishing tags does not update the release inventory, run a deployment or
dispatch GitHub Actions. Request tag publication separately from a branch release.

**Workflow deployments.** Ask the Automation lead to deploy to DEV, US or AU
in ordinary chat. The lead needs deployment permission. No Action or separate
environment grant is needed. You can include Git operations in the same request.
Conductor checks the permissions for each requested step and honors exclusions.

Name a release, ask for the release marked `intended` in the selected inventory,
or supply both Automation and Dashboard commit IDs. Conductor never fills in
a missing commit from the latest branch. The SSH launcher fetches the selected
commits into separate temporary checkouts. Matching tags, deployment checksums,
automatic backups and recovery of earlier attempts are no longer required.
Existing backups and separately requested recovery remain available.

Each deployment request gets a new receipt, even for the same release. Requests
to the same host wait in order. Status checks only read the receipt. After a
restart Conductor follows an existing process and verifies its outcome without
repeating the deployment. The report lists requested and observed destinations,
both commits, worker and queue coverage, database clients, HTTPS and canary
results. A failed verification is shown separately from a failed deployment.

For **Claude**, the switches below control individual tools.

**What Bash covers.** Claude Code double-checks some shell commands
whatever you've allowed: a `cd` before a `git` command (another folder's git hooks could
run), commands with `$VARIABLES` or `$(…)`, cloning. With the pill on, Conductor answers
those for you, so they never reach Needs you. The deny rules still hold (no push unless
allowed), and a reading role never gets unattended shell: only its read-only commands run
without asking (above), and Conductor doesn't answer the double-checked ones for it. **Allow MCP tools** does the
same for your MCP servers' tools (Jira, Lucid, Obsidian…), which no other pill covers;
it's off by default, and a reading role never gets it, since some of those tools change
things outside the folder. Both are in a running agent's guardrails too.

Shell has run unattended by default since 16 Oct 2026. Agents launched before then were
given it once, when the daemon first started after the update: every agent but a reading
one (a reviewer, debugger, analyst or auditor, a helper started as one, or a persona with
**write: off**), and the roles an orchestrator will start its helpers as, the same way. One
whose shell was denied outright kept that, and `git push` stayed denied where it was. From
then on its guardrails are what it has: switch shell off on one and it stays off.

**Allow all session** on a request now works even when Claude Code offers no rule of its
own, which it doesn't for the commands it double-checks. It allows that exact command
from then on, for the project; a different command still asks.

| | |
|---|---|
| **Bash** | On by default: every agent but a reading role runs shell commands without asking. Off means every shell command waits for you. |
| **Write** | Off blocks the file editing tools even under bypass. When on, Interaction mode controls prompts. |
| **Web** | Off blocks WebFetch and WebSearch. Shell commands have their own rules. |
| **MCP tools** | On allows MCP tools unattended. When off, Interaction mode applies. |
| **Allow GitHub Push by Agents** | Off adds a deny rule on `git push` that survives every mode. |
| **WHEN DONE, CONDUCTOR WILL →** commit · test · merge · push · clean up | Five steps a job on a branch of its own does by itself once it is done, each off by default; see "When a job finishes" (§3). **commit** commits what's left uncommitted; **test** runs the project's test command (set on its Fleet card's **Edit**: greyed, **set a test command on the project's Edit first**, until it has one); **merge** merges into the target only when the merge is clean; **push** pushes, never force-pushing; **clean up** removes the folder and the branch once merged, never an unmerged branch and never the agent. In Spawn they are greyed for **in place** (**main**), which makes no folder of its own, and on the Agent screen for any job without a worktree of its own. |
| **⏱ budget per agent per day $** | What each agent may spend **per day**, $25 by default: it counts what the agent spends today and starts again at zero at midnight, your machine's. Leave it empty for no limit. Past it the agent keeps working and Needs You warns; nothing stops it, however far past it goes. See §6. |

In Spawn and on a running agent, **✓ enable all** turns on available tool permissions and the
available commit, merge, push and safe cleanup grants. It leaves **Allow Project-Wide Releases**,
**Allow Production Deployments by Agents**, the interaction mode and **When Done** unchanged.
See “Agent commands” for how each grant works.

Claude’s **auto-accept edits** mode only applies to edits allowed by **Write**.

Separately, **effort** — `low` · `medium` · `high` · `xhigh` · `max` — is how hard the
model thinks, not what it's allowed to do, which is why it has its own row. `high` is the
default. You can change it per agent after launch from the Agent screen (`4`); like the
permission mode, it applies from that agent's **next** run. Where the engine's model list says
which efforts a model takes (Copilot does), Spawn and the Agent screen offer only those; where it
says nothing (Claude, OpenRouter, an id you typed), all five. Pick a model that doesn't take the
effort you chose and it moves to the nearest one the model does, the lower of two as close, and
the line under it says so: **gpt-5-mini doesn't take effort max, so it is high.** An effort that
reaches a Copilot model some other way (a saved default, a helper an orchestrator starts) and
isn't one it takes is not sent: the model thinks at its own default, and the transcript says so
in one line.

See §5. The default is a reasonable middle: edits auto-accepted inside the
worktree, shell commands run without asking (a reading role's only its read-only ones),
`git push` denied, no network.

### Launch

Press **`1`** for **Fleet** to watch. The job appears with its agents; the
sparklines start moving.

### Repeat it on a rule

**repeat…**, beside **launch**, saves the launch you have set up to run again on a
rule, until you cancel it: **every day at** a time, **these weekdays at** a time (pick
the days), or **every N hours** (1 to 168). Give it a name (it starts as the title, or
the prompt's first line), pick the rule, and **save schedule**. The line beside the rule
says it in words and when it next runs: *every weekday at 09:00 · next 12 Nov 09:00*.

What is saved is exactly what **launch** would send: the project, the prompt, the agents
and their autonomy, where it runs and its budget. Each run is a **new job** from it,
starting fresh, named for the schedule and the time (*Nightly tests · 12 Nov 09:00*); a
setup on a named branch runs each time on that name and the time
(*nightly-20261112-0900*). Times are your computer's clock, so 09:00 stays 09:00 when the
clocks change.

- **If the last run is still going** when the next is due, that run is **skipped**, never
  run beside it. Its row says *skipped 09:00: the last run was still going*.
- **If Conductor was off** when runs were due, it runs **once** when it next starts, not
  once for each time it missed.
- While **Pause all** holds, nothing launches; a run that came due launches once when the
  pause ends.
- A schedule repeats **one stack**: with several, repeat… says to set stacks to 1. A job
  that waits for instructions can't be repeated, as it would wait each time.

The schedule is listed on the project's screen (**`2`**), under **Repeating**, and with
every other on the **Repeating** screen (**`r`**): see [The screens](#4-the-screens). Each
schedule has **▶ run now**, which runs it once at once and leaves its next time where it
was (a job is still skipped while its last run goes), and **edit**, which changes its name,
its rule and its prompt (or a message's text) in place. A schedule runs one at a time: press
**▶ run now** while it is already being run, by its clock or from another tab, and nothing
more runs; it says *Skipped: it is being run now.* Run now during **Pause all** makes the job
and says *started: waits for Pause all to end*; it starts when the pause does.

### Repeat a job you ran

**⟳ repeat…** on a job, on its header on the Project screen (`2`) and on its Fleet card,
saves a job like it to run on a rule: a name (it starts as the job's name, or its prompt's
first line), its prompt, to keep or change, and the rule. Each run is a new job with that
job's setup (the project, the agents and their autonomy, where it runs and its budget) and
this prompt, as if you had launched it from Spawn then; the rules above apply. Conductor
keeps each job's setup from when it is launched, so a job launched before it did can't be
repeated: its button is shut and says *this job was launched before Conductor kept its
setup; set it up in Spawn and use repeat…*. The Repeating screen's **+ new** → **a job like
one you ran** does the same from a list of the project's jobs, newest first. Once saved, the
form says *Saved: next 13 Nov 09:00. It is on the Repeating screen.*, with **close**.

### Add an agent to a running job

A job doesn't have to stay the stack you launched. On the Project screen (`2`), each job's
header has **+ agent**. It opens one row, the same one Spawn's Custom setup uses: a role, a
persona, a brief, and **waits for**, which lists this job's agents (not helpers, and not one
that was stopped). Under it:

- **also feeds**: the job's agents that haven't started yet. Tick one and it waits for the new
  agent too, which puts the new one in the middle. Add a tester that waits for the developer
  and feeds the reviewer, and the reviewer now hears the tester as well.
- **model**: the model picker on Claude, a model id on another engine.
- **budget**: the new agent's own budget, in dollars, or in tokens on an engine that reports no
  dollars. It is required, as on Spawn, and the job's budget grows by it.

It runs on the job's engine, with the job's permissions (taken from an agent in it that
writes, or reads, as this one will). Its persona's tool rules don't change that, apart
from **write: off** (Amendment 147): a reading role, or a reading persona, is kept
read-only regardless. Change its permissions afterwards in its inspector, as for any
agent.

**+ add** checks it first and says what's wrong: a role already in the job, a loop (it would
wait for an agent that waits for it), feeding an agent that has already started, or no cap.
Adding to a finished job opens it again. The agent starts as soon as what it waits for is done
and a slot is free.

### Handing off to the next agent

An agent that others wait for hands off by saying so. It is given a `hand_off` tool (Claude over
Conductor's tool endpoint, Copilot and OpenRouter in-process, like `start_helper`) and told to
call it when it is done, with a **summary** of what the next agents need. The agents after it
start once its turn ends, and are told that summary first, above the whole conversation they
are given. The last agent in a chain has nobody to hand off to: it has no tool, and finishes
**done** as before.

**A summary short of its headings is kept, and the agent is told.** The headings are the ones in
bold on the "End with:" line of the system prompt the agent was launched with (a built-in's are
in the table under "Choose who works on it"; an edited persona's are its own). Each must open a line
of the summary: as a Markdown heading (`## Plan`), in bold or italic (`**Plan**`, `- **Plan:**`),
or plain with a colon or on a line of its own (`Plan:`). The same word opening a sentence
("Plan to …") or inside one doesn't count, nor does another name for it (**Departures** for
**Departures from the plan**). If one is missing, the summary is still saved and the agents after
it still start with it, but `hand_off` answers *Handed off, but your summary has no heading for
Plan. It is saved …* and asks the agent to call it again with the whole summary, which replaces
the first. A prompt with no "End with:" line, or nothing bold on it, has no headings, and nothing
is checked.

If its turn ends **without** calling it, nothing after it starts. It stays **done**, and Needs
You shows **Not handed off**: *architect stopped without handing off, so the agents after it
have not started*, with the agents waiting listed.

- **hand off** opens the summary for editing, filled in with the agent's last reply. Change it
  to say what the next agents need, and **hand off with this** sends exactly that text; they
  start. Putting it away (**dismiss**) leaves them waiting. If what is in the box has no
  heading for one of the agent's headings, the box says so under it (*missing: Plan*); it is a
  warning, and **hand off with this** still sends it.
- **Reply to it instead**, in the box on the card: the agent works again, and hands off when
  it is done.
- The hold is kept if the daemon restarts. The job stays working while one is held.
- **Fleet and the Project screen show it too.** The agent's row on its project's card on Fleet,
  and its lane on the Project screen, have an amber **not handed off** chip: *hand off in Needs
  You →*. It opens that card in Needs You. If you dismissed the card, the chip says *open the
  agent* instead, where a reply works it again and it hands off when it is done. The chip goes
  once it has handed off or nothing is left waiting for it.
- An agent that **a restart interrupted** is told that anything it had running in the background
  was stopped with it. If it still ends its turn without handing off, Conductor asks it once to
  hand off, in the same session, before it comes to you. If it ends without handing off again,
  you get the card as above.

An agent you write to after it has finished is a new run. If the agents after it have all run
already, nothing is held, and **↻ re-run after this** (below) works as before. Re-run asks each
agent that has agents after it to hand off again, since its old summary was about the old plan;
if it doesn't, it is held the same way. **↻ re-run after this** on an agent that is held is
greyed out, with the reason as its hover text (*architect stopped without handing off, so the
agents after it haven't started. Hand it off in Needs You first.*): none of them has started, so
there is nothing to run again. Hand it off first.

### Run the agents after one again

You can talk to an agent after it has finished: ask the architect to change the plan, and it
answers. The agents after it were given the old plan. **↻ re-run after this**, in the Agent
screen's header, starts them again with the new one. It is there only when the agent has
agents after it, and it is manual on purpose, so a conversation with the architect doesn't
re-run the whole stack on every message.

The first press says what it will do, in a banner under the header, and a second commits:

- **Who.** Everything after it, however far down: the agents that wait for it, and the ones
  that wait for those. They go in order. An agent starts again only once the agents it waits
  for are done again, and it hears their new replies.
- **In their own conversations.** Each agent goes back into the session it had, told that its
  input changed and what the agents before it said last. It isn't a fresh start.
- **Running ones are stopped first.** An agent after it that is still working has an out of
  date input, so it is stopped (its conversation is kept), then resumed like the rest. A
  question it was waiting on you for is cancelled, and a helper it has working is stopped
  too.
- **The folder is left alone.** Nothing is reset or cleaned up. The agents see what is
  there and fix what no longer fits.
- **An agent that hasn't started yet** is left alone, and reads the new reply when it does.

The button is greyed out, with the reason as its hover text, when the agent is still
working or waiting for you (re-run once it has finished its reply), is paused or failed, or
has written nothing, or is held for not handing off (hand it off in Needs You first), or when
an agent after it was stopped (remove it from the stack first)
or is only just starting. A budget is never a reason: an agent after it that is past its budget
today, or a job that is, starts again all the same. A refusal's sentence shows in
the same place. Nothing is stopped or started on a refusal.

Pressing it is kept: if the daemon restarts before an agent starts again, that agent still
starts with the note that its input changed, and not with the ordinary wake-up message.

---

## 3. The core loop: when an agent needs you

**The amber rail across the top is the only thing that ever moves up there.** When
it lights up it names who is waiting and for how long, then any alerts (below). Click
it, or press **`5`**. With nothing waiting it reads **nothing needs you**.

You'll also get a browser tab badge, and a desktop notification and a sound if you turn
them on (see Notifications, below). The badge keeps working while you're on other
screens.

### Permission requests

A card shows the **exact command**, the working directory, the rule it tripped,
and whether it can be undone. Four ways to answer:

| Key | Action | |
|---|---|---|
| **`⏎`** | **Allow once** | Runs this one call. |
| **`a`** | **Allow all session** | Persists a rule so you stop being asked for matching calls. This is how you stop being interrupted twelve times by the same thing. |
| **`e`** | **Edit & run** | Change the command, then run your version. **Only available on *held* requests** — see below. |
| **`⎋`** | **Deny** | Blocks it, with room to say why. The agent reads your reason and adapts, so "don't delete it, archive it instead" is more useful than a bare no. |

`⏎` answers and immediately loads the next blocked agent. `⇥` skips. **You can
clear the entire queue without touching the mouse.**

### Questions

Sometimes an agent asks rather than acts, with two to four options. Because
Conductor runs in a browser, options can carry a **rendered preview** — a small
mockup or a code sample — so you can compare rather than imagine. Multi-select
questions use checkboxes, and there's always an "Other" box if none of the
options is what you want (`o` picks it). `⎋` on a question clears your choices.

### Alerts

**Needs You** holds open decisions, permission requests, and steps you need to do yourself.
Use **Answer** for a decision, the normal approval controls for permissions, and **I've done this**
after completing a manual step. A confirmation that is waiting for the agent or a free slot
appears in **Updates** and sends automatically when the agent can receive it. If delivery fails,
the card returns to **Needs You**. You can **Retry confirmation** or **Dismiss without sending**
if the original session or folder is unavailable or you no longer need to notify the agent.
The badge counts open requests and alerts that require input.

**Updates** holds completed milestones, merges, automatic retries, budget warnings, and turns
whose outcome remains unresolved after one follow-up. Open it to review the cards or dismiss them.
Optional offers stay in the conversation.

Needs you also shows things that stopped without asking you anything. They're listed
below the requests, one card each, and each card's first button is the one that fixes it:

| Alert | When | What you can do |
|---|---|---|
| **Agent failed** | An agent ended with an error. The card says why, in words. | **continue** (when its session can be resumed), open it, or dismiss. |
| **Over its daily budget** | An agent, or its job, has spent more **today** than its daily budget and is still going. A warning only: nothing is paused or stopped, however far past it goes. The card says what it spent today and the budget. For a job, the card names the agents in it. | **+$10** or **+$25** (**+100k tokens** or **+500k tokens** on an engine that reports no dollars), which raise the daily budget and clear the warning, or open it, or dismiss it. Dismissing lasts until you raise the budget and it is passed again, or until midnight: a new day's warning is a new card. |
| **Paused by its budget** | An agent a budget paused, or held for its job's budget, before budgets only warned. Nothing pauses for a budget now, so you only see this for an agent that was already paused then. | **continue**, which carries it on as it is, with no raise first, or open it. Nothing continues it by itself, at midnight or at any other time. |
| **Model API** | The model API isn't answering: the network, your login, or an outage. | Nothing while Claude Code is still retrying. The alert clears itself once the model answers. If it gives up, **retry** wakes the agents it stopped. |
| **Reconnecting** | The model couldn't be reached and Conductor is going to try again for you: *Reconnecting in 30 s (3 of 5)*. It appears in **Updates** from the first try (see "When the model can't be reached", §7). | **retry now** tries at once. **stop retrying** gives up and the agent ends failed. Open the agent. It goes away by itself when the try starts. |
| **Claude down** (or **Copilot down**, **OpenRouter down**) | Agents whose short tries are spent are waiting for the model to come back: one card for the provider, however many wait, *can't reach the model since 14:02 — 6 agents waiting, next check 14:47*. When the API said when it would answer again (a usage limit's reset), the card says that too, and nothing is checked before then. The status bar says **⚠ Claude down** on every screen while it lasts (see "When the model stays down", §7). | **retry now** checks the model at once; if it answers, the agent that has waited longest goes. **stop waiting** gives up: every agent in it ends failed. Open the first agent. There is no dismiss: it goes away by itself once they are all running again. |
| **Dev server down** | A dev server an agent started has stopped answering. | Open its preview, or dismiss. |
| **Daily budget** | Today's spend reached the daily budget set in Settings. | A warning only: nothing is stopped. Change the budget in Settings. |
| **Monthly budget** | This month's spend reached the monthly budget set in Settings, or a project's own, set from its Fleet card's **Edit** (that card names the project), or an engine's or a Claude route's, from Settings' **monthly budget by provider** (the card names it: **Copilot**, **Claude · us**). The card says what was spent this month and the budget, in tokens for Copilot and OpenRouter. | A warning only: agents keep going. Raise the budget, or stop agents yourself, or dismiss it. Dismissing lasts the month; on the 1st a new month starts clean. |
| **Note due** | One of your project notes is due or late. | **✓ mark done**, open the project, or dismiss it for the day. |
| **Not handed off** | An agent that others wait for ended its turn without calling `hand_off` (see "Handing off to the next agent"). It is done; the agents after it stay queued. | **hand off**, which opens the summary to edit before it goes; a reply box, so the agent works again; open it, or dismiss. |
| **Waiting** | An agent waits on one that failed or was stopped. Behind a failed one, such as the reviewer after a failed developer, it stays queued and starts once that one is done. Behind a stopped one it is paused (see "Stopping an agent", §7). | Behind a failed one: **continue** it (when its session can be resumed), open it, or dismiss. Behind a stopped one: **resume** the waiting agent to run without it, open the stopped one, or dismiss. |
| **Finished: merge into main?** | A job on a branch of its own finished, and its branch has commits main lacks. When its agents' **when done:** steps stopped before the merge, the card says **stopped at test when done: merge into main?**: it lists the steps that ran (**when done** · committed a1b2c3d · didn't test: …), says which step stopped and why, and folds the Test's last lines under **the test's last lines**. Nothing after the stop ran; the job, its folder, its branch and its agents stay. | Plain: **merge and clean up**, which asks first, then merges and removes the job, its folder and its branch (its agents can't be messaged afterwards; their transcripts stay); **merge**, which only merges, so the job and its folder stay and its agents can still be messaged; **open Branches**; or dismiss. After a stop: **Merge into main**, which merges only if it merges cleanly and keeps the job and its agents; **open Branches**; or dismiss. After failed tests, **open Branches** comes first, and the merge is a plain **Merge anyway into main**, which says the tests failed. |
| **Merged** | A finished job's **when done:** steps ran. The card lists them (**committed a1b2c3d · tests passed (make test, 2m 10s) · merged into main as 9f8e7d6 · pushed main to origin · cleaned up the folder and branch**), names the merge commit, and says whether its folder and branch were removed and whether anything was pushed. A step after the merge that stopped (push, clean up) is named with why. | Open Branches, or dismiss. |

An alert stays until the daemon says the problem is gone, or until you dismiss it.
Dismissing is remembered across reloads.

### When a job finishes

A job on a branch of its own (**new branch:** or **new branch per launch**) that finishes
with commits main lacks is not merged by itself, unless you asked. Ask per agent, with the
five **when done:** pills in Spawn (Settings can make them what Spawn starts from) or in an
agent's settings on the Agent screen: **commit**, **test**, **merge**, **push** and **clean
up**. A step runs if any agent in the job has it on. When the job finishes and every agent
in it is done, they run in that order, each only if the one before it succeeded or was off;
the first that can't run stops the rest, and nothing after it runs.

- **commit** commits what's left uncommitted, as `<the job's name, or its prompt's first
  line> — <the first line of its last reply>`, 72 characters at most. Nothing uncommitted is
  skipped, not a failure. It never amends.
- **test** runs the project's **test command** (set on its Fleet card's **Edit**) in the job's
  folder, in your login shell, for up to 30 minutes, keeping its last 200 lines. Exit 0
  passes. With no command it can't be turned on, and an agent that had it on before stops
  there, saying **set a test command on the project's Edit first**. Its result is the
  command's own exit: anything it started and left running is stopped then, and when the
  daemon stops. It doesn't see Conductor's own `CONDUCTOR_*` settings.
- **merge** previews the merge first, and merges into the target only when it is clean, the
  way the Branches screen does. A conflict, or a target checkout with changes, stops it and
  you get the **Finished** card. A branch that changed after its tests ran isn't merged:
  **the branch moved after its tests ran**.
- **push** pushes the target after a merge, else the job's branch, to `origin`. It never
  force-pushes: a refused push stops, with git's own sentence, and a project with no remote
  says so. With **push** enabled, Conductor tells agents when a turn starts to leave the
  end-of-job push to it. A push explicitly requested during a turn still uses the agent's
  usual permissions. Conductor never pushes commits of yours either: when the target has commits that aren't
  on `origin`, besides the ones the merge brought in, it stops with **main has 1 commit of
  yours that isn't on origin; push it yourself from Branches**.
- **clean up** runs only once the branch is merged: `git worktree remove`, then `git branch
  -d`, never `-D`. The job, its agents and their transcripts stay; **Remove** still deletes an
  agent. A message to one of them, or resuming it, puts the folder back first, on a new
  branch of the same name made from the target.

Every agent in the job gets a note in its transcript saying what ran: **When done: committed
a1b2c3d · tests passed (make test, 2m 10s) · merged into main as 9f8e7d6 · pushed main to
origin · cleaned up the folder and branch.** Needs You shows a **Merged** card when the merge
went in, or the **Finished** card, offering **Merge into main**, when a step stopped before
it. The steps run once, and one job's run one at a time: if it finishes again while they
run, the second run waits for the first. While they run, a message to one of its agents, or
resuming one, waits for them to end, and its transcript says **Waiting for the when-done
steps to finish; your message goes once they have.**; then it goes. The step running then
ends, and the rest don't run: **an agent started again, so the rest didn't run**, with the
**Finished** card while the job is done. A daemon that stops part way records the job as
**interrupted at** the step it was at, with a card, and runs nothing again (a message waiting
for the steps is lost with it). A job without a worktree of its own (**in place**, or a
branch of the project's folder) does none of them.

### Notifications

The browser tab's title and icon show how many things need you, and turn red once a
request has waited 12 minutes. Two more are off until you turn them on, in the panel on
the right of Needs you: **desktop notifications** (your browser asks permission the first
time), and a **sound**. The sound plays once a request has waited 60 seconds, and at once
for an alert. These work on every screen. A browser lets a page play sound only after you have
clicked or typed in it, so after you reload or open Conductor in a new tab the sound waits for
your first click or key anywhere in the app. Until then its switch says **click anywhere to allow
sound**.

### When a job finishes

When nothing in a job can go on by itself, the job has **finished**: every agent has ended,
done, failed or stopped, or is paused, or is queued behind one of those. Until you've
seen it, its Fleet card, its group on the Project screen and its group in the navigator say
**finished** (green, or red if an agent in it failed), and the tab's count includes it. With
desktop notifications on you also get one, **<project> · job finished** or **job ended with
a failure**, with the job's prompt; clicking it opens the project. A finished job doesn't
chime and never turns the tab red: nothing is waiting on you.

Only that green **finished** means there is something new to look at. A project at rest reads
a quiet grey **done**, with a grey edge, once you've opened it since its last job ended, and
a project that has never run an agent reads **no agents**. Open the project (or one of its
agents) and the green mark turns into **done**.

Finished and working are easy to spot even past a glance: the **finished** and **N
working** tags are filled with their colour rather than tinted by it, and the Fleet card
and the agent lane carry the same colour as a thin edge down their left side. The
working dot pulses gently, about every two seconds, so a card that's actively running
doesn't look identical to one that's merely alive; it holds still if your system is set to
reduce motion. Every agent that has ended successfully says **finished** in its own lane
and in the Agent screen's header, plainly — not just the job it belongs to.

The same filled look reaches the navigator and the Agent screen's own tabs: an agent's
row in the navigator reads filled **working**, and a job group there reads filled
**N working** or **finished**. A paused agent wears a filled grey chip on its row and on its
tab: **⏸ paused**, or **⏸ until 14:05** when you gave it a time (one **pause all** paused
says **⏸ paused**); its job group, its
project and its Fleet card say **N paused**, filled the same, beside their other tags. An agent
waiting for the model to come back isn't counted: it says so as before. An agent whose latest reply you haven't ticked **Read it**
(see the Agent screen, below) says **to read** on its row, on the folded line of the
helpers it is among, and on its tab on the Agent screen. Opening the agent doesn't clear it,
and neither does answering it: only the box does, or **mark all read**, so a reply you skimmed past still shows.
It says so whatever the agent is doing, working again included, and comes back with its next
reply. Only each agent's latest reply lights its row: an earlier one you didn't tick stays
open in its transcript, but its row doesn't say so. The green Dot still says it's done.
Replies that were there before you first ran this version count as read.

A folder that is its own git repository — a nested clone or a submodule — shows its
branch beside its name, quietly, as **⑂ branch-name** (or **⑂ detached** with no commits
or a detached HEAD), in both the Files tree and the navigator's folder rows.

Opening the project, or one of the job's agents, is seeing it. That only counts while the
tab is in front, so a job that ends while you're in another window still waits for you. On
the Project screen the groups you came to see keep saying **finished** until you leave. A
job you continue that finishes again is new again. What you've seen is kept in Settings, so
it's the same in every browser. Jobs that finished before you first ran this version count
as seen.

### Held vs parked — the one distinction worth knowing

| | |
|---|---|
| **held** | The agent's process is alive, waiting. Its context stays warm. Answering is instant. |
| **parked** | It waited longer than 90 seconds, so its session was written to disk and the process released. Answering resumes it — about 0.7 seconds plus one replayed turn. |

**A question is never parked by the clock.** An agent that asked you something is held
until you answer, however long that is and whether or not a page is open, so your answer
goes straight into the waiting question and it carries on mid-thought. While it waits it
uses no tokens and doesn't take one of the agents-running-at-once slots, so queued work
still starts. Only pausing it, or a daemon restart, puts a question aside; then answering
resumes the agent with your answers, in words, and it carries on rather than asking again.

Two practical consequences:

- **Edit & run only works on held requests.** The mechanism that parks a session
  discards a modified command, so Conductor refuses the edit rather than
  silently running the original. If you want to edit, answer promptly.
- **A parked agent costs nothing and survives a restart.** You can stop the
  daemon with agents blocked, come back tomorrow, and answer then.

If no browser is connected, requests park immediately — there is no point pinning
a process for someone who can't answer.

An answer that lands while the agent's run is still stopping (you paused it, or put the
question aside) isn't lost: the agent runs again, in its own session, as soon as that run
lets go. That holds whatever started the run: a launch, a message of yours, one that waited
for a slot, or the ask to hand off. With every slot taken by then, it waits for one, queued.

While a call waits for you, the agent's other calls to the same tool wait with it,
except MCP tools (Lucid, Jira…). Those are turned down with a note to try again once
you've answered, because a parked MCP call can't be picked back up.

The queue ages visibly: a request waiting twelve minutes looks worse than one
waiting forty seconds, and the oldest is always first.

---

## 4. The screens

| Key | Screen | What it's for |
|---|---|---|
| **`1`** | **Fleet** | Everything at once. One card per project, coloured by its unhappiest agent. Glance here. A card's agents fold under one line, **4 agents** after its chevron, and start folded: click it (or tab to it and press Enter) to list them, the chevron turning down, and again to fold them. Each card keeps its own choice, in Settings, so opening one opens no other. An agent that needs you (a request or question waiting, or an alert that names it) keeps its row while the list is folded, and the line counts them in amber: **4 agents · 1 needs you**. Each agent row on a card has a small meter for its budget, coloured like the status bar's daily budget (below). The card's footer says what the project spent, **today $a · month $m · total $b**, kept when its agents are removed. The card's **Edit** also sets the project's **monthly budget** in dollars (empty for none), which only warns, its **test command** (what a job's **when done:** test runs, e.g. `make test`; empty for none), and its **colour**: the bar down the card's left edge, outside the status stripe, which its navigator entry and screens have too. A card says **finished**, in green, when one of its jobs has ended and you haven't opened the project since, and a quiet **done** (or **no agents**) otherwise (see [When a job finishes](#when-a-job-finishes)). **▦ density** in the header fits more cards on screen, until you leave Fleet. **Sort by** in the header orders the cards by **needs you first**, **my order**, **name**, **working** (most agents working now), **recently active**, **spend** (the project's total) or **newest**. Drag a card onto another to put it there, or use **← move earlier** / **→ move later** in its **…** menu; either switches to **my order**, starting from what you see. Your order is kept in Settings, so it's the same in every browser, and a new project goes at the end. **Notes:** each card shows your newest note on the project under its path, and a count (**✎ 3 notes**, or **+ note**) in its footer. Click it to add a note (**⌘⏎** adds), and **⧉ copy**, **✎ edit** or **✕ delete** one; newest first. **⧉** beside the card's note line copies it without opening the project. Copy puts the note's text on the clipboard as written, and needs Conductor open on localhost (or https). A note can be **due**: **due today**, or pick a date, when adding or editing it. Due today is amber, late is red, on the card, its count, and in the list, and the card shows the most urgent due note rather than the newest. A due or late note also shows in **Needs You** (**✓ mark done**, **open project**, or dismiss it for the day). Tick a note's box to mark it done: it stays, greyed, and stops nagging. Notes are yours: agents don't see them, and removing the project forgets them. The same notes, with the same add, copy, edit and delete, are in the Project screen's column and the Agent screen's inspector (that agent's project's). |
| **`2`** | **Project** | The project (and its job's branch) is the label at the top, with what the project spent, **today $a · month $m · total $b**, after its state (removing an agent or a job keeps it), on a petrol-blue backdrop of its own, not the Agent screen's wine rose or Fleet's slate blue. One project's agents as lanes, each streaming its recent actions with a meter of its spend against its budget, grouped by job. The meter is green, turns yellow from 75% of the budget and red from 95%, and past 100% it reads red and says **over**, the same colours as the daily budget in the status bar. A job that finished since you last looked says **finished** on its group while you're here. Each job's header has **+ agent**, to add one to that job ([Add an agent to a running job](#add-an-agent-to-a-running-job)). The left column has the project's facts, its notes and its actions: **+ spawn agent**, **▤ open files** and **◈ open preview**. Under the notes, **Repeating** lists the launches saved with Spawn's **repeat…** ([Repeat it on a rule](#repeat-it-on-a-rule)), one row each: its name, its rule in words, when it next runs, and what its last time did (**started**, with **its job** to open it, **skipped**, or **failed** and why). **❚❚ pause** stops it until **▶ resume** (next due from then, so a paused week isn't a week of runs), **▶ run now** runs it once at once and leaves its next time where it was, **edit** changes its name, its rule and its prompt in place, and **✕ cancel** asks first and removes it; the jobs it started stay. A message to an agent that repeats is listed here too, as **⟳ message to developer**, its last result **sent** with **its agent** to open it. Each job's header has **⟳ repeat…**, to run a job like it again on a rule ([Repeat a job you ran](#repeat-a-job-you-ran)). A job a schedule started reads **⟳ from {name}** on its group header and its Fleet card, and wears a **⟳** in the navigator; a Fleet card says **⟳ N repeating** when its project has schedules. The dock along the bottom can be dragged taller. Its **▸ terminal** tab opens the Terminal dock (below). |
| **`3`** | **Actions** | Your projects' to-do lists, in named groups. Rename a group with **✎ rename** beside its name (or click its name), or its **✎** in the navigator. The left menu chooses the project. **All projects** at the top switches to every project's Actions on one page, in the left menu's order, each project's groups under its name and colour bar (click a name or an item to go back to that project alone). Beside it, **filter projects** opens a list you can search (Enter ticks the first match, Escape closes it): tick one or several projects, or **only** to show one alone. The button then names what is shown, lit, and **✕ all** beside it shows every project again. The filter is kept, and only hides projects from that page: the left menu, a project's own Actions, the project a new group goes to and the Actions themselves are unchanged. To add a group, **choose a project** beside its name (the only project shown is chosen for you), name it and **add group**; a group added to a project not shown is shown with the rest. Groups are listed by name, each with its status and how many of its items are closed. A group is **New** until an agent works on it, **Active** while one does, **Done** when every item in it is closed, and **Hold** when you hold it. In a group, add items with a name, a priority (**P1** is the highest, **P5** the lowest) and a description of what done looks like; drag an item by its **⋮⋮** to change the order, which is the order an agent works them in. Each item has a **#** and a status: **New**; **Assigned** once given to an agent; **Active** and **Closed**, which only the agent sets; and **Hold**. **give to…** gives the whole group to one of the project's agents, each listed as the navigator and its Agent tab name it, the name you gave it, else its role, numbered when the project has more than one (**developer 2**), with its status, as the item's agent chip reads too (one agent per group; **unassign** takes it back), and an item's own **give to…** gives just that item to an agent. The agent is told at once (or after its first turn, if it hasn't started yet), and told again when you add an item to its group or take something of its off hold, unless it is in the middle of one; it works through them with its **action_next** and **action_close** tools, writing what it did on each item it closes (click an item to read it). **sort** at the top lists each group's items in your **order** (the order an agent works them in, and the only one you can drag in), or by **#**, **name**, **status** or **priority**; it is kept. **Status** above the list shows only the items whose status is any of those you press (**New**, **Assigned**, **Active**, **Hold**, **Closed**): press one again, marked **✕**, to take it off, and **All statuses** shows every one again, as does taking off the last. The same filter applies on the All projects page, within the projects the project filter shows. A group's count stays its whole count. Selecting works only on what is shown (an item the filter hides leaves the selection), and dragging needs your order with every status shown. **Select all** ticks the visible items. Use **Assign selected…** to assign eligible items to one agent, or **delete selected (N)** to delete them after confirmation. **edit** is offered only while an item is New or Assigned. Active or assigned Actions are protected from deletion, including assigned Actions on Hold. To delete a group, unassign the group and any assigned items, and finish or unassign any active items. Bulk deletion asks for confirmation and requires every selected Action to be eligible. Closed Actions can be deleted even when they show who closed them. **reopen** sends a closed item back to New, or to its group's agent. Holding or taking back the item an agent is working on tells it to stop. Putting an item (or a group) on **hold** sends its agent on to its next one, waking it if it had stopped, so it never sits waiting on what you held. A **blocked** task says so: it reads **Blocked**, in amber, on the Actions screen with its reason, in the navigator on the item and its group, and in **Needs You**. An agent that cannot finish an item without you (access, a decision, a DNS record) calls **action_blocked**: the item goes on hold with what it needs, and the agent goes on to its next; the **Blocked** card says what it needs, and **done: take #N off hold** sends the agent back to it. An agent that ends its turn with an item still Active has stopped mid-way and nothing will wake it; that reads as Blocked too, and its card (**Blocked: agent stopped**) has what it said, **tell it to carry on**, and **hold #N and go on**. |
| **`4`** | **Agent** | The top label shows the project and agent name in the project's colour. Click it to go back to the project. A tab for every agent in the project across the top, newest job first. A thin bar along the foot of an agent's tab shows how full its budget is, in the same green, yellow and red. A tab turns amber, with a count, when that agent needs you, so a blocked agent isn't hidden behind the one you're reading. The full transcript. Your turns are marked so you can scan a long conversation for what you actually said: what you typed, its **you** label and the bar beside it are violet, a colour no status uses (a turn Conductor sent for you, labelled **auto**, stays plain), and the last thing you asked stays pinned at the top while you scroll. A message of yours folds from its **you** label to its first line and how many lines it has; one longer than three lines starts folded, since you wrote it, and a shorter one starts open. Every message of yours, and every reply, says when at the right of its first line, folded or open: **14:05** today, **3 Nov 14:05** earlier this year, **3 Nov 2025 14:05** before that, in your own time on a 24-hour clock. A reply's time is when it said its last words; pointing at a time shows it in full, to the second. The steps on the way to a reply have no time of their own; pointing at **N earlier steps** says when the turn started. Agent output renders as markdown — headings, tables, lists nested to any depth with their numbering kept, task boxes, quotes, code blocks and diagrams. A code block, which is how an agent hands you a command or a message to paste somewhere else, sits on white in both themes, with **⧉ copy** in its corner that copies all of it and says **✓ copied**. Every reply has a **⧉ copy** of its own just before its time, a bordered chip in the green of the live buttons so it stands out, open or folded, so a folded one copies without opening it: it copies the reply only, not the steps before it, and says **✓ copied**. It copies without the app's colours: the markdown as the agent wrote it, for a plain-text window, and the reply drawn with no colour or background, for a document or a mail, so what you paste takes that window's colours, black or white; code comes as code in monospace, a table as a table, and a diagram as its source. Selecting text anywhere in the transcript and pressing **⌘C** copies it the same way, without the colours. Both put it on the clipboard the same way, so a list pastes as a list, its bullets, numbers and indents kept, from the button as from **⌘C**. A message an agent drafts for you to send, an email or a Teams message, comes in a **message block**: a framed box that shows the message as it will read, with a **⧉ copy** of its own in the corner that copies only the message, without the agent's notes around it and without the app's colours. Conductor tells every agent to hand a draft over this way (in a fenced block marked `message`), so a draft from an agent started before this may still come set apart with --- lines; ask it to put the message in a message block. A quote in a reply (the **>** lines an agent often puts a message in) has a **⧉ copy** of its own, at its top right: it copies just the message, without the quote's bar down the left and without the **>** marks, so it pastes as plain paragraphs; the reply's own **⧉ copy** still copies the quote as a quote. Every tool call collapses to one line, diffs included — click to expand. What an agent does on its way to a reply, its tool calls and what it says between them, folds to its latest step, a single line, with **N earlier steps** to open the rest (**hide N earlier steps** folds them again); a question it asked you that is still unanswered, and a failure or anything that needs you, stay shown. Its reply is what it wrote after its last tool call, once it has stopped. What it says on the way, between its tool calls or while it is still working, has a **⧉ copy** too: point at a block of it (or tab to it) and one shows at its top right, in a margin of its own so it never covers the block's words or a code block's or message's own **⧉ copy**, copying that block alone, as a reply's copy does, without the app's colours; on the folded line of its latest step it copies the whole of that block, not just the line shown. A reply in several blocks has one on each block besides its own; a reply of one block has only its own. Conductor tells every agent that this is how it is shown, so it shouldn't tell you there is no copy button, nor put things on your clipboard (`pbcopy`) unless you ask. A reply you haven't read arrives open, with a bar down its left side and a **Read it** box under it, and can't be folded until you tick the box. Tick it and it folds to its first line, marked **✓ read**; click that line to read it again, and untick it to make it unread. Until you tick it, the agent says **to read** in the navigator and on its tab (below); replying to the agent doesn't tick it. Any other turn folds to one line by clicking the agent's name beside it, and **fold all** in the header folds every turn there is so far, your messages included, except the replies you haven't read, which stay open; **unfold all** opens them all, every step included. While any reply is unread, **✓ mark all read (N)** beside it ticks all N at once and folds them, and the agent stops saying **to read**; a reply you had already read and opened stays as it was. Ticks, folds and opened steps are remembered per agent, in Settings, so they are the same in every browser. A turn Conductor sent, labelled **auto**, folds the same way, by clicking **auto**. In an orchestrator's transcript (an agent that can start helpers) those turns start folded to their first line, its helpers' report among them, so the page opens to the orchestrator's own replies; open one and it stays open, and **fold all** folds them with the replies. Anywhere else they arrive open, like a reply. A **start_helper** line shows the task the orchestrator gave its helper. Use Reply for messages and scheduling. Drag the top edge of the bottom panel to resize it. **Edit Agent** and the instruction status stay beside the tabs. On a helper, an agent its orchestrator started, the message box is shut, since the orchestrator briefs it and reads what it did: in its place a line says **lead directs this helper — message the orchestrator instead**, with **open lead** to go to the orchestrator, and **unlock** to open the box and type to the helper yourself. Unlocking is for that helper until you leave its screen, and isn't kept; its transcript, **⏸** and the stop controls are there either way. A helper whose orchestrator was removed keeps its box open. The message box is edged in its project's colour, as thick as the project's bar, so it says which project you are writing to. A bar across its top says it in words too: the project's name, which opens the project, then the agent's role, **conductor / developer**, and the job's name after a **·** when it has one, tinted in the project's colour (plain when the project has none). **⏎** sends a reply and **⇧⏎** starts a new line. Tick **⏎ new line**, beside **⏲ later**, when you have a lot to type: **⏎** then starts a new line too and only **send** sends; untick it to go back. **⏎ new line** is each agent's own: ticking it on one agent leaves the others as they are, and an agent you have never ticked or unticked it on does what the box did for every agent before. It's kept in Settings, so it is the same in every browser. Past its budget an agent keeps working: the line under the budget says **over today's budget: $27 of $25 — a warning only; it keeps working**, however far past it goes; raising the budget quiets the warning. The details panel on the right (**details**, or `i`) shows its usage, with today's spend against the daily budget as a bar (**today $4.10 of $25**; green, yellow from 75%, red from 95%, and a percentage past 100% when it is over), what it spent today beside what it has spent over its whole life as a plain line (**today $4.10 · total $31.40**; in tokens on an engine that reports no dollars), tokens in and out, its todo list, the files it touched and its project's notes. A note you add there is tagged with this agent: its row, there and wherever the note shows, starts with the agent's role, which opens it, and says **role · removed** once the agent is gone. Notes added anywhere else, and those from before, have no agent. What you type there is kept, per agent, if you switch to the terminal, another agent, another screen or reload the page, until you send it or close the browser tab; Spawn's prompt is kept the same way. Its **›_ terminal** tab is a full terminal at the project root, where the Terminal dock's open too: a real shell (the one chosen in Settings, else your `$SHELL`, as a login shell, else bash, else sh) with colour, your keys, tab completion and your shell's own history, so `vim`, `less`, `top`, `ssh`, REPLs and `git add -p` work, and `cd` and `export` last. It runs as you. A tab's tooltip and the note beside the tabs say which folder the shell started in and the branch checked out there. The project root has its own branch checked out, usually `main`, so for an agent working in its own worktree a line under the tabs says where its changes are (**This agent's changes are in `.conductor/wt/<jobId>`, on `conductor/<jobId>`**) with the `cd` that goes there and **⧉ copy** for it. Opening the tab for the first time opens one terminal; **+** opens another, in tabs, up to 16 live at once, and **×** on a tab closes it and ends the shell and anything running in it. **⧉ copy clean**, at the right of the tabs, copies what you've selected as markdown, ready to paste: the lines the screen broke are joined again, the indent they share and a reply's **⏺** dropped, the spaces after each line gone, blank lines kept as paragraph breaks and lists kept with their nesting. It copies it both as that text and drawn, as a reply's **⧉ copy** does, so `**bold**` pastes bold where formatting is kept. It is greyed until you select something (**Select text in the terminal first**). Joining is a guess, for wrapped prose: a line that ran to near the edge, followed by one at the same indent, is taken as one, and a word the screen cut in two, such as a long link, is put back together. Lines that look like code are left as they are, as best it can tell (Claude Code shows code without its ``` fences), and so are code in a ``` fence, a short line such as a heading, and a long line the terminal wrapped itself. **⌘C** still copies the selection exactly as the terminal shows it. Leaving the tab, switching screens or reloading the page does *not* end a shell: coming back reattaches to it and draws its screen as it is, with the scrollback above it, so a build you started is still going and a `vim` or `htop` you left is drawn as you left it. **⌘F** (**Ctrl-Shift-F** on Ubuntu) finds text in it; **Esc** closes the find bar. A link printed in it opens in a new browser tab, and a file path (`src/app.ts:12:3`, `src/x.tsx(40,7)`, or any path with a `/` in it), if it is inside the project folder, opens in Files at that line. Programs that copy with OSC 52 (`vim`, `tmux`) can write your clipboard, never read it, and the mouse works in programs that use it. A shell ends when you type `exit`, when you close its tab, when its agent, job or project is removed, or when the daemon stops (a daemon restart does not bring shells back). A tab whose shell ended says so, with its exit code, and **↻ new terminal** opens a fresh one. If the terminal library can't load on this machine (or on Windows, which isn't built), the tab shows the old command runner, also at the project root, under a banner that says why: **⏎** runs one command at a time with no input, **↑ ↓** go back through what you typed, **■ stop** sends Ctrl-C, and its output is kept until **clear** or a daemon restart. **Waiting on you · answer →**, or **Needs You · N · Waiting 12m** in the header, opens a side panel with everything waiting for this agent (its permission requests, its questions and the alerts that name it), so you can answer without leaving. The badge counts outstanding items and times the oldest one when timestamps are available. Press Enter or Space on it to toggle the panel. Details keeps the total elapsed time and Held or Parked state. The amber count on another agent's tab opens that agent with its panel. `i` or ✕ brings the details back. |
| **`5`** | **Needs you** | The attention queue. §3. When a request is in focus its header label (`project / role`) sits on the Agent screen's wine-rose backdrop, so it matches the agent it came from; with nothing to answer, its `needs you` label, like Preview's, Files' and Branches', sits on the same slate-blue backdrop as Fleet's. |
| **`6`** | **Files** | Pick a project and see **its directories and nothing else** — one tree each, plus a job's worktree if you pick a job. Files opens on the project you're in: the one a link named, else the one the route itself names, else the last one you had open anywhere — including the one an agent's screen just showed you, even if you got there by a reload. See [A project's directories](#a-projects-directories). Each tree has badges showing which agent touched what and how recently. Markdown renders properly, so this is where you read `PLAN.md` while it's being written. A ` ```mermaid ` block is drawn as its diagram (flowcharts, sequence diagrams and the rest), with **source** to see the code; one that can't be drawn shows its code and why. Agent replies draw them too. Images open in the pane too — PNG, JPEG, GIF, WebP, AVIF, SVG and favicons, on a checkerboard so transparency reads as transparency. You can edit text in place — if an agent rewrites the file under you, you're told rather than overwritten. Every file you open gets a **tab**, from any job, and each tab keeps its view, scroll position and unsaved edit when you go to another screen and come back. See [Files tabs](#files-tabs). A **`+`** on a folder row, or on a tree's heading, makes a new file there and opens it ready to type in; **+/** beside it makes a folder. See [Making a new file](#making-a-new-file). **✎** and **⌫** on a row rename and delete it. See [Renaming and deleting](#renaming-and-deleting). Drag a row onto a folder, or use **→/** beside it, to move it there. See [Moving a file or folder](#moving-a-file-or-folder). |
| **`7`** | **Preview** | The dev server the agent started, embedded. Device widths for responsive checks, and console errors you can send straight back to the agent as a new instruction instead of copy-pasting. |
| **`8`** | **Branches** | The project's local branches, drawn as a graph: main along the top (or the branch you pick in **compared with** — **automatic** is origin's default branch, else the one checked out when the project was added, else `main`), each branch forking off it with its commits, how far it is ahead of and behind main, its uncommitted files, where it stands against origin, and **live** while an agent works on it. **⟳ Fetch** refreshes origin. Pick a branch and choose where it goes in **merge into**: main to start with, or any other branch, such as main into a job's branch to bring it up to date. The branch it would go into is outlined in the graph, and a line under the picker says how many commits would move, which ones, and whether they would conflict, before you press **Merge N commits** (a merge commit; undo it with `git revert -m 1 <sha>`). Merging into a branch other than main runs in the worktree it is checked out in, so it needs one, with no uncommitted changes and no agent working there; one that would conflict is refused, with the files named. You can also **Commit…** its uncommitted work with your message, or **Push to origin** (confirmed, never forced). **Pull** brings a branch up to its upstream, and **Rebase onto main** replays its commits on top of main; both are confirmed (see [Pull and rebase a branch](#pull-and-rebase-a-branch)). **⇉ Merge all into main** merges every branch that is ahead, oldest first, and stops at the first conflict. A merge runs only when main's checkout has no uncommitted changes, and a conflict is undone with its files listed. Nothing runs on a branch an agent is working on. **Delete** removes a branch that is merged into main, and its folder (see [Delete merged branches](#delete-merged-branches)); **⌫ Clean up merged (n)** does it for every merged branch at once. When the project has more than one repo (an extra directory that is a repo, or one nested in either, as Files shows them), **repo** in the header picks which one the screen shows (see [Branches in another repo](#branches-in-another-repo)). |
| **`m`** | **Metrics** | What the models were used for, in total and for each model: **tokens** (in, out and read from cache), **calls** to the model, **time** (how long a run takes, and where the engine says, how long a model call takes and how fast it writes), **errors**, and **cost**. Choose **Today**, **7 days** or **All**; the last two also list each day. Above that list, when it has more than one day, a bar for each day shows its **cost**, oldest on the left: a day nothing ran is an empty slot, and the costliest day is full height. Hover a bar for its day and cost; the line under the chart gives the total and the highest day in words. Beside them, pick **All projects** or one project to count only its agents' runs; the choice is remembered. A project's counts start from when per-project counting was added (the screen says the day), so earlier runs are under **All projects** only. Five figures sit across the top, then one row per model (an agent that switched model is split between them, and a model on Copilot or OpenRouter says so beside its name). **Failed** is runs that ended failed out of all runs, and **Retried** is model calls the SDK had to try again out of Claude's calls, since only Claude reports a retry; when Copilot or OpenRouter agents ran too, the Errors figure says "of Claude's calls". Time is model time **per turn, subagents included**: a Claude turn's subagents can run side by side, so it is not the length of one API call. It also runs high when subagents run in parallel: the model time includes theirs, but the turns counted are only the main agent's (a known limit; the figure's hover says so). The speed at the top is the average of each model's own. Your own stop, a pause and a budget stop are runs but never failures. Copilot and OpenRouter report tokens and no dollars, so their cost reads **—**, never $0.00; their time per turn is known only when the runtime says. A dash is a number nobody measured, not zero. It keeps counting after you remove a job or an agent, and starts when you first run a version with Metrics: agents that had already spent are listed in one line, **Before metrics were recorded (no per-call data)**, from their own totals, each credited to the model the agent has now (a Claude agent's row holds its last run's tokens only), and an agent from before takes its first run after the update to start counting tokens. Under it, **By project** has each project's spend, and **By provider** each engine's, with each Claude route under Claude: today, this month in its own unit (dollars for Claude, tokens for Copilot and OpenRouter), and its monthly budget with its share, **, over** once reached. **By provider** is every project's, whichever you pick, since an engine's budget is the whole machine's. **How these are counted** at the bottom of the screen says the rest. |
| | **Spawn** | Start new work. It has no tab or key. Open it with **+ new work** on Fleet or **+** at the top of the navigator, or with **+ spawn agent** on the Project screen, which aims it at that project. |
| **`n`** | **Notes** | Every note on every project in one place, grouped by project under its name and colour bar (click it to open the project). Late notes come first, then those due today, then the newest. Pick **All projects** or one, **Any agent** or the agent a note was typed beside (when there are several projects, each agent is named with its project, and two of one project's agents with the same role are told apart by their job, **developer · Nightly tests**), **open** (to begin with), **done** or **all**, and type in **search** to keep the notes holding every one of those words, in any order and any case (**ship release** finds *Ship the Release*). Each row is the same as on a Fleet card or the Project screen: tick it done, **⧉ copy**, **✎ edit**, **✕ delete**, and its due date. The choices last until you reload the page, so going to another screen and coming back keeps them. |
| **`r`** | **Repeating** | Every schedule on every project in one place, grouped by project under its name and colour bar (click it to open the project), with how many there are across the top: a launch saved with Spawn's **repeat…**, a job you ran saved with its **⟳ repeat…**, and a message to an agent saved with the message box's **⟳ repeat…**. Each row is the Project screen's: its name, what it repeats (**⟳ job** or **⟳ message to developer**), its rule in words and when it next runs, and what its last time did (**started** with **its job**, **sent** with **its agent**, **waiting** for its agent to start, **skipped**, or **failed** and why). **▶ run now** runs it once at once, paused or not, and leaves its next time, and says *Skipped: it is being run now* if it already is; **❚❚ pause** / **▶ resume**; **edit** changes its name, its rule and its prompt or its text in place; **✕ cancel** asks first. **+ new** makes one here: **a message to an agent** (pick the project, then the agent, write the text and set the rule; helpers aren't offered, and two of one role in one job are told apart by the end of their ids, *developer · Nightly tests · a3f2*) or **a job like one you ran** (pick the project, then one of its jobs, newest first, keep or change its prompt and set the rule), or **set up a new launch in Spawn**. See [Repeat it on a rule](#repeat-it-on-a-rule). |
| **`s`** | **Settings** | **Personas**: what each role is (see below); where Conductor keeps its data; how many agents run at once; how long an agent waits before each try when the model can't be reached (one to five waits in seconds, each from 1 to 1800, default **5, 15, 30, 60, 300**; how many there are is how many tries); a **daily budget** (then the status bar shows today's spend as a bar: green, yellow from 75%, red from 95%, and reaching it is a warning in Needs You, though nothing is stopped; it resets at local midnight); a **monthly budget** beside it (Settings shows **$X of $Y this month**, and reaching it is a warning in Needs You; it resets on the 1st, in local time), and under it this month's spend with **match the AI gateway**, to set the month to the gateway's figure (see [Money](#6-money)); under it, a **monthly budget by provider**, one row each for Claude, each Claude route, Copilot and OpenRouter, with the month's spend beside a field (Claude and its routes in dollars; Copilot and OpenRouter in tokens, like **5M**; empty for none), which only warns too; what Spawn starts from (preset, model, git branch, interaction mode, the autonomy pills, effort, budget per agent per day); **Allowed always**, the rules you've granted (§10); **Terminal**: the font size (9 to 24, default 13; an open terminal redraws at the new size), the scrollback (1,000 to 100,000 lines, default 5,000) and the shell new terminals run (one of the shells this machine has: `$SHELL` and `/etc/shells`); theme (system, light, dark); and resetting panel sizes and folds. Every setting is kept in `~/.conductor/settings.json`, so it's the same in every browser. |
| **`d`** | **Diagnostics** | The raw feed. Your first stop when something looks wrong. |

Open **Shortcuts** in the status bar for the keyboard shortcuts.

**Managing Actions in chat** works with Claude and Codex, including Architects and stack leads.
Ask in your own words to list, create, edit, move, reorder, prioritise or delete work,
set dependencies, or change assignments. You can also hold, unblock, start, resume,
mark blocked, close with a summary, or reopen Actions. Name one or more groups, give
Action numbers or ranges, and say what to leave out. For example, “Give the interface
group to Developer+ except #12” changes the default for future items and transfers
unfinished work except #12. Giving just #12 to someone leaves that default alone.

A stack's lead receives its work. The agent reports the saved owners and any skipped
items. A busy owner picks up queued work after the current turn. Held work and work
waiting for dependencies stay assigned until ready. Changing owners keeps individual
holds and completed work intact. An agent delegates only when you ask.

**The Terminal dock**, under every screen, holds the shells of the project you're on (the one the navigator highlights), each started in the project's folder. **Ctrl-`** opens and closes it from anywhere, a terminal included, and so does **▸ terminal** in the status bar; the Project screen's **▸ terminal** tab opens it too. The first time it opens for a project it opens a terminal; **+** opens another, and **×** on a tab ends that shell. **⧉ copy clean** copies a selection as markdown, with the screen's wraps and indent taken out, as on the Agent screen's terminal. Drag its top edge to make it taller; the height is remembered. Closing the dock, or moving to another project, doesn't end a shell: they are the daemon's, and a terminal opened in one browser tab is listed in the others. They end when you close them, when the project is removed, or when the daemon stops. They count toward the 16 live terminals with the Agent screen's.

Across the top of every screen, the tab you're not on reads a little louder than it used
to — darker ink, heavier weight — so the row doesn't fade into the background between
glances. The tab you *are* on stands out further still: its own ink colour, a faint tint
of it washed under the label, and a 3px underline in place of the old 2px hairline.

**The label at the top** uses the project's colour on the Agent screen. The other backdrops are a slate blue on Fleet,
Needs You, Preview, Files and Branches, a petrol blue on the Project screen and a wine rose on
Needs You’s label for the request in focus and as a fallback on the Agent screen. They are deep in the dark theme
and pale in the light one. The three are well apart in hue, a sixth of the way round the colour
wheel or more, and a little apart in lightness too, so they tell apart without colour vision; the
gap in lightness is small because the label's grey text must stay readable on all three. None of
them is a status colour or your violet. The colours are `--here`, `--here-project` and
`--here-agent` in `packages/shared/src/tokens.css`, and `make test` fails if a change brings two
of them too close.

**Folds** look the same everywhere: whatever opens and closes (a navigator row, a transcript turn, a tool call,
an agent's earlier steps, a Files folder, a Fleet card's agents, a job on the Project screen, a
**How these are counted**) has one chevron on the left of its label, pointing right when it is closed and
down when it is open. Click the label or the chevron; it is the same button.

**Who made an agent's model** is a small lettered square beside its status dot, wherever the agent
is named: its row in the navigator, its tab on the Agent screen, its row on a Fleet
card and its lane on the Project screen. The letters and colour are the maker's: **C** Claude,
**O** OpenAI, **G** Google, **M** Meta, **Mi** Mistral, **x** xAI, **D** DeepSeek and **Q** Qwen.
It is read from the model's id (`gpt-5`, `o3`, `us.anthropic.claude-opus-5-5`), and for an
OpenRouter id such as `openai/gpt-5`, from the part before the slash. Pointing at it says the
maker, the model and, if it isn't Claude's own, the engine it runs on: **OpenAI gpt-5 · via
Copilot**, or **Claude opus-5-5**. A model Conductor doesn't know the maker of shows its engine's
square instead, **Cp** Copilot or **OR** OpenRouter, so the square is never a guess. It marks who
made the model, not how the agent is doing, and the engine's own badge stays where it was.

**Each project has a colour**, a 4px bar down its left edge, so the project in the navigator is
the one on the page: down the whole of it in the navigator, its row and what is open under it; at
the left edge of its Fleet card, outside the status stripe; inside the left of the label at the
top of its Project and Agent screens; and down the Files column head while it is open there. It
is **auto** until you pick one from its card's **✎ edit project**: in the order the projects were
added, each takes the colour fewest of the ones before it have, so your first eight differ, a new
project never changes an old one's, and one you pick is kept. Each colour has its own shade in
each theme, and none is a status colour, so it says which project, never how it is doing.

**The navigator**, the panel down the left of every screen, lists your projects. Beside each
project's name is its status, the same as on its Fleet card: **N working**, **finished** when a
job in it has finished and you haven't seen it, both when both are true, or the quiet **done** or
**no agents**. When something waits on you, its amber count says so (and the words **needs you**
are left out beside it). Pointing at the name says it all in words. A
project's name **selects** it, and its chevron opens it to four submenus, in alphabetical order:

- **Actions**: the project's Action groups, sorted by name (rename one with its **✎**, or **F2** on it), each with its status (**New**, **Active**, **Hold** or **Done**). Each group opens, with its chevron, to its items in order, each with its **#** and status; it starts open, and stays as you leave it. Choose **all groups** here or **All action groups** on the Actions screen (**`3`**) to see this project's groups together, including unassigned Actions. **Filter groups** searches by name. Tick several groups or choose **only** for one. Clear the last tick or use **✕ all** to show every group. Conductor remembers the group choices for each project. Use **Status** and **sort** to narrow and order the list. Open a group or an Action to work on it, then use Back to return to the filtered list.
- **Agents**: jobs are sorted alphabetically by their displayed heading, and agents
  within a job by their displayed names. Each heading shows the job's name or prompt, with its agent count, the dot of its unhappiest agent, its status and, in amber, how
  many things in it need you. Its status is what a Fleet card would say of that job alone:
  **N working**, **finished** if it finished and you haven't seen it (never in amber), or
  **done**, **failed**, **paused** and the like. Where the amber count shows, it says that
  something needs you, and how many, so the words **needs you** are left out beside it. Under it is one row per agent, each with its status dot,
  the square of who made its model (above), the ◆ when it is an orchestrator (as on its Agent tab), plus a count when one needs you. A
  click opens the agent, and the navigator stays
  where it is. Groups start open; click a group's heading to close it. A project with
  one job still shows its group. Helpers are listed in their job like any agent. Once an
  orchestrator has ended (done, failed or stopped), its helpers that have ended too fold
  into one row right after it, such as **↳ 12 helpers · all done**, or **↳ 5 helpers · 4
  done, 1 failed** when they ended differently; its dot is the worst inside. It starts
  closed; its chevron opens it to their rows. A helper still running, or one that needs you,
  keeps its own row, so nothing waiting on you is folded away, and a fold needs two helpers
  or more. Opening a folded helper from elsewhere, such as its Agent tab, opens its fold.
  Folding only hides rows: each helper's transcript, last reply and cost stay.
  An agent's row has **✎** when you point at it or tab to it, and **F2** on a focused row does
  the same: it opens a box in the row's place to give the agent a name. **Enter** saves it and
  **Escape** puts it away. The name is what its row and its Agent tab show in place of its
  role. Empty the box to take the name away, and it reads as its role again. It is only a
  label: the agent's role, lane and rules stay as they were, and a running agent carries on.
- **Files**: the project's folders, its main one first. A folder opens and closes like any
  other row here, and while open shows its directories as a tree — folders first, then
  files, nested as deep as the folder goes. A file's row opens it on the Files screen; the
  navigator stays where it is. A folder, and each folder in it, has a **+** when you point at
  it or tab to it: it opens the Files tree's new-file box in place, and the file it makes opens
  on the Files screen ready to type in. A file or folder inside it has **✎** and **⌫** too, with
  **F2** and **Delete** on a focused row: they open the Files tree's own rename box and delete
  question, in place, and open tabs follow as they do on Files. The folder itself has neither.
  Nothing here marks a changed file; for that, open the folder
  on Files itself.
- **Needs you**: this project's waiting requests and alerts, one row each. The heading
  turns amber, with a count, when anything waits. A click opens that item in Needs you.

**The left menu chooses the project for project-specific screens.** Fleet always shows all projects. Click a project's name to scope the other tabs: Project shows its page, Actions its groups, Needs you only its requests and alerts, Files its folders, Preview its servers, Branches its branches, and Metrics, Notes and Repeating only its own. You stay on the tab you were on; on the Agent screen it opens that project's latest agent. **All projects**, at the top of the list, shows every project again (Project, Files and Branches then ask you to choose one). Opening a project or an agent from anywhere else selects it here too, and the choice is kept in this browser. The screens have no project pickers of their own; Actions' **filter projects** only narrows its All projects page. The top bar's "needs you" rail still counts every project, so nothing waiting elsewhere goes unseen.

Every project, submenu, job group and fold of helpers opens and closes on its own, and
what's open is remembered.
Each launched stack’s heading under **Agents** has **✎** when you point at it or tab to it,
and **F2** on the focused heading does the same. Give the stack a short display name and
press **Enter**, or **Escape** to cancel. Emptying it restores the original instruction as
the heading. This changes only the label: the instruction, branch and agents stay as they are.

When you launch a stack, its first agent or lead takes the title you entered, or the saved
stack name if you left the title blank. Other members add their role, as in **Website launch · Reviewer**.
An individual name takes precedence. With neither name, agents use their role, numbered
when needed. Renaming an agent also updates its open Needs You cards. Replies still go
to the same agent, even when two names match.

Projects are listed in the Fleet's **Sort by** order and follow it when it changes.
Dragging a project onto another in the navigator moves it there and switches the sort
to **my order**, as dragging a Fleet card does; dropping below the last project puts it
last.
A project's row has **✎** too, and **F2** on its name: the same box, to rename the project.
A project needs a name, so an empty one is refused.
**+** at the top adds a project: it opens Fleet's add-a-project form. To start work in a
project, use **+ spawn agent** on its Project screen. The icon at the far left of the top bar hides or
shows the navigator. On the Agent screen, an icon at the far right does the same for
the details panel (the same as **details** or `i`). A Fleet card always opens its
Project screen, whose left column shows that project's details, notes and actions. The
amber bar across the top still lights up from any screen.

Side panels and docks can be dragged to size by their edge: the navigator, the Project
screen's column and bottom dock, the Agent inspector and composer, the Needs you
queue, the Files tree and the Preview console. Arrow keys move a focused edge, and
double-clicking one puts that panel back to its usual size. Sizes are remembered in
this browser, and a panel sized on a big monitor shrinks to fit a smaller window,
then comes back when you do.

### Files tabs

Clicking a file in the tree, or a file name in an agent's transcript, opens it in a
tab. The tabs sit above the pane, and they can come from different jobs. A tab from
another job shows that job's name beside the file name. Two open files with the same
name show their folder too.

- **Switch** by clicking a tab, or with the arrow keys, `Home` and `End` once one has
  focus.
- **Close** with the tab's **`×`**, a middle-click, or `Delete`. The tab you were
  on before takes its place.
- **⑂ review full diff** opens every change in the job's worktree as a tab of its
  own. Press it again to close that tab.

Each tab remembers its view (rendered, raw or diff), where you'd scrolled to, and an
edit you haven't saved. You keep all of that when you go to another screen and come
back. The tabs, views and scroll positions also survive a reload. **Unsaved edits don't**:
reloading with one pending brings up the browser's "leave site?" prompt. A tab with
unsaved work shows **●**. Closing it asks first, and the file on disk is not touched
either way.

**Links in a rendered file open the file they point to**, in a tab, the way they
would on GitHub. `../Service-Mesh/notes.md` is relative to the file you're reading, and
`/README.md` is the repo root. If the file's own folder has no such file but the repo
root does, the root's is opened, because agents often write links that way. A
`#section` link scrolls to that heading. Cmd-click opens the link in a new browser tab.
Links to the web open in a new browser tab as usual. A link that leads out of the
worktree isn't a link. Images next to the file show up too.

A rendered file **fills the pane**, so wide tables and code blocks have room. If
long lines are hard to read on a wide screen, **¶ column** keeps it to a reading
column; that choice is remembered for every file in this browser. **⎙ PDF** prints the
rendered file on its own, on white, whichever theme you're in. Pick **Save as PDF**
in the print dialog to get a file named after the one you're reading.

**An HTML file** (`.html`, `.htm`) opens rendered too, as the page it is: its own
styles, images and scripts, so a chart or an interactive report works. A line above it
says it **runs sandboxed**. Its scripts run, but the page can't read or call Conductor.
It also can't send requests, submit forms, open windows or tabs, or move the app
somewhere else. A link in it opens inside the pane.

- **raw** shows its source, and **⑂ diff** works as for any file. ¶ column and ⎙ PDF are
  for markdown only.
- **What it loads.** Files from its own job's worktree, or its own project folder, load:
  CSS, images, data, and plain `<script src>`. So do copies on a CDN (`https://…`). A module script (`type="module"`)
  or a font file beside it doesn't; use the CDN copy.
- **What it can't load.** Nothing else Conductor serves: no other job's files, no other
  folder's, no dev server's preview and no part of the app. Its address is a long random
  key that works for its own worktree or folder only, so it can't name another one.
- **What is left.** A page can still send you somewhere: a link, or its own script, can
  point the pane at another address. If that address is Conductor's, the pane shows
  what came back, still sandboxed, and the page that sent it is gone, so it can't read
  it. A page can also send what is in it to a site on the web it loads from. It has
  nothing of Conductor's to send, only its own text and files. Open pages you'd open in
  a browser.
- **After a restart** the page's key is forgotten. The pane asks for a new one the next
  time the page changes or you open it again. If it says **no such page**, close the tab
  and open the file again.
- **With `CONDUCTOR_TOKEN` set**, a page doesn't load, as images don't.
- **When it reloads.** It reloads when it's written. If only its CSS or JS changed, press
  **↻**.
- A link to an `.html` file in a markdown file or a transcript opens it here, rendered.

A file an agent **deleted** stays in the tree with a **deleted** badge, because git
still has it. Opening it shows git's last copy, read-only, under a banner saying so.
A tab whose file can't be opened any more says why and offers **retry** and **close
tab**. It doesn't blank out.

### Making a new file

Every folder row in the Files tree has a **`+`** at its right, which shows when you
point at the row or tab to it. Each tree's heading has one too, for the top of that
tree. The folders in the navigator have the same **+**. It opens a box under the row with the folder already in the name and the file
name selected (`docs/notes/untitled.md`), so typing replaces `untitled.md` and keeps
the folder.

- **Enter** makes the file, **Esc** (or the **✕**) puts the box away.
- **Any name works**, `.md`, `.txt`, `Makefile` or nothing at all after the dot. A name
  with folders in it, such as `docs/notes/x.md`, makes the folders.
- **A name that is taken is refused**, whether it is a file, a folder or a link, with
  "… already exists" under the box. Nothing is replaced, so you can't empty a file by
  asking for it again. Change the name and press Enter. The same goes for `..`, an
  absolute path and anything under `.git`, which are never written.
- **It opens ready to type.** The new file opens in a tab with the editor already on it
  and the cursor in it; **⌘S** saves, and **Esc** stops editing, leaving the file empty.
  Until you type, nothing is unsaved. An empty file shows "This file is empty" rather than a blank pane.

It works in a job's worktree too, including while an agent is running there: the file
is yours, not the agent's, like any edit you make. In a project's own folders the tree
is read again for you, since Conductor doesn't watch those.

**+/**, beside the **+**, makes a folder the same way: the box starts at `new-folder` in the
folder you asked from, a name ending in `/` is fine, and folders above it are made too. A name
that is taken is refused. The new folder opens in the tree, empty, ready for a **+**.
An empty folder shows in the tree when git would call it untracked; one your `.gitignore`
excludes, and anything under it, does not, as `git status --ignored` has it. In a folder with no git,
every empty folder shows.

### Renaming and deleting

Every row in the Files tree, file or folder, has **✎** (rename) and **⌫** (delete) beside it,
shown when you point at the row or tab to it. On a focused row, **F2** renames and **Delete**
(or **⌘⌫**) deletes.

- **Rename** opens the name box in the row's place with the whole path in it and the name
  selected (a file's without its extension), so typing renames it and a different folder in the
  path moves it there. **Enter** renames, **Esc** leaves it as it was. A name that is taken is
  refused, except the same name in another case (`readme.md` → `README.md`), which is a rename.
  A folder can't be moved into itself. Open tabs follow: a tab on the file, or on anything in the
  folder, is now on the new path, with its view, scroll and any unsaved edit.
- **Delete** asks first, under the row. A file: one question naming it, and whether git has it
  (git keeps its last commit; a file git doesn't have is gone for good). An empty folder: one
  question. A folder with files in it: first **Delete notes/ and the 12 files in it?**, then
  **Are you sure? 12 files go with notes/**; only the second yes deletes. The count is of what is
  on disk, ignored files and `node_modules` included, so it can be more than the tree shows.
  **keep it** (or **Esc**) is the default. A folder with a git repository inside is never
  deleted from here. Open tabs on what was deleted close; an unsaved edit in one is named in the
  question first.

A file git has stays in the tree after you delete it, with a **deleted** badge, as one an agent
deleted does. Nothing outside the tree's folder, and nothing under `.git`, can be renamed or
deleted, and neither can the tree's own folder.

### Moving a file or folder

Drag a row in the Files tree onto a folder row to move it into that folder, or onto the tree's
heading to move it to the top. The row you drag fades and the folder it would land in is marked; a
file row takes nothing. Without a mouse, **→/** beside **✎** opens the name box in the row's place
with the folder it is in already filled in and selected: type another folder (empty is the top)
and press **Enter**, or **Esc** to leave it.

A move is a rename, so the same rules hold: a folder can't go into itself or anything in it, and a
name already taken in the target folder is refused, with the reason under that folder. Dropping it
on the folder it is already in, or choosing that folder, does nothing. Open tabs follow the move
with their view, scroll and any unsaved edit, and the target folder opens to show it. Moving isn't
offered in the navigator; open the folder on Files.

A file link in an agent’s reply opens the current file in its job’s worktree. After that
worktree is removed, Files can show a read-only copy from the project’s default branch and
labels it with the branch name.

### A project's directories

A project can have **more than one folder**. The **main** folder is its path: jobs start
there, and worktrees are cut from it. The others are **referenced** folders that its agents
may also read and edit, and they're the only other ones the Files screen shows. To see a
folder on Files, add it to the project; nothing else is listed.

Give a project its referenced folders when you add it, or later: **`1`** → the **`…`**
on the project's card → **`▤ folders…`**:

- The main folder is at the top, marked **main · agents work here**. To change it, use
  **✎ edit project**.
- **add a referenced folder** takes a path, with completion as you type. `~` is your home
  folder. Adding one the project already has just says so.
- **✕** beside a directory, then **forget it**, removes it **from Conductor only**.
  The folder and everything in it stay where they are; Conductor stops showing it and
  agents stop being given it.

**What agents get.** An agent still works in its job's worktree, or in place in the
main folder, exactly as before. From its next run it can also reach the project's
referenced folders, and **edits them in place**: they are not worktrees, so there's no
branch to review and nothing to merge. A directory that has gone missing is left
out, and the run goes ahead without it.

**On Files (`6`)**, the column starts with a **Project** picker. It opens on the project
you were last looking at, on the Project screen or in an agent. A folder under **Files**
in the navigator opens Files on that folder. Choosing another project in the picker makes
it the one `2` opens on.
A link from a transcript opens its own job's files instead. Below the picker you get one
tree per directory, each with its own changed-file count. **↻** re-reads a directory,
since Conductor watches only job worktrees, not these. Picking a **job** as well adds
its worktree at the top of the list, marked **◉ watching**. If the job runs in place in
the first directory, that tree is the job's. Tabs from different directories sit side
by side like tabs from different jobs, and **⑂ review full diff** is for whichever
tree your open file is in. A folder inside a larger git repository shows only its own
changes. A nested repo inside a folder — a clone someone checked in, or a submodule — opens the same
way, all the way down, with its own folder marked by its branch. Its changes show as its
own, four levels deep (Amendment 158): a file changed inside it is badged at its own path, its
folder adds up its files' lines, and the file's diff is the nested repo's diff of it. A nested
repo with nothing changed shows no badge at all.

### Editing or removing a project

**Removing** is in two places, Spawn and Fleet, because either is somewhere you
might notice the list is wrong:

- **Spawn** → section **`2 · where`** → the **`×`** on the row. For a path you just
  mistyped, without leaving the screen you're setting up.
- **`1`** → the **`…`** on the project's card → **⌫ remove project**. For a project
  you're finished with.

The navigator lists projects too, but has no remove.

**Editing** is on the Fleet card: **`1`** → **`…`** → **`✎ edit project`**. To change only the
name, the project's **✎** in the navigator does it too.

It changes the name and the path. The name is cosmetic. The path is
not — it is what worktrees were cut relative to, so changing it moves nothing:
existing worktrees, transcripts and job records keep pointing at the old directory,
and only new work uses the new one. The panel says so, in amber, whenever the project
already has jobs. Two paths are refused: one that doesn't exist, and one another
project already holds.

It also sets the project's **test command**, what a job's **when done:** test runs in its folder (`make test`, say; empty for none, and then test can't be turned on), and its **colour**, the bar down its left edge (see [the navigator](#4-the-screens)):
**auto**, the default, edged in the colour it gives now, or one of eight swatches to keep that one. A project gets its auto colour when it is added, and keeps it: adding or removing another project never changes it.

Removing asks first either way, and the question tells you what it's about to forget:
the jobs, the agents and the recorded spend.

Adding a folder you already have registered does **not** create a second project — it
selects the one that already points there, and says so.

It removes the project **from Conductor only**. Nothing is deleted from your
machine:

- your files are untouched — Conductor never had a copy of them;
- worktrees under `<repo>/.conductor/wt/` stay exactly where they are;
- every branch an agent made still exists, commits and all.

What goes is the bookkeeping: the project, its jobs and agents, their transcripts,
any pending requests, the change badges and the dev-server registration. That part
is not recoverable — add the folder again and you get a clean project with no
history, not the old one back. The worktrees and branches are still on disk, so
finished work is still there to merge; what you've lost is Conductor's record of
who did it.

Two things it deliberately keeps: the append-only event log, and the day's spend
total. A removal isn't a refund, and the daily budget shouldn't reset because you tidied
up. (An agent's own spend today goes with the agent: a removed agent has no budget left. Its
project's spend, today, this month and in total, keeps what it spent.)

If any agent in the project is still running, the removal is **refused** and names
the ones in the way. Interrupt them on the Agent screen first — Conductor won't
kill work in flight on a button labelled "remove".

### Delete merged branches

On the Branches screen (`8`), select a branch and press **Delete**, or press
**⌫ Clean up merged (n)** in the head to do every merged branch at once. Either asks
first, naming each branch, its folder and its job. A branch goes with its folder:
`git worktree remove` (never forced), then `git branch -d` (never `-D`). Origin is never
touched: a branch you pushed stays there.

**Delete** is greyed, with the reason beside it, when the branch:

- is main (the branch everything is compared with), or is checked out in the project's
  own folder;
- isn't merged into main: it has commits main doesn't, or it has commits its upstream on
  origin doesn't (`git branch -d` checks against that; push it first);
- has uncommitted files in its folder, untracked ones included;
- has an agent working, blocked or queued on it;
- belongs to a job. **A finished agent can still be messaged, and it needs its folder
  then**, so a job's branch stays unless you tick **forget its job too (its transcripts
  stay)**. Ticked, the job is removed first, as **✕** on the Project screen removes it:
  its agents can't be messaged afterwards, and their transcripts and spend stay in the
  history.

**Clean up merged** tries every merged branch, oldest first, one at a time, with the same
checkbox for the jobs. The ones it can't remove stay, and the result lists each with the
reason.

### Pull and rebase a branch

On the Branches screen (`8`), select a branch. Both run in the branch's own checkout, so it
must be checked out somewhere, with no tracked changes and no agent working on it. Each asks
first.

**Pull** is offered when the branch has an upstream. It fetches that remote (never pruning),
then fast-forwards the branch to it: never a merge commit, never forced. It is refused when
there is nothing to pull, and when the branch has diverged from its upstream (each has commits
the other lacks): the reason says **diverged — merge or rebase**, and you choose.

**Rebase onto main** replays the branch's commits on top of main, rewriting them. It is
refused when the branch already has everything on main, or shares no history with it. On a
conflict the rebase is undone, so the branch and its folder are as they were, and the files
are listed, as a merge's are.

**A pushed branch can be rebased, but Conductor won't push it afterwards.** Its commits on
origin are the old ones, so the next push needs a force, which Conductor never does. The
confirm says so before you rebase: "this branch is pushed; after rebasing, the next push needs
a force, which Conductor never does — you'd do it yourself". After the rebase, **Push to
origin** is greyed with the same sentence. To publish it, push it yourself in a terminal.
Conductor keeps this in memory, so after a restart Push is
offered again and origin's rejection is what you see.

### Branches in another repo

A project can hold more than one repo: an extra directory that is a repo, or a repo nested
inside the project's folder or an extra directory (up to four levels down), the ones Files
marks with their branch. When it does, the Branches header has a **repo** picker. It starts on
the project's own folder each time you open the project, and lists the others by where they
are, such as `myapp/vendor/lib`.

Picking one shows that repo's branches, and every action (merge, commit, push, pull, rebase,
fetch, delete, clean up) runs in that repo only, against its own origin. Two repos can have a
branch of the same name; they are separate. Another repo is always drawn against its origin's
default branch, else the branch it has checked out, else `main` or `master`: **compared with**
and **Make default** are only for the project's own folder. Jobs are only in the project's own
folder, so no branch in another repo belongs to a job. The branch it has checked out is **live**
while an agent that can reach the repo is working, and nothing runs on it then. Every agent can
reach the project's extra directories, so for a repo in one of those any working agent counts;
for a repo nested in the project's own folder, an agent working in that folder (in place or on a
branch of its own) does, and one in a worktree of its own doesn't.

---

## 5. How much rope to give an agent

Set per job, at launch — and changeable per agent afterwards, from the **interaction**
row at the bottom of the Agent screen (`4`). All six modes are selectable there; Spawn
offers five, without **don't ask**. The names below are the Agent screen's; Spawn calls
**plan only** "plan first".

| Mode | Behaviour |
|---|---|
| **plan only** | Explores and proposes, never edits. Good for "tell me what you'd do". |
| **ask me** | Asks before anything that needs approval. |
| **auto-accept edits** *(usual choice)* | File edits inside the worktree go through; shell commands still ask. |
| **don't ask** | Anything that would prompt is denied instead. A fixed, predictable tool surface. |
| **auto** | A model classifier answers the permission prompts in your place. |
| **⚠ bypass** | Approves nearly everything, and nothing reaches Needs you. Only in a throwaway worktree you don't mind losing. |

Two things hold regardless of mode:

- **`disallowedTools` survives every mode**, including bypass. It's the real
  safety net — put genuinely destructive patterns there, not in a softer setting.
  The Guardrails panel on the Agent screen distinguishes a rule that names a whole tool
  (`Bash` → **denied**) from one that names a command within it (`Bash(git push:*)` →
  **asks · 1 denied rule**). A tool missing from the allow-list *asks*; it is not denied.
  The SDK removes those tools from the agent's context entirely, so a read-only
  role stays unable to edit files even if you switch it to bypass. It *can* run
  shell unattended in that mode, which is the part worth thinking about.
- An agent's questions to you are never answered for you. Conductor adds no other
  "always ask" rule: don't count on any mode to stop before a destructive command.
  What must never happen belongs in `disallowedTools`, which no mode overrides.

Changing autonomy on a working agent: its **mode and effort** take effect now, in the run
that is going (on Copilot, from its next tool call and next message). Its **tools and budget**
take effect on its **next** run: they are fixed when a run starts, and the run isn't stopped
for them. The Agent screen says so under the mode row while an agent is working, and after a
change says which it was. Two exceptions wait for the next run too: switching Claude to
bypass, unless the run started in it, and taking a Copilot agent's effort off (Amendment 178).

---

## 6. Money

Each agent is a live Claude Code session billed at normal API rates. Several at
once adds up quickly.

- **Set a budget per agent** in Spawn: **⏱ budget per agent per day $**, $25 by default.
  It is **per day**: it counts what the agent spends *today* (your machine's local day) and
  goes back to zero at midnight, whatever the agent spent yesterday. It used to be a
  lifetime figure, across all the agent's runs; it is not now. The job's budget is the
  sum of its agents' budgets, counted the same way. **It warns; it never stops.** Past its
  budget an agent keeps working, however far past it goes: the composer says **over today's
  budget: $27 of $25 — a warning only; it keeps working**, and Needs You raises an **Over its
  daily budget** card with **+$10** and **+$25**, which quiet it. Nothing pauses, refuses or
  holds an agent for its budget, and Claude is given no spending limit for a run, so a runaway
  agent is yours to interrupt from its composer. A budget in tokens works
  the same way. Claude's spend is known when a turn ends, so the warning for a Claude agent
  arrives with the turn that crossed the budget.
- **At midnight the budgets start again, and nothing else happens.** An agent that is over its
  budget is under it again, and its warning goes. Nothing is continued: an agent a budget
  paused before budgets only warned stays paused, as a **Paused by its budget** card, until
  you press **continue** (or send it a message), which is never refused. Every open page
  redraws its bars at zero without a reload. A run that is going when midnight passes is
  counted on the day its result arrives.
- **Settings (9) has one of these.** Under **Agents**: *when the model can't be reached, wait before
  each try* (seconds, commas between; one to five waits, each from 1 to 1800; default
  `5, 15, 30, 60, 300`). The ceiling and the midnight continue that were beside it are gone; a
  value you had set for either is left in `settings.json` and read by nothing. A field says what is wrong as you type and is kept on
  Enter or when you leave it; **Esc** puts it back. Each applies at once, to every agent.
- **The details panel shows both figures.** The bar says **today $4.10 of $25**, which is
  what the budget counts; **spent today $4.10 · total $31.40** under *Agent* is today's beside
  everything the agent has spent, for information. Its lane on Project and the budget in Edit Agent show the same pair; an engine that reports no dollars shows both in tokens. Agents that existed before daily budgets have nothing recorded for
  today, so they start the day at zero.
- **Every budget fills in the same colours as the daily one.** Green while there's room,
  yellow from 75% of the budget, red from 95%, and from 100% it reads red and says **over**.
  You see it in the details panel's bar, the budget in Edit Agent,
  the agent's tab, its lane on Project and its row on a Fleet card. A budget in tokens colours
  the same way.
- **A job's budget works the same way.** When the job passes the sum of its agents' budgets
  today, Needs You warns, and agents still to start go ahead, however far past it is.
- **The daily budget in Settings** (the status bar's meter) is a different, warn-only figure: the whole
  machine's spend today. It also starts again at midnight.
- **The monthly budget in Settings** is the same for the month: the whole machine's spend from the
  1st, in local time. A project can have its own, from its Fleet card's **Edit**. Reaching either is
  a **Monthly budget** card in Needs You, and nothing else: agents keep going.
- **When the AI gateway says a different month**, set Conductor's to it. Under the monthly budget
  in Settings, the line **this month $X · match the AI gateway**, in a green-edged box of its own, opens **the gateway says $ [ ] ·
  set · cancel**: type the gateway's figure for this month and **set**. Conductor keeps the
  difference as a correction and counts on top of it, so the next spend adds to the gateway's
  figure. The line then says **this month $52.40 (corrected +$12.40 from $40.00 counted, set 9 Nov
  14:05) · change · clear**. The fleet's monthly budget uses the corrected figure. Each engine's, route's and project's month, and
  Metrics' days, stay as counted, and the **By provider** tables say so while there is a correction.
  **clear** goes back to the month as counted, and the 1st starts a new month with no correction.
- **Or let Conductor read it from the gateway.** The gateway bills at its own rates, which run higher
  than the ones Claude Code counts with, so a figure you type drifts again from the next run. Under
  the month's line, set **the AI gateway's monthly budget** (e.g. `2000`). Conductor then asks the
  gateway what is left of that budget, every 15 minutes, at the start of each month, when Conductor starts
  and as soon as you set the budget. It sets the month to the budget less what is left. The
  line reads **this month $1221.25 (the AI gateway's: $778.75 left of $2,000.00, read 19:30; $1004.29
  counted)**. The status bar's **AI Gateway** item shows the remaining balance. **read now** reads it at once and says
  what happened. The question costs nothing: it asks for 0 tokens, which the gateway refuses before
  any model runs, and only if that answer says no balance does it ask for 1 token (a fraction of a
  cent). A read that fails leaves the month as last read, and a balance above the budget you set is a
  budget set wrong, so it changes nothing. The gateway's figure includes anything else using your
  token, such as Claude Code in your own terminal. Each engine's, route's, project's and agent's
  spend stays as Conductor counts it. Empty the budget to stop reading.
- **Each engine can have a monthly budget too**, in Settings → **monthly budget by provider**:
  Claude in dollars, Copilot and OpenRouter in tokens (input plus output), and under Claude each
  route. A route is the prefix before `.anthropic.` in the model's name, so
  `us.anthropic.claude-sonnet-4-5` is **Claude · us**, and a model with none, such as `opus`, is
  **Claude · no prefix**; a `[1m]` on the end makes no difference. Reaching one is a **Monthly
  budget** card naming it, and agents keep going. An
  agent's spend counts under the model its run started on. What agents removed before this was
  added spent isn't counted for their engine, and an older agent's spend counts under the model it
  has now.
- **Today's spend is in the status bar**, and in `make status`. It counts dollars only, so
  Copilot and OpenRouter agents, capped in tokens (§2, "Choose the engine"), add nothing
  to it. Each project's total is on its Fleet card and in Metrics' **By project** table.
- **Provider allowances in the status bar** show the AI Gateway monthly balance, ChatGPT weekly
  percentage left, and Claude 5-hour and weekly percentages left when available. Open an allowance
  for its gauge, local reset time, countdown and last reading. The fill shows how much remains.
  The **On pace** marker shows how much would remain at the time of the reading if use were even
  through reset. Red means 5% or less remains,
  yellow means the allowance is projected to run out before reset, and green means it is on track.
  Gray indicates stale or unavailable information. Each allowance is evaluated independently.
- **Each project shows today $a · month $m · total $b**, on its Fleet card and in the Project screen's
  header and column, and Metrics' **By project** table has each one's monthly budget beside its month. Its total keeps what removed agents and jobs spent (from before this, it
  counts only the agents the project still had). An engine that reports no dollars adds its
  tokens beside the dollars.
- **Metrics** (`m`) adds spend up by model, with tokens, calls, time and errors, for
  today, 7 days or all of it, for every project or one, and keeps it after a job or agent is
  removed. Copilot and
  OpenRouter show tokens there, not dollars. Its **By provider** table has each engine, and each
  Claude route under Claude, today and this month, against its monthly budget. That table is
  every project's, whichever you pick.
- **Parked agents cost nothing.** Blocked work isn't burning anything.
- **Settings** (`s`) → **agents running at once** (default 7, up to 32) caps concurrent
  *live* agents, and extra ones queue. It applies at once: raising it starts queued agents,
  and lowering it stops nobody, so nothing new starts until fewer than the limit are
  running. `CONDUCTOR_SLOTS` sets the default when Settings hasn't. A message sent to a
  finished agent restarts it straight away when a slot is free. When every slot is taken it
  **waits for a slot**: the agent reads *queued*, the composer says *Waiting for a slot: it
  goes when one frees*, and the message sits above the box as **⏲ waiting for a slot**, where
  ✕ cancels it and the agent goes back to what it was. It is kept in the database, so it
  survives a restart, and it goes, word for word, in the agent's own session, as soon as a slot
  frees, ahead of the agent's other waiting messages. Several go one per turn, oldest first.
  A message due at its time, and the ask to hand off when an agent ends without `hand_off`,
  wait the same way.
  Parked agents don't occupy a slot, and nor does an agent waiting on a question it asked
  you. When you answer, it counts again, so for a moment more may run than the limit.
- Cheaper models for mechanical roles is the easiest saving — validators and
  scribes rarely need the strongest model.

To look around without spending anything:

```bash
make fixture     # a recorded job, plus an agent on OpenRouter
make fixture FIXTURE=session-basic   # the two-agent job alone
make attention   # the attention queue, with a parked request and a question
```

Both replay through the same machinery as live data, so what you see is real
behaviour.

---

## 7. When things go wrong

**Start here:** `make status`. It reports the daemon, the web app, and the fleet —
jobs, agents by status, who's blocked and for how long, slots, spend. Its `build`
line gives the commit the daemon is running, when that commit was made, and when the
daemon started.

**Which code is running.** **Diagnostics** (`d`) → **Build** shows the commit, its date,
the daemon's start time and the Node version. A `*` marks a daemon that started with
uncommitted changes. If **Build** says the daemon is behind, `make restart` loads the current code.

The bottom bar opens **Diagnostics → Build**. Conductor checks its own GitHub origin’s
**main** branch at startup, every 15 minutes and on **Check now**. All tabs share the
daemon’s result. Failures delay automatic retries to 30 minutes, then an hour. The check
uses existing GitHub CLI or token access when available and can read public repositories
without signing in. It never updates a checkout or restarts the daemon.

Green means the running commit and local main match GitHub. Yellow means GitHub main
contains newer commits. Orange means the checkout changed since startup. Check the
branch and HEAD before restarting, especially if both warnings appear. Gray covers
unavailable or stale checks, local edits, detached HEAD and histories that are ahead or
diverged. Build shows the last successful check, revisions, and a comparison link when
the revisions differ. An unknown comparison means the history could not be confirmed.


**Live updates.** The status bar shows **● Connected** when the live feed is open.
When it reconnects, it marks updates as stale. **Diagnostics → Feed** shows the daemon's
listening port, feed status and cursor sequence.

| Symptom | Cause |
|---|---|
| An agent fails with a 400 about its model, or the composer says the API **no longer serves** it | The model was retired. Pick another in Edit Agent; it applies from the next reply. Agents from before exact ids may show a **nickname** warning. They still run, on whatever your settings say the nickname means. |
| The model list says **not checked against the model API** | Conductor couldn't read a credential or reach `ANTHROPIC_BASE_URL/v1/models`; the note says which. A Claude.ai login isn't a credential Conductor can use for this. The list shown is Claude Code's. |
| Browser won't connect | Use `http://localhost:5173`, **not** `127.0.0.1:5173`. Vite binds IPv6 loopback only; the IPv4 address refuses and looks exactly like a crash. |
| `make start` says **Dependencies are out of date**, or the browser shows Vite's **Failed to resolve import** overlay | A pull changed `pnpm-lock.yaml` and `node_modules` is still the old install. `make start` and `make restart` check this first and start nothing, so a running app is left as it was. Run `make install` (or `pnpm install`), then `make start`. `CONDUCTOR_AUTO_INSTALL=1 make start` installs by itself instead (`pnpm install --frozen-lockfile --prefer-offline`). |
| Screens blank, feed says reconnecting | Daemon is down. `make start`. The browser holds its cursor and replays the gap, so you lose nothing. |
| `not a git repository` on launch | **New branch:** and **new branch per launch** need a git repo — they create a branch, so there is no way round it. Use the first pill, `⚠ default branch`, which doesn't, or `git init` the directory. |
| A launch on **new branch:** is refused (409) | The branch you named is the project's default branch, or is checked out already (the message says where: another job's worktree, a worktree of yours, or the project's folder). Name another branch, or finish the work where it is checked out. |
| The terminal tab shows a banner and a command runner | The terminal library (`@lydell/node-pty`, a native module) didn't load; the banner says why. Run `pnpm install` again without `--no-optional`, and not on a `node_modules` copied from another machine, then `make restart`. |
| The terminal says **16 terminals are open already** | That's the most live shells at once, the Agent screen's and the Terminal dock's together. Close a tab you're done with (× ends its shell). |
| The daemon log says a folder **has more than 10,000 entries — not watching it** | That job's folder is too big to watch file by file, so its edits aren't reported live as it works; everything else about the job works. It used to run the daemon out of file handles and crash it on start. |
| Port already in use | `make stop` clears both ports, including children orphaned by a hard kill. |
| The dock icon says **Conductor didn't start** | It tried `make start` through your login shell, then again on the PATH recorded at install, and nothing answered. What `make start` said is in `.conductor/run/dock.log`. Run `make start` in a terminal to see it live. |
| The dock icon says **Conductor moved** | The icon points into the checkout it was installed from. Run `make dock` from where the checkout is now. |
| No dock icon on Linux | Pinning is GNOME's (stock Ubuntu). Elsewhere Conductor is in the app menu — pin it from there. `make dock` puts it back if it was removed. |
| An agent **was waiting on a tool that is no longer there** (`tool_deferred_unavailable`) | It resumed onto a call to an MCP tool (Lucid, Jira…) before that server had reconnected, and the SDK won't run it. Conductor now moves the session past the lost call and carries on, telling the agent what the call was and what you decided. You'll see that note as an `auto` turn. If it can't, the failure says it could not be moved past the call. An agent that failed this way earlier recovers the same way: send it a message. |
| A fix you just made isn't there | Check **Diagnostics → Build**. If the daemon is behind, run `make restart`. |
| An agent seems stuck | Check its sparkline. Flat means no tool calls — it may be thinking, or wedged. Open the Agent screen and read the tail; interrupt and redirect if needed. |
| A decision didn't take | The card stays up saying the agent isn't unblocked yet until the daemon confirms. If it reports a failure, the agent really is still blocked. Conductor won't pretend otherwise. |
| Numbers disagree between screens | Worth reporting. Every serious bug found while building this was caught exactly this way. |
| Can't remove a project | An agent in it is still running. The refusal names it — interrupt it on the Agent screen, then remove. |
| Can't change a project's path | Either the directory doesn't exist, or another project already points at it. The refusal says which. |
| An agent says **lost its folder: it was deleted** | Its job's worktree was removed, by `git worktree remove`, a clean-up or by hand, while the agent could still be resumed. Nothing is started there. In Needs You, **recreate folder and continue** puts the worktree back at the same path: on its branch with what was committed there, or, when the branch was deleted too, on a new branch of that name from the branch the Branches screen compares with. Then the agent carries on in its own session, told that uncommitted work is gone. A job working in a folder of its own (branch or in place isolation) can't be recreated: put the folder back. If its branch is checked out somewhere else by then, recreating is refused and the message says where: remove that worktree or check out another branch there, then recreate. |
| A message to a **done** agent is refused: **its folder … is gone** | The same lost worktree, found when you wrote to it. The agent stays done and your message stays in its box. The notice under the box has **recreate folder and send** (**recreate folder** when the box is empty): it puts the worktree back as above, then sends the message in the agent's own session. Needs You, and the Needs you panel on the agent's screen, also get a **Folder gone** card with **recreate folder**. The card clears once the folder is back. A job working in a folder of its own gets neither button: put the folder back. |
| Removed a project by mistake | The files, worktrees and branches are all still there (§4). Add the folder again; you get a fresh project, and the old transcripts and spend history are gone for good. |
| **Delete** on the Branches screen is greyed | The reason is beside it: the branch isn't merged into main (merge it first), has uncommitted files (commit or discard them), has an agent on it (wait), is checked out in the project's folder (switch it), or belongs to a job, whose agents may still be messaged and need its folder. Tick **forget its job too** only when you are done with that job. |

**When the model can't be reached.** Claude Code retries a model call by itself first. If it
gives up and the run ends because of the model API, and not because of anything the agent did,
Conductor waits and tries again, up to five times, **5 s, 15 s, 30 s, 60 s and 5 min** after
each failure (Settings (9) sets the waits, one to five of them, so how many tries too), resuming
the agent in its own session. That covers no network, a busy or
throttled API, and server errors. It does not cover a refused login or a billing problem (those
need you, and show as before), an agent you paused or stopped, or an error the
model would give the same way every time, such as a prompt that is too long. It is the same for
Claude, GitHub Copilot and OpenRouter agents.

- While it waits the agent is **queued**: the Agent screen shows *Reconnecting in 30 s (3 of 5)*
  above the transcript with **retry now** and **stop retrying**, and Fleet and the Project
  screen's lines say *reconnecting in 30 s (3 of 5)*. From the first try Needs You has the same
  card, and it chimes like any alert, once for the whole wait.
- It **gives up its slot** while it waits, so something else can run, and takes one again when
  its time comes. If every slot is taken then, it waits for one like any queued agent.
- Its **job stays working**. A failed agent fails its job; a waiting one does not.
- When it tries again it is told the model couldn't be reached, that a tool call that was
  running was stopped, and that anything it had running in the background is gone.
- Any **real reply from the model** starts the count again: the next failure waits the first
  delay (5 s by default). An
  error message that the SDK writes in the model's place is not a reply. What a retry spends
  counts against the agent's budget like any run.
- After the last try fails (the fifth, by default), the agent is **not failed**: it waits for the
  model to come back (below). **stop retrying** gives up at once, and the agent ends failed.
  Continuing a failed agent gives it its tries again.
- **Short tries do not survive a restart.** The daemon forgets them, and an agent that was
  waiting for one resumes on its own like one the restart interrupted, with all its tries again.
  An agent waiting for the model does survive one: see below.

**When the model stays down.** Conductor never gives up on the model by itself. Once an agent's
short tries are spent it is **paused**, and its transcript says *can't reach the model — waiting
for it to come back; it carries on by itself then*. Every agent on that provider that gets this
far waits in one outage, and Conductor checks the provider itself, without starting the agents:
**30 s, 1, 2, 5 and 15 min** after the outage began, then **every 15 min**, for as long as it
takes. The check asks the provider for its list of models, which costs nothing and starts no
agent.

- When a check answers, the agent that has waited longest goes first, alone, in its own session,
  told the model couldn't be reached. Once the model answers it, the rest follow, 5 s apart, so a
  fleet doesn't land on a provider that has only just come back. If that first agent fails
  again, they all keep waiting, and the next check is a step further on the schedule, not back
  at 30 s.
- While it waits, the agent holds **no slot** and spends nothing. Its **job stays running**, on
  Fleet, the Project screen and its own header, and its own line says *waiting for the model*.
  Needs You has one card for the provider (above), and the status bar says **⚠ Claude down**.
- **A throttle says when.** When the API said when it will answer again (a `Retry-After`, or
  Claude's usage limit and its reset time), nothing is checked before then, and the card says
  *the limit resets at 15:00*. A throttle that ends later than the next short try would come
  goes straight to the wait, without the short tries.
- A new agent launched while the outage lasts makes its short tries first, in case the trouble
  has cleared, then joins the wait.
- The Agent screen shows *Waiting for Claude to come back* above the transcript, with **retry
  now** (check now) and **stop waiting** (this agent alone ends failed). **▶ resume**, or a
  message you send it, starts it at once, out of the wait.
- A laptop that slept through the schedule checks within a minute of waking. **Pause all until**
  leaves waiting agents as they are and starts none of them before its time; when it ends, the
  model is checked at once.
- **It survives a restart.** The daemon puts every agent that was waiting back in the wait, from
  when it began, and checks at once.
- What still fails at once, for you to fix: a login or billing problem, and an error the model
  would give the same way every time, such as a bad request or a model that no longer exists.

**Stopping an agent**, in increasing order of finality, all on the Agent screen (`4`):

| | |
|---|---|
| **⎋ interrupt** | Stops the current run. The agent stays and can be redirected. |
| **⏸ pause** | Puts it to sleep: frees its slot and keeps its conversation. It asks until when: until you resume it, or a time at which it resumes by itself (below). **▶ resume** wakes it in the same session, once a slot is free. |
| **✕ terminate** | Ends it for good. Confirms first, and is not undoable. |

**Pausing is sleeping.** A paused agent holds no slot and costs nothing, and it keeps
its transcript and its SDK session for as long as you like, across daemon restarts.
When you wake it, it is told it was paused. A tool call that was running when you
paused is stopped, and its transcript shows **stopped before it finished**, so the
agent is told to check what that call did. If the agent was waiting on your answer,
pausing keeps the question in Needs You, and answering it wakes the agent. If its job
was paused, waking the agent reopens the job.

**Pausing until a time.** **⏸ pause** opens a short menu: **until I resume it** (as it always
was), **15 min**, **1 hour**, **4 hours**, **tomorrow 09:00** or **at…**, which asks for a date and
time in your own time zone. Each line says the time it wakes at, so **tomorrow 09:00** after midnight
reads as the morning of that day, not the next. **Esc** closes it. At its time the agent is
resumed as **▶ resume** would, in its own session, within a few seconds, and its transcript says
**paused by you until 14:05**, then **resumed at the time you chose**. While it sleeps the header
reads **paused · resumes 14:05** and, beside **▶ resume**, **resumes 14:05** with **change** (the
same menu, without until I resume it) and **clear** (it stays asleep until you resume it); one you
paused with no time has **set a time** there. **▶ resume**, **✕ terminate**, deleting it or its
ending clears the time. While **pause all** holds, a time that comes waits for it to end, and the
agent resumes at the next look after. The time is kept with the agent, so it survives a restart;
if the daemon was off at its time, it resumes the agent as it starts. An agent waiting on your
answer is paused at once, without the menu, as before: answering it is what wakes it. Only your
own pause takes a time: an agent paused by **pause all**, or waiting for the model to come back,
carries on by itself already.

**Pausing everything until a time.** **⏸ pause all…** in the status bar, on every screen,
asks for a date and time in your own time zone, with **1 h** and **tomorrow 09:00** as
quick picks. From then until that time:

- every working agent is paused, as **⏸ pause** pauses it: its conversation is kept and its
  slot freed, and its transcript says *paused with everything until the scheduled time*;
- nothing starts by itself: queued agents, new jobs you start, and agents you **▶ resume**
  wait in the queue;
- an agent waiting on your answer keeps its question, and a message you send still goes
  through, because those are you acting (with every slot taken, it waits for a slot first);
- a message scheduled for that time waits too.

The status bar reads **⏸ all paused until <time> · in 3 h**, and **▶ resume now** ends it
early. At the time, the agents the pause paused carry on in their own sessions, and the
queue starts. One you paused yourself stays paused. If the daemon was off when the time
came, it does this when it starts. The time is kept in `settings.json`, so it survives a
restart, and is removed once it has passed.

**Sending a message later.** Type the message, then press **⏲ later** beside **send**. Pick
a date and time (your time zone, with **in 1 h** and **tomorrow 09:00**), and press
**schedule**. It waits above the message box as **⏲ tomorrow 09:00 EDT · in 13 h** and its
first line, with ✕ to cancel it. At its time it goes to the agent exactly as if you had
pressed send then: into a run that is going, or waking an agent that had finished. It is
then in the transcript, and gone from the list. It goes out at most a few seconds late,
and if the daemon was off at its time, as soon as it starts. An agent that hasn't started
yet gets it once it has. One that can't take it (it was stopped, say) shows
**couldn't send** with the reason, in red, until you clear it; it isn't tried again.
Removing the agent removes its scheduled messages.

**Sending a message when it is done.** **⏲ later** waits for a time; **⏲ when done**, beside
it, waits for the agent. Type the message and press it while the agent is working: the
message goes, as if you had pressed send, when this turn ends **done**. Done means its turn,
not its whole job. A question it stops to ask you doesn't count, and it keeps waiting through a
turn that **failed** or a pause, yours or everything's, until a later turn ends done. Queue
several and they go one per turn, in order, each once the agent is done with the one before. They
wait in the same list above the message box as **⏲ when done**, with what each is waiting on
(*when this turn ends*, *waiting: it failed…*, *after the one before it*) and ✕ to cancel. They
survive a restart, and go at the agent's next turn that ends done. The button is off for an agent
that is already done or was stopped, since no turn of its would end: send the message now
instead.

**Sending a message on a rule.** **⟳ repeat…**, after **⏲ later**, sends what you have typed
to this agent again and again, until you cancel it: give it a name (it starts as the text's
first line), pick a rule (**every day at**, **these weekdays at** or **every N hours**, as
Spawn's repeat… has), and **save**. The box empties, and the message waits above it as one
line, **⟳ every weekday at 09:00** and its name, with **❚❚** to pause it (**▶** resumes it)
and **✕ cancel**, which asks first (**confirm** or **keep**). Each time it comes due it goes as if you had pressed send then: into a
run that is going, or waking an agent that had finished. Its last time says **sent**,
**sent: waiting for a slot** when every slot is taken, or **failed** and why. An agent that
hasn't started yet gets it once it has, and its last time says *waiting since 09:00:
developer has not started yet* until then. A helper can't be sent a message on a rule (its
orchestrator directs it), so on a helper the button is shut; repeat a message to the
orchestrator instead. While **Pause all**
holds it waits and goes once the pause ends, and times missed while Conductor was off send it
once. Removing the agent removes it. It is on the Repeating screen (**`r`**) with every other
schedule, with **▶ run now** and **edit**; **+ new** there makes one for any agent.

**Which button is lit.** While the agent is working (or, for an orchestrator, waiting on its helpers), **send** would interrupt it, so **⏲ later** and
**⏲ when done** (**⏲ next wake** on an orchestrator) are the lit buttons and **send** is plain. Once it
stops, **send** is lit again. Nothing else changes: send still sends at once while it works.

**On an orchestrator it goes at its next wake.** An orchestrator (an agent that can start helpers)
ends its turn waiting for them, not done, so on one the button reads **⏲ next wake**. The message
goes when its helpers have ended and it is woken with their report, after the report, marked as a
message from you: so you can steer it mid-run without waiting for everything. If its turn ends done
with no helper still going, it goes then, as **⏲ when done** does. Whichever comes first, it goes once.
In the list it reads *when its helpers report, or when its turn ends*. Sent with a wake it is part of
the work in progress, so its finished helpers stay; sent at done, as a new task, they are removed.
In the transcript it is inside the wake's **auto** turn.

A terminated agent reads **stopped** — not "finished", which would claim it had. Its
transcript and spend stay, and nothing on disk is touched: the worktree, the branch and
every file it wrote are exactly where they were. To stop a whole job at once, use
**✕ terminate** on that job's header on the Project screen (`2`).

**The agents waiting on one you stop are paused, not left waiting.** Stop the architect
of a full pipeline and the developer, which waited for it, goes **paused** with the note
*waits for architect, which was stopped — resume to run without it, or remove it*. Nothing
starts by itself, so nothing is spent until you choose. The agents further down
(validator, reviewer, scribe) still wait on the developer. Then you can:

- **resume** the developer. It runs without the architect, and its first prompt still
  includes what the architect wrote last, marked *stopped, so it may not have finished
  its part*.
- **remove** the architect. The developer then waits on whatever the architect waited on
  (nothing, here), and starts.

Nothing in the job can go on by itself until you choose, so the job counts as finished
meanwhile. Resuming opens it again. An agent waiting on one that **failed** stays queued
instead: continue the failed one, and the waiting one starts once it is done.

**Remove from stack** is in terminate's confirm: it stops the agent and takes it out of its
job in one go. A banner under the header says what that does to the rest of the job, such as
*scribe will wait for architect instead*.

**Terminate stops it; remove clears it away.** Once an agent has ended, the same button
becomes **✕ remove** — that deletes the agent and its transcript from Conductor so it
leaves the screen. Removing also takes it out of the stack. Each agent that waited on it
and hasn't started waits on what it waited on instead. With architect → developer →
scribe, removing the developer makes the scribe wait for the architect, and hear the
architect's last reply. Agents that have already started are left as they are. On the Project screen, a job whose agents have all ended offers
**✕ remove** on its header, which takes the job and every agent in it.

Removal never touches your files, and it keeps two things on purpose: the event log, so
the history stays honest, and the day's spend, because the money was spent.

**Interrupting** is safe — press the interrupt button on the Agent screen, then
tell it something different. Streaming input means you can redirect mid-task
without discarding the session.

**Restarting the daemon** is safe, and so is rebooting. Everything Conductor knows lives in
one folder, `~/.conductor/`:

- `conductor.db` holds projects, jobs, agents, every transcript, open requests, your
  "allow always" rules and the day's spend.
- `settings.json` holds theme, panel sizes, folds, open Files tabs and notification
  choices, the same in every browser.

Quit it, reboot, come back tomorrow — it is all there.

**The first start asks first.** Conductor writes nothing under your home folder until you
allow it. On the first start the page asks **Where should Conductor keep its data?**:

- **Allow** creates `~/.conductor/`, readable only by you.
- **Not now** runs in memory. Nothing is saved, a line on every screen says so, and the
  next start asks again. Its **save to ~/.conductor** button copies the session there for
  the next start to open.

If there's an older database in `packages/daemon/conductor.db`, from before this folder
existed, the question offers **Bring my history** (ticked) and says how many projects and
agents it holds. It's copied into `~/.conductor/`, projects, chats and agent sessions
included. The old file is read, never changed, and left where it is. Untick it to start
empty. `CONDUCTOR_DATA` moves the folder. `CONDUCTOR_DB` names a
database directly and skips the question.

**Removing keeps the record; cleanup clears it.** Removing a project, job or agent
keeps its events in the database, even though no screen can show them any more.
**Diagnostics** (`d`) → **Storage** shows how many there are and how big the file is.
**⌫ clean up** deletes them after asking. Everything you can still open stays, your
spend history stays, and no file on disk changes. Nothing is deleted unless you press
the button.

What cannot survive is a **running process**. So on startup:

- Agents **blocked** on you come back answerable, parked rather than held.
- Agents **mid-work** resume on their own, in their own sessions. The transcript says
  "the daemon restarted mid-run — resuming it", and each one is told the restart happened
  and to check any tool call that was cut short. They wait for free slots like any
  agent, however far past its budget it is. One that had no session yet
  starts from its prompt.
- Agents **waiting to be tried again** because the model couldn't be reached (§7) resume the
  same way, told the restart happened, with all their tries again if they fail.
- Agents that were **queued** simply start when a slot frees.
- A **dev server** an agent started is its own process and is not managed by Conductor; if
  it died with your session, the next launch detection picks up a new one.

`make clean` deletes the database in `~/.conductor/`, which is the way to start from
nothing. It leaves `settings.json`, and the worktrees under `.conductor/wt`.

**The database is backed up on its own**, into `~/.conductor/backups/`: once each time the
daemon starts, before it updates the database to a new version, and every 6 hours while it
runs. The last 10 are kept, named `conductor-auto-<date>-<time>.db`. Copies you put in that
folder yourself are never deleted. `make backup` makes one now. `make restore` brings the
latest one back, but only with the daemon stopped (`make stop` first; it says so if not), and
only when it can check that nothing else has the database open, with `lsof`; if it can't run
`lsof` it refuses and says why. The database it replaces is kept in the same folder as
`conductor-before-restore-<date>-<time>.db` (with `-2` added if two restores land in the same
second). Copy that back over `conductor.db` to undo. If the restore fails partway, it puts the
old database back; if it can't, it tells you where the old one is.

Worktrees live at `<repo>/.conductor/wt/<jobId>` and are ordinary git worktrees —
inspect them, `git log` them, or remove them by hand if you prefer.

---

## 8. Keyboard

| | |
|---|---|
| `1`–`8`, `m`, `s`, `d` | screens (anywhere, unless you're typing in a field): `3` is Actions, `m` Metrics, `s` Settings, `d` Diagnostics |
| `n` | Notes (anywhere, unless you're typing in a field) |
| `i` | show or hide the Agent screen's details panel |

On **Needs you** (`5`):

| | |
|---|---|
| `⏎` | answer the blocked agent, then advance to the next |
| `⇥` / `⇧⇥` | next / previous request without answering |
| `a` | allow for the whole session |
| `e` | edit the command, then run it (held requests only) |
| `⎋` | deny, with a reason; on a question, clear your choices |
| `↑` `↓` / `j` `k` | move between options in a question |
| `␣` | choose the highlighted option |
| `o` | choose "Other" on a question |
| `⌘⏎` | commit an edited command or a denial |

Elsewhere:

| | |
|---|---|
| `⏎` / `⇧⏎` | in an agent's composer: send / new line |
| `⏎`, `↑` `↓` | in the command runner (the terminal tab's fallback): run / step through earlier commands. In a real terminal your keys go to the shell, and the screen keys (`1`–`8`, the letters, `i`) are off while it has focus |
| `` ⌃` `` | open or close the Terminal dock, from anywhere |
| `⌘F` `⌘C` `⌘V` `⌘K` | in a terminal on macOS: find, copy the selection, paste, clear |
| `⌃⇧F` `⌃⇧C` `⌃⇧V` `⌃⇧K` | the same on Ubuntu (and `⇧Insert` pastes). `⌃C` alone is always the shell's interrupt |
| `⌘⏎` | launch, on Spawn; add a note |
| `⇥` `↑` `↓` `⏎` `⎋` | in a folder field: complete, move, step in, close (§2) |

---

## 9. Making it easier to read

Text sizes and the grey levels are all defined in one place:
`packages/shared/src/tokens.css`.

**To make everything bigger, change these eight numbers:**

```css
--fs-2xs: 11px;    /* uppercase display labels only */
--fs-xs:  11.5px;
--fs-sm:  12.5px;
--fs-md:  13.5px;  /* the most common size in the UI */
--fs-base: 14.5px;
--fs-lg:  15.5px;  /* body text */
--fs-xl:  17px;
--fs-2xl: 21px;
--fs-3xl: 25px;
```

Nothing else in the codebase hardcodes a font size, so scaling the whole
interface is one edit. Adding 2px to each is a noticeable step up; the layout
absorbs it, though you may also want to raise `--topbar` and `--statusbar` just
below.

**For more contrast**, raise the text ramp:

```css
--ink:  #ece7de;   /* primary   — 15.6:1 on the darkest surface */
--ink2: #bdb5a9;   /* secondary  — 8.1:1 */
--ink3: #a79b8d;   /* labels     — 6.0:1 */
```

Those ratios are measured against `--surf2`, the darkest common background.
WCAG AA wants 4.5:1 for normal text and AAA wants 7:1, so there's room to push
`--ink3` toward `#b5a899` (7.1:1) if labels still read faint. Keep the three
levels distinguishable or the visual hierarchy flattens.

The status colours are all AA or better already and shouldn't need touching —
and `--need` in particular should not change, since the whole interface depends
on amber being instantly recognisable.

## 10. Habits that pay off

**Answer quickly or don't watch at all.** Under 90 seconds an agent stays warm
and you can edit its command. Past that it parks — which is fine, and cheap, but
you lose the edit option. There's no benefit to hovering in between.

**Use "allow all session" freely.** It's the difference between supervising and
being pestered. The rule is visible in the agent's guardrails, so you can always
see what you've granted, and you can take it back.

**Settings** (`s`) → **Allowed always** lists every rule for a project. Each shows what it
allows (`Bash · npm test:*`), which agent asked and when, and whether Claude Code kept its
own copy in a settings file. **revoke…** then **revoke** makes Conductor ask again from the
next matching call. A running agent keeps what its session was already given until its
next run.

Revoking changes only Conductor. If Claude Code also wrote the rule into a settings file,
such as the project's `.claude/settings.local.json`, the line says which file and which
entry. Conductor never edits that file, so remove the entry yourself to stop it there too.
A rule covers what Claude Code's syntax says: `npm test:*` is `npm test` and anything after
it, not `npm tester`.

**Say why when you deny.** The agent adapts to your reason. A bare denial usually
means it tries something adjacent and stops again.

**Read `PLAN.md` on the Files screen while the work happens**, rather than the
transcript. A good agent keeps it current, and it's a much faster read.

**Trust the amber and ignore the rest.** If the rail is dark, the fleet doesn't
need you — go and do something else. That's the entire point.

### Agent commands

Set the agent’s permissions in Spawn or Edit Agent. Then ask Claude or
Codex in chat. For example, **merge all branches, commit, push** tells the lead to commit reviewed
changes, merge eligible branches into the project target, run the configured checks and verify the
exact revision on origin. With the four required grants, you can make this request once from the
lead, even if its own branch is already integrated.

| Permission | What it allows when requested |
|---|---|
| **Allow Commit** | Make a local commit of reviewed changes. No push access is needed. |
| **Allow Branch Merges by Agents** | Integrate eligible branches into the project target. Ask for commit or push separately in the same message if needed. |
| **Allow GitHub Push by Agents** | Publish the integration target or the job branch after a commit without a merge, then verify the revision. This is the GitHub switch on Codex and the git push guardrail on Claude. |
| **Allow Production Deployments by Agents** | Deploy and verify the published revision with the configured project commands. Deploying a new merge also requires an explicit push. |
| **Allow Safe Cleanup by Agents** | Remove eligible merged, clean, idle worktrees and branches. Keep job records. An active or awaited worktree is preserved. |
| **Allow Project-Wide Releases** | Coordinate eligible jobs in this project. Off by default. Each requested operation still needs its own grant. |

Ask in your own words. Include project names, issue numbers, filenames or exclusions.
For example, **Commit the changes for #75 and push to GitHub without deploying** commits
reviewed work and publishes the job branch. **Merge all branches** integrates eligible
jobs locally. **Deploy the latest version and leave my branches alone** uses the
published revision. An exclusion overrides the corresponding When Done step for that
request without changing your defaults.

**Commit, merge and push both Conductor and Automation** asks each named project's
lead to run the operations under its own permissions. The requesting agent must also
have those permissions. Each project has its own result. A missing grant, ambiguous
name or multiple eligible job owners is reported for the affected repository. Completed
operations in other projects remain recorded. Project-wide access is needed only to
coordinate across branches within a project.

The lead and its helpers share ownership. The lead waits for outstanding helper work
and checks the files again. Helpers cannot release independently. Unrelated agents
sharing the same worktree cannot release it. Preview shows the target and eligibility
without changing anything.

**Effective now** identifies the agent and job and explains any restrictions. Access is checked
again before each operation. Provider tool changes take effect next turn. If an older persona
blocked a saved grant, open **Agent instructions** and choose **Keep … off** to remove it or
**Honor saved … permission** to use it. The grant stays blocked until that one-time choice.

A busy owner can finish its work while the release waits. Conductor checks the registered
worktree, branch head and file contents again. A branch with zero new commits can still have
work to include. Automatic review uses file edits recorded through the provider. Unattributed
edits, partial staging and changed contents stop publication. Review these files with the owner
before making a new request. Ignored files and Conductor internals stay out of the commit.

Open **Releases** on the project or follow the report link from the agent, Action or Needs You.
Check the recorded target, checks, verified origin revision and separate deployment result.
Closing an Action alone does not verify a release. Overlapping **When Done** steps use the same
receipt. Other enabled automatic steps remain independent. If a check fails, fix the cause and
use **Retry this release** when available. A changed owner, target or configuration needs a fresh
review. After a conflict, inspect the local target for earlier merges before continuing.

**Check deployment access.** In Guardrails, **Check deployment access** reads the
current agent, job, project, permission source, destination, revision, every unmet
condition and recent denial events. It neither claims work nor starts a deployment.
**Allow Production Deployments by Agents** is the usual permission: turned on for that
agent, it covers the project's configured deployment, and the check shows it as the
source. Nothing else grants it: not the agent's name, a job it was moved from, GitHub or
network access, or When done. An agent whose push guardrail is off can still deploy;
one whose shell is off entirely cannot. Before each step the deployment checks again that
the grant is on and that the destination, commands and revision are the ones checked,
and stops before deploying if any changed.

**Environment-only deployment (optional).** Use it only where an operator runs the
separate restricted service below. To authorize a restricted deployment, keep general
production off. In **Settings → Agent Instructions →
Project deployment**, choose the project, then the agent and job. Check access, review
the assigned Action, host, instance, region, identity, both operation digests and every
full commit ID. **Grant only this environment and these revisions** saves that exact
scope. Checking and granting do not start the Action. An agent can use the grant only while the Action is active. **Revoke environment grant** removes it. A different agent, job, Action revision,
branch tip, operation or target requires a fresh review. A rename does not transfer access.

This grant covers only a direct deploy and its verification. The operator must provide
a separate service with a restricted execution identity. The service must independently
enforce the approved repositories, instance and region, verify the host mapping, pin
both operations by content, and reject revoked or changed scope before acting. It must
verify the deployed revisions on that instance and prevent a duplicate run for the same
receipt. Conductor supplies no shell commands or credentials to this service. General
deployment settings, the agent's network access and a destination typed in chat cannot
establish these restrictions. Without the service, restricted deployment stays unavailable.

The service listens on the root-owned Unix socket `/run/conductor-deploy/service.sock`
in a root-owned directory with no group or other write access. Its read-only
`GET /v1/inspect/{agentId}` returns the `EnvironmentGrant` scope from the shared
contract with `restricted` and `targetVerified` both true. The primary repository
comes first. All directories must be registered on the project. The service handles
`POST /v1/deploy/{agentId}` and `POST /v1/verify/{agentId}` with the exact scope and
receipt, returning the same attestation and receipt with `completed` true only on
success. An interrupted operation holds the project for manual review. Conductor
never retries through the general shell or substitutes the production grant.

The tool answers with the result once the operation ends. A long deployment answers "running" after 45
seconds and goes on, and the agent follows it with **command_status** and **wait**. The Agent screen
shows the current stage, start time, elapsed time and limit. Follow the command report link in an
Action or transcript to see the recorded steps.

In **Settings → Agent Instructions → Project deployment**, choose the project and set **Deployment
timeout in minutes** to a whole number from 1 to 180. Leave it blank for 30 minutes. For a long full
release, 120 minutes is a suggested starting point. Save the setting before requesting the
release. It applies only to that project’s deployment command, including a deployment after a merge.
Tests and verification each keep their own 30-minute limit. Changing the setting cannot extend a
running command. A changed configuration invalidates the remaining release steps.

A timeout names the step that ran out of time. Conductor stops the local command group. A remote
process may still finish, so a deployment timeout leaves the live outcome unknown. Conductor skips
later steps, including cleanup, and never retries the deployment automatically.

Each outcome goes into the agent's transcript and its Action, naming who ran it, the target, the
revisions and anything kept. There is no Commands row under the message box any more. A failure says
what it did to the live service: **Nothing was deployed** when it stopped before the deployment,
**Deployed, but verification did not complete** when verification failed or was cut off, and that it
**may have changed the live service** when the deployment itself did not finish. In the last two, check
the live revision before you retry. After a restart Conductor rechecks interrupted release work against its receipt and origin.
It never repeats a deployment that may have started.

One deployment runs per project at a time, by any agent or path, across restarts. From just before the
deployment command starts until it is accounted for, the project's next deployment is refused, naming the
one holding it. It is accounted for when it deploys and verifies. If it fails after starting, or
Conductor restarts mid-way, its outcome is unknown and it keeps holding the project:

- A deployment whose process still runs after a restart is followed, never run again, and verified with
  the approved check when it ends.
- One that was cut off is verified at the next start, with the approved check only. A changed
  deployment configuration is never used for this.
- One that still can't be verified waits in **Needs You** as **Deployment not accounted for**, saying what
  is known. Press **verify now** to run the approved check again, or check the live service yourself and
  press **I checked it: release**.

A missing process never counts as proof that nothing is still running, so nothing is released on its own.
A restart leaves a running deployment to finish under observation, and an
agent can't account for one itself. Other projects are never held.

While a deployment runs, a message to any of the project's agents, a launch or a resume waits for it.
The message box says **Message queued until deployment finishes**, and each message goes once, in
order, when it ends, success or failure. Waiting never stops or restarts the deployment, skips its
verification or asks for an approval. Other projects are not held.

Deployment uses a separate checkout at the verified integration revision. That checkout is detached,
on no branch, with the revision in `CONDUCTOR_DEPLOY_REVISION`, so a deploy script that insists on
being on `main` refuses it. A failed test, deployment or verification step's report shows the last 40
lines it printed.

Commit, test, merge, push and clean up under **WHEN DONE, CONDUCTOR WILL →** are Conductor's own: they
run when the job finishes and are independent of the agent's permissions. A permission alone runs
nothing at finish, and a finish step grants the agent nothing. A finish after the agent merged and
pushed finds nothing left to merge or push.

Typing `/release finalize`, `/release deploy` or `/release finalize-deploy-cleanup` in an agent's
message box still asks for that operation, under the same permissions.

Global command guidance in Settings applies to future agent turns within the same permissions. These
checks cover Conductor's operations. An agent's own shell is governed by its guardrails and interaction
mode: a Codex agent on **Full access, no prompts** can run git or deployment commands outside them.
