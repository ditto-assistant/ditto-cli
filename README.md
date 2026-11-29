# Ditto CLI

### Personal BYOK Router endpoints and local inference keys

```sh
heyditto endpoints provider-keys --output json
heyditto endpoints models gm --output json
heyditto endpoints create --name "Infinite Disk" --slug infinite-disk \
  --model gm/gpt-6-luna --billing-mode byok --provider-key <saved-key-UUID>
heyditto endpoints set infinite-disk --recall off --record off --record-trace off
heyditto endpoints keys create infinite-disk --key-file /absolute/private/router-key --yes
```

Provider-key discovery returns only your personal vault's selection metadata,
never raw credentials. `--provider-key` is repeatable (or comma-separated),
replaces the selected list, and never accepts an empty list as an implicit
"all keys". `byok` does not fall back to Ditto-funded providers. Endpoints created
without an organization are personal; an existing saved default is unchanged
unless you pass `--default`.

`--key-file` (also `--store file --secret /absolute/private/router-key`) requires
an existing owner-only 0700 parent directory. It creates a new 0600 file without
overwriting existing files or following symlinks. No plaintext key is printed,
put in argv, or returned in JSON. Delivery failure revokes the newly minted key.
Use an endpoint key in your local app, never your management or provider key.
On Windows use one of the external secret managers instead. Router discovery
requires the matching server capability; an older server fails explicitly.

