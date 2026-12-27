# @howardsong/xx-style-facade

[简体中文](./README.md) | English

The entry point for the xx-style plugin family: one command installs a complete set of configuration-compatibility and assistant features for DeepSeek Harness (DSH), together with a single switch you can use at any time.

## What it does for you

| What you want | How it helps |
|---|---|
| Keep using the configuration you already have in a project | Pick a `.claude` or `.zcode` configuration profile (one of the three directory layouts this package supports; see "Your first configuration step" below) and your project's permission rules, hooks (scripts that run automatically around tool events), project memory, slash commands and skills, output styles, subagent definitions and MCP servers (Model Context Protocol tool servers) carry over to DSH. |
| Skip installing and ordering packages one by one | The entry package contains all 11 subpackages. At startup it checks each module's dependencies and loads 10 of the functional modules in a fixed order, so you neither install them individually nor work out their order. |
| Know at any time whether everything is up | The read-only status endpoint (a read-only HTTP interface) `POST /api/xx-style/status` answers in one response: whether the family is running, the state of each module, and any warnings. The "XX_STYLE 配置档" section on the Settings page shows the current configuration profile and lets you switch it at any time. |
| Stop everything at once when something goes wrong | Emergency stop: create an empty file named `xx-style.disabled` in DSH's state directory (`~/.dsh` when `DSH_HOME` is not set) and the whole package stops taking effect immediately. Delete the file to restore it. No code changes and no uninstall needed. |
| Take a complex request from "I want this" to "verified", with clear division of labor | Ships a three-layer role model: customer manager → product manager → product departments. The customer manager turns your words into checkable requirement entries and passes them on; the product manager only plans — breaking work down, scheduling, writing work orders, dispatching to implementer/tester/reviewer roles, and arranging independent acceptance. Every work order must state whether independent acceptance is required; an order without it is rejected by the tool layer. |
| Run WSL, npm scripts and HTTPS requests under the default permission mode on Windows | Optional "auto-approve in the default mode" (off by default): clicks "Allow" for you on escalation requests that match a whitelist, so not every command needs an approval card. |
| Keep going when the task is not finished | Two levels of "no premature completion": when this turn used a to-do list that still has open items, the session is pulled back and continues in the same turn; in a session with a goal, a fully ticked list only counts as "self-reported, pending independent verification" — closure needs independent acceptance. |
| Large outputs do not slow the conversation or waste tokens | Main-session execution guardrails: when a command or read is expected to produce a lot of output, it limits the line count or writes to a file first and then searches, instead of dumping whole directories or files into the context. |

Subpackages that ship with the entry package and what each one does for you:

| Subpackage | What it does for you |
|---|---|
| `@howardsong/xx-style-settings` | Reads the layered settings (user, project, local, managed policy), `.mcp.json` and plugin manifests from the selected configuration profile, merges them into one configuration, and hands it to the other modules. |
| `@howardsong/xx-style-permissions` | Makes your `allow` / `deny` / `ask` permission rules effective in DSH: tool calls that hit `deny` are rejected, and `plan` mode stays read-only. Calls that need your confirmation still go to DSH's native approval card. |
| `@howardsong/xx-style-commands-skills` | Finds your custom commands and skills, registers them as DSH skills, and lets you invoke a command by typing `/command` in the conversation. |
| `@howardsong/xx-style-hooks-compat` | Connects the shell-command hooks in your configuration to DSH events so your scripts run at the right moments. |
| `@howardsong/xx-style-memory` | Collects your project's memory files layer by layer (such as `CLAUDE.md`, `AGENTS.md` and `CLAUDE.local.md`) and brings them into the model's context, with `@include` support and protection against include cycles. |
| `@howardsong/xx-style-output-styles` | Uses the output style named by `outputStyle` in your settings and brings it into the system prompt. |
| `@howardsong/xx-style-agents` | Compiles subagent definitions from `agents/*.md` (a subagent is an independently running assistant instance that the main conversation can delegate a task to) into DSH subagent presets (prompt + tool scope + model), with 11 ready-made roles plus 1 compatibility alias (`xx/dispatcher`) such as customer manager, product manager, implementer, debugger, reviewer, tester, architect, security auditor, tech writer, release-preflight and scout. |
| `@howardsong/xx-style-tools-extras` | Adds tools that DSH does not provide but compatible workflows commonly use, such as `NotebookEdit`, worktree tools, `SendUserMessage`, `Config` and `StructuredOutput`. |
| `@howardsong/xx-style-mcp` | Reads the MCP servers in your configuration, connects to them over standard input/output and registers their tools in DSH (local stdio transport only). |
| `@howardsong/xx-style` | Core module: brings your working style, mainline, wishes, issue list, goal tree and end-of-task reminders into the conversation, injects the discipline matching the main session's role (customer manager, product manager, executor, acceptor), pulls the session back to continue when the to-do list still has open items, and keeps supporting records for subagent collaboration. |
| `@howardsong/xx-style-workflows` | Optional workflow tools: dispatches investigation, review, implementation and verification to subagents in different roles according to a template and collects one result envelope; it can also record project checkpoints. It ships with the package but is not loaded automatically and is off by default; 1.2.0 does not support enabling it separately (see its README). |

