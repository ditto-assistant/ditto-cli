# Agent Instructions

This repo publishes [`@heyditto/cli`](https://www.npmjs.com/package/@heyditto/cli) to npm via [semantic-release](https://github.com/semantic-release/semantic-release) from `main`. Each version waits for a maintainer to approve it on npm. The conventions below are non-negotiable — break them and the release silently won't fire.

## Conventional commits (required)

Every commit subject AND every PR title MUST match conventional commits:

| Prefix | Effect |
| --- | --- |
| `feat: <…>` | minor bump (1.x.0) |
| `fix: <…>` | patch bump (1.1.x) |
| `feat: <…>` with a `BREAKING CHANGE:` commit footer | major bump (x.0.0) |
| `chore:`, `docs:`, `refactor:`, `test:`, `ci:`, `build:`, `style:`, `perf:` | no release |

The installed analyzer did not release a `feat!:` title alone in PR #121. Put `BREAKING CHANGE:` in the squash commit body for a major release.

Subject is lowercase, verb-first, no trailing period.

- Good: `feat: add --output flag`, `fix: handle missing api key`, `docs: clarify macOS collision`
- Bad: `Add output flag`, `Fixed CLI`, `Update README.`

If your work doesn't fit one of these prefixes, pick the closest one — never invent a new prefix or omit it. semantic-release ignores any commit it cannot parse.

## PR merge strategy: squash only

"Create a merge commit" is **disabled** at the repo level. The merge subject `Merge pull request #N from …` is non-conventional and semantic-release silently classifies it as no-release — the published 1.1.1 → 1.1.2 gap exists because of exactly this mistake.

USE: "Squash and merge" (the GitHub UI button or `gh pr merge --squash`). The PR title becomes the squash commit subject, which is why PR titles must also be conventional.

Rebase merging is allowed but only if every individual commit on the branch is conventional. When in doubt, squash.

## Versions are computed, never edited

- Do NOT edit `package.json` `version` manually. semantic-release sets it in the release checkout only. The version on `main` is not updated and will lag behind npm. Git tags are the source of truth.
- Do NOT run `npm version` or manually create release tags.
- semantic-release computes the next version from git tags + commit messages, sets it in `package.json` and `package-lock.json`, builds via `prepack: npm run build`, packs the tarball and creates a GitHub release.
- The runtime version is read from `package.json` at startup (see `createRequire` in `src/config.ts`), so the installed CLI always reports the correct published version.

## Release security

Merging a releasable commit to `main` runs `.github/workflows/publish.yml` in two jobs. `version` runs semantic-release, tags the version, creates the GitHub release and packs the tarball. It has no npm access. `stage` can reach npm through OIDC, but only downloads that tarball and runs `npm stage publish`. It never installs dependencies or runs package scripts.

A staged version is not public. A maintainer approves it with 2FA on the package page on npmjs.com, or with `npm stage list` and `npm stage approve <stage-id>`. Compare the SHA-512 in the run summary with `npm stage download <stage-id>` first. The tag and GitHub release exist before approval.

If `stage` fails, fix the cause and re-run only that job. Do not publish by hand or add an npm token. If you reject a version, land another `fix:` commit to release the next one.

The workflow uses the built-in `GITHUB_TOKEN` and never pushes to `main`. Do not add a personal access token or weaken branch protection.

## CI validation

`.depot/workflows/ci.yml` runs the `npm run verify` commands as separate steps (typecheck, build, `npm test`, and pack dry-run) on pull requests and pushes to `main`. Before pushing affected changes, run `depot ci run --workflow .depot/workflows/ci.yml --job verify`. After pushing, inspect GitHub checks at the current PR head and use `depot ci diagnose` and `depot ci logs` for Depot failures.

The existing GitHub `CLI verification` workflow stays enabled during migration so its results can be compared with Depot. Retire `.github/workflows/ci.yml` in a follow-up after observing a successful automatic Depot run on the landed commit and confirming the required check contexts. Keep the `Release` workflow on GitHub-hosted runners for npm trusted publishing; do not duplicate publishing in Depot.

## Local development

```bash
just install
just check       # tsc --noEmit
just build       # tsc to dist/
just verify      # check + build + pack --dry-run
```

Never commit `dist/` (it's in `.gitignore`; semantic-release rebuilds via `prepack`).

## Authentication for live testing

`DITTO_API_KEY` is required for any command that hits the MCP server. Get one at <https://app.heyditto.ai/mcp/newkey> or run `heyditto login`. Never commit a key.
