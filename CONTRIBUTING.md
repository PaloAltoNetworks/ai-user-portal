# Contributing

Thanks for helping. Open an issue before a large change, so we can agree on the approach first.

## Set up

You need [Bun](https://bun.sh) 1.4 or later. Nothing else: both apps run against a mock of the management APIs.

```sh
bun run dev          # user portal at http://localhost:3000, signed in without SSO
bun run dev:admin    # admin console with a stub SSO provider; prints the link
bun test             # every test, including the full admin journey
```

[dev/README.md](dev/README.md) lists the other dev tools, and the end-to-end runs against a real tenant.

## Where things are

| Path | What it is |
|---|---|
| `src/main.js` | Entry point. `admin` starts the admin console, `up` and `down` run setup from the terminal, `preflight` checks Kubernetes permissions; no argument starts the user portal. |
| `src/portal/` | User portal: sign-in, sessions and its API (`server.js`), Show key's record of shown keys (`reveals.js`), reading its settings file (`portal-runtime.js`). |
| `src/console/` | Admin console: the console's server and setup checks (`admin.js`), the saved setup and generated deploy files (`config.js`), the tenant scan and plan (`scan.js`, `plan.js`), setup's changes to the tenant (`onboard.js`), terminal setup (`headless.js`), the demo sign-in provider (`demo-idp.js`), publishing to the portal (`publish.js`, `console-state.js`). |
| `src/cluster/` | Kubernetes: the API client (`kube.js`), the operator's kubeconfig (`kubeconfig.js`), deploying from the console (`cluster-deploy.js`), the permission check (`preflight.js`). |
| `src/shared/` | Used by both apps: every management API call (`gateway.js`), sealed key delivery (`seal.js`), the portal's settings schema (`portal-config.js`), the `/v1/decisions` client (`decisions.js`). |
| `src/ui/` | Both apps' pages and styles, compiled into the binary. |
| `deploy/` | The hosted install's Kubernetes files. |
| `docs/` | The documentation site and `install.sh`. |
| `dev/` | The mock management plane, stub sign-in providers, dev servers and live end-to-end runs. |
| `spec/` | A TLA+ model of Show key. |
| `test/` | Tests. |

## Rules for a change

- **Tests.** Add or change tests with every behaviour change. `bun test` must pass.
- **Management API calls.** Use only routes in [dev/management-api.md](dev/management-api.md). If you verify a new one, add it there with what it does. The user portal can make only the calls on `PORTAL_ROUTES` in `src/shared/gateway.js`, and the admin console only those on its own lists. A new one goes on a list with a case in `test/security.test.js`, which also lists the routes by hand. Never return, log or forward the SCM token.
- **No secrets or tenant data.** No keys, tokens, tenant or workspace IDs, internal hostnames or IP addresses in code, tests, docs or commits. Use `example.com` and placeholders. If a test or dev tool needs a fake secret, start its value with `dev-only-` or `test-` so the secret scan allows it.
- **User-facing text.** Short, plain sentences in the second person. Say what to do and what happens. No filler words, no exclamation marks.
- **Docs.** If you change what an admin sees or does, update the matching page in `docs/` in the same pull request. `node .github/scripts/check-pages.mjs` checks the site.
- **Version and changelog.** A change to the app (`src/`, `deploy/`, `Dockerfile`) raises the version in `package.json` and adds its section at the top of [CHANGELOG.md](CHANGELOG.md): `## 1.2.0 · 9 December 2026`, a one-line summary, then bullets that start with a bold phrase and say what people will notice, not how it was built. Run `node .github/scripts/changelog.mjs build` to update the site's Changelog page. Several pull requests can share one version: add to its section instead of raising it again until it is released.
- **Upgrade note.** [deploy/upgrade.json](deploy/upgrade.json) is the version's upgrade note, which operators' pipelines read to decide whether to upgrade a hosted install without a person. With each new version, set its `version` and say what changed since the last published release: whether it is `unattended`, whether `ai-user-portal-hosted.yaml` (apart from the image) or `ai-user-portal-rbac.yaml` changed, each new install setting, the console setup's `state.migration` (`none`, `forward` or `one-way`), and any `manualSteps`. A release that is not unattended also gets a `- **Manual steps**` bullet in its CHANGELOG.md section. CI recomputes what the files show against the last release ([upgrade-note.mjs](.github/scripts/upgrade-note.mjs)) and fails on any disagreement, or on a note that calls an unsafe change unattended ([the rules](https://paloaltonetworks.github.io/ai-user-portal/deploy.html#upgrade)).

## Pull requests

Keep each pull request to one change, say what it changes and why, and make sure the checks pass. A maintainer reviews and merges.

`main` takes changes only through a pull request: no direct pushes, force pushes or deletion, for admins too. A pull request merges only once **Test and build**, **Secret scan** and **Container scan** pass, and only as a squash merge. Every commit in the pull request must be signed: set up [SSH or GPG commit signing](https://docs.github.com/authentication/managing-commit-signature-verification) and add the key to your GitHub account as a signing key.

Every pull request runs `bun test` and a build, a secret scan of the git history with gitleaks, and a Trivy scan of the container image ([ci.yml](.github/workflows/ci.yml)). The scan fails on any CRITICAL vulnerability and any HIGH one that has a fix. A vulnerability that doesn't apply goes in [.github/vulnerability-exceptions.json](.github/vulnerability-exceptions.json), through a pull request, with a reason and an expiry at most 90 days out.

## Releases

Every push to `main` that changes the app runs [release.yml](.github/workflows/release.yml). When `package.json` has a version not yet tagged, it runs the tests, the container scan, the builds, and an upgrade from the last published release followed by a rollback in a kind cluster ([upgrade-rollback.sh](.github/scripts/upgrade-rollback.sh)), then waits for a maintainer to approve the deployment to the `release` environment. Once approved, it pushes tag `v<version>`, and that tag's run publishes:

- `ai-user-portal-<darwin|linux>-<arm64|x64>` with `SHA256SUMS`, as release `v<version>`, with that version's CHANGELOG.md section as its notes.
- The image for `linux/amd64` and `linux/arm64`, tagged `v<version>` and `latest`. The admin console's deploy files use the tag of its own version.
- Build provenance for each file and the image, signed as `release.yml@refs/tags/v<version>`, with each file's Sigstore bundle next to it as `<file>.sigstore.json`.
- CycloneDX SBOMs for the binaries and the image, attested the same way.
- The hosted install files, and the upgrade note `ai-user-portal-upgrade.json` with `previous` filled in.

The release verifies its files with the commands on [Install](https://paloaltonetworks.github.io/ai-user-portal/install.html#verify) ([verify-release.sh](.github/scripts/verify-release.sh)) before it publishes them, and checks the published downloads after. `dev/check-release.sh vX.Y.Z` runs the same check from your computer, and runs the binary and the image too.

Changes to `docs/` deploy the site through [pages.yml](.github/workflows/pages.yml).

Dependabot keeps the pinned actions and base images current ([dependabot.yml](.github/dependabot.yml)): one pull request a week per ecosystem, for releases at least 7 days old. [dependencies.yml](.github/workflows/dependencies.yml) merges it once CI passes. A base image update gets a patch version and changelog section first, so it ships as a release. Major updates, and anything else that will not merge, get a comment on the pull request and wait for a maintainer.

### For maintainers

- **Release tags.** `v*` tags can be created only with a deploy key (ruleset `release tags`), and the only one is the `release` environment's secret `RELEASE_TAG_KEY`. To replace it: `ssh-keygen -t ed25519 -N '' -f key`, add `key.pub` as a deploy key with write access, store `key` as `RELEASE_TAG_KEY` in the `release` environment, and delete both files. A tag can't be moved or deleted, and releases are immutable, so if a build fails after tagging, rerun its failed jobs (`gh run rerun ID --failed`), and if that can't fix it, raise the version again.
- **Image visibility.** A new image package on GitHub starts private. An organization admin must set it to Public once in the package settings, or pulls without credentials fail.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
