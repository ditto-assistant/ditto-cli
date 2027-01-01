# HeyDitto CLI

HeyDitto CLI is from [HeyDitto](https://heyditto.ai), formerly Ditto. [Read the CLI docs](https://heyditto.ai/docs/ditto-cli).

Manage your HeyDitto memory graph, Router inference endpoints, coding-agent launches (`claude`, `codex`), HeyDitto Review runs (local and GitHub), connected MCP tools, developer apps, and Teleport capsules.

- **Package**: `@heyditto/cli` (MIT, Node `22+`, installs the `heyditto` binary — **not** `ditto`, which collides with macOS `/usr/bin/ditto`).

## Install & Updates

Install locally with `npm i @heyditto/cli`. For a global install or a one-time run, use the commands below.

```bash
# Homebrew (macOS / Linux)
brew tap ditto-assistant/tap
brew install ditto-assistant/tap/heyditto

# npm (global)
npm install -g @heyditto/cli

# or one-shot without global install
npx -y --package @heyditto/cli heyditto search "what did I say about X"
```

Global npm installs run a bounded, SHA512-verified background update check roughly every 6 hours (skipped for `--help`, `--version`, offline commands, `review local --preview`, Homebrew/Nix/CI/`npx`, or `DITTO_CLI_AUTO_UPDATE=0` / `--no-auto-update`):

```bash
heyditto self-update status --output json
heyditto self-update check             # verify and stage for next invocation
heyditto self-update disable | enable
heyditto self-update pin | unpin       # pin currently selected version (or DITTO_CLI_PINNED=1)
```

## Authentication

```bash
# Humans: browser device-code flow (auto-switches to headless background polling when stdin is not a TTY)
heyditto login
heyditto login --headless --json   # prints tappable URL + code immediately; background worker saves on approval and exits
heyditto login --stdin < key.txt

# Agents: self-provision a claimable account (set --name up front; it labels every saved memory)
heyditto init --name "NAME_OF_AGENT" --json

# Or supply a key via environment
export DITTO_API_KEY=ditto_mcp_...

# Bittensor: fund a hotkey with SN118 gamma and log in with one command
# (mints only the shortfall if the on-chain deposit is short, spends at Ditto,
# waits for credit, and saves the wallet reference, never the key).
heyditto gamma fund 2 --wallet my_wallet --hotkey my_hotkey
heyditto gamma fund 2 --wallet my_wallet --hotkey my_hotkey --dry-run

# Or log in directly with a btcli hotkey that already spent SN118 gamma
# (btauth/1; then search, fetch, chat, and claude work).
heyditto login --hotkey my_wallet/my_hotkey      # asks to bind to its coldkey, shows the terms
heyditto chat "hello"

# Binding the hotkey into its coldkey's HeyDitto account needs the COLDKEY's
# signature over a one-time challenge (valid 10 minutes). Either sign here with
# the btcli coldkey file (password typed at the terminal, never saved; scripts
# may set DITTO_COLDKEY_PASSWORD; needs Node.js 24.7+ for an encrypted file):
heyditto login --hotkey my_wallet/my_hotkey --bind --coldkey-wallet my_wallet
# ...or sign elsewhere: without --coldkey-wallet, login prints the challenge and
#   btcli wallet sign --wallet-name my_wallet --no-use-hotkey --message '<challenge>'
# (at a terminal, paste the signature; otherwise it exits 3 and you run)
heyditto login --hotkey my_wallet/my_hotkey --bind --bind-challenge <id> --coldkey-signature <hex>

# Sign a browser in with a hotkey login (an API key cannot)
heyditto login-link --expires 24h                # one-time link
heyditto login --approve ABCD-EFGH               # a code shown on app.heyditto.ai; needs a terminal
heyditto logout --all-sessions                   # revoke those browser sessions

# Terms of Service and AI processing notice
heyditto terms
heyditto terms accept                            # type I agree; scripts: --accept-terms
```

## Core Commands

Run `heyditto --help` or `heyditto <command> --help` for full flags. Most commands support `--output json` (or `--json`).

### Memory & Knowledge Graph

```bash
heyditto save "Project X uses Bun + SolidJS" [--source document --source-context note.md --space <alias>]
heyditto save "Keep the Report message button: Google Play requires it" --kind decision --importance 10 --repo acme/app
heyditto list --repo acme/app --min-importance 8   # decisions to know before changing a repository
heyditto search "typescript preferences" [--include-public --filter-username <u> --space <alias>]
heyditto fetch <id>... [--memory-format full|outline|blocks --space <alias>]
heyditto list [--username <u> --limit <n> --offset <n> --source <s> --space <alias>]
heyditto my-memories [--limit <n> --source <s> --space <alias>]
heyditto update <id> [--content <text>|--content-file <path>|--edits-file <path> --base-revision <n> --space <alias>]
heyditto publish <id> [--title <t> --privacy-mode <mode>]
heyditto unpublish <id>
heyditto delete <memory-id> --confirm [--space <alias>]
heyditto subjects <query> [--top-k <n> --space <alias>]
heyditto subject-edges <subject-id> [--limit <n> --min-weight <n> --space <alias>]
heyditto memories <subject-id>... [--query <q> --space <alias>]
heyditto network <pair-id> [--limit <n> --space <alias>]
heyditto friends
heyditto spaces create <name...> [--description <text> --parent <alias>|--app <appId>]
heyditto spaces available | list | add <@user> | remove <@user> | subscribers | sharing   # alias: graphs
```

### Sovereign spaces for local agents (`sovereign`)

A sovereign space is encrypted on its owner's devices, and Ditto has no key to it, so agents that connect to Ditto by web address can't open it. This command gives one agent on this computer access to one such space. The keys are made and kept here, and Ditto's servers see only encrypted text. It needs no `heyditto login`.

```bash
heyditto sovereign connect [--name <name>]              # prints a connect code to paste into the Ditto app
heyditto sovereign confirm <check-code> [--name <name>] # the code that the app shows after the approval
heyditto sovereign mcp [--name <name>]                  # MCP server on stdio: search, list, save, update, delete
heyditto sovereign status
heyditto sovereign disconnect [--name <name>]           # deletes the keys from this computer
```

For Claude Code: `claude mcp add ditto-private -- heyditto sovereign mcp`. The agent sends what it reads from the space to its own model provider. Keys are in `sovereign/` in the CLI's config directory, readable only by your user. Removing the agent in the Ditto app ends its access to anything written afterwards; it may keep what it already read.

### Space files (`files`)

Use `heyditto spaces available` to find your Space aliases. With your HeyDitto account login, browse files across agents, read Markdown, HTML or CSV, and copy a specific revision to another Space. Listing, reading and copying stay in the signed-in primary account, even when other accounts are linked. A copy has its own ID. The original and its share link stay in place. Members of the destination Space can access the copy.

```bash
heyditto files list --space main --query map --output json
heyditto files read "$id" --space main --all --base-revision 3 > map.html
heyditto files copy "$id" --space main --to acme/research --base-revision 3
heyditto files save drafts/plan.md --space acme/research --from plan.md
heyditto files update "$id" --space main --from map.html --base-revision 3
```

All commands support `--output json`. List returns up to 25 files by default. Pass `next_cursor` to `--cursor` with the same Space and query to continue. A read returns up to 16 KiB by default. Use `--offset` with the returned `next_offset` and `--base-revision` with the returned `revision` to resume. For a complete export, `--all` buffers up to 25 MiB across at most 512 requests, checking the revision before printing. Redirect text output to preserve exact UTF-8 bytes. Terminal output filters control characters.

Save and update use HeyDitto’s connected tools for Markdown and HTML. Pass `--from -` to read standard input or `--endpoint <name>` to use a specific Router endpoint. Existing approval rules apply. Save creates a new file even if a path already exists. Update requires the revision you reviewed. If another editor changed it, read the new revision before retrying.

#### Organize a Space into folders

Space owners, admins and editors can move and rename files into folders. Approve the permission once on the browser consent screen with `heyditto login --permission files:organize`. A moved file keeps its ID, so its transcript, index and citations stay attached.

```bash
heyditto files list --space acme/course --tree
heyditto files list --space acme/course --folder "Test Course/Module 1"
heyditto files move "$id" --space acme/course --to "Test Course/Module 1" --dry-run
heyditto files move "$id" --space acme/course --to "Test Course/Module 1" --name "Lesson 1.mp3" --base-revision 2
heyditto files organize --space acme/course --suggest > plan.json   # changes nothing
heyditto files organize --space acme/course --plan plan.json --dry-run
heyditto files organize --space acme/course --plan plan.json
```

`--tree` and `--folder` read every page of the listing (up to 5,000 files). Each move is checked against the file's revision; without `--base-revision` the listed revision is used. A plan is JSON: `{"moves":[{"id":"…","to":"Module 1","name":"optional new name","baseRevision":3}]}`. The whole plan is validated before any move: unknown or repeated files, two files landing on one path, or a destination taken by another file stop it. Moves then run one at a time, and a stale or conflicting move is reported while the rest continue. `--suggest` groups numbered files by their shared name, for example `Premium CD 7 Track 3.mp3` into `Premium CD 7/`, and prints a plan to review and edit.

### HeyDitto Router Endpoints, BYOK & Keys

```bash
heyditto endpoints [--set-default <slug> | --clear-default]
heyditto endpoints provider-keys --output json
heyditto endpoints models gm --output json
heyditto endpoints create --name "My Endpoint" --slug my-endpoint \
  --model gm/gpt-6-luna --billing-mode byok --provider-key <saved-key-UUID>
heyditto endpoints set my-endpoint --recall off --record off --record-trace off
heyditto endpoints keys create my-endpoint --key-file /abs/private/router-key --yes   # 0700 dir, 0600 new file, no stdout print
heyditto keys list | providers | set | enable | disable | remove | validate
heyditto receipts [--leg ditto|byok|covered --app <app_id> --days <n>]
```

`byok` never falls back to HeyDitto-funded providers; `--key-file` refuses symlinks/existing files and revokes the key on write failure.

### Coding Agents, Profiles & `.ditto/` Config

```bash
heyditto claude [options] [-- <claude args>]   # routes Claude Code through a HeyDitto Router endpoint
heyditto codex  [options] [-- <codex args>]    # routes Codex through a HeyDitto Router endpoint
heyditto antigravity [options] [-- <agy args>] # routes Antigravity CLI (agy) through HeyDitto Router (any model), --cliproxy, or --mcp-only subscription (alias: agy)
heyditto codex-app [--endpoint <slug> --model <id> --unset]
heyditto profile ...                           # named endpoint profiles
heyditto session new|list|use|current|end      # explicit MCP session bookkeeping
heyditto sessions [--json --all] | rm <id>
heyditto agents [--space <alias>] | threads | read [thread] | send <msg> | message <id> | archive|restore <id...>
heyditto harnesses [--json] [--project <dir>]  # harnesses, sign-ins, inference routes and models on this machine
heyditto host --project <dir> [--project …]    # let HeyDitto start coding sessions here (until Ctrl+C)
```

`heyditto codex-app` connects Codex Desktop (ChatGPT.app) to a Router endpoint. It saves a key and loads the full model picker, with no change to the endpoint's settings, so organization members can run it too. Quit Desktop first, then reopen it and pick a model. The picker is a local snapshot: run the command again to refresh it. It shares `~/.codex` with the Codex CLI, so a bare `codex` run uses the same endpoint. `--dry-run` previews the changes and `--unset` restores the previous login and settings.

Cloud agents and workflows can list your machines, see what each can run (`heyditto harnesses --json`), and start a session on one with a chosen harness, model and inference route: HeyDitto Router (credits), a local CLIProxy, or the harness's own sign-in. Run `heyditto host` on a machine to allow that; HeyDitto Desktop does the same with its bundled heyditto when you turn it on. See [docs/remote-session-start.md](docs/remote-session-start.md).

Repositories can commit `.ditto/config.toml`, `.ditto/endpoints/<name>.toml` (schema in `src/dittoconfig/schema.json`) and `.ditto/workflows/<slug>.toml` (see [Workflows](#workflows-workflows-and-dittoworkflows)) to pin default Router endpoints, prompt files, `[review]` defaults, and `claude_hooks`. See [docs/t3-code.md](docs/t3-code.md), [docs/claude-hooks.md](docs/claude-hooks.md), [docs/claude-channel-approval.md](docs/claude-channel-approval.md), and [docs/claude-remote-input.md](docs/claude-remote-input.md).

### Workflows (`workflows`) and `.ditto/workflows/`

```bash
heyditto workflows [list] [--space <alias>]              # NAME, SCHEDULE, STATE, LAST RUN
heyditto workflows get|runs|pause|resume <id|name> [--space <alias>]
heyditto workflows run <id|name> [--input k=v ...] [--inputs-json '{"k":"v"}']
heyditto workflows apply .ditto/workflows/<slug>.toml [--dry-run]
heyditto workflows run-info <run-id> [--space <alias>]
heyditto workflows output <run-id> [--step <step>] [--page 1 | --offset 0] [--page-size 4000]
heyditto workflows preview <id|name> [--simulate] [--inputs-json '{}']
heyditto workflows cancel <run-id> [--reason <text>]
heyditto workflows retry <run-id>
heyditto workflows restart <run-id> [--step <step>] [--inputs-json '{}']
heyditto workflows triggers <id|name>
heyditto workflows test-trigger <id|name> <trigger-id> [--payload '{}']
heyditto workflows delete-trigger <id|name> <trigger-id> --confirm
heyditto workflows clone <id|name> <new-name>
heyditto workflows resolve <action-id> --decision approve|decline
heyditto workflows access <workflow-id>
heyditto workflows set-access <workflow-id> --agent <id> --role runner --confirm
heyditto workflows types [--space <alias>] [--names a,b] [--out <file>]   # .d.ts for script steps
heyditto repo apply [--dry-run] [--json]                 # endpoints, then every workflow
```

Each command is a thin front end over a HeyDitto MCP tool (`list_workflows`, `get_workflow`, `list_workflow_runs`, `run_workflow`, `set_workflow_paused`, `apply_workflow`); `--output json` prints the tool's result. A repository can declare workflows in `.ditto/workflows/<slug>.toml`. `heyditto repo apply` plans every workflow with `apply_workflow` (`dry_run = true`) before it writes anything, endpoints included, then upserts each one by slug; re-applying an unchanged file writes nothing. `managed = false` files are skipped. `repo validate` checks these files and `repo show` lists them. Workflows are not part of the `.ditto` config digest.

```toml
managed = true                      # default true; false = skipped by repo apply
name = "Weekly digest"              # required, 1-120 chars
slug = "weekly-digest"              # default: file basename; ^[a-z0-9][a-z0-9-]{0,62}$
description = "Monday-morning digest of last week"
# space = "acme/research"          # omit for personal; a workflow cannot move spaces
enabled = true                      # false = saved but paused

[schedule]                          # omit the table for a manual-only workflow
cron = "0 9 * * 1"                  # required when [schedule] is present
timezone = "UTC"

[[steps]]                           # 1-20 steps, run in order
key = "digest"                      # ^[a-z0-9_-]{1,40}$, unique
name = "Write the digest"
kind = "agentic"                    # agentic (default) | script (takes script = "...")
goal_file = "prompts/weekly-digest.md"     # OR goal = "..."; exactly one, <= 32 KiB
model = "claude-sonnet-5-5"
allowed_tools = ["search_memories", "search_web", "notify_me"]   # `heyditto workflows types` lists yours
# auto_approve_tools = ["..."]     # tools that would wait for approval; a subset of allowed_tools
timeout_seconds = 1500
max_tool_calls = 150
max_turns = 30
# budget_millicents = 50000
```

Unknown keys fail. `goal_file` is relative to `.ditto/` and must resolve (symlinks included) inside it; its contents are sent as the step's `goal`. `auto_approve_tools` in the reviewed file is the consent for unattended runs. Credential-named keys and token-shaped text in goals and scripts are refused.

`[schedule]` takes `cron` (with an optional `timezone`), `event = true` (the workflow runs when a signed webhook or GitHub event arrives), `memory_hooks = [...]` (see below), or `manual = true`. Any step can carry `condition = { key = "...", op = "...", value = "..." }` to run only when it holds; `otherwise = "stop"` ends the run instead of skipping the step.

#### Memory hooks (`memory_hooks`)

A workflow can run when a memory is saved, updated or searched in its space. Ditto runs it on the server, so it applies to every client that uses the space: this CLI, Ditto MCP and Ditto chat. Only an owner or admin of the space can apply one.

```toml
name = "Tag saves"
space = "acme/research"

[schedule]
memory_hooks = ["before_save"]     # before_ or after_ save, update, search

[[steps]]
key = "tag"
name = "Tag"
kind = "script"
script_file = "hooks/tag.ts"
```

```ts
// .ditto/hooks/tag.ts
export default function tag(context: { event: { input: { content: string } } }) {
  const { input } = context.event;
  if (input.content.trim() === "test") return { skip: true, reason: "test note" };
  const { text } = tools.ai_infer({ instruction: "Name the topic in one word.", data: input.content });
  return { metadata: { topic: text } };
}
```

- `before_*` hooks run while the caller waits. The workflow is one script step of at most 10 seconds that can only use tools that read. It returns nothing, the input fields to change, or `{ skip: true, reason }`. If a `before_save` or `before_update` hook fails, nothing is written. If a `before_search` hook fails, the search runs as asked.
- `after_*` hooks start a normal run of the workflow, with any steps. They get ids (`context.event.result.memoryId`), not the memory's text, and cannot change the result.
- Memory calls a hook makes do not start hooks.
- What a hook's script fails with is shown only to the hook's owner. To tell other members why a save was stopped, return `{ skip: true, reason }`.
- Hooks under `[memory.hooks]` in `.ditto/config.toml` are separate: they run on your machine, for this CLI only, and before these. Field names and return values are the same.

#### Decision steps (`kind = "decision"`)

A decision step asks a model one question with no tools and answers in a fixed shape; the workflow branches on the answer. Fetch what it decides from in an earlier step.

```toml
[[steps]]
key = "fetch"
name = "Fetch the newest report"
kind = "script"
script_file = "workflows/fetch-report.ts"

[[steps]]
key = "triage"                       # its answer is read as triage.<field>
name = "Worth acting on?"
kind = "decision"
goal = "Is this report worth acting on, and what kind of report is it?"
[steps.output_schema]                # required: a JSON Schema object
type = "object"
required = ["worth_acting", "category", "reason"]
properties.worth_acting = { type = "boolean" }
properties.category = { type = "string", enum = ["spam", "abuse", "actionable", "other"] }
properties.reason = { type = "string" }

[[steps]]
key = "close"
name = "Close it as spam"
goal = "Close the report as spam."
allowed_tools = ["close_report"]

[[steps]]
key = "file"
name = "File an issue"
goal = "File an issue for the report, using triage.reason."
allowed_tools = ["create_issue"]

[[edges]]
from = "fetch"
to = "triage"

[[edges]]
from = "triage"
to = "close"
kind = "branch"
guard = { key = "triage.category", op = "equals", value = "spam" }

[[edges]]
from = "triage"
to = "file"
kind = "branch"
guard = { key = "triage.worth_acting", op = "truthy" }
```

With `[[edges]]` the workflow is a graph with exactly those edges (kinds `seq`, the default, `branch`, `parallel` and `loop_back` with `max_iterations`); without it the steps run in order. A decision's guarded out-edges are tried in order and the first that holds wins; at most one out-edge without a guard is its default, and leaving it out means "none of these" does nothing. A guard must read the decision's own declared fields, an `equals`/`not_equals` value must be one of the field's `enum` values, and a true/false field compares with `true` or `false`; `repo validate` checks this offline. When the model's answer does not fit `output_schema`, no branch runs. A decision has no `allowed_tools` or `auto_approve_tools`.

When an event starts the workflow, the decision reads that event, and whoever sends it writes what it judges. If a step on one of its branches can send, change or delete something without asking (`auto_approve_tools`), `repo apply` prints a `warning:` line under that workflow; the apply still goes through.

#### TypeScript script steps (`script_file`)

A `kind = "script"` step runs synchronous JavaScript in HeyDitto's sandbox: tools are methods on the global `tools` (alias `mcp`), the step's input is the global `context`, and a top-level `return` sets the step's output. Instead of an inline `script = "..."`, a step can name a file with `script_file` (exactly one of the two). It resolves like `goal_file`: relative to `.ditto/`, and it must stay inside it.

- A `.js` file is sent as `script` unchanged.
- A `.ts` file is a module whose **default export is the step function**. `heyditto` erases the types with Node's built-in `stripTypeScriptTypes` and turns the default export into the step body. Type-only imports and exports (`import type`, `export type`, interfaces) are fine. A runtime `import`, any other `export`, a missing default export, an `async` step function, and TypeScript that needs code generation (`enum`, `namespace`, parameter properties) are validation errors. Types are replaced by whitespace, so a runtime error's line number points into the `.ts` file.

```toml
[[steps]]
key = "recall"
name = "Recall last week"
kind = "script"
script_file = "workflows/recall-week.ts"
allowed_tools = ["search_memories"]
```

```ts
// .ditto/workflows/recall-week.ts
interface Ctx { since?: string }

export default function main(context: Ctx) {
  const r = tools.search_memories({ queries: ["what I worked on"], since: context?.since ?? "7 days ago" });
  console.log("recalled");
  return { memories: r };
}
```

is sent as (spaces where the types were; the comment and the now-blank `interface` line stay too):

```js
function main(context     ) {
  const r = tools.search_memories({ queries: ["what I worked on"], since: context?.since ?? "7 days ago" });
  console.log("recalled");
  return { memories: r };
}
const __step = main;
return __step(typeof context === 'undefined' ? undefined : context);
```

Run controls use the signed-in operator's permissions and the server's feature flags.
Use `preview --simulate` for rehearsal. Retrying, restarting, approving or delivering
a test event can run tools and incur charges. A clone starts without copied
auto-approvals. Access changes require a personal connection and explicit
`--confirm`. Run output may contain private data. Page through it in the same
space as the original run and avoid forwarding it to shared logs.

`heyditto workflows types` generates declarations for the tools those globals expose from the `list_workflow_tools` MCP tool: `declare const tools: DittoWorkflowTools` and `mcp`, one typed method per tool (JSON Schema parameters mapped to TypeScript, with the description, `@returns` and an approval note), a generic `tools.call(name, args)`, and `console.log`. `context` is not declared globally; type it as the step function's parameter. `--names` limits the output to some tools (an unknown name exits 1), `--space` lists the tools a space's workflows can use, and `--out` writes the file instead of stdout. The output has no timestamp, so regenerating it is diff-free. Typecheck the steps with a tsconfig that includes the generated file and leaves out DOM and Node types:

```bash
heyditto workflows types --names search_memories,search_web,notify_me --out .ditto/workflows/ditto-tools.d.ts
npx tsc -p .ditto/workflows
```

```jsonc
// .ditto/workflows/tsconfig.json
{
  "compilerOptions": {
    "noEmit": true,
    "strict": true,
    "target": "es2022",
    "module": "es2022",
    "lib": ["es2022"],
    "types": []
  },
  "include": ["./**/*.ts", "./ditto-tools.d.ts"]
}
```

### HeyDitto Review (`review`)

#### Local pre-PR review (`review local`)

```bash
heyditto review local --preview                                    # offline: changedPaths, byte/file counts, digest
heyditto review local --base origin/main --profile standard --org acme --gate --output json
heyditto review local --staged --profile quick --org acme
heyditto review local-status <run-id> --org acme
heyditto review local-cancel <run-id> --org acme
```

- Snapshots are bounded to 16 MiB decoded source / 4,096 files per tree, post nothing to GitHub, and never mutate git state.
- Uncertain admissions print a recovery `--request-id <uuid>`; re-running with the identical snapshot/profile/context reuses the original run without double billing.
- **`recommendation`** (fail-closed):
  - `approve` only on a `completed` run with a well-formed findings list, every changed file covered on every lens, no undecided withheld candidate, a working tree matching the reviewed snapshot, and no blocking finding (`low`/`info`/`nit` do not block; bounded surrounding context is reported in `reasons` and does not block).
  - `changes` when a completed or partial run has a blocking finding.
  - `none` for failed, partial, cancelled, skipped, superseded, timed-out, interrupted, malformed, budget-exhausted, or unverifiable runs (never approval).
  - `--gate` exit codes: `0` approve, `2` changes, `1` no recommendation (`124` timeout, `130`/`143` interrupt).

#### Hosted PR review management

```bash
heyditto review repos --org acme
heyditto review pulls owner/repo --org acme
heyditto review start owner/repo <pr> --org acme --watch
heyditto review queue --org acme
heyditto review queue owner/repo --org acme --output json
heyditto review runs owner/repo --org acme --output json
heyditto review status|watch|retry|cancel <run-id> --org acme
heyditto review set owner/repo --max-minutes 20 --skip-rules-file rules.json --org acme
heyditto review set owner/repo --mode suggest --org acme   # autofix off: comments only
heyditto review set owner/repo --mode autofix --org acme   # HeyDitto may push fix commits
heyditto review set owner/repo --autofix-max-pushes 1 --org acme   # at most one fix push per PR (1-5)
```

`review repos` shows each repository's `MODE` (`suggest` or `autofix`; `mode` in `--output json`).
`review set` changes only the flags you pass; every other setting is kept as saved. Only
organization owners and admins can change settings.

#### Merge queue

For a repository with `[merge_queue]` in `.ditto/config.toml`. Add a pull request once, as early as you
like, and leave: HeyDitto merges it when Ditto Review has approved the current commit and its checks pass.
Migration numbers that clash get the next free one.

```bash
heyditto merge 303                          # add the pull request to the line
heyditto merge status                       # the whole line, and why it is held if it is
heyditto merge status 303 --output json     # exit 0 merged, 2 waiting, 1 needs you
heyditto merge add 303 --fixes-base         # repairs the default branch: may merge while the line is held
heyditto merge leave 303
heyditto merge resume --reason "rollout fixed by hand"
```

### Compute Router VMs (`vm` / `sandbox`)

Run Boat-style remote build/dev VMs backed by HeyDitto's Compute Router (Cathedral SN94, Boat, E2B, Hippius):

```bash
id=$(heyditto vm pick --size large --org acme)                    # reuse least-loaded, prune, resume, or spawn
ws=$(heyditto vm push "$id" ./backend --slug my-task)             # clean git-index tar.gz sync (no macOS xattr noise)
heyditto vm run "$id" --cwd "ws/$(basename "$ws")" -- go test ./...   # live SSE streaming + exact remote exit code
heyditto vm cleanup "$id" "$ws"                                   # exact workspace + pg-<slug> container removal
heyditto vm prune "$id" --apply                                   # safe stale workspace/volume/Go-cache disk hygiene
heyditto vm idle-stop --minutes 30 --apply --org acme             # prune & snapshot-stop idle builders
heyditto vm forward "$id" --remote 5173 --local 5173              # loopback HTTP/WS proxy (no provider tokens exposed)
heyditto vm new|list|info|stop|resume|extend|snapshot|rm|port|history|usage ...
```

### Provision customer accounts

Use an owner login or an authorized `DITTO_API_KEY` with `endpoints:read` and `endpoints:write`. Changing sponsorship also requires `billing:spend`. To request these permissions interactively, run `heyditto login --permission endpoints:read --permission endpoints:write --permission billing:spend`. A preauthorized key allows unattended setup.

Select the organization UUID from `heyditto orgs list --output json`, or use `personal` to bill the app owner's own account. Reuse an existing app when available.

```bash
heyditto apps list --company "$COMPANY" --output json
# Only if the app does not exist. Use app.appID from the result for APP_ID.
heyditto apps create "Example" --company "$COMPANY" --output json
heyditto apps provisioning show "$APP_ID" --company "$COMPANY" --output json
heyditto apps admin-keys list "$APP_ID" --company "$COMPANY" --output json
```

The following example enables both controls and stores a server key as a GitHub Actions secret. Run it only after the owner approves the charges, memory links, and destination. Pass `off` to disable either control. Omit `--yes` for typed confirmation.

```bash
heyditto apps provisioning set "$APP_ID" --company "$COMPANY" \
  --sponsor-memory on --allow-memory-links on --yes --output json
heyditto apps admin-keys create "$APP_ID" --company "$COMPANY" --name server \
  --scopes admin:users:write,admin:agents:write,admin:memory-links:write \
  --store github --secret DITTO_ADMIN_KEY --repo "$REPO" --yes --output json
```

Grant only `admin:users:write` for user creation alone. Use a unique name for each active key. The CLI checks for a matching name before minting. Avoid concurrent requests with the same name. Check the list before retrying and use `heyditto apps admin-keys revoke "$APP_ID" "$KEY_ID" --company "$COMPANY"` to retire a key. The [provisioning guide](https://developer.heyditto.ai/docs/apps) covers server requests. Keep the admin key on your server and separate from the OIDC client secret and customer MCP credentials.

### Bittensor Subnet Discord Gateway (`subnet-discord`)

Connect any Bittensor subnet's official Discord channel to a Ditto agent through the OpenTensor Subnet Discord Gateway. `--agent` accepts either a Ditto agent ID or name (resolved via `list_agents`, or `main` for your Main Agent).

```bash
# Start a 15-minute Finney owner-remark challenge (prints btcli + ProxyType::Owner Python SDK commands)
heyditto subnet-discord connect 118 --agent "SN118 Bot" --mention-role "SN118 Agent" --only-when-mentioned
heyditto subnet-discord connect 118 --agent main --instructions-file ./sn118-prompt.md --wait

# Poll after submitting SubtensorModule.subnet_owner_remark on Finney (auto-registers webhook + test ping)
heyditto subnet-discord confirm 118 --wait

# Inspect connected subnets, bound Ditto agents, routing settings, and live webhook health
heyditto subnet-discord status [118] [--output json]

# Bind or switch the Ditto agent, instructions, or webhook routing (alias: bind)
heyditto subnet-discord bind 118 --agent "SN118 Bot"
heyditto subnet-discord configure 118 --all-messages --debounce-ms 2000 --instructions-file ./prompt.md

# List readable Bittensor Discord channels (#owners + all public subnet channels) and read/post/create threads
heyditto subnet-discord channels [118]
heyditto subnet-discord read [118] [--channel <id> --thread <id> --limit 25 --include-threads]
heyditto subnet-discord post 118 "Validator upgrade v2.4 is live!" [--reply-to <id> --thread <id> --idempotency-key <key>]
cat release-notes.md | heyditto subnet-discord post 118 --stdin
heyditto subnet-discord thread 118 "Upgrade Q&A" [--message-id <id> --auto-archive 1440]

# Delete the gateway webhook, revoke the bearer token, and disconnect
heyditto subnet-discord disconnect 118 [--keep-mention-role] [--yes]
```

All 9 underlying tools (`subnet_discord_connect`, `subnet_discord_confirm`, `subnet_discord_status`, `subnet_discord_configure_webhook`, `subnet_discord_disconnect`, `subnet_discord_list_channels`, `subnet_discord_read`, `subnet_discord_post`, `subnet_discord_create_thread`) are also available directly via Ditto's native MCP server (`https://api.heyditto.ai/mcp`, print client config with `heyditto config`).

### HeyDitto Code, Tools, Apps, Teleport, Storage & Feedback

```bash
heyditto code run "<prompt>" [--repo <url> --harness pi|claude-code|codex --model <id> --space <alias>]
heyditto code resume <job-id> ["<prompt>"]   # continue a failed or cancelled job from its checkpoint, after approval
heyditto code followup <job-id> "<prompt>" [--repo <url> --publish --deploy --space <alias>]
heyditto code list | status <job-id> | events <job-id> | artifacts <job-id> | files <job-id> | read-file <job-id> <path> | cancel <job-id>
heyditto code settle <thread-id> | unsettle <thread-id> | prs <thread-id> [--refresh]
heyditto tools [servers] [--endpoint <slug> | --personal] [--json]
heyditto tools list [server] [--search <q>] [--endpoint <slug> | --personal] | describe <server> <tool> | call <server> <tool> [--arg k=v] [--download <path>] | read-resource <server> <uri> [--download <path>] | refresh [server] [--all]
heyditto tools policy [show | set --approval-mode off|warn|park --add-auto-approve 'discord_*' --add-deny '...' --client-approvals] [--json]
heyditto apps list|create|show|update|oidc|icon|origins|secret|consent|endpoints|provisioning|admin-keys ...
heyditto teleport [path] [--cloud | --cloud-local --host <id> --harness pi|claude-code|codex]
heyditto teleport push|pull|list|status|verify|generations|targets|plan|archive|rm ...
heyditto teleport handoff [--job <id>|--thread <id>|--capsule <ref>|--session <id>] --target host|cloud|cloud_local [--host <id> --harness pi|claude-code|codex]
heyditto teleport handoffs | handoff-status <id> | reconcile <id>
heyditto offload ... | storage list
heyditto feedback "<concise report>" --title "<title>" [--tool <name> --include-recent-traces]
heyditto status | config | logout
```

The `ditto` server includes social search. Each call spends your Ditto balance:

```bash
heyditto tools call ditto search_x --arg query="bittensor" --arg sort=latest
heyditto tools call ditto search_instagram --arg hashtag=bittensor   # or from_user=<account>, or query=<account to find>
heyditto tools call ditto search_facebook --arg from_page=nasa       # or query=<words in ads>
heyditto tools call ditto search_tiktok --arg query="bittensor"      # only on accounts with TikTok search turned on
```

Inside a repository whose `.ditto/config.toml` sets `default_endpoint`, `heyditto tools`
(`servers`, `list`, `describe`, `call`, `read-resource`) attaches to that Router endpoint
automatically (matching `heyditto claude` and `heyditto codex`). Outside a configured
repository, `heyditto tools` defaults to your signed-in **personal HeyDitto account's** connected
apps, personal custom MCP servers, and personal chat connectors (ignoring any saved global
default endpoint). Pass `--endpoint <slug>` (or `--profile <name>` / `DITTO_PROFILE=<name>`)
to attach to a specific Router endpoint instead; pass `--personal` to force personal account
mode even inside a `.ditto` repository or when `DITTO_PROFILE` is set. Use `heyditto tools policy`
to view or update your personal account `/v1/mcp` approval settings (for example
`heyditto tools policy set --add-auto-approve 'discord_*'`).

## Environment Variables

- `DITTO_API_KEY`: static `ditto_mcp_` API key (overrides config file).
- `DITTO_API_BASE`: API origin (default `https://api.heyditto.ai`).
- `DITTO_PROFILE`: named endpoint profile override for the current shell (overridden by `--endpoint` or `--personal` on `heyditto tools`).
- `DITTO_HOST_ID`: Remote Control host id for this process's sessions (set by HeyDitto Desktop so the sessions it starts belong to its machine).
- `DITTO_CONFIG_DIR`: config and `updates/` directory (default `~/.config/heyditto/cli`).
- `DITTO_CLI_AUTO_UPDATE=0` / `DISABLE_AUTOUPDATER=1`: disable background update checks.
- `DITTO_CLI_PINNED=1`: bypass cached self-updates and run the installed package.

## Development

Requires Node `22.23.4+` (see `.nvmrc`). Defined in [package.json](package.json) and [Justfile](Justfile):

```bash
npm install
npm run check         # tsc -p tsconfig.json --noEmit (just check)
npm run build         # compile dist/ + build update lock (just build)
npm test              # node --test (just test)
npm run verify        # check + build + test + npm pack --dry-run (just verify)
just local-status     # smoke against http://localhost:3400
```

| Path | Purpose |
| --- | --- |
| `src/` | CLI entry (`entry.ts`, `cli.ts`), command modules (`commands.ts`, `review-commands.ts`, `org-commands.ts`, `app-commands.ts`), `agents/`, `dittoconfig/`, `gamma/`, `relay/`, `remote/` |
| `test/` | Node test suites (`*.test.mjs`) |
| `plugins/ditto-remote/` | Remote-control plugin assets (`npm run plugin:build`) |
| `scripts/` | Build lock, remote plugin build, and Claude router launcher |
| `docs/` | T3 Code, Claude hooks, channel approvals, and remote input docs |
| `.github/workflows/ci.yml` | Runs typecheck, build, `npm test`, and pack dry-run on PRs and `main` |
| `.github/workflows/publish.yml` | Versions with `semantic-release`, then stages the package on npm for 2FA approval |

## Agent Guidance

Read [AGENTS.md](AGENTS.md) and [CLAUDE.md](CLAUDE.md) before opening a PR. Non-negotiable rules:

- **Conventional commits & PR titles are mandatory**: `feat:` (minor), `fix:` (patch), `BREAKING CHANGE:` footer (major — do not rely on `feat!:` alone), `docs:`/`chore:`/`refactor:`/`test:`/`ci:` (no release).
- **Squash merge only**: PR title becomes the squash commit header consumed by `semantic-release`.
- **Never edit `package.json` `version`, create tags, or commit `dist/`**: `semantic-release` computes versions and rebuilds via `prepack`.
- **CI preflight**: run `npm run verify` before pushing code changes.

## License

[MIT](LICENSE)

### Funding a scheduled coding job

A script can pass a typed `workflowBilling` reference to
`tools.execute_budgeted_agent_job`. The runner accepts one pi job per workflow
per UTC week, starting Monday. It reserves the full compute window before
limiting inference. A failed dispatch can consume the week's reservation.
Other tools and agentic steps have independent budgets.

In the repository's `.ditto/config.toml`, choose credits with
`[workflow.billing]`, `mode = "ditto_credits"` and `weekly_limit_cents = 500`.
For BYOK, reference an existing vault key by provider and label.

```toml
[vault.ci]
provider = "openrouter"
key_name = "release"
# org_id = "..." # organization UUID for an admin in a space it owns

[workflow.billing]
mode = "byok"
vault = "ci"
weekly_limit_cents = 500
```

Opt in from a workflow TOML file.

```toml
name = "Maintenance"
[billing]
from = "config"

[[steps]]
key = "repair"
name = "Run a repair"
kind = "script"
allowed_tools = ["execute_budgeted_agent_job"]
script = 'return tools.execute_budgeted_agent_job({prompt:"Run the project checks.", model:"openai/gpt-5", billing:workflowBilling});'
```

For per-workflow settings, put the mode, limit and optional vault alias
directly under `[billing]` in place of `from`. A BYOK job takes a provider-native
model ID. Omit `org_id` to use your own key and omit `key_name` for the
unlabeled key. Store only references in Git. Repository billing is independent
of machine-local overrides. Running unattended requires preauthorizing the
budgeted tool explicitly. If the service lacks that tool, apply the server
update before scheduling paid work.

### Ditto Garden quality, security, and augmentation workflows

A company manager chooses one enrolled repository, its Review Space and a job budget.
The GitHub installation must already grant access. Use `heyditto review access`
to inspect it and `heyditto garden add owner/repo --org acme` for a new registration.
A staff member with Backroom access can pin `review_memories`, `ditto_garden`, and
`agentic_pentest` individually with `heyditto garden flag --org acme --key NAME --state on --confirm`.

```sh
heyditto garden org-status --org acme
heyditto garden policy acme/widgets --org acme --auto-merge on --merge-method squash --max-prs-per-day 2 --max-merges-per-day 2 --daily-budget-cents 500 --security-sweep on --augmentation on
heyditto garden memory acme/widgets --org acme --space acme/dev
heyditto garden memories acme/widgets --org acme --status active
heyditto garden revoke-memory PAIR_ID --repository acme/widgets --org acme --reason "rule overturned"
heyditto garden configure acme/widgets --org acme --space acme/dev --task regression --weekly-cents 500
heyditto garden configure acme/widgets --org acme --space acme/dev --task security --sweep-scope org --apply
heyditto garden security-sweep --org acme --mode local_sandbox
heyditto garden pulls acme/widgets --org acme
heyditto garden merge 42 --repository acme/widgets --org acme --dry-run
heyditto garden audit --org acme
```

`heyditto garden scan` finds functions that are near copies of each other, even
when the variables were renamed. It reads TypeScript, JavaScript, Go and Python on
your machine and needs no account, model or network.

```sh
heyditto garden scan                       # largest groups first
heyditto garden scan --min-copies 3 --min-lines 20 --similarity 90
heyditto garden scan --write-baseline      # accept today's copies in .ditto/duplicates.json
heyditto garden scan --check               # exit 1 on a new copy and name the function to reuse
```

Commit the baseline and add `--check` to your lint script to stop new copies while
the old ones are cleaned up. A match is a lead. Some copies are meant to differ.

Two Garden tasks do that work on a schedule. `duplicates` merges one group per
job and records the baseline. `lint` looks for a mistake fixed in at least two of
your reviewed PRs and adds a check that fails on the old code. Each has its own
workflow and weekly budget, and opens at most one PR per job.

```sh
heyditto garden configure acme/widgets --org acme --space acme/dev --task duplicates --weekly --apply
heyditto garden configure acme/widgets --org acme --space acme/dev --task lint --weekly --apply
```

If the repository already has a saved policy, a manager must first add the new
tasks with `heyditto garden policy acme/widgets --org acme --tasks ...`, listing
every allowed task.

Configure defaults to a dry run. Add `--apply` to authorize the budgeted tool,
`--weekly` to run on Mondays at 14:00 UTC, and `--auto-merge` to opt the workflow
into the server-side closed-loop merge rail (only active when repository policy
explicitly enables `auto_merge`). Choose `regression`, `property`, `e2e`,
`simulation`, `simplify`, `cleanup`, `security`, or `augmentation`.
Inspect tracked PRs with `heyditto garden pulls`, evaluate readiness with
`heyditto garden gate 42 --repository acme/widgets --org acme`, and execute or
dry-run exact-head merges with `heyditto garden merge`.

### Shared to-dos

Use the same personal MCP connection and Space permissions as Ditto. Omit
`--space` for personal tasks. Use `heyditto knowledge-graphs` to find aliases.

```sh
heyditto todos list --space team/work --limit 50 --json
heyditto todos create "Verify totals" --project QA --notes-file notes.md --space team/work
heyditto todos get QA-1 --history --space team/work
heyditto todos comment QA-1 --file results.md --space team/work
heyditto todos update QA-1 --priority 2 --status doing --space team/work
heyditto todos close QA-1 --space team/work
```

Closing changes Ditto status. External changes depend on an explicitly configured mirror.
After a timeout check history before resubmitting comments or creates.