The first 10 subpackages are loaded in order by the entry package; the last one, `@howardsong/xx-style-workflows`, is provided with the package and off by default (not separately enableable in 1.2.0).

## How to use it

### Install

Prerequisites: DSH is installed within the version range under "Compatibility"; Node.js 20 or later; `pnpm` is on your `PATH` (`dsh plugin` hands package operations to pnpm). Then run:

```powershell
dsh plugin --profile web add @howardsong/xx-style-facade
```

Replace `web` with the name of the profile you want to install into (a profile is a DSH scenario configuration that composes plugins; the web interface usually uses `web`, stored under `$DSH_HOME/profiles/<name>`). One command is enough: the distributed package already includes all 11 subpackages, so you do not need to install them one by one.

Use `dsh plugin` to install; do not simply unpack the package into `node_modules`. Only an install through `dsh plugin` is registered by DSH as a plugin layer and loaded at startup; dropping it into the dependency directory will not activate it. A successful install should not print the warning `declares no dsh.bundle`. If it does, the package you used lacks the plugin-layer declaration; use a published package and include that install output in your report.

### Start or restart DSH

```powershell
dsh --profile web
```

When DSH starts, the terminal prints a URL with a token (default port 3080; use the address shown in your terminal) — open it in a browser. If DSH was already running before installation, quit and start it again so the new plugin layer is loaded.

### Your first configuration step

The first time you open the DSH web interface, a "选择配置档" (Choose a configuration profile) dialog appears. Pick one option and click "确认" (Confirm):

| Option | Good fit when | Directories and memory files used in your project |
|---|---|---|
| `.claude` | Your project already uses Claude-style compatible configuration | `<project>/.claude/`, `CLAUDE.md` (and `CLAUDE.local.md`) |
| `.zcode` | Your project already has `.zcode` configuration | `<project>/.zcode/`, `AGENTS.md` |
| `.agent_config` | You use only DSH's own directories, separate from other tools | `<project>/.agent_config/`, `AGENTS.md` |

The dialog marks the detected profile as "推荐" (recommended) and preselects it, but nothing takes effect until you click "确认". Your choice is saved under the `compatDir` key in `$DSH_HOME/.agent_config/settings.json` (`~/.dsh` when `$DSH_HOME` is not set); the dialog also shows the full path of that file at the bottom.

If the dialog detects content that can be brought over from an existing compatible configuration directory, it also shows a checkbox, "把 X 里现有的内容搬过来" (Bring over existing content from X), which is **unchecked by default**. Only when you tick it will memory files, `agents`, `commands`, `skills` and `output-styles` be copied into `$DSH_HOME/.agent_config/`. This is a copy, not a move: the source files stay as they are. Settings and state files are not part of the copy and need to be configured again for the new profile.

You can switch profiles later in the "XX_STYLE 配置档" section on the Settings page. After a switch, memory injection, output styles and settings reads use the new profile from the next turn; subagent presets and the command list are built when the plugin loads, so they pick up the new profile only after the plugin is reloaded or DSH is restarted.

### Role division: customer manager and product manager

The plugin gives the main session and subagent presets a division of labor, so that when you maintain a complex project alone, every request has someone to receive it, someone to do it and someone to verify it:

| Role | What it is responsible for | Preset |
|---|---|---|
| Customer manager | Faces you: turns your words into requirement entries with a verbatim quote and a checkable criterion, written to `REQ.jsonl` in the project; decides which area owns it and passes it to the product manager; finally reports back to you entry by entry ("a of b met, these unmet") based only on the entries and independent acceptance verdicts. It does not break work down, write work orders or dispatch executors. | `xx/reqmanager` |
| Product manager | Takes the entries routed from the customer manager and only plans: breakdown and decoupling, approach and writable scope, scheduling, work orders, dispatching to the execution roles below, and arranging independent acceptance. It does not write code, does not test and does not ask you questions directly. | `xx/product-manager` |
| Product departments (execution roles) | Execute work orders: engineering `xx/implementer` (implementation) and `xx/debugger` (diagnosis only, no fixes); quality `xx/tester` (independent acceptance) and `xx/reviewer` (read-only review); architecture `xx/architect`; security audit `xx/auditor`; release checks `xx/preflight`; documentation `xx/techwriter`; research `xx/scout`. | Same-named presets |