`@heyditto/cli` — save, search, fetch, and traverse the [Ditto](https://heyditto.ai) memory graph from the shell.

```bash
npm install -g @heyditto/cli
heyditto init --name "NAME_OF_AGENT" --json   # the name is set once, here

heyditto save "I prefer TypeScript over JS for new projects"
heyditto search "language preferences"
heyditto fetch <id> --memory-format outline
heyditto subjects "memory architecture" --top-k 5
```

## Install

```bash
npm install -g @heyditto/cli
# or one-shot via npx
npx -y --package @heyditto/cli heyditto search "what did I say about X"
```

The package installs the `heyditto` command. On macOS, `ditto` is Apple’s file-copy utility and is not installed by this package. Scripts that used the older `ditto` alias must switch to `heyditto`.

The published npm package is **`@heyditto/cli`**. Use the installed `heyditto`
binary or the scoped `npx --package` form above; the unscoped `heyditto` npm name
is not our published package.

### Occasional background updates

Eligible global npm installations check for a newer CLI about every six hours
when invoked. The check and download run quietly in a finite background worker;
your current command keeps running its selected version. A fully verified update
takes effect on a later invocation. Help, version, offline and review `--preview`
commands do not start a network check. JSON stdout is unchanged.

```sh
heyditto self-update status --output json
heyditto self-update check             # verify and activate for the next invocation
heyditto self-update disable
heyditto self-update enable
heyditto self-update pin               # retain the currently selected version
heyditto self-update unpin
DITTO_CLI_AUTO_UPDATE=0 heyditto search "a memory"  # suppress this background check
DITTO_CLI_PINNED=1 heyditto --version   # run the installed package, bypassing cached updates
```

`self-update check` uses the same bounded verification path even when automatic
checks are disabled, and explicitly activates the verified update for the next
invocation. A persistent pin still prevents it from installing another
version. `heyditto --no-auto-update <command>` also suppresses a background check;
`DISABLE_AUTOUPDATER=1` is supported. Disabling checks retains a validated version
already selected by an earlier launch (or an explicit manual check). It ignores
new background candidates, including a worker that finishes publishing after
disable has acknowledged. Running commands keep their selected version. A pin
selects its retained version even if a newer update has downloaded concurrently.
All `self-update` controls run the pinned, previously activated or bundled
version; they never adopt a staged candidate before executing the control.
`status` only inspects. `enable` and `unpin` allow a later ordinary launch to
activate a candidate; `check` can activate only after its explicit manual action.
An ordinary launch that already selected a version under an enabled policy may
finish and record that selection after a concurrent disable returns. Disable
does not restart or undo commands already in progress.

Manual checks return their own worker result in `manualResult`, separately from
shared last-attempt health. If another worker is active, `check` reports `busy`
and exits 75; retry it after that worker finishes. A missing or incomplete worker
result exits nonzero. A concurrent change to shared health cannot turn a blocked
manual request into a successful check.

Homebrew, Nix and operating-system package locations, project installs, npm
scripts, CI and ephemeral `npx` executions keep their package-manager version;
the updater does not replace their files or override their ownership. Historical
`npm install -g @heyditto/cli@<version>` intent is not recoverable reliably from
installed npm metadata. Use the persistent pin or `DITTO_CLI_PINNED=1` when that
global installation must remain exact. Older CLI versions need one normal npm
upgrade before they have this updater.

Updates are stored under the CLI config directory's `updates/` folder, with
separate immutable version directories, an atomic candidate pointer and
append-only activation markers for each
OS, CPU architecture and libc target. Enable/disable is one shared user
preference; pins and cached bundles are target-specific. Each control writes its
own atomic preference file, so concurrent pin and disable commands cannot
overwrite each other's intent. Relative
`DITTO_CONFIG_DIR` values are resolved before starting a worker. Every
root and locked dependency archive is restricted to the public npm registry and
checked against SHA512 integrity; archive links, unsafe paths and special files
are rejected. No npm configuration, credentials, project files, install scripts,
daemon, sudo or command restart is used. Compatible prebuilt PTY packages and
ordinary executable bits are retained for coding-agent commands.

Each attempt is bounded to 60 seconds plus five seconds of worker cleanup,
128 MiB downloaded, 512 MiB unpacked and
50,000 files. Cached versions are retained so active commands can still read
them; at 2 GiB per target, the updater pauses for manual cleanup instead of deleting a
potentially active version. Immutable attempt leases also have a metadata cap.
A crashed attempt blocks at most its six-hour window and never steals another
worker's live lease. `self-update status` reports the bundled, selected and
cached versions, eligibility, policy and last result. Invalid selection metadata
falls back before execution; a cached CLI execution failure is quarantined for
the next invocation and **never retries the command**.

### macOS command name

Use `heyditto` for the Ditto CLI. Apple’s `/usr/bin/ditto` is a separate file-copy utility. If an older CLI installation left a `ditto` alias, remove that alias or upgrade the package so it no longer shadows Apple’s command.

## Auth

Humans sign in through the browser:

```bash
heyditto login
```

This prints a short code, opens `https://heyditto.ai/device` (pre-filled with the
code), and saves the resulting key to your CLI config directory once you approve
it. Pass a key as an argument (`heyditto login ditto_mcp_…`), pipe it with
`--stdin`, or use `--paste` for the older copy-a-key page.

Agents can self-provision without a browser, email, or OTP:

```bash
heyditto init --json
```

The command creates a free claimable agent account, stores the key in
your CLI config directory (defaults to `~/.config/heyditto/cli/config.json`;
override with `DITTO_CONFIG_DIR`), and prints a claim URL without printing the
agent key. Humans claim the account later from `claimURL`; agents should share
that link. The claim token is carried in the query string (`?t=...`).

### Name the agent at init

Decide the agent's name **before** you run `init` and pass it with `--name`:

```bash
heyditto init --name "NAME_OF_AGENT" --json
```

The caller name is set **once, at account creation**, and it labels everything
the agent saves: after a human claims the account, the agent's memories show up
in the owner's graph as an *external agent thread* titled by this name. If you
init without `--name`, the name defaults to `agent` and every memory is
labeled `agent` — generic and hard to tell apart from other agents.

So: use the agent's own name, or a name the user has already chosen, and set it
up front. Renaming after init is not yet supported from the CLI, so picking the
right name at init avoids a stuck label.

### Humans: sign in through the browser

```bash
heyditto login
```

opens the Ditto web app with a one-time device code (sign in with Google, X, Apple
or GitHub, or create an account), approves it, and hands the key back to the CLI —
nothing to copy. `heyditto claude` / `heyditto codex` run the same flow
automatically on first use, and the web page lets you pick or create the
inference endpoint to launch through, so a fresh machine needs exactly one
command:

```bash
npx @heyditto/cli@latest claude --yolo --worktree
```

You can still paste a key from **https://app.heyditto.ai/mcp/newkey**
(`heyditto login <key>`, `--paste`, or `--stdin`), or set it in the environment:

```bash
export DITTO_API_KEY=ditto_mcp_…
# add to ~/.zshrc / ~/.bashrc to persist
```

## Commands

```
heyditto save <content> [--source <s>] [--source-context <c>]
heyditto search <query>... [--include-public] [--filter-username <u>]
heyditto fetch <id>... [--memory-format full|outline|blocks]
heyditto list [--username <u>] [--limit <n>] [--offset <n>] [--source <s>]
heyditto my-memories [--limit <n>] [--offset <n>] [--source <s>]
heyditto update <id> [--content <text>|--content-file <path>] [--title <t>]
             [--source-context <c>] [--edits-json <json>|--edits-file <path>]
             [--base-revision <n>]
heyditto publish <id> [--title <t>] [--privacy-mode <mode>]
heyditto unpublish (--memory-id <id>|--share-id <id>|<id>)
heyditto delete <memory-id> --confirm
heyditto subjects <query> [--top-k <n>]
heyditto subject-edges <subject-id> [--limit <n>] [--min-weight <n>] [--kg <alias>]
heyditto memories <subject-id>... [--query <q>]
heyditto network <pair-id> [--limit <n>]
heyditto friends
heyditto knowledge-graphs
heyditto graph-sharing (--enable|--disable) [--title <t>] [--description <d>]
heyditto graphs create <name>
heyditto graphs list
heyditto graphs available
heyditto graphs add <@username>
heyditto graphs remove <@username>
heyditto graphs subscribers
heyditto graphs sharing (--enable|--disable) [--title <t>] [--description <d>]
heyditto init [--name <name>] [--subscribe <@graph>]... [<@graph>...] [--json]
heyditto login [<key>] [--paste] [--stdin] [--keys]
heyditto keys list|providers|set|enable|disable|remove|validate [<provider>] [--label <name>]
heyditto endpoints [--set-default <slug>] [--clear-default]
heyditto tools [--endpoint <slug>] [--json]
heyditto tools list [server] [--search <query>] [--json]
heyditto tools describe <server> <tool> [--json]
heyditto tools call <server> <tool> [--json <payload>|--stdin|@file.json] [--arg key=value]... [--download <path-or-dir>]
heyditto apps list [--company <id>]
heyditto apps create <name> [--gh-secret NAME --repo o/r | --gcp-secret NAME | …]
heyditto apps show|update|oidc|icon set|origins verify|secret rotate|consent set …
heyditto apps endpoints list|attach|billing|detach <app> [<endpoint>]
heyditto receipts [--leg ditto|byok|covered] [--app <app_id>] [--days <n>]
heyditto claude [options] [-- <claude args>]
heyditto codex  [options] [-- <codex args>]
heyditto codex-app [--endpoint <slug>] [--model <id>] [--unset]
heyditto sessions [--json] [--all]
heyditto sessions rm <id>
heyditto session new [<name>...] [--id <id>]
heyditto session list [--all]
heyditto session use <id>
heyditto session current
heyditto session end
heyditto agents [--space <alias>] [--output <format>]
heyditto agents threads [agent] [--space <alias>]
heyditto agents send <message...> [--agent <id>] [--thread <id>] [--space <alias>] [--wait <seconds>]
heyditto agents message <message-id> [--wait <seconds>]
heyditto logout
heyditto status [--output <format>]
heyditto config
heyditto help [command]
```

### Help

Use `-h` or `--help` globally or after any command:

```bash
heyditto --help
heyditto search --help
heyditto graphs add --help
```

### `feedback`

Submit a bug report or feature request to the Ditto team. Use a concise report
without memories, private user content, credentials, or raw tool responses.

```sh
heyditto feedback "The search tool timed out twice" --title "Search timeouts" --tool search_memories
heyditto feedback --file ./report.txt --title "Missing capability" --include-recent-traces
```

Recent request diagnostics are omitted by default. The flag opts in for the
current session; start one with `heyditto session new` to group CLI calls.
The command submits immediately and reports any server-side refusal.

### `save`

Save a document or note to the user's memory base.

```bash
heyditto save "Project X uses Bun + SolidJS, deployed to Cloud Run"
heyditto save "$(cat note.md)" --source document --source-context note.md
```

### `search`

Semantic search across memories. Multiple positional args become an array of queries.
Use `--include-public` to also search public DittoHub memories, optionally scoped
with `--filter-username <u>`.

```bash
heyditto search "typescript preferences"
heyditto search "typescript" "language choices"
heyditto search "launch notes" --include-public --filter-username peyton
```

### `review`

#### Review a working diff before opening a PR

```sh
heyditto review local --preview
heyditto review local --staged --profile quick --org omniaura
heyditto review local --base main --context-file .tmp/task.md --output json
heyditto review local-status <run-id> --org omniaura
heyditto review local-cancel <run-id> --org omniaura
```

`local` uses your existing login and selected organization, and the current
checkout's GitHub origin identifies its configured Review repository. Override
that mapping with `--repository owner/name`, or the checkout with `--directory`.
The backend must support local Review runs and the repository must be enabled.
The same permissions and spending policy as manual PR reviews apply.

The default reviews staged, unstaged and eligible untracked changes. `--staged`
reviews the index bytes, including when a file also has unstaged edits.
`--base main` includes branch and working changes since the merge base with
`main`. It cannot be combined with `--staged`. No commit, push, PR or index
mutation is required.

`--preview` is offline: it shows the selected paths, snapshot digest, file and
byte counts, exclusions and omitted context without logging in or uploading.
Running without `--preview` uploads the selected source changes and bounded
surrounding tracked source to Ditto Review, which uses the existing independent
review and verification engine. The immutable snapshot is limited to 16 MiB of
decoded source and 4096 files per tree. Every eligible changed file must fit;
nearby surrounding files fill the remaining budget. Binary files, symlinks and
submodules are recorded as skipped rather than followed or executed. Unchanged
ones do not make surrounding context incomplete (a reviewer could not read
them anyway); a skipped changed file, or context omitted to fit the limits,
does.
Git paths must be valid UTF-8. Unsupported path encodings abort capture before
upload rather than changing path identity or silently omitting changes.

Choose `quick` (default), `standard` or `deep`. The service returns the effective
time and budget ceilings; queue and capture time are additional. These profiles
are effort policies, not measured speed guarantees. `--timeout` bounds the
whole CLI operation and requests cancellation when it expires. Ctrl-C also
requests cancellation; use the printed run ID to inspect or cancel a run later.
An uncertain admission is identified by its request ID and is never retried
automatically. Use the printed recovery command with `--request-id <uuid>` to
recover that same admission. The server reuses the original run for identical
input and refuses changes to the source snapshot, profile or context under that
ID, so this recovery does not start another paid attempt.

Readable and JSON results identify the reviewed snapshot, findings, coverage,
cost receipts and whether the current working tree still matches. Partial
reviews return a nonzero exit code. Bounded surrounding context is stated
explicitly; "no findings in reviewed scope" is not an assertion that the
checkout is bug-free. Results are unpublished local reviews and post nothing
to GitHub. Organization learning-memory and complete hosted repository-policy
parity remain separate capabilities and are not implied by this command.

Every result carries a `recommendation` (`verdict`: `approve`, `changes` or
`none`; `approved`; `reasons`). It fails closed:

- `approve` only for a `completed` run whose result is complete and well formed
  (findings list present, every changed file fully reviewed on every lens, no
  withheld candidate left undecided: only the engine's own decisions such as
  `rejected_by_verifier` or `below_confidence` do not block), whose working tree still matches the reviewed
  snapshot, with no blocking finding. Bounded surrounding context is listed in
  `reasons` but does not block (DITTO-2455).
  Findings of severity `low`, `info` or `nit` do not block; any other or
  missing severity does.
- `changes` when a completed or partial run has a blocking finding.
- `none` otherwise: failed, partial, cancelled, skipped, superseded, timed-out
  or interrupted runs, malformed responses, budget exhaustion, and any reuse
  receipt or PR-inheritance claim this CLI cannot verify as resolved. `none` is
  never approval. `local-status` always reports `none` for a completed run
  because a status read cannot verify the working tree.

`--gate` turns the recommendation into the exit code: `0` approve, `2` changes
requested, `1` no recommendation (`124` timeout and `130`/`143` interrupt are
unchanged). With `--output json`, a timeout or interrupt still prints a receipt
whose recommendation is `none`. Without `--gate`, exit codes are as before.
A refused admission (HTTP 4xx, such as a CLI/server snapshot-contract mismatch)
names the error code and reference and states that nothing was admitted.

Manage Ditto Review and follow reviews with `heyditto`.
Commands use your selected organization (`orgs use`) or `--org`; without one,
they use your personal workspace. Repositories must already be set up for
Review. Workspace membership and manager permissions are enforced by the API.

```bash
heyditto review repos --org omniaura
heyditto review set ditto-assistant/console --max-minutes 20 --org omniaura
heyditto review pulls ditto-assistant/console --org omniaura
heyditto review start ditto-assistant/console 88 --org omniaura --watch
heyditto review runs ditto-assistant/console --org omniaura --output json
heyditto review status <run-id> --org omniaura --output json
heyditto review watch <run-id> --org omniaura --interval 10 --timeout 3600
heyditto review retry <run-id> --org omniaura
heyditto review cancel <run-id> --org omniaura
```

Skip entire PRs from the console's repository settings or a JSON policy file:

```sh
heyditto review set owner/repo --skip-rules-file rules.json --org omniaura
heyditto review repos --org omniaura --output json
heyditto review set owner/repo --clear-skip-rules --org omniaura
```

The JSON object accepts `headBranches`, `baseBranches`, `titles`, `authors`, and `labels` arrays, plus `bots` (boolean). For example, `{"authors":["dependabot[bot]"],"titles":["chore(i18n):*"],"labels":["skip-review"]}`. Any match excludes the PR. `*` spans any text including slashes; `?` matches one character; brackets and all other characters are literal. Authors and labels ignore case; branches and titles match case. Each list permits 50 patterns of up to 200 UTF-8 bytes. Empty rules skip nothing, and bots are included by default. Rules skip automatic reviews. An explicit `heyditto review start`, console Review now/retry, or authorized `@ditto review` request overrides skip rules for that review, without changing the saved policy. Settings writes preserve the policy and use the repository revision to refuse concurrent edits. This requires a backend that returns `skipRules`; an unsupported backend is reported as a failed save.

`start` reviews the PR's current head using the repository's saved budget and
settings. Starting a previously completed head requests another paid attempt.
`retry` can reuse a stored result after publication failure; other eligible
retries can spend a new per-run budget. It does not raise any budget or enable
a paused repository. `cancel` requests cancellation; a running review stops
asynchronously, and a review already being published may refuse cancellation.

`runs` lists the API's recent workspace runs; `status --output json` includes findings and
prior attempts. `watch` polls without starting, retrying, or cancelling the run.
It stops on completion, partial coverage, failure, cancellation, skip, or
supersession. Failed runs and timeouts return a nonzero exit code. A partial
review remains partial even though the command succeeds. A timeout or Ctrl-C
only stops the local watcher; use `cancel` to stop the server review.
`--output json` prints one final JSON document, with watch progress on stderr.

The lifecycle commands require a backend with CLI-key access to Review run
and PR routes. On an older backend they return an authentication refusal;
upgrading the CLI alone cannot enable those routes.

### `fetch`

Fetch memory content for private pair ids or public share ids. The default
`--memory-format full` returns the full body. Use `outline` to get stable block
ids before a structured `update`, or `blocks` when you need each block body.

```bash
heyditto fetch 3a1084ae-235a-433d-9493-2335a0dfeb57
heyditto fetch 3a1084ae-235a-433d-9493-2335a0dfeb57 --memory-format outline --output json
```

### `list`

List saved memories, or public DittoHub publishes for a username.

```bash
heyditto list --limit 10
heyditto list --username peyton --limit 10 --output json
heyditto my-memories --source cli --limit 10 --output json
```

`my-memories` calls `list_memories` without a username. It only lists your
saved memories, while `list --username <u>` can switch to public DittoHub
publishes for another user.

### `update`

Edit a saved memory in place. Replace the full body with `--content` or
`--content-file`, or use block edits after fetching `--memory-format outline`.
Block edits require the current revision returned by `save` or a previous
`update`.

```bash
heyditto update <memory-id> --content-file revised.md --output json
heyditto fetch <memory-id> --memory-format outline --output json
heyditto update <memory-id> --edits-file edits.json --base-revision 3 --output json
```

### `publish` / `unpublish`

Publish a saved memory to the user's public DittoHub profile, or disable an
existing share without deleting the private memory.

```bash
heyditto publish <memory-id> --title "Launch notes" --privacy-mode scan_and_block --output json
heyditto unpublish --share-id abc123def4 --output json
```

### `delete`

Permanently delete a saved memory. This is destructive, so the CLI requires
`--confirm`.

```bash
heyditto delete <memory-id> --confirm --output json
```

### `subjects`

Search the subject (topic) graph. Returns subject ids you can pass to `memories` or `network`.

```bash
heyditto subjects "memory architecture"
heyditto subjects "performance" --top-k 5
heyditto subject-edges <subject-id> --limit 10 --min-weight 0.5 --output json
```

`subject-edges` is the CLI wrapper for `get_subject_edges`.

### `memories`

Fetch memory previews scoped to specific subjects.

```bash
heyditto memories <subject-id>
heyditto memories <subject-id> --query "deployment tradeoffs"
```

### `network`

Traverse a memory's network (related memories via shared subjects).

```bash
heyditto network <pair-id> --limit 30
```

### `friends`

List Ditto friends for commands that need usernames.

```bash
heyditto friends --output json
```

### `graphs`

Manage the public workspaces you're subscribed to. Subscribed workspaces are
folded into your `search`/`fetch` read paths (read-only). Subscriptions only ever
cover **other** users' public workspaces by `@username` — this command can't touch
your own workspace or an app's workspace, since those aren't subscriptions.

```bash
heyditto graphs create feedback-triager  # create a NEW dedicated workspace you own (mint its CI key in the Ditto UI)
heyditto graphs list              # workspaces you're subscribed to
heyditto graphs available         # readable workspaces, including main/app workspaces
heyditto graphs add @minos        # subscribe to @minos's public workspace
heyditto graphs remove @minos     # unsubscribe
heyditto graphs subscribers       # who's subscribed to your workspace
heyditto graphs sharing --disable # disable public subscriptions to your workspace
```

Top-level aliases are also available:

```bash
heyditto knowledge-graphs --output json
heyditto graph-sharing --enable --title "Support Workspace" --description "Public support notes"
```

### `apps` — developer apps ("Sign in with Ditto")

Everything the developer console (developer.heyditto.ai) does for an app, from the
shell, so an agent can set an app up end to end. The client secret follows the same
rule as endpoint keys: it is **forwarded straight into a secret store** over that
store CLI's stdin and never printed.

```bash
heyditto apps create "DittoBench" --gh-secret DITTO_OIDC_CLIENT_SECRET --repo ditto-assistant/ditto-subnet
heyditto apps origins verify dittobench-3f9a https://dittobench.ai            # serve the token, then:
heyditto apps origins verify dittobench-3f9a https://dittobench.ai --confirm
heyditto apps consent set dittobench-3f9a credits:spend "Pays for the inference your miner uses."
heyditto apps icon set dittobench-3f9a ./logo.png
heyditto apps oidc dittobench-3f9a --callback https://dittobench.ai/auth/ditto/callback >> .env
heyditto apps endpoints attach dittobench-3f9a screener --billing sponsor
heyditto apps endpoints attach dittobench-3f9a competition --billing user
heyditto endpoints keys create competition --gh-secret DITTO_ROUTER_KEY --repo ditto-assistant/ditto-subnet
```

- `create` mints the app and its secret. With a store flag the secret is stored and
  never shown; without one it is minted but hidden — rotate it into a store later
  with `apps secret rotate` (the previous secret stops working).
- `oidc` prints the non-secret OIDC configuration (`DITTO_OIDC_ISSUER`,
  `DITTO_OIDC_CLIENT_ID`, authorization/token/userinfo/JWKS endpoints) as env lines
  or `--output json`. `client_id` is the app id; redirect URIs must live on a
  verified callback origin.
- `consent set <app> <scope> "<why>"` sets the app's own reason under each requested
  permission on the consent screen; `consent show` renders the public consent
  profile (`GET /api/v5/consent-profile/<app>`).
- `endpoints attach <app> <endpoint> --billing user|sponsor` makes a Router endpoint
  app-owned: the app's users get inference through it (never keys or edits). `user`
  bills the consenting user under their `credits:spend` grant to this app
  (`X-Ditto-On-Behalf-Of: <ditto uid>` from your server, 402 when not authorized);
  `sponsor` bills the endpoint owner and only records the user for attribution.
- `apps` commands use your first-party key against `/api/v5/admin/apps`; pass
  `--company <id>` to act on an organization's apps.

### `receipts`

Your receipts for the last 30 days by billing leg (`ditto` = your balance, `byok` =
your own provider keys, no Ditto charge, `covered` = paid by Ditto) and by the app
that spent under your consent; sponsored app calls show up on the sponsor's account.

```bash
heyditto receipts
heyditto receipts --leg byok --days 7
heyditto receipts --app dittobench-3f9a --output json
```

### `status`

Print whether `DITTO_API_KEY` is set and the configured MCP endpoint resolves.

### `init`

Create a free claimable agent account and save its key locally. Use `--json` for
machine-readable output that includes `apiKeyStored`, `userID`, and `claimURL`.
Share `claimURL` with the human owner. The CLI stores the generated key locally
without printing it. The claim URL uses a `?t=...` query parameter.

Pass `--name <name>` to set the agent's name. This is set once at init,
defaults to `agent`, labels every memory the agent saves, and (after the account
is claimed) becomes the title of the agent's external thread in the owner's
graph. Choose it up front — renaming after init isn't yet supported. See
[Name the agent at init](#name-the-agent-at-init).

`--agent-caller <name>` is still accepted as a backward-compatible alias.

### `config`

Print a Claude Desktop / Cursor / generic-MCP-client config snippet for the Ditto memory server.

### `tools` — connected-app MCP tools from the shell

Discover, inspect, and invoke connected-app MCP tools (Google Drive, Gmail,
Google Docs, Jira, Backroom, Ditto built-ins, etc.) directly from the shell
without exporting bearer credentials or hand-crafting JSON-RPC requests.

Each command resolves your active endpoint (via `--endpoint`, `--profile` /
`DITTO_PROFILE`, repository `.ditto`, saved default, or your sole endpoint),
mints a short-lived ephemeral key, performs the Streamable HTTP MCP handshake
internally without ever printing the token, and revokes the key on exit.

```bash
# List connected MCP servers on the active endpoint
heyditto tools
heyditto tools --endpoint my-endpoint --json

# List tools (accepts canonical names like ditto-googledrive or short aliases like googledrive)
heyditto tools list googledrive
heyditto tools list googledrive --search download
heyditto tools list --search gmail --json

# Inspect a tool's parameters and JSON input schema (alias: schema)
heyditto tools describe googledrive download_file
heyditto tools schema gmail search_messages --json

# Invoke a tool with --arg, --json, --stdin, or @file.json
heyditto tools call googledrive list_files --arg page_size=10 --output json
heyditto tools call gmail search_messages --json '{"query":"from:alice"}' --output json
echo '{"query":"roadmap"}' | heyditto tools call googledrive search_files --stdin --output json
heyditto tools call jira create_issue @issue.json --output json

# Stream a returned presigned download payload (e.g. downloaded_file_content.s3url)
# straight to a file or directory without printing presigned URLs or tokens
heyditto tools call googledrive download_file --arg file_id=1abc --download ./downloads/
heyditto tools call googledrive download_file --arg file_id=1abc --download ./report.pdf --output json
```

`heyditto mcp` manages organization-owned MCP server connections (`heyditto mcp
list`, `add`, `connect`, `remove`, `enable`, `disable`, `tools [endpoint]`). When
you belong to a single organization, `--org` is selected automatically. `heyditto
mcp tools [endpoint]` accepts an endpoint slug, display name, or UUID.

## Coding agents

`heyditto claude` and `heyditto codex` launch Claude Code or Codex through one of
your Ditto **inference endpoints** (managed at https://developer.heyditto.ai/endpoints;
the Ditto app's Settings → Developer page still works too). Each launch:

1. signs you in through the browser if this machine has no key yet, then uses
   the endpoint you picked there, `--endpoint`, the saved default, or a picker,
2. mints a temporary endpoint key (optionally capped with `--budget <tokens>`),
3. starts the agent with that key and a fresh `X-Ditto-Session-Id`, so the
   session becomes its own thread with full traces under the endpoint,
4. **revokes the key when the agent exits** (Ctrl+C included). The thread and
   traces are kept; `--keep-key` opts out, `--expires` sets a server-side
   safety expiry (default `1mo`, so a session left open for days keeps
   working; the key is still revoked on exit).

```bash
npx -y @heyditto/cli login
npx -y @heyditto/cli claude --endpoint my-endpoint

heyditto endpoints --set-default my-endpoint   # skip the picker next time
heyditto claude                                # interactive Claude Code
heyditto codex --yellow                        # Codex, auto-accept edits
heyditto claude --yolo --worktree fix-login    # bypass prompts in <repo>/.worktrees/fix-login
heyditto codex -p "summarize this repo" --json # headless (codex exec)
heyditto claude -p "list TODOs" --output-format json --max-turns 3
heyditto claude --resume                       # pick a session (type words to search every project)
heyditto claude --resume "Fix login bug"       # resume by title, as `claude --resume` prints it
heyditto claude -- --verbose                   # anything after -- goes to the agent
```

Ditto's flags work in any order, before or after the agent's own: `heyditto
claude --verbose --resume <id> --yolo` uses `--resume` and `--yolo` and
forwards `--verbose`. To pass the agent a flag that Ditto also defines
(`--help`, `-c`, `-p`, `--model`), put it after `--`.

Options shared by both commands:

| Flag | Meaning |
| --- | --- |
| `-e, --endpoint <slug>` | endpoint to route through (default: saved default, else a picker) |
| `--budget <tokens>` | spend cap for this session's key, in Ditto tokens |
| `--expires <1h…never>` | server-side key expiry; the key is still revoked on exit unless `--keep-key` |
| `--session <id>` | reuse a Ditto session id so traces land in an existing thread |
| `--resume [id]` / `-c, --continue` | resume a local session (`heyditto sessions`) / the agent's most recent conversation. Claude also takes a Claude session id or title here, including sessions started in Claude Desktop or plain `claude`, and runs in the directory that session ran in; with no value, a terminal gets a searchable picker. Claude's own `-r` / `--resume` / `-c` after `--` do the same. |
| `--yolo` / `--yellow` / `--plan` | bypass permissions / auto-accept edits / plan mode (Claude only) |
| `--mcp` / `--no-mcp` | attach the endpoint's tools to the agent as its own MCP servers, or keep them on the router (default: the endpoint's `<agent>_tool_surface`, e.g. `codex_tool_surface`, else MCP) |
| `--no-hooks` | leave out the Claude Code hooks the repository's `.ditto` profile declares (`claude_hooks`); Claude only |
| `-p, --prompt <text>` | headless run: `claude -p` or `codex exec` |
| `-m, --model <id>` | model to request (default: the agent's own model id passes through and the endpoint routes it) |
| `-w, --worktree [name]` | run inside `<repo>/.worktrees/<name>` on a branch of that name; `.worktrees/` is added to `.gitignore` |
| `--name <label>` | key name shown in the app (default `cli:<agent>:<hostname>`) |
| `--dry-run` | print the command, args and env with the key masked; mints nothing |

Unknown flags and everything after `--` are forwarded to the agent, so Claude's
and Codex's own options keep working.

How the wiring works:

- **Every launch** names its harness and release to the router:
  `X-Ditto-Harness: claude|codex` and `X-Ditto-Harness-Version` with the
  version `<harness> --version` reports, exactly as printed (a pre-release
  stays a pre-release). The router serves that release's own vendored system
  prompt and compaction instruction. When the version cannot be read, the
  header is left out and the router falls back to the User-Agent; a parent
  `heyditto` session's version is never passed on to a child launch.
- **Claude Code** gets `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` (a bearer
  token, which skips Claude's "use this API key?" prompt) and
  `ANTHROPIC_CUSTOM_HEADERS` with the session id. Any inherited
  `ANTHROPIC_API_KEY` is removed from the child environment.
  With `--no-mcp`, router tools run on the server, so Claude Code's own
  permission rules never see them. `permissions.deny` entries for `mcp__ditto__<tool>` (globs allowed;
  a bare `mcp__ditto` denies them all) in your user, project or local
  `settings.json` are forwarded as `X-Ditto-Tool-Deny`, and the router refuses
  those tools for the session. The header can only add denials.
- **Claude Code** gets the endpoint's tools as its own MCP servers by default: `ditto` for Ditto's built-ins, plus one server per
  connected app or MCP server (`ditto-github`, `ditto-jira`, …). Claude Code
  discovers them with its own ToolSearch and calls them natively. Every call
  still runs on Ditto (`/v1/mcp/<server>`) with the credentials Ditto holds and
  behind the endpoint's approval gate and deny rules, and the router is told
  not to offer the same tools again. The session key reaches the MCP headers
  as `${DITTO_ROUTER_MCP_KEY}`, never argv or disk. Who asks before a gated
  call is the endpoint's choice:

  | Endpoint | What happens to a gated call |
  | --- | --- |
  | default | Ditto holds it for approval; Claude Code does not ask a second time |
  | `client_approvals = true` | Claude Code asks; `--yolo` runs it without asking. Deny rules still refuse |

  `client_approvals` hands approval to whoever runs the session, so only an
  organization's managers can turn it on for an org endpoint. An endpoint
  with no tools attaches nothing, and one the MCP surface cannot serve falls
  back to the router's tools. `--no-mcp` keeps the tools on the router (Code
  Mode or injected tools, as described above) for one session, and
  `claude_tool_surface = "router"` in an endpoint profile makes that the
  endpoint's default.
- **Codex** speaks the Responses API only, so the endpoint is injected as a
  `ditto` model provider via `-c` overrides (nothing is written to
  `~/.codex/config.toml`) with the key in `DITTO_INFERENCE_API_KEY`.
- **Codex** gets the same MCP servers as Claude Code by default, the way cmux
  attaches its computer-use server: one `-c mcp_servers.<name>={…}` override
  per server, read from the same catalog, with `bearer_token_env_var =
  "DITTO_ROUTER_MCP_KEY"` so the key stays out of argv and disk. Each override
  sets `enabled = true`, because Codex merges it into a server of the same
  name in your own config. Approvals map onto Codex's: tools Ditto holds
  itself run as `approve`, and under `client_approvals` the gated ones are
  `prompt` (`--yolo` runs them unasked). Claude's `permissions.deny` rules are
  not applied to Codex. `--no-mcp` or `codex_tool_surface = "router"` keeps
  the tools on the router.
- **Grok** gets them as `[mcp_servers."<name>"]` tables in its launch
  `GROK_HOME/config.toml` (`bearer_token_env_var = "DITTO_ROUTER_MCP_KEY"`),
  plus `[permission]` rules: `allow` each Ditto server (`MCPTool(ditto__*)`)
  and, under `client_approvals`, `ask` for each gated tool. Grok defers MCP
  schemas behind its own `search_tool` / `use_tool`. The Ditto model entry
  sends `X-Ditto-Tool-Surface: mcp`. `--no-mcp` or `grok_tool_surface =
  "router"` keeps the router surface.
- **Cursor CLI** (`heyditto cursor`, runs `cursor-agent`) keeps inference on
  your own Cursor account; Ditto supplies only the endpoint's tools. Cursor
  has no per-launch MCP flag, so they go in a private per-launch plugin
  (`--plugin-dir`, a `.cursor-plugin/plugin.json` plus `.mcp.json`) and
  nothing is written to `~/.cursor`. The servers show up as
  `plugin-ditto-<server>`, and the key is read from
  `${env:DITTO_ROUTER_MCP_KEY}`. Cursor asks before each MCP call unless
  `--yolo` (`--force`). A `-p` run adds no Cursor-wide flag of its
  own: Cursor's `-p` edits and runs commands, but rejects every MCP call it
  cannot ask about, so Ditto's tools need `--yolo` there (an explicit choice,
  since `--force` also allows any command). An untrusted workspace needs
  Cursor's own `--trust`. Remote control and
  `--headless` are not available for Cursor yet.
- **OpenCode** (`heyditto opencode`, or `opencode run` for `-p`) gets
  everything through `OPENCODE_CONFIG_CONTENT`, which OpenCode merges over
  your own config for that run, so nothing is written to disk.
  - **Inference:** a `ditto` provider (`@ai-sdk/openai-compatible`) points at
    the endpoint. The key is read from `{env:DITTO_INFERENCE_API_KEY}`, and
    the model defaults to the endpoint's slug.
  - **Tools:** one remote MCP server per catalog source, keyed by
    `{env:DITTO_ROUTER_MCP_KEY}`, plus `permission` rules. Tools are named
    `<server>_<tool>`, and OpenCode allows any tool no rule names. When
    Ditto holds gated calls, or under `--yolo` (`--auto`), each server is
    allowed whole. Under `client_approvals`, each server asks by default
    (denies in an unattended `opencode run`) and allows only its listed
    ungated tools, so a tool the server adds after launch is never covered
    by an allow.
  - **Not yet:** remote control, `--headless` and `--yellow` are not
    available for OpenCode.

### `codex-app`

`heyditto codex-app` wires the **Codex desktop app** (ChatGPT.app) to one of
your inference endpoints, so its models — GLM Flash and friends — work in the
app behind its own **"Sign in with an API key"** screen. Unlike the CLI, the
app cannot be handed environment variables (a Dock-launched app inherits
none), so the wiring is file-based in the `~/.codex` directory the app shares
with the CLI:

- `openai_base_url` in `~/.codex/config.toml` repoints the built-in `openai`
  provider (the Responses wire the gateway speaks) at your endpoint;
- the minted endpoint key lands in `~/.codex/auth.json` as the API-key login,
  the same place the app's sign-in screen writes.

```bash
heyditto codex-app                          # sign in, pick an endpoint, wire the app
heyditto codex-app --endpoint my-endpoint   # route through a specific endpoint
heyditto codex-app --model glm-5.3-flash    # pin the app's model
heyditto codex-app --dry-run                # show what would be written
heyditto codex-app --unset                  # restore the previous wiring, revoke the key
```

The command also enables the endpoint's model picker (`--codex-models on`),
so the app's model picker lists the endpoint's models. A previous login
(especially a ChatGPT-plan one) is backed up to `auth.json.pre-ditto` and
confirmed before it is replaced; `--unset` restores it. The key is long-lived
(unlike `heyditto codex`'s per-session keys) and is revoked by `--unset` or
rotated on the next run. Both files are shared with the Codex CLI, so a bare
`codex` run routes through Ditto too; `heyditto codex` is unaffected.

### `profile` — named endpoint profiles

A profile gives an endpoint a local name, so you can keep several (each with
its own MCP tools) and switch which one new sessions use. The active profile is
used whenever `--endpoint` is omitted; `--profile <name>` picks another for one
command and `DITTO_PROFILE=<name>` for one shell. `--endpoint` still wins over
both.

```
heyditto profile                           list (* = active)
heyditto profile create <name> --endpoint <slug> [--inference cliproxy|router] [--use]
heyditto profile use <name>                make it active (alias: switch)
heyditto profile set <name> [--endpoint <slug>] [--inference cliproxy|router]
heyditto profile rename <old> <new>
heyditto profile delete <name>             not the active one (alias: rm)
```

`--profile` works on `claude`, `codex`, `grok`, `codex-app`, `status`,
`t3 setup` and `endpoints list|create|show|use|pick|open`; `endpoints use
<slug> --profile subnet` re-points only that profile. An install that never
creates a profile behaves exactly as before: its saved default endpoint is the
implicit `default` profile. Creating the first profile saves that default as
profile `default` and keeps it active. The saved `defaultEndpoint` always
mirrors the active profile, so an older CLI on the same machine launches what
the active profile names. Profiles are local and hold no keys; they do not
change an endpoint's routing or policy. (`heyditto profiles`, plural, is an
older alias of `heyditto endpoints`.)

Two T3 providers, one per profile:

```sh
heyditto profile create subnet --endpoint <subnet-endpoint-slug>
heyditto t3 setup --profile subnet --dry-run
# quit T3, then
heyditto t3 setup --profile subnet           # adds "Claude Subnet" (claude_ditto_subnet_cliproxy)
heyditto profile use subnet                  # optional: new terminal sessions use it too
```

### `endpoints`

Manage the inference endpoints the launchers route through — a CLI mirror of
the developer console at https://developer.heyditto.ai/endpoints (`open` takes
you to an endpoint's page there; set `DITTO_DEVELOPER_BASE` to point elsewhere):

```
heyditto endpoints [--set-default <slug>] [--clear-default]   list (* = default)
heyditto endpoints list --archived          archived endpoints and when they were archived
heyditto endpoints create [--name <n>] [--slug <s>] [--model <id>] [--org <org>] [--default]
heyditto endpoints move <endpoint> (--org <org> | --personal)   change who owns and pays for it
heyditto endpoints show <endpoint>
heyditto endpoints use <endpoint>          make it the default (of the active profile, or --profile <name>)
heyditto endpoints pick                    choose the default interactively
heyditto endpoints open [endpoint]         open the editor in the Ditto app
heyditto endpoints set <endpoint> [settings flags — see the table below]
heyditto endpoints usage <endpoint> [--window 7d|30d|month]   requests, tokens, spend and cap
heyditto endpoints archive <endpoint> [--yes]   stop serving; keeps threads, traces, usage, keys (alias: delete)
heyditto endpoints unarchive <endpoint>    restore an archived endpoint
heyditto endpoints keys <endpoint>         list keys
heyditto endpoints keys create <endpoint> --store <destination> --secret <NAME> [scoping flags]
                                   [--name <label>] [--expires <1h…never>] [--budget <tokens>]
                                   [--spend-period <p>] [--yes]
heyditto endpoints keys stores              which destinations this machine can write to
heyditto endpoints keys revoke <endpoint> <keyId> [--yes]
```

Endpoints spend your Ditto credits, so archiving one, revoking a key or raising a
spend limit asks you to type the slug back; pass `--yes` in scripts. `--output
json` is available everywhere and includes the gateway base URL.

Archiving an endpoint (`endpoints delete` is an alias) stops it serving and
frees its slug and plan slot. Its keys stop working while it is archived; its
threads, traces, usage and keys are kept. `heyditto endpoints unarchive <slug>`
brings it back, and keys that were active when it was archived work again
(unless they have since expired or been revoked). If a live endpoint has taken
the slug in the meantime, archive or rename that one first; if you have no free
endpoint slot, archive another endpoint or upgrade your plan.

#### `endpoints set` — every setting the console has

`set` is a full mirror of the endpoint editor at
https://developer.heyditto.ai/endpoints: anything the web form can change, this
can change. `heyditto endpoints show <endpoint>` prints all of it back, and
`--output json` gives the raw fields.

| Flag | What it does |
| --- | --- |
| `--name <name>` / `--model <id>` | display name / default model id |
| `--system-prompt <text>` | prompt prepended to every request |
| `--spend-limit <tokens\|none>` `--spend-period <daily…never>` | spend cap and the window it resets on |
| `--recall on\|off` `--record on\|off` `--memory-depth <0-25>` | memory recall and recording |
| `--record-trace on\|off` `--record-attachments on\|off` | store raw traces / store images sent on the user turn |
| `--trace-retention <days>` | days traces are kept; `0` = forever. Clamped to your plan — the CLI says so when it was |
| `--context-compaction off\|light\|balanced\|aggressive` | how eagerly finished tool results are digested |
| `--result-compression off\|conservative\|grouped` | compress tool results at ingestion |
| `--tool-compression on\|off` | swap harness tool descriptions for stored condensed rewrites |
| `--precompact-at <tokens>` | start a background compaction snapshot at this prompt size; `0` = off |
| `--routing cheap\|fast\|balanced` | how a provider is picked for a model |
| `--failover on\|off` | opt into fallback; off by default, sticky for the session |
| `--failover-model <id\|same>` | use a different, potentially cheaper fallback model, or keep the same model |
| `--failover-max-cost <usd>` | required ceiling for cold-cache input and bounded output across fallback attempts in each request; zero never means unlimited |
| `--model-mode default\|passthrough` | what happens to a request model that is neither alias, route nor provider id |
| `--billing-mode ditto\|byok\|both` | whose provider keys pay for requests |
| `--stream-granularity final\|tool\|full` | how much server-side tool activity the stream shows |
| `--max-tool-rounds <0-32>` | server-side tool loop cap per request |
| `--batch on\|off` `--batch-max-requests <0-50000>` | admit batch submissions, and the per-batch cap |
| `--kind-route <kind=model>` | pin a request archetype to a model: `chat`, `tool_round`, `aside`, `compaction`, `structured_output`, `probe` |
| `--model-route <requested=target>` | map a model id exactly as a harness sends it to a provider model |
| `--alias <name=model>` | name a model on this endpoint |
| `--clear-kind-routes` `--clear-model-routes` `--clear-aliases` | empty a whole map |

The three map flags are repeatable and **merge** onto what the endpoint already
has, so setting one route never drops the others. An empty value removes a
single entry:

```
heyditto endpoints set my-endpoint --kind-route aside=openai/gpt-5.6-nano \
                                   --kind-route probe=openai/gpt-5.6-nano
heyditto endpoints set my-endpoint --kind-route aside=          # remove just that one
heyditto endpoints set my-endpoint --clear-kind-routes          # remove all of them
```

Choices and numeric bounds are checked locally against the gateway's own
enums, so a typo fails instantly instead of costing a round trip.

#### Put a key straight into a secret manager

`keys create` mints a long-lived key on an endpoint and stores it in a secret
manager by delegating to that platform's own CLI — **the key is never shown**.
The plaintext goes to the platform CLI over stdin (or through `/dev/stdin`, for
the CLIs that read a file instead), so it does not appear in argv, `ps`, shell
history, logs or the CLI's own output, and nothing is kept locally. If the
platform CLI fails, the freshly minted key is revoked again.

| Destination | Shorthand | Scoping flags | CLI it delegates to |
| --- | --- | --- | --- |
| GitHub Actions | `--gh-secret NAME` | `--repo` `--env` `--org` | `gh secret set` |
| GitLab CI/CD | `--gitlab-var NAME` | `--project` `--org` `--env` | `glab variable set --masked` |
| AWS Secrets Manager | `--aws-secret NAME` | `--region` | `aws secretsmanager create-secret` (then `put-secret-value`) |
| Google Secret Manager | `--gcp-secret NAME` | `--project` | `gcloud secrets create` (then `versions add`) |
| Azure Key Vault | `--az-secret NAME` | `--key-vault` (required) | `az keyvault secret set --file` |
| 1Password | `--op-item TITLE` | `--op-vault` | `op item create` (JSON template on stdin) |
| HashiCorp Vault | `--vault-secret PATH` | `--mount` `--field` | `vault kv patch` (then `kv put`) |
| Doppler | `--doppler-secret NAME` | `--project` `--doppler-config` | `doppler secrets set` |
| Cloudflare Workers | `--cf-secret NAME` | `--worker` | `wrangler secret put` |
| Vercel | `--vercel-env NAME` | `--vercel-target` | `vercel env add --sensitive` |
| Kubernetes | `--k8s-secret NAME` | `--namespace` `--k8s-key` | `kubectl patch secret` (then `apply`) |
| Fly.io | `--fly-secret NAME` | `--app` | `fly secrets import` |

Every shorthand is sugar for `--store <id> --secret <NAME>`; use whichever
reads better. `heyditto endpoints keys stores` lists the destinations with the
CLI each one needs and whether it is installed here (`--output json` for
scripts).

```bash
cd my-repo
heyditto endpoints keys create my-endpoint --gh-secret DITTO_KEY               # repo from the current directory (like gh)
heyditto endpoints keys create my-endpoint --gh-secret DITTO_KEY --repo acme/app --budget 5000000
heyditto endpoints keys create my-endpoint --gh-secret DITTO_KEY --org acme --expires 6mo --output json
heyditto endpoints keys create my-endpoint --store aws --secret DITTO_KEY --region us-east-1
heyditto endpoints keys create my-endpoint --gcp-secret ditto-key --project my-gcp-project
heyditto endpoints keys create my-endpoint --az-secret ditto-key --key-vault my-vault
heyditto endpoints keys create my-endpoint --op-item "Ditto inference" --op-vault Engineering
heyditto endpoints keys create my-endpoint --vault-secret ditto/inference --mount secret --field token
heyditto endpoints keys create my-endpoint --k8s-secret ditto-inference --namespace prod
```

Requirements: the platform CLI on `PATH` and signed in — both are checked
*before* anything is minted, so a missing CLI costs you nothing. Without a
terminal the command needs `--yes`; interactively it shows what it will do and
asks you to type the secret name back. Defaults: expiry `1y`, key label
`<store>:<target>:<NAME>` (GitHub keeps its original `gh:<owner>/<repo>:<NAME>`);
`--budget` caps the key's spend (`--spend-period` defaults to `monthly`). A
scoping flag that belongs to another destination is an error rather than being
ignored. The output shows the key's last four characters, expiry, budget, where
it was stored, and how to consume it — for GitHub Actions:

```yaml
env:
  ANTHROPIC_AUTH_TOKEN: ${{ secrets.DITTO_KEY }}
  ANTHROPIC_BASE_URL: https://api.heyditto.ai
  # OpenAI-compatible clients: OPENAI_API_KEY: ${{ secrets.DITTO_KEY }} with OPENAI_BASE_URL: https://api.heyditto.ai/v1
```

Revoke it any time with `heyditto endpoints keys revoke my-endpoint <keyId>`.

**Agent accounts.** An agent set up with `heyditto init` can create and manage
endpoints too, but an endpoint created by an unclaimed agent starts **inactive**:
it serves requests once the person the agent works for claims the agent and
subscribes to Ditto Hero. The CLI prints the server's explanation together with
an activation link (the agent's claim link plus the endpoint) — hand that link
to the user.

### `keys` — your provider keys, kept in Ditto

Ditto is your key manager: save a GM, Engy, Instant, OpenRouter, OpenAI,
Anthropic or Google key once and every Router endpoint billed to your own keys
(`--billing-mode byok` or `both`) can use it. Keys go straight to your Ditto
account and are never shown back; the CLI only ever sees metadata.

```sh
heyditto login --keys                         # sign in and approve key access
heyditto keys providers                       # what you can save a key for
heyditto keys set openrouter                  # prompts, input hidden
printf %s "$GM_KEY" | heyditto keys set gm    # or pipe it on stdin
heyditto keys set gm --label work             # a second, named gm key
heyditto keys list
heyditto keys disable gm                      # enable | disable | validate | remove
heyditto keys disable gm --label work         # the named one
heyditto keys remove openrouter --yes
```

A provider can hold several keys, each with its own name: `--label` picks one,
and saving under a name that exists replaces that key. No `--label` means the
provider's original key. How many keys one provider may hold depends on your
plan (one on Free); past it, `keys set` fails with `provider_key_limit`.

`keys set` reads the key from stdin or a hidden prompt, never from an argument,
and checks it with the provider right away: a refused key is still saved, and
the CLI says why. Saving, turning keys on or off and removing them need a
sign-in approved for key access: `heyditto login --keys`. A plain login can
list and check keys, and `keys set` on a terminal offers to sign in again.
With `--output json`, results print the API's JSON and failures print
`{"error":{"code","message","status"}}` on stdout with exit code 1 (codes
include `provider_keys_not_granted`, `provider_not_supported`,
`provider_key_limit`, `empty_key`, `key_not_found` and `not_logged_in`).

### `sessions`

List the coding-agent sessions launched from this machine (stored under
`~/.config/heyditto/cli/sessions/`). `heyditto sessions rm <id>` forgets a local
record; the Ditto thread and traces are unaffected.

### `session`

Explicit MCP sessions. Without one, the server groups your saves and searches
into a time-based *implicit* session (activity within a cooldown, auto-named
when it goes quiet). `heyditto session new [name]` pins an explicit session:
every MCP request from then on carries `X-Ditto-Session-Id`, and the name goes
out once as `X-Ditto-Session-Name` so the thread gets that title. Saves and
searches land in one thread inside the agent your key is attached to.

```bash
heyditto session new "refactor auth module"   # prints the id and makes it active
heyditto save "Decided to keep JWT refresh in the gateway"
heyditto session current                      # the active id (exit 1 when none)
heyditto session list                         # local history, * marks the active one
heyditto session end                          # back to implicit sessions
heyditto session use 9e9a93c3                 # reactivate by id or unique prefix
```

`DITTO_SESSION_ID=<id>` pins a session for one shell or script (it overrides the
saved one and never sends a name). Sessions are tracked locally in
`~/.config/heyditto/cli/mcp-sessions.json`; the server keeps the threads.

### `agents`

Thin wrappers over the MCP agent-chat tools (`list_agents`,
`list_agent_threads`, `send_message_to_agent`, `get_agent_message`).
`heyditto agents` lists your Ditto agents: your Main Agent and the agents you
created. Connected chats (Slack, Telegram, WhatsApp DMs), MCP sessions and model
endpoints are not agents and are not listed. `--space <alias>` uses another
space you can read instead, such as a company space (`heyditto knowledge-graphs`
lists the aliases). Reading needs viewer access; sending needs editor access.

```bash
heyditto agents --space omniaura/feedback-triager
heyditto agents send --space omniaura/feedback-triager --agent <id> --wait 300 "which issue has the most reporters?"
heyditto agents message <message-id> --wait 300   # collect a late answer
```

`send` runs as an ordinary turn of that agent, with its instructions, memory and
connected apps; it appears in the agent's thread in the app and bills as a
normal message.

### `review` — Ditto Review from the shell

The developer console's Review pages, as commands. Repository settings:

```bash
heyditto review repos --org omniaura                       # repositories set up for Ditto Review
heyditto review set ditto-assistant/console --max-minutes 20 --org omniaura
```

Findings on a pull request (its newest run), and acting on one. A finding is
named the way you meet it: by the GitHub review comment's URL
(`…/pull/12#discussion_r<id>`), by `<run-id>:<finding-id>`, or by a bare
finding id with `--pr`. Without `--org` the PR's repository is looked up in
your personal workspace and then in each organization you belong to.

```bash
heyditto review findings https://github.com/ditto-assistant/backend/pull/3158
heyditto review findings ditto-assistant/ditto-app#3163 --all --output json   # include dismissed

# Managers: dismiss with a reason. Ditto replies on the GitHub thread, resolves
# it, and keeps the same issue off this PR on later reviews.
heyditto review dismiss "https://github.com/ditto-assistant/backend/pull/3112#discussion_r4171976544" \
  --reason "Retrying with different arguments is the documented design (trace_test.go:106-115)."
heyditto review undismiss <run-id>:<finding-id>

# Any member: say whether a finding was useful, wrong or not useful.
heyditto review feedback "<comment-url>" wrong --note "The retry test covers different arguments."
```

Every action is recorded as the same signal the console records
(`review_finding_feedback`, `review_finding_dismissals`), so it feeds
false-positive learning; a plain GitHub reply does not. The key reaches the run
detail, feedback and dismiss routes only — not cancel, retry, the event stream
or posting a withheld finding.

## Remote Control

Every `heyditto claude` / `heyditto codex` session is reachable from the Ditto
app by default: open the session's thread on your phone and the chat input
becomes the terminal's input. Text and attachments you send there are typed
into the harness on your machine; the harness's own slash commands, skills and
permission prompts work from the app too.

```bash
heyditto claude                        # remote-controllable (the default)
heyditto claude --no-remote-control    # local only: never talks to the host bridge
heyditto codex --headless              # no terminal UI; each app prompt runs one turn until Ctrl+C
heyditto claude --headless -p "start"  # run one turn now, then keep taking turns from the app
```

How it works:

- The CLI opens one WebSocket to `/api/v5/hosts/ws` (host bridge protocol
  v1.1), announces the session (`session.announce`) and its command catalog
  (`session.commands`), and reconnects with backoff when the backend goes
  away. The host id the backend assigns is kept in the CLI config so a
  machine stays the same device across launches. A backend without the bridge,
  or no network, never blocks the harness: remote control just stays off.
- **TUI mode** runs the harness in a pseudo-terminal the CLI owns (via the
  optional `@lydell/node-pty` dependency, which ships prebuilt binaries for
  macOS, Linux and Windows on x64/arm64 and runs no install scripts) and
  mirrors it to your terminal. A prompt from the app is pasted into the
  harness's input box (bracketed paste) and submitted; `turn.interrupt` sends
  Esc (Claude Code) or Ctrl+C (Codex). Without a PTY module for your platform,
  or outside a terminal, the launch falls back to a plain spawn and says why
  remote control is off.
- **Turn boundaries come from the harnesses, not from parsing the screen.**
  Claude Code is launched with `--settings` hooks (`UserPromptSubmit`, `Stop`,
  `Notification`, `PreToolUse` for `AskUserQuestion`); Codex with
  `-c notify=[…]`. Each hook runs `dist/remote/hook.js`, which writes one JSON
  line to a Unix socket the CLI listens on. `Stop` / `agent-turn-complete`
  mark `turn.finished`; if a harness never reports (older builds, builtin
  commands that run no model turn), a quiet-screen fallback ends the turn.
- **Attachments** are downloaded to `<cwd>/.tmp/ditto/attachments/<turnId>/`
  (size and sha256 verified, mode 0600). `.tmp/` is added to the clone's
  `.git/info/exclude`, never to `.gitignore`. The prompt the harness sees is
  your text followed by `Attached files:` and the relative paths.
- **Commands** (`turn.deliver {kind: "command"}`): the catalog lists Claude
  Code builtins, `.claude/commands/**` and `~/.claude/commands/**`, skills from
  `.claude/skills` and `~/.claude/skills`, installed plugin skills; Codex
  builtins, `~/.codex/prompts/*.md` (as `/prompts:<name>`) and skills (as
  `$<name>`). It is re-sent when those directories change. TUI mode types the
  command; headless mode runs it through `claude -p "/name args" --resume` or
  `codex exec resume --last`, and answers `turn.finished {unsupported}` for
  TUI-only builtins.
- **Prompts** (`prompt.request` / `prompt.answer`): a Claude Code permission
  dialog or `AskUserQuestion` is forwarded to the app with its options; the
  answer is typed back as the option's hotkey (or as text). Codex exposes no
  hook for its approval dialogs, so those still need the keyboard.
- Claude Code terminal hosts advertise prompt delivery modes separately from
  Stop. Normal busy sends remain in the CLI's FIFO; native keyboard activity
  observed through Claude hooks also holds that FIFO until its Stop hook. Explicit `deliveryMode:
  "steer"` bypasses that FIFO and submits the prompt with native Ctrl+Enter;
  queued prompts remain queued. Escape still performs the independent Stop.
  After the first successful steer, Claude Stop hooks remain uncorrelated for
  the rest of that session. Remote receipts and later local keyboard activity
  therefore use the existing quiet fallback (eight seconds by default), which
  can delay completion receipts and queue draining. Physical cancellation and receipt timing are
  separate. Headless and other harnesses reject steering. MCP Channels also
  rejects forced steering and interruption; Claude schedules its notifications,
  which does not establish a host FIFO or immediate-delivery guarantee.

- **Headless mode** runs one `claude -p --resume <id> --output-format
  stream-json` / `codex exec resume --last` per turn, prints a compact progress
  line per event, and reports `turn.finished {exitCode}`. Ctrl+C finishes the
  current turn, announces the session closed and revokes the session key.
- `checkpoint.request` runs the same push as `heyditto teleport push` and
  answers `checkpoint.done {generation}`.

### `fork`

Start a new session from a copy of an existing conversation.

```bash
heyditto fork <session-id>                    # copy the transcript under a new session id
heyditto fork <session-id> --worktree try-b   # same, in <repo>/.worktrees/try-b on branch try-b
heyditto fork <session-id> --cloud            # teleport the fork and resume it in Ditto Cloud
```

Claude Code transcripts are copied to a new uuid (session id fields rewritten,
and the project directory moved when the fork lives in a new worktree); Codex
rollouts are copied under a new thread id. The original stays untouched; the
fork is a normal local session (`heyditto sessions`, `--resume <new-id>`).

## Teleport

Worktrees, clones, package caches and agent traces pile up until a laptop runs
out of disk. **Teleport** moves a coding project — one repo or a whole folder of
repos, plus your Claude Code / Codex session — to Ditto Cloud, so you can resume
it in the cloud or on another machine, and reclaim the local space. It is a
Hero-tier ($20) feature.

A **capsule** is one teleportable root. Each `push` appends an immutable
**generation**; only content-addressed chunks (≤ 24 MiB, deduplicated) reach
storage, and unchanged chunks are never re-uploaded, so re-pushing a mostly
unchanged tree is cheap. Secrets never travel: `.env*`, key files and package
caches are excluded by construction.

```bash
heyditto teleport                       # push the current directory as a capsule
heyditto teleport --cloud --endpoint work   # push, then resume in a Ditto Code cloud job
heyditto teleport push ~/code/project --mirror all
heyditto teleport pull project ~/code/project --restore-harness --resume
heyditto teleport list
heyditto teleport status project        # mirror + verification state
heyditto teleport generations project   # every committed generation
heyditto teleport targets               # mirror targets, quota and capsule limit for your plan
```

Every teleport command accepts `--json` (or `--output json`). `pull --json`
prints `{cwd, harnessSessionId, harnessKind, …}`, which is what the Ditto Code
runner reads when it restores a capsule before starting the harness. Capsules
can be referred to by name or id everywhere. `--endpoint` for `--cloud` takes an
endpoint id, slug or name; with a single endpoint it is chosen automatically.

Under the hood a push negotiates which content-addressed chunks the server
lacks, uploads only those via presigned URLs, then `commit`s the manifest (the
server answers `201 Created` with the new generation and its mirror state).
Every branch's upstream (`branchUpstreams`) and the real remote-tracking shas
(`upstreamTips`) travel in the manifest, so a pull recreates remotes and
tracking refs without a network fetch and `offload` sees exactly the unpushed
commits the source machine saw. A push reports what actually moved, e.g.
`Pushed generation 2: 1.2 KiB uploaded (2.0 MiB logical, 99.9% reused), 3 chunks
(1 uploaded, 2 reused)`; `--json` adds `uploadedBytes`, `logicalBytes`,
`reusedBytes` and `savingsRatio`, and `teleport --cloud --json` prints a single
`{ push, cloudSession }` document. `--cloud` opens
the thread URL the backend returns for its linked app (falling back to the
production app link on older backends). `pull --resume` always resumes the
harness inside the restored tree (add `--dry-run` to see the launch plan), so
the next prompt lands in the restored transcript even when the original
directory still exists on the same machine. Restored Claude transcripts are
filed under Claude Code's own project slug for the destination path (every
non-alphanumeric character becomes `-`), so `claude --resume` finds them in
paths with underscores or dots such as `/opt/workspace_base/capsule`. macOS
AppleDouble `._*` files and `.DS_Store` never enter the worktree archive. Worktrees compressed with `zstd`
are decompressed by Node itself when the `zstd` binary is missing; on a Node
without zstd support the pull fails with a message naming the binary to install.

`push` bundles each repo (thin against the previous generation when possible),
tars the dirty and untracked files, and captures the harness transcript for the
session that was working there. `pull` reconstructs the repos from their
bundles, restores branches, upstreams and the dirty worktree, and places the
harness transcript under the restored path so `--resume` continues the exact
session.

## Offload

`offload` pushes the project, waits until the capsule is verified on redundant
mirrors, then removes the local copy. On macOS, project files move to Trash.
Recognized, excluded, untracked `node_modules` directories are deleted from
that Trash copy by default, so dependency bytes actually leave the disk.
`--keep-dependencies` retains them in Trash. Other caches remain in Trash until
their cleanup patterns have been confirmed. If the move to Trash fails, offload
stops without deleting the project. It refuses when a repo holds commits no
remote has, unless you pass `--allow-unpushed`.

```bash
heyditto offload ~/code/old-project      # verify, confirm, delete
heyditto offload --yes                   # skip the confirmation
heyditto offload --keep-dependencies     # preserve node_modules in Trash
```

Recover any time with `heyditto teleport pull <capsule> <path>`.
After pulling, reinstall Node dependencies that were removed during offload;
`node_modules` is not stored in the capsule.

## Archive

Coding-agent session history and local recovery data only grow, and they
usually live on one laptop with no backup. `teleport archive` backs them up to
an archive capsule. It uses no capsule slot and no Teleport quota, and its bytes
are billed as storage on your plan.

```sh
heyditto teleport archive                     # ~/.claude/projects, ~/.codex/sessions, infinite-disk recovery data
heyditto teleport archive --source notes=~/notes --name my-archive
heyditto teleport archive-restore claude-code ./restored   # never overwrites
```

Each source is one tar stream cut into content-defined chunks, with each chunk
compressed on its own. Re-running uploads only the chunks that changed, so a
nightly run after appending to a few sessions sends a few megabytes.

## Storage mirrors

Ditto stores capsules redundantly on its own storage. You can also bring your
own S3-compatible bucket (AWS S3, Cloudflare R2, Backblaze B2, MinIO, Hippius)
and mirror capsules to it — to all buckets or a chosen subset.

```bash
heyditto storage add --name my-r2 --endpoint https://<acct>.r2.cloudflarestorage.com \
  --region auto --bucket ditto-teleport --access-key … --secret-key …
heyditto storage list
heyditto storage test my-r2               # name or id
heyditto storage remove my-r2
heyditto storage mirror project all      # or: heyditto storage mirror project <id>,<id>
```

Buckets are managed through the teleport API (`/api/v5/teleport/buckets`), so the
saved CLI key is all you need. A bucket added with `storage add` is a teleport
mirror by default; pass `--no-mirror` to keep it out of mirror policies.

`teleport pull` and `teleport --cloud` need a committed generation: a capsule that
was created but whose push failed reports `has no generations yet`.

## Bittensor hotkey (gamma)

`heyditto gamma …` uses Ditto Router's paid inference with **only a Bittensor
hotkey** that has spent SN118 gamma. You do not need a Ditto login, an API key or
a linked account. This is the client side of the Gamma Integration Standard V1.3
(§4 and §4a). The hotkey is the account. Your first credited `spend_gamma` at
Ditto's publisher hotkey creates the account and credits it in USD
(1 gamma = 1 USD). After that, requests signed with `btauth/1` by that hotkey
are the only credential the API needs. These commands never read or send
`DITTO_API_KEY` or the saved login.

```bash
# 1. A hotkey (btcli's default wallet file is the shared source; see below).
btcli wallet new-hotkey --hotkey ditto_pay

# 2. See your hotkey, Ditto's publisher hotkey and the exact btcli commands.
heyditto gamma info --hotkey ditto_pay

# 3. Mint gamma into the hotkey's deposit, then spend it at Ditto's publisher hotkey.
btcli gamma mint  --netuid 118 --hotkey ditto_pay --amount-tao 0.01
btcli gamma spend --netuid 118 --service-hotkey <publisher hotkey from gamma info> --amount-gamma 1 -H ditto_pay

# 4. About 10 finalized blocks later, the credit appears and you can use it.
heyditto gamma balance --hotkey ditto_pay
heyditto gamma models  --hotkey ditto_pay
heyditto gamma chat "Explain btauth/1 in two sentences" --hotkey ditto_pay
heyditto gamma memories search "btauth" --hotkey ditto_pay
```

| Command | What it does |
| --- | --- |
| `gamma info` | Prints the hotkey SS58 and scheme, the publisher hotkey you sign for, the API base, the balance, OpenAPI, pricing and services URLs, and the btcli mint, spend and show commands. It makes no chain calls. |
| `gamma balance` | Calls `GET <balance>?hotkey=<ss58>` and prints `credited_usd`, `used_usd` and `remaining_usd`. The call is public. `--hotkey` also accepts a bare SS58. |
| `gamma models` | Sends `GET /v1/models`, signed. |
| `gamma chat "<prompt>"` | Sends `POST /v1/chat/completions`, signed, and streams by default (`--no-stream` waits for the whole answer). `--model` defaults to the pricing document's `default_model`. Each turn sends `X-Ditto-Session-Id` (default `heyditto-gamma-cli`, or set `--session <id>` / `--new-session`), so all your turns land in one thread of the hotkey account. A streamed answer is cancelled after 15 minutes in total, or after 2 minutes with no data. Change these limits with `--stream-timeout` and `--idle-timeout` (in seconds), or with `DITTO_GAMMA_STREAM_TIMEOUT_MS` and `DITTO_GAMMA_STREAM_IDLE_MS`. |
| `gamma memories search "<q>"` | Searches the hotkey account's memories through the Router's native MCP surface (`/v1/mcp/ditto`). It runs the full MCP lifecycle: `initialize`, then `notifications/initialized`, then `tools/list` and `tools/call`. It carries any `Mcp-Session-Id` the server assigns and signs every message. If the server does not offer memory search for hotkey accounts yet, the command says so. |

**Which hotkey.** By default the commands read btcli's wallet hotkey file
`~/.bittensor/wallets/<wallet>/hotkeys/<hotkey>`. Select it with `--wallet`,
`--hotkey` and `--wallet-path`, or with `BT_WALLET_NAME`, `BT_WALLET_HOTKEY` and
`BT_WALLET_PATH`. Each defaults to `default`. btcli writes this file
unencrypted by default (`secretPhrase`, `secretSeed`, `privateKey`, `cryptoType`).
An encrypted file is refused. Ditto Desktop can use the same btcli hotkey file,
so the CLI and Desktop share one account. The SS58 that `gamma info` prints is
the one Desktop should show.

Other key sources:

- `--hotkey-file <path>`: any btcli hotkey file.
- `DITTO_HOTKEY_MNEMONIC` or `DITTO_HOTKEY_SEED` (0x plus a 32-byte hex seed).
- `--hotkey-uri //Alice`: dev keys only, because command-line arguments are
  visible to other local processes.

`--crypto ed25519` selects ed25519 for these three sources. Hotkey files carry
their own `cryptoType`. Hashed hotkeys are not supported. Secret material is used
only in memory to sign requests. It is never printed, logged or written to disk.

**Discovery.** The commands start from the services document named by Ditto's
SN118 `set_service`:
`https://api.heyditto.ai/api/v5/chain-gamma/public/services.json`. To check it,
run `btcli query services --netuid 118`. To use a different document, pass
`--services <url>` or set `DITTO_GAMMA_SERVICES_URL`. The CLI has no chain RPC
client, so it does not read the URL from chain itself.

From that document the CLI takes:

- the publisher hotkeys for `--netuid` (default 118);
- the gamma payment entry, which must say `"signature": "btauth/1"`, and its
  balance URL;
- the OpenAPI spec, whose `servers` give the API base;
- the pricing document.

Requests are signed for the first listed publisher. To sign for another, pass
`--receiver <ss58>` or set `DITTO_GAMMA_RECEIVER`. A receiver that the document
does not list is refused before anything is signed. Every discovered URL must be
`https`.

**Trusted origins.** Requests are signed only for `https://heyditto.ai` and its
`*.heyditto.ai` subdomains. This applies to the API base from the OpenAPI
`servers` (which covers the paid routes and `/v1/mcp`) and to the balance URL.
A services document that points anywhere else is refused before anything is
signed, because a signed request sent to another host could be replayed to Ditto
within its 10-second window and charged to your balance. To sign for a host
you run yourself, such as a local test server, pass `--allow-untrusted-origin`
or set `DITTO_GAMMA_ALLOW_UNTRUSTED_ORIGIN=1`. The CLI then prints a warning
that names the host.

**Signing.** Each request carries `X-Bittensor-Version: 1`,
`X-Bittensor-Hotkey`, `X-Bittensor-Receiver`, `X-Bittensor-Nonce` (unix
nanoseconds), and `X-Bittensor-Signature`. An ed25519 key also sends
`X-Bittensor-Crypto: ed25519`. The signature covers eight lines: `btauth/1`,
the scheme, the method, the percent-encoded path and query exactly as sent,
the sha256 of the body bytes, the nonce, the sender and the receiver. sr25519
signs with the `substrate` context and ed25519 is plain RFC 8032. Every attempt
gets a fresh nonce.

**Empty balance.** A paid call from a hotkey with no credit, including one Ditto
has never seen, gets HTTP 402 `insufficient_balance`. The CLI then prints the
btcli mint and spend commands for Ditto's publisher hotkey and exits with
status **3**. Other errors exit with status 1.

## Environment

- `DITTO_API_KEY` (optional) — MCP API key override. Agents can instead run `heyditto init --json` for no-human setup.
- `DITTO_API_BASE` (optional) — API base URL. Defaults to `https://api.heyditto.ai`. Useful for local dev (`http://localhost:3400`).
- `DITTO_SESSION_ID` (optional) — pin an explicit MCP session id for this shell (see `session`).
- `DITTO_PROFILE` (optional) — endpoint profile for this shell, overriding the active one (see `profile`).
- `DITTO_HOTKEY_MNEMONIC`, `DITTO_HOTKEY_SEED`, `DITTO_GAMMA_SERVICES_URL`, `DITTO_GAMMA_RECEIVER`, `DITTO_GAMMA_ALLOW_UNTRUSTED_ORIGIN`, `BT_WALLET_NAME`, `BT_WALLET_HOTKEY`, `BT_WALLET_PATH` (optional) — hotkey and discovery settings for `heyditto gamma` (see [Bittensor hotkey (gamma)](#bittensor-hotkey-gamma)).
- `DITTO_CONFIG_DIR` (optional) — config directory for the saved key, endpoint profiles and session records. Defaults to `$XDG_CONFIG_HOME/heyditto/cli` or `~/.config/heyditto/cli`.

## Output

Every data command and `status` accepts `--output <format>`, where `<format>` is one of:

- `json` — guaranteed structured JSON (parses the server text block, re-emits pretty-printed JSON).
- `text` — the server's text block as-is (the default; for data commands this is already JSON).
- `markdown` — same as `text`; reserved for future markdown rendering.
- `raw` — the full MCP response envelope as JSON.

```bash
heyditto search "X" --output json | jq '.results[] | {id, similarity, preview: .userPreview}'
heyditto status --output json | jq '.tools'
```

## Related

- **[`@heyditto/mcp`](https://github.com/ditto-assistant/ditto-mcp)** — local stdio MCP bridge with OAuth (different surface; pair with Claude Desktop / Cursor).
- **[ditto-clawhub](https://github.com/ditto-assistant/ditto-clawhub)** — the ClawHub / OpenClaw skill that ships alongside this CLI.
- **Web app:** https://app.heyditto.ai

## Development

```bash
just install
just check       # tsc --noEmit
just build       # tsc to dist/
just verify      # check + build + pack --dry-run
```

Releases are automated via [semantic-release](https://github.com/semantic-release/semantic-release) on push to `main`. npm provenance is enabled — every published version is signed by the GitHub Actions OIDC identity. Trusted publishing is configured at the npm registry.

## License

MIT — see [LICENSE](LICENSE).

## Repository configuration (`.ditto/`)

`.ditto/` is the versioned, discoverable contract a repository gives Ditto — endpoint
bindings, Teleport policy, environment and task settings — validated by the same
schema in the CLI, backend, web and desktop (vendored as `src/dittoconfig/schema.json`).

```sh
heyditto repo init               # scaffold .ditto/config.toml + .ditto/mise.toml from detected projects
heyditto repo validate           # exit 1 on any problem, naming the file and key
heyditto repo show               # effective document with the layer each table came from
heyditto teleport plan [path]      # what a push would capture, per project, with byte estimates
heyditto repo apply [--dry-run]  # make your Router endpoints match .ditto/endpoints/*.toml
```

### Router profiles

A `.ditto/endpoints/<name>.toml` is a Router profile checked into the repository:
model, routing, tools, and the Claude Code or Codex system prompt, which is read
from a file next to it. `repository.default_endpoint` in `.ditto/config.toml`
names the profile that `heyditto claude` / `codex` use when no `--endpoint` is
given, from anywhere inside the repository. `--endpoint` always wins;
`--fallback-endpoint` (what the default T3 provider passes) applies only
outside such a repository; profile T3 providers pin their endpoint.

```toml
# .ditto/endpoints/dev.toml
managed = true
name = "dev"
slug = "ditto-dev"                       # the endpoint slug within its owner
model = "openai/gpt-6.1-sol"
[settings]
owner = "@omniaura"                      # or "personal" (the default)
model_mode = "passthrough"
code_mode = true
kind_routes = { aside = "z-ai/glm-5.3-flash" }
claude_prompt = { file = "../prompts/claude.md", mode = "replace" }
```

`owner = "@<org>"` targets that organization's endpoint, so you must be a member
who can manage it. `owner = "personal"` creates the endpoint in your own account,
billed to you, so anyone who clones the repository gets the same setup.
`heyditto repo apply` creates the endpoint when it is missing and otherwise
changes only the fields that differ. Settings the file does not name, such as a
tool list curated in the console, are left alone. An unknown setting is an
error, not a no-op. Edit the prompt by editing its file and running
`heyditto repo apply`. `heyditto endpoints set <slug> --claude-prompt @file`
still works for a one-off change, but the next apply returns the endpoint to
what the repository says.

Settings: `owner`, `claude_prompt` / `codex_prompt` (`file`, `mode`,
`autoupdate`), `system_prompt`, `model_mode`, `routing_mode`, `billing_mode`,
`stream_granularity`, `context_compaction`, `result_compression`,
`speculative_compaction`, `tool_compression`, `code_mode`,
`precompact_at_tokens`, `max_tool_rounds`, `memory_depth`, `recall`, `record`,
`record_trace`, `record_attachments`, `trace_retention_days`, `batch`,
`batch_max_requests`, `tools`, `tool_approval_mode`, `auto_approve_tools`,
`tool_deny`, `claude_native_tool_blocks`, `required_connections`, `kind_routes`, `model_routes`,
`subagent_routes`, `aliases`, `failover`.

Failover is off unless explicitly enabled. For example, a repository profile can
set `failover = { enabled = true, model = "openai/gpt-5.6-luna", max_cost_usd = 0.25 }`.
The equivalent command is `heyditto endpoints set <slug> --failover on
--failover-model openai/gpt-5.6-luna --failover-max-cost 0.25 --yes`.
It uses only the endpoint's permitted provider keys and billing mode. Switching
may refill the prompt cache, so the Router checks a conservative cold-cache quote
before sending the request. Missing pricing, an unbounded cost, or a quote above
the cap stops fallback. The chosen provider and model stay pinned for normal
turns and compaction, across backend restarts, until a new session (or seven days
of inactivity). The cap applies to each request on the fallback, not the session
total. Endpoint/key spend limits still apply separately. A session identifier is
required for fallback; Claude Code and Codex supply one automatically.

`tool_deny` lists router tools the endpoint never runs, whatever a client asks:
tool names, globs such as `"gmail__send_*"`, or a class (`"class:gated"`,
`"class:write"`). Denied tools are hidden from the model, and a call to one is
refused. On an organization endpoint, changing it needs endpoint policy
authority.

`claude_native_tool_blocks = true` writes each router tool call and its result
into Claude Code's own transcript (`server_tool_use` / `mcp_tool_result`), so
the router rebuilds earlier turns from the transcript instead of its memory, and
a deploy no longer loses them. Claude Code does not draw these blocks in its live
view; they appear in the session file and in tools that read it.

Layers: workspace `.ditto/` (a parent folder of many repos) < repository `.ditto/` <
ignored `.ditto/local.toml` < flags. Secrets are never literals: use `secret://`
references. Paths are repository-relative and cannot escape it.

`teleport plan` discovers repositories, worktrees and nested projects under a folder
(the folder itself need not be a repository), detects project types from a catalog
adapted from [Kondo](https://github.com/tbillington/kondo) (MIT; detection and exclusion
knowledge only, never its cleanup), and applies regenerable-artifact exclusions per
project and path: a directory named `build` is only excluded under a project whose type
says so. Tracked artifact directories are flagged rather than claimed excluded.
`heyditto offload` refuses to delete a folder when unrelated files, unknown projects or
escaping symlinks beneath it would be lost.

### Ditto Review updates (`[review]`)

By default Ditto Review keeps a progress comment on the pull request, edits it
as the review runs, and posts each finding as soon as it is verified. Every one
of those writes reaches anything watching the repository, such as a coding agent
subscribed to pull request events. To have the review write only once, when it
is published, set:

```toml
# .ditto/config.toml
version = 1
[review]
updates = "final_only"   # default: "live"
```

With `final_only` there is no progress comment, no edits to it, and no streamed
findings: the final review carries every finding. A run that ends without a
review (it failed, or the repository's allowance ran out) still leaves one
comment saying so.

Ditto Review reads this from the repository's **default branch**, so a pull
request cannot change how its own review reports; the setting takes effect once
it is merged. If the file is missing or unreadable, the review uses `live`.
`heyditto repo validate` checks the value; the table is read by the Ditto
backend and is not part of the effective config `heyditto repo show` prints.

### Claude Code hooks (`claude_hooks`)

A profile can attach Ditto's own Claude Code hooks to `heyditto claude`
sessions in this repository. They apply in every inference mode (Router,
`--cliproxy`, `--mcp-only`):

```toml
# .ditto/endpoints/dev.toml
[settings]
claude_hooks = { stop = { checks = ["unpushed"], repos = [".", "workspaces/*/*"] } }
```

`stop.checks = ["unpushed"]` is the only hook so far. When Claude finishes a
turn while a listed repository has uncommitted changes, or commits its remote
does not have, the hook asks Claude once to push them or to say why they are
left. `repos` are paths relative to this repository; `*` matches one directory
name; the default is `["."]`. Remote problems that cannot be confirmed (no
remote, offline) are not reported.

The setting is read from the checked-in file at launch and is not sent to the
endpoint by `repo apply`, so a launch outside this repository, or with another
endpoint, gets none. `--no-hooks` turns them off for one launch. A session with
hooks is no longer plain Claude Code, so the banner lists them
(`hooks=Stop (unpushed) (.ditto/endpoints/dev.toml)`). Hooks do not give the
Router control of inference in CLIProxy or native mode. See
[docs/claude-hooks.md](docs/claude-hooks.md) for the survey of hook events and
what comes next.

### Cloud-assisted CLIProxy inference

To use subscription inference with Router optimizations, cloud session recording
and remote control, connect a local CLIProxy through an outbound relay. Use a
dedicated **personal** endpoint and a model exposed by your local proxy:

```sh
heyditto endpoints create my-local-models
heyditto cliproxy relay --endpoint my-local-models --enable --model gpt-6.1-sol
# In another terminal, while the relay stays running:
heyditto claude --endpoint my-local-models
```

The first `--enable` changes that endpoint to relay-only BYOK inference, enables
cloud trace recording and selects Router inference instead of a native-account
default. Later relay starts omit `--enable`. The CLI keeps an outbound
authenticated connection; your local proxy access key and provider credentials
stay on your computer. Stopping the relay makes requests fail without switching
to paid inference. Existing Router optimization/tool resource costs still apply.

The first release supports one relay per personal endpoint and requires the API
and inference request to reach the same backend process. Organization endpoints
and routing across multiple backend processes are not supported yet. The local
model IDs must match the endpoint's routes/aliases; the cloud model list does not
discover laptop providers. Deploy the matching backend before enabling an endpoint.

For the official T3 Code app, preview a dedicated provider with
`heyditto t3 setup --inference cliproxy --dry-run`, then quit T3 and rerun
without `--dry-run`. Without `--endpoint`, setup uses your saved default, your
only endpoint, or a picker, and offers to create a first endpoint. With
`--profile <name>` it uses that profile's endpoint and adds a separate provider
for it (`subnet` → **Claude Subnet**), next to the existing one. This keeps inference on local CLIProxy and
auto-connects the endpoint's MCP tools. Use `--inference router` for Ditto
Router inference. See [the T3 setup guide](docs/t3-code.md) for paths, backups,
limitations, and manual configuration.

### Direct local CLIProxy inference

Use a locally installed CLIProxy with Claude Code or Codex instead of Ditto Router
inference:

```sh
heyditto claude --cliproxy --endpoint my-tools
heyditto codex --cliproxy --endpoint my-tools --model gpt-6-luna
heyditto claude --cliproxy http://127.0.0.1:8317/v1 --dry-run --endpoint my-tools
```

`--cliproxy` detects EasyCLIProxyAPI's saved host, port and API access key. It
reads the GUI configuration from the platform's `com.cpa.gui` application-data
directory. Set `CLIPROXY_CONFIG` for another EasyCLIProxyAPI TOML file, or use
`CLIPROXY_BASE_URL` and `CLIPROXY_API_KEY` for a standalone CLIProxy installation.
The URL must be loopback (`127.0.0.1`, `localhost` or `::1`); discovery does not
accept LAN/public hosts, URL credentials or redirects. An API key is never
copied between two different proxy addresses automatically.

Before launching, the CLI authenticates `/v1/models` and selects a Claude/GPT
model exposed by the proxy, or checks your explicit `--model`. Local failure
stops the launch without switching to paid Router inference. `--dry-run` checks
the proxy and prints a plan with credentials masked; it mints no Ditto key.
Resume remembers the proxy URL and reads its credential again, so `--resume`
keeps local inference. Use `--no-cliproxy` to return to the normal inference mode.

This mode still uses a Ditto login and endpoint for selected Claude MCP tools
and remote control. The local API access key stays local; Ditto MCP uses a
separate temporary endpoint key, which is revoked on exit. `--no-mcp` omits the
selected Claude MCP tools; `--no-remote-control` omits cloud session registration.
Those flags do not remove the current launcher's Ditto login/endpoint dependency.
Local inference bypasses Router compression, routing and inference recording;
cloud-assisted relay is a separate mode. Cloud MCP calls and remote-control
activity still reach Ditto when enabled. `--mcp-only` keeps using the native
Claude account instead; it cannot be combined with `--cliproxy`. `--budget`
cannot cap subscription inference and is rejected in direct CLIProxy mode.

### Native Claude inference and remote delivery

`heyditto claude` keeps using Ditto Router for inference. `--mcp` changes
how tools are attached; it does not change the inference provider.

Use your native Claude Code account while attaching only the endpoint's selected
MCP tools:

```sh
claude auth login
heyditto claude --mcp-only --endpoint my-tools
```

The CLI terminal bridge remains the default remote transport. The launch prints
a direct Ditto chat link, and live launches are listed by harness in the app's
Apps view, with Router or MCP-only labels and device presence. MCP-only launches
are saved under Claude Code in Main Memory; the endpoint supplies tools with its
existing deny rules and approvals. The endpoint credential is never used for
native model inference. Missing MCP configuration fails without switching to
Router inference.

For Claude Code's Channels research preview:

```sh
heyditto claude --mcp-only --endpoint my-tools --remote-transport channels
```

This attaches a launch-scoped local stdio MCP server declaring `claude/channel`
and explicitly selects it using Claude's development-channel flag. Claude shows
its own opt-in prompt; organization policy must also permit Channels. A regular
MCP tools connection alone does not enable inbound prompts. Keep a supported,
current Claude Code version and native account signed in.

The adapter pushes `notifications/claude/channel` with a turn ID. A transport
write is not a model receipt: the session stays awaiting receipt until Claude
calls `acknowledge`, and finishes only after `reply`. The reply is shown in the
remote composer. Native local conversation history remains in Claude Code;
this mode does not proxy model requests or mirror its entire transcript.

Channels supports prompt text and attachments. Use the CLI transport for slash
commands, remote permission answers, interruption and Teleport checkpoints;
Channels cannot perform those terminal operations. Senders authenticate through
the same owned-session host bridge as CLI remote control. Redelivery of a turn
ID does not inject a second prompt.

Claude Code launch defaults can be saved on an endpoint in the developer console
or in a repository endpoint profile:

```toml
[settings]
claude_inference = "native" # native Claude account; "router" uses Ditto Router
claude_remote_transport = "channels" # "cli" uses the terminal bridge
```

`heyditto claude` reads the repository's default endpoint profile; `--endpoint`
selects the cloud profile directly. Repository launch settings override cloud
settings without requiring `repo apply`; `repo apply` also saves them to the
cloud. Explicit `--mcp-only`, `--no-mcp-only`, and `--remote-transport` flags
win for one launch. Resuming retains the previous session's choices. Channels
requires interactive native Claude Code, an eligible signed-in account and an
organization that allows Channels. The CLI attaches `ditto-remote` and adds the
development channel flag in one launch; Claude's experimental-channel
confirmation still appears. Router inference defaults to the CLI bridge.

Channel distribution and approval: [Claude Code channel approval plan](docs/claude-channel-approval.md).

### Organization member access

Use explicit organization scope when inspecting or changing access:

```sh
heyditto orgs members --org your-team --output json
heyditto orgs allowance @teammate --org your-team --output json
heyditto orgs set-role @teammate member --org your-team --expected-role viewer --dry-run
heyditto orgs set-role @teammate member --org your-team --expected-role viewer
```

`allowance` reads your own allowance when the member is omitted. Current org managers can inspect another member by exact id, email or handle. It uses Ditto MCP, exposes no company balance or purchase history, and changes no budget. MCP refusals exit with an error.

`set-role` resolves exactly one member, sends only the role, and reports the previous role. `--expected-role` is a client preflight, not an atomic compare-and-set. Owner/admin authorization and last-owner/last-manager protections are enforced by the backend. Reverting a role uses the same command with the reported previous role and current authorization. Directory listing is capped at 2000 rows and reports possible truncation. Role changes refuse a directory at that cap, since an exact name lookup cannot be guaranteed complete. These commands need a full account CLI key and a backend that admits the member routes; narrowed space/tool/thread keys are refused.


Stop also covers a steering command that races its server enqueue. Unknown
cancellation IDs are retained for 5 minutes (at most 256 entries) in the current
CLI session and cancel only the matching later steer. They do not cancel normal
queued prompts or interrupt unrelated current turns. Repeated exact Stop frames
send one physical interrupt. This intent does not survive a fresh CLI process;
steering is not automatically replayed offline.

### SDK MCP configuration

`heyditto mcp-config --session <id>` emits HTTP MCP server JSON for a trusted
SDK host. Pass `--format antigravity` when targeting Antigravity (`agy`), which
reads `serverUrl` and `disabled` instead of `type` and `url` and requires
concrete bearer headers. It selects the repository's `.ditto/` default endpoint, including its
Backroom tools, before the personal default; `--endpoint` overrides both.
It requires an existing CLI login and never opens an interactive picker.
The JSON contains an endpoint key that expires in one hour: pipe it directly
to the host, never save it in a project or include it in logs. Refresh before
subsequent turns; a single turn longer than an hour may need to be restarted.
Each export creates a fresh expiring key. Failed catalog exports revoke it.

With a T3 build that supports the Cursor SDK configuration hook, set this in
**the T3 server environment**, then restart that service and create a new
Cursor thread:

```sh
T3CODE_CURSOR_MCP_CONFIG_COMMAND='["heyditto","mcp-config"]'
```

T3 supplies `T3CODE_THREAD_ID` and runs the command in the thread's directory.
This hook does not invoke `heyditto cursor` or change Cursor's user settings.