How to use it:

- **Just talk to DSH.** After installation the default main session acts as the customer-manager entry point: you state a request, it writes the entry, routes it to the product manager for planning, and reports the result back to you entry by entry.
- **To name a role yourself, pass the preset when spawning a subagent.** When calling the `subagent` tool, set `agent_preset` to `xx/reqmanager` or `xx/product-manager`; on channels without that parameter, put `角色：客户经理` or `角色：产品经理` on the first line of the prompt instead — it works the same way.
- **Every work order carries its acceptance arrangement.** When the product manager dispatches, it writes a line `acceptance: required` (independent acceptance needed) or `acceptance: waived(<reason code>)` (waived; one of three codes: `static-self-review` the task says static self-review is enough, `target-files-le-2` at most 2 files change, `no-runnable-entry` there is no runnable entry). If the line is missing or the code is invalid, the dispatch is rejected and a ready-to-paste correction is attached.
- **The acceptor is not the one who did the work.** Orders marked `required` are judged by an independent acceptance role (usually `xx/tester`); an executor saying "done" does not count as a pass.

`xx/dispatcher` is a compatibility alias of the product manager and existing usage keeps working; for new usage write `xx/product-manager`. Evaluation-style tasks have no built-in preset yet; define one in your project's `agents/` directory if needed.

### Optional settings

The defaults suit most people. To adjust the entry package's own behavior, set keys under `config:` for the `xx-style-facade` entry in your profile's `cordis.patch.yml`:

| Key | Default | When to change it |
|---|---|---|
| `flagFile` | `<DSH_HOME>/xx-style.disabled` (`~/.dsh/xx-style.disabled` when `DSH_HOME` is not set) | Put the emergency-stop file somewhere else; give the file's absolute path. |
| `forceOwnGate` | `false` | Set to `true` when DSH has another emergency-stop service but you want this family to respond only to its own `xx-style.disabled`, ignoring other switches. |
| `mount` | `auto` | How modules are loaded: `auto` decides whether the entry package loads them; `mount` always loads them itself; `observe` only observes and reports without loading (use this when the profile loads each module individually). |

### Auto-approve in the default mode (optional, off by default)

**What it does for you.** DSH's default permission mode "workspace write" runs commands on Windows under a restricted token, so WSL commands, package-manager scripts that need named pipes (such as `npm run …`) and HTTPS clients that use the system certificate store (`Invoke-WebRequest` / `curl.exe`) fail outright; the model has to request an escalation and the approval card asks you. With auto-approve on, the permissions module clicks "Allow" for escalation requests that match a **whitelist** — that call no longer shows a card.

**Note what permission it grants.** The approved call runs with full access (`danger-full-access`), not just one released system resource. That is why it is optional and off by default.

**How to turn it on.** Add an `autoApprove` key at the top level of the settings file (`$DSH_HOME/.agent_config/settings.json`, or the project-level `<project>/<profile-dir>/settings.json` for the selected profile; keep the other keys already in the file):

```json
{ "autoApprove": true }
```

Or control it by category: `{ "autoApprove": { "enabled": true, "wsl": true, "pipe": true, "https": true } }`. The categories are `wsl` (WSL commands), `pipe` (package-manager scripts) and `https` (read-only HTTPS requests); set one to `false` to turn off just that category. It can also be set as the plugin config key `autoApprove` of the permissions module `xx-style-permissions`; the settings file takes precedence. Off: omit the key, write `false`, or write `{ "enabled": false }`. Nothing is auto-approved while the emergency-stop flag file is present.

**What the whitelist covers.** WSL commands whose inner command is read-only, or whose write targets all fall inside the session workspace; `npm` / `pnpm` / `yarn` `run` / `test` / `start` with a script name defined in the workspace `package.json`; minimal read-only GET/HEAD forms of `Invoke-WebRequest` / `curl.exe`. Anything that cannot be decided is not approved: read-only mode, writes outside the workspace, delete/move/chmod, unknown commands, escalation of native file tools and requests from remote hosts all go back to DSH's native approval card. "Workspace" means the session workspace only.

**Known limitations — know them before turning it on:**

1. The whitelist only checks that the script name is defined in `package.json`, not what the script does, and the model can rewrite `package.json` and then have `npm run <script>` auto-approved. Do not enable it in repositories you do not trust; if you do, at least turn off the `pipe` category: `{ "autoApprove": { "enabled": true, "pipe": false } }`.
2. Symbolic links / directory junctions inside the workspace that point outside it are followed: files written outside the workspace through such a link are not blocked.
3. Read-only HTTPS still makes real network requests and can reach any https host (including intranet addresses).

**Where the audit is.** Each approval appends one JSON line to `$DSH_HOME/xx-style/evidence/auto-approve.jsonl`: time, session, category, original command, the model's justification text, result `allowed-once`. Commands and justifications are recorded verbatim (a token in a URL query string would be written as is); if the audit write fails, that call is not auto-approved.

For settings specific to a subpackage, see that package's README.

### Uninstall and roll back

```powershell
dsh plugin --profile web remove @howardsong/xx-style-facade
```

Then restart DSH. Removing the plugin does not delete the configuration and memory files kept under `$DSH_HOME/.agent_config/`; if you no longer want them, back them up and remove them yourself. If your profile also installed `@howardsong/xx-style-workflows` as a separate layer, remove that layer separately.

If an installed version turns out to be faulty, remove the entry package with the command above and restart DSH to return to the pre-install state (earlier versions are not recommended to switch back to; to restore everything as it was before installation, use the profile or `DSH_HOME` backup you made beforehand). The maintainers withdraw or deprecate a bad release on npm and publish a fixed patch version; for the concrete steps and how to verify them on npm, GitHub and installed hosts, see [ROLLBACK.md](./ROLLBACK.md).

## How to check that it is working

Follow these steps in order; each has a result you can compare against.

1. **Open the DSH page.** Open the URL with the token printed at startup and confirm the interface appears.
2. **Look at the Settings page.** Open DSH Settings. You should see a section named "XX_STYLE 配置档" showing the current configuration profile, a drop-down to switch it, and the save path `$DSH_HOME/.agent_config/settings.json`. If this is your first visit and you have not chosen a profile yet, complete "Your first configuration step" above first.
3. **Read the status endpoint.** In the DSH page press `F12` to open the browser developer tools and switch to the Console, then run:

   ```js
   const j = await fetch('/api/xx-style/status', { method: 'POST' }).then(r => r.json());
   ({
     running: j.data.running,
     stoppedBy: j.data.stoppedBy,
     expected: j.data.family.expected,
     active: j.data.family.active,
     validationOk: j.data.family.validationOk,
     killswitch: j.data.killswitch.state,
   });
   ```

   When everything is healthy you should get:

   ```js
   { running: true, stoppedBy: null, expected: 10, active: 10, validationOk: true, killswitch: 'ok' }
   ```

   `expected` is the length of the entry package's load list and is fixed at 10; `active` is the number of modules currently active; `validationOk: true` means every dependency check passed. `@howardsong/xx-style-workflows` is not one of those 10 items.

4. **Try the emergency stop.**
   - While DSH is running, create the flag file in a terminal:

     ```powershell
     # If DSH_HOME is not set, replace $env:DSH_HOME with $env:USERPROFILE\.dsh
     New-Item -ItemType File -Force "$env:DSH_HOME\xx-style.disabled"
     ```

   - Run the Console snippet from step 3 again: it should now report `running: false` and `stoppedBy: 'flag-file'`.
   - Delete the flag file:

     ```powershell
     Remove-Item "$env:DSH_HOME\xx-style.disabled"
     ```

   - Check once more: `running: true` should return. Note: if the flag file already exists before DSH starts, the entry package does not load and the status endpoint is not registered; delete the file and restart DSH to recover.

5. **If the result is not what you expect.**
   - `active` is less than `expected`: run `j.data.family.entries.filter(e => e.state !== 'active')` in the Console to see which modules are not active. `absent` means module files were not found — reinstall the entry package. `failed` means loading threw an error — check that entry's `mountError` and `j.data.warnings`. `pending` means the module is still waiting for a DSH service. `external-unknown` means the entry package is in observe mode and modules are loaded externally, so it cannot read their state.
   - HTTP `503`: the emergency-stop service in DSH has faulted, so the whole family stops (better to stop than to miss a stop request); the response body states the reason.
   - `running: false` although you did not create a flag file in the self-test: look at `stoppedBy`. `flag-file` means the emergency-stop file is present; any other value comes from another emergency-stop service already in DSH.
   - The Settings page has no "XX_STYLE 配置档" section, or the status endpoint returns 404: usually the entry package was not loaded as a plugin layer. Make sure the same profile name is used for install and startup, install with `dsh plugin`, then restart DSH.

6. **Try the role division.** Ask for a small change that touches code (for example, "add a parameter to script X"). Expected reply shape: an entry-by-entry "a of b met" statement rather than a blanket "done"; subagents dispatched to execution roles carry an `acceptance:` line; an order marked `required` gets a separate acceptance role instead of the executor declaring a pass.
7. **Try auto-approve (if enabled).** Under the default permission mode, ask the model to run `npm test` in the workspace (or another script already defined in `package.json`): expected — no approval card, the command runs; afterwards `$DSH_HOME/xx-style/evidence/auto-approve.jsonl` should have a new line with `result` `allowed-once`. When not enabled, the same command still shows the approval card.
8. **Try "no premature completion".** In a session with a goal set (`create_goal`), have the model list three items in a to-do list (`todo_write`), finish one and try to wrap up: expected — the session does not stop there but is pulled back and continues in the same turn (at most once per turn); if it ticks all three without sending them to independent acceptance, the reply should only say "stage complete, pending independent verification" and not declare closure. Plain Q&A without a goal or to-do list is unaffected.

## What it does not do

- **It is not DSH itself.** This package is a plugin that runs inside DSH; it does not install DSH, Node.js or pnpm, and capabilities such as the system prompt, tools and subagents come from DSH. If DSH lacks a service, the affected modules stay inactive and say so in the status response; this package does not fake a replacement service.
- **It does not take over tool approval.** Tool calls that need your confirmation are handled by DSH's native approval card, once per call. This family does not show its own permission-confirmation card and does not store your authorization decisions.
- **It does not move your configuration without your consent.** Content files are copied only when you tick "把 X 里现有的内容搬过来"; the source stays untouched, and settings and state files are never moved. If you do not tick it, nothing is moved.
- **It does not download or repair missing modules.** When a module is not in the install location, the status marks it `absent`; the package does not fetch it from the network or patch files in place.
- **It has no separate management panel.** The only UI is the first-run "选择配置档" dialog and the "XX_STYLE 配置档" section on the Settings page. The status endpoint is read-only and cannot enable, disable or reconnect modules; stopping and restoring use the emergency-stop flag file.
- **It does not stack duplicate reminders.** Reminders for the mainline, wishes, issue list and goal tree are handled by the core module; the entry package does not inject a second copy.
- **Workflows are not enabled automatically.** `@howardsong/xx-style-workflows` ships with the package but is not among the 10 auto-loaded modules and is off by default; 1.2.0 does not support enabling it separately (see its README).
- **Hooks and MCP servers need permission to start processes.** They start the scripts or servers you configured. If DSH or the operating system blocks child processes, they fail to load and leave a warning in the status response rather than silently counting as successful.
- **Auto-approve is off by default and, when on, only honors the whitelist.** When off, every escalation request goes to DSH's approval card as before; when on, it only approves whitelisted commands, and the approved call runs with full access rather than one released item. It is not an "approval-free mode".
- **"No premature completion" only applies to sessions with a to-do list or a goal.** A session that did not use a to-do list this turn and has no goal keeps the plain behavior and is not pulled back. A session with a goal currently tops out at "stage complete, pending independent verification" — this release does not read independent verdicts, so a genuinely finished task also gets one extra "go get independent verification" reminder. Protection across turns is not complete yet: while a goal is active, a turn with neither a goal change nor a goal message is not pulled back if the model claims completion.
- **Role limits on the main session are discipline, not hard limits.** Hard limits on tool whitelist, readable scope and dispatch targets currently take effect only on subagent presets; the main session is constrained by the discipline text injected for its role, without a hard gate.
- **Execution guardrails rely on the model following them.** Guardrails such as "limit large output first" are rules written for the main session and carried out by the model; the host does not enforce them. Their purpose is to save tokens and avoid slowdowns, not to serve as a permission boundary.

## Data and privacy

All configuration and records from this family are kept locally in your DSH directory. `$DSH_HOME` is DSH's home directory; when it is not set, the default is `.dsh` under your user home directory (`~/.dsh`).

| What is stored | Where |
|---|---|
| The configuration profile you chose in Settings or in the first-run dialog (key `compatDir`) | `$DSH_HOME/.agent_config/settings.json` (fixed path; it does not change with the selected profile) |
| User-level settings, memory files, `agents`, `commands`, `skills`, `output-styles` | `$DSH_HOME/.agent_config/` (can be relocated with the environment variable `AGENT_CONFIG_DIR`) |
| Project-level configuration, commands, skills, memory, etc. | The project directory for the selected profile: `<project>/.claude/`, `<project>/.zcode/` or `<project>/.agent_config/` |
| Emergency-stop flag file | `$DSH_HOME/xx-style.disabled` (change the location with the `flagFile` setting) |
| Core module's local run records (JSONL) | `$DSH_HOME/xx-style/evidence/`, e.g. `telemetry.jsonl`, `askback.jsonl`, `subagent-cleanup.jsonl`, `reqmanager-reply-filter.jsonl`, `reqmanager-gate.jsonl`, `closure-continue.jsonl` (records of the session being pulled back to continue) |
| Auto-approve audit records (only when enabled) | `$DSH_HOME/xx-style/evidence/auto-approve.jsonl`; each line holds the original command and justification |
| Requirement entries written by the customer manager | `REQ.jsonl` in the project workspace |

- **No data is sent out.** The file named `telemetry.jsonl` is only a local run record kept on your machine; this plugin family does not upload it to any server and contains no logic for sending data to external parties.
- **Programs you configure go online on their own terms.** Hook scripts and MCP servers are started by the family as child processes. Which files or networks they access depends on the scripts or servers you configured.
- **One automatic write.** If the DSH profile where you install this family contains the `dsh-purge-community` plugin and `$DSH_HOME/dsh-purge/tuning.json` does not exist yet, the family creates that file at startup with the content `{"injectPosition": "tail"}`. An existing file is left untouched. Nothing is created when that plugin is not detected.

## Compatibility

| Item | Requirement |
|---|---|
| DSH (DeepSeek Harness) | `>=0.2.2-rc.5 <0.4.0-0` |
| Node.js | `>=20` |
| Package manager | `pnpm` available on `PATH` (`dsh plugin` invokes it) |
| Operating system | The package manifests declare no OS restriction. The commands on this page use PowerShell on Windows; on other systems use the equivalent shell syntax. |

- DSH versions below `0.2.2-rc.5` or at `0.4.0` and above are not supported. Before upgrading DSH beyond that range, try installing in a separate test profile first.
- Subpackage features rely on services provided by DSH (system prompt, tool registration, subagent presets, connection routing, and so on). If DSH is temporarily missing one of them, the affected module stays inactive, and the status endpoint reports it.

## Learn more

- Overview of this repository and all packages: [repository home](../../README.md)
- Detailed settings, options and limits of each subpackage:
  - [`@howardsong/xx-style-settings`](../xx-style-settings/README.md)
  - [`@howardsong/xx-style-permissions`](../xx-style-permissions/README.md)
  - [`@howardsong/xx-style-commands-skills`](../xx-style-commands-skills/README.md)
  - [`@howardsong/xx-style-hooks-compat`](../xx-style-hooks-compat/README.md)
  - [`@howardsong/xx-style-memory`](../xx-style-memory/README.md)
  - [`@howardsong/xx-style-output-styles`](../xx-style-output-styles/README.md)
  - [`@howardsong/xx-style-agents`](../xx-style-agents/README.md)
  - [`@howardsong/xx-style-tools-extras`](../xx-style-tools-extras/README.md)
  - [`@howardsong/xx-style-mcp`](../xx-style-mcp/README.md)
  - [`@howardsong/xx-style-workflows`](../xx-style-workflows/README.md)
  - [`@howardsong/xx-style`](../xx-style/README.md)
- Names kept for compatibility and third-party notices: [COMPAT.md](./COMPAT.md)
- Version rollback and handling a bad release: [ROLLBACK.md](./ROLLBACK.md)
- Chinese version of this page: [README.md](./README.md)

## License

This package and the subpackages distributed with it are licensed under the Apache License 2.0: see [LICENSE](./LICENSE). For third-party sources, copyright and non-affiliation notices see [NOTICE](./NOTICE); compatibility names and third-party trademarks belong to their respective owners — see the list in [COMPAT.md](./COMPAT.md).

**Unofficial notice.** This is an independent open-source project. It is not affiliated with, endorsed by, or authorized by any external tool it adapts to. Product names and configuration formats mentioned here are used only to describe compatibility and interoperability.
