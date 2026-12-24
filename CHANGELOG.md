# Changelog

## 1.35.1 · 24 December 2026

Newer base images for the container image.

- **alpine** from 3.24 to 3.25.

## 1.35.0 · 22 December 2026

Getting started gives you the token on that page, and sends the request for you.

- **Get a token stays on Getting started.** It used to open the Token page, where you clicked Get a token again. Now one click goes to your company sign-in and comes back to Getting started with the token in step 1: its value, when it expires and whether AI Gateway takes it. Where tokens are on and a key came first, step 1 also offers **Get a token** next to **View keys**. The Token page works as before, and a token asked for there comes back there.
- **Send request, always there.** Step 2 has a button that sends the request shown above through AI Gateway and prints what came back: the status, how long it took, the model's answer and the raw response. It goes with your token once you have one. Without one, paste an API key, which goes to AI Gateway for that request and is not kept or logged. You can choose another model from the catalog first. A request that works also ticks off "Check for your request".
- **The workspace is in the request.** For a token that names no workspace, the request on Getting started now carries the `x-portkey-workspace` header the Token page already showed, when you are in more than one workspace.
- **Unattended upgrade.** Only the app changes: the install and permissions files, settings and the console's setup are as in 1.34.1.

## 1.34.1 · 21 December 2026

The container image rebuilt with BusyBox's security fixes. The apps are as in 1.34.0.

- **busybox** from 1.37.0-r32 to 1.37.0-r35, fixing CVE-2026-124747, CVE-2026-38753, CVE-2026-38754, CVE-2026-38755 and CVE-2025-60876. The image's `apk upgrade` takes it from Alpine 3.24; the base images are unchanged.
- **Unattended upgrade.** Only the image changes: the install and permissions files, settings and the console's setup are as in 1.34.0.

## 1.34.0 · 16 December 2026

A hosted install can be upgraded by your pipeline without a person, and stops safely when it can't.

- **The console says when a newer release is out.** The sidebar's version line reads, for example, `Version 1.34.0 · 1.35.0 available`, adds `· manual steps` when that release needs them, and links to its changelog entry. Editors and viewers both see it. It only informs: there is no upgrade button, and the console's Role still cannot change a Deployment or an image. The console asks GitHub once a day and sends nothing about your install. `AIUP_UPDATE_CHECK=off` in `aiup-install` stops it, and when GitHub can't be reached nothing changes on any page.
- **An upgrade note with every release.** `ai-user-portal-upgrade.json` sits beside the install files, attested and in `SHA256SUMS`. It says whether the release is safe to apply unattended, what changed in the install and permissions files, any new settings, what happens to the console's setup, and any manual steps. The release checks it against the real files and publishes nothing when they disagree.
- **Rules for an unattended upgrade.** Scale > In your cluster > [Upgrade](https://paloaltonetworks.github.io/ai-user-portal/deploy.html#upgrade) sets them out: unchanged permissions, optional new settings that ship empty, no renamed objects, and a setup that can roll back. Every release is now upgraded from the last one and rolled back in a test cluster before it is published.
- **Safe rollbacks of the console's setup.** The console stamps its setup with a format. A newer one that moves the setup forward keeps the old value in the Secret's `state.prev` entry, and a console that finds a setup it can't read stops at startup with a clear message and changes nothing.

## 1.33.0 · 16 December 2026

A hosted install can say where the user portal is, so nobody types it in the console.

- **`AIUP_PORTAL_PUBLIC_URL` in the ConfigMap `aiup-install`.** Set it beside `AIUP_PUBLIC_ORIGIN`, such as `https://tools.example.com/portal`, and it is the user portal's address. Setup's Sign-in step shows it read-only, marked as set by the install, and Demo's **Use for sign-in** and Publish use it without asking. An address saved before gives way to it when the console starts, and the demo client allows the new address.
- **A wrong address stops the console.** It must start with `https://`, have no `?` or `#`, and keep to a plain path, as on the Sign-in step. Otherwise the console does not start and says why.
- **Empty means as before.** The release files ship the key empty, so existing installs keep asking for the address on the Sign-in step.

## 1.32.1 · 16 December 2026

A hosted console no longer saves an address the portal refuses.

- **Use for sign-in asks for the address.** In a hosted console with no user portal address saved, Demo asks for it before **Use for sign-in**. Before, it saved `http://localhost:3000`, which Publish refused. An address on `localhost` saved earlier counts as none, so Demo asks for the real one.
- **Publish says where to fix it.** When the portal would refuse the setup, Publish says so before you click, names the setting, and links to setup's Sign-in step to fix the address or sign-in. Deploy to Kubernetes links there too.
- **The demo client allows only the portal.** Behind a proxy, the demo realm sends people back to the user portal's address alone, not to `localhost` preview addresses. Changing the address on setup's Sign-in step while the demo provider signs people in updates its client too.

## 1.32.0 · 16 December 2026

A hosted console no longer offers what it cannot do, and the user portal is a click away once it is live.

- **Demo leads to Publish.** In a hosted console, **Sign in with it** offers **Go to Publish** after **Use for sign-in**, then **Open the user portal** once the published revision signs in with the demo provider. **Try it on this machine** shows only when the console runs on your computer.
- **Open the user portal from Publish.** Publish has **Open the user portal** once a revision is live, and the sidebar links to it too. Before the first publish there is no link, since the portal has nothing to serve yet.
- **Demo sign-in from setup.** With a demo Keycloak at a URL, setup's Sign-in step offers **Use the demo provider**, also on a tenant that already has a directory. It starts the demo realm and signs people in to the user portal with it, and directory sync stays as it is. Add people on Demo once setup is done.
- Behind a proxy, Deploy leaves out **Your cluster**, which needs a kubeconfig on your computer.

## 1.31.1 · 11 December 2026

A tidier repository. The apps work as before.

- **Source under `src/`.** The app's code moved into `src/portal`, `src/console`, `src/cluster`, `src/shared` and `src/ui`, and [CONTRIBUTING.md](https://github.com/PaloAltoNetworks/ai-user-portal/blob/main/CONTRIBUTING.md) maps each folder. The binary, the image and the deploy files are unchanged.
- **Old docs addresses retired.** `setup.html` and `scale.html` on the docs site no longer redirect. Use [Install](https://paloaltonetworks.github.io/ai-user-portal/install.html) and [Scale](https://paloaltonetworks.github.io/ai-user-portal/deploy.html).

## 1.31.0 · 11 December 2026

Releases can be checked with cosign alone, and each one is approved by a person and built from its tag.

- **Built from a tag, with a new signing identity.** Each release is built from tag `vX.Y.Z`, which only an approved release run can create, and nobody can move or delete. Its provenance names `release.yml@refs/tags/vX.Y.Z` with trigger `push`, where earlier releases named `release.yml@refs/heads/main`. [Install](https://paloaltonetworks.github.io/ai-user-portal/install.html#verify) gives the flags for both.
- **Check a release with no GitHub account.** Every file comes with its Sigstore bundle, `<file>.sigstore.json`, so `cosign verify-blob-attestation` needs only the release download, and `cosign verify-attestation` checks the image by digest. Each release runs those exact commands on its own files before it publishes them, and on the published downloads after.
- **SBOMs.** `ai-user-portal-binaries.cdx.json` and `ai-user-portal-image.cdx.json` (CycloneDX) list what the binaries and the image contain, the Bun runtime included. Both are attested, and the image's is also stored next to it in the registry.
- **No release past a failing scan.** The release runs the tests and the container scan itself, and stops on any CRITICAL vulnerability or any HIGH one with a fix. Exceptions need a reason and an expiry.

## 1.30.0 · 11 December 2026

The hosted install comes as a kustomize base.

- **`ai-user-portal-kustomize.tar.gz` on each release.** It has the install file with the image pinned by digest, and a `kustomization.yaml` that generates the ConfigMap `aiup-install`. Your overlay is `namespace:` and a `configMapGenerator` with `behavior: merge` and two literals, `AIUP_PUBLIC_ORIGIN` and `AIUP_BASE_PATH`, with no patches.
- **The console restarts when its address changes.** kustomize adds a hash of the values to the ConfigMap's name, so a new address rolls out on its own.

## 1.29.0 · 11 December 2026

Check which hosted install file you may apply before you apply anything.

- **`ai-user-portal preflight --namespace NS`.** It asks Kubernetes, as `kubectl auth can-i` does, whether your kubeconfig's identity may apply each object in the two hosted install files, then says which file it can apply and lists each missing permission by verb and kind. It also checks what Kubernetes needs before it lets someone create a Role: they must hold what it grants, or may escalate and bind. It changes nothing and prints no value.
- **Exit codes for CI.** `0` both files, `3` the install file only (hand the permissions file to whoever owns RBAC), `1` not even the install file, `2` the check could not run. A half-applied install, with a console that stops at startup, now shows up before the first apply.

## 1.28.2 · 11 December 2026

The console's network policy lets in only your proxy's pods in the same namespace.

- **Same namespace by default.** Before, a pod labelled `ai-user-portal/proxy: "true"` in any namespace could reach the console's port, so anyone who could label a pod anywhere in the cluster got past the policy. The proxy secret still guarded the console.
- **A proxy in another namespace is an explicit choice.** Add a `namespaceSelector` that names its namespace (`kubernetes.io/metadata.name`) to the console's NetworkPolicy. The install guide shows the rule.

## 1.28.1 · 11 December 2026

Installing into a namespace that already exists leaves that namespace as it is.

- **No namespace in the install or permissions files.** Before, a kustomization that set `namespace` renamed the install's Namespace object to yours, and applying it added the restricted Pod Security label to your namespace. Other apps' pods that did not meet that profile were then rejected. Now neither file touches the namespace.
- **A new namespace is optional.** `ai-user-portal-namespace.yaml` makes `ai-user-portal` with the restricted Pod Security profile. Apply it only for a namespace of the portal's own.

## 1.28.0 · 11 December 2026

The hosted install is now two files, so a deploy pipeline without permission to create Roles can install and upgrade it.

- **The single install file is split.** `ai-user-portal-rbac.yaml` has the two Roles, the two RoleBindings and the namespace. Whoever owns RBAC in the cluster applies it once. `ai-user-portal-hosted.yaml` has everything else, and Kubernetes' `edit` role or GKE's `container.developer` is enough to apply it, from CI on every upgrade.
- **Upgrading from 1.26 or 1.27.** Your Roles and RoleBindings stay in place: applying the new install file does not remove them. Hand the permissions file to your platform team to keep from now on. On later upgrades they compare it with the copy they applied, and an unchanged file means nothing to do.
- **Another namespace works.** The RoleBindings no longer name a namespace for their service accounts, so a kustomization that sets `namespace` moves them too. Before, they still pointed at `ai-user-portal`, and the console stopped at startup.

## 1.27.1 · 11 December 2026

A fix to releases.

- **The hosted install file is attached to the release again.** The 1.26.0 and 1.27.0 releases stopped before publishing, because a check mistook a comment in the file for an image that was not pinned. Their images were published. This release carries everything from both.

## 1.27.0 · 11 December 2026

Deploy the user portal to your own Kubernetes cluster straight from the admin console on your computer.

- **Your cluster.** The first choice on Deploy uses your kubeconfig, which the console reads when you deploy and never saves. Token, certificate and sign-in plugins (GKE, EKS, AKS) work. The console refuses a cluster whose certificate it cannot check.
- **Confirm, then review.** Tick the context, the cluster and the namespace by name. Review changes shows a dry run of what will be created or changed. For secrets it says only changed or unchanged.
- **Only what the portal needs, in one namespace.** The console applies the portal's objects from the hosted install, plus an Ingress, with the image pinned by digest. It never touches anything cluster-wide. Later changes update only the settings Secret, and the portal picks them up without a restart. The checks run against its address, and a failed revision can be rolled back.

## 1.26.0 · 11 December 2026

Install the admin console and the user portal in your cluster once, then work only in the console.

- **One install file.** Each release has `ai-user-portal-hosted.yaml`, with the image pinned by digest. It sets up both apps as two Deployments with two service accounts. The console may read, update and patch two named Secrets, and nothing else. The portal mounts its settings Secret read-only. Both Secrets start empty, so the console never creates anything.
- **The console's keys never reach a screen.** The install guide makes the proxy secret and the state key with `openssl` and puts them straight into a Secret.
- **The Scale page starts with this install,** under In your cluster. It covers what each app may do, the risk of a new sign-in provider, and why a NetworkPolicy is only defence in depth.

## 1.25.0 · 11 December 2026

The hosted admin console publishes the user portal's settings itself. There are no files to copy.

- **Publish.** In hosted mode, Deploy becomes Publish. It checks the settings, writes them to the Kubernetes Secret `aiup-portal-config` as a new revision, and waits until the portal says it runs them. Then it checks the portal at its address inside the cluster: it is up, sign-in works, keys reach people, and tokens work.
- **Roll back in one click.** If a revision fails its checks, or the portal refuses it, you can publish the last revision that passed again. The portal keeps running its last good settings until then.
- **A new sign-in provider needs a confirmation.** Changing the issuer changes who signs people in, so Publish shows the old and new provider and waits for you to confirm.
- **Two publishes cannot collide.** A second publish while one runs is refused. A publish from another console in between is reported instead of overwritten.
- **No secret in the browser.** In hosted mode no page shows a secret, to editors or viewers. Settings are listed by name, and secrets only as "In the Secret". Each publish goes to the audit log with who published it and the revision.

## 1.24.0 · 11 December 2026

The admin console can run in Kubernetes and keep its setup in a sealed Secret.

- **Hosted mode.** `ai-user-portal admin --hosted` keeps the setup in the Kubernetes Secret `aiup-console-state` instead of a file, sealed with `AIUP_STATE_KEY`. Someone who can read the Secret, but does not have the key, gets nothing. Restarting the console keeps the whole setup.
- **Hosted mode fails closed.** It needs proxy mode (`--public-origin` and `AIUP_PROXY_SECRET`) and the key. A missing Secret, or a missing permission to read, update or patch it, stops the console at startup with a message that names what is missing. The console never falls back to a file.
- **No lost changes.** Each save names the version of the Secret it read. If two editors save at once, the second is told that someone else changed the setup, and sees their change instead of overwriting it.
- **The audit log goes to standard output in hosted mode,** where the cluster's logging collects it.

## 1.23.0 · 11 December 2026

The user portal can read its settings from a file and pick up changes without a restart.

- **Settings from a file.** `ai-user-portal serve --config-file PATH` (or `AIUP_CONFIG_FILE`) reads the portal's settings from one JSON file, such as a Kubernetes Secret mounted as a volume. Only known settings are accepted, addresses must be https, and secrets must be long enough. Nothing in the file becomes an environment variable. Environment variables work as before.
- **Changes without a restart.** The portal checks the file every few seconds. It uses a changed file once the file passes its checks. A file that fails leaves the last good settings in use, and `/healthz` says `config_rejected`.
- **The settings revision on `/healthz`.** `configRevision` is a counter and a short hash, so you can tell which settings a portal runs. It never shows a value.

## 1.22.1 · 11 December 2026

The documentation site publishes a machine-readable changelog feed.

- **JSON changelog feed.** `docs/changelog.json` is generated from `CHANGELOG.md` and `package.json` alongside `docs/changelog.html`, with drift checks in CI and Pages validation.

## 1.22.0 · 11 December 2026

The admin console shows its version.

- **The version at the foot of the sidebar.** Under Docs, the admin console says which version of AI User Portal it is. Click it for what changed in each release.

## 1.21.3 · 11 December 2026

A fix to setup.

- **The Service account step shows again.** Since 1.21.1 it came up blank, and so did Setup, which opens on it. It now offers to keep the saved client secret, as before. The sign-in step says when it needs its client secret again, as 1.21.1 meant it to.

## 1.21.2 · 11 December 2026

A fix to the demo tenant's setup.

- **Setup waits for new workspaces before mapping groups.** AI Gateway learns about a workspace a few seconds after Strata Cloud Manager creates it. If setup tried to map a group to a workspace right after creating it, AI Gateway answered "Workspace not found" and the build stopped. Setup now tries the mapping again for up to a minute.

## 1.21.1 · 10 December 2026

Fixes to the backchannel address for the sign-in provider.

- **The demo Keycloak's address follows your setting.** If you change `AIUP_DEMO_KEYCLOAK_URL`, the console uses the new address for sign-in and the deploy files when it next starts. If you set it to the same address as `AIUP_DEMO_KEYCLOAK_PUBLIC_URL`, the console stops using a separate address.
- **Setup says when it needs the client secret again.** If you change the issuer, client ID or backchannel address, the sign-in step asks for the secret and says why, instead of offering to keep the saved one.
- **Setup and the user portal agree on the token endpoint.** Setup refuses a token endpoint that is the backchannel address itself, as the user portal already did.

## 1.21.0 · 10 December 2026

The user portal and the admin console can reach your sign-in provider at a second address, for a provider whose public address sits behind a gate that signs people in.

- **A backchannel address for the sign-in provider.** Set `OIDC_BACKCHANNEL_URL`, or **Reach your provider at another address** in setup's sign-in step, to an address the portal's server can reach, such as `http://keycloak.example.svc:8080/realms/example`. The server fetches the OpenID configuration and calls the token endpoint there. Browsers still go to the issuer URL, and tokens must still name it as their issuer.
- **The console uses it too.** Checking the sign-in step, reading the provider's signing keys for JWT, and the deploy check all call the provider at that address. The deploy check still compares the sign-in redirect with the public address.
- **The demo Keycloak at a URL works behind a gate.** When `AIUP_DEMO_KEYCLOAK_URL` and `AIUP_DEMO_KEYCLOAK_PUBLIC_URL` differ, **Use for sign-in** sets the backchannel address to the first, and JWT reads the demo provider's keys there. Going back to your own provider puts your setting back.
- **The saved client secret stays where it was.** Changing the backchannel address in setup asks for the client secret again, so it is never sent to a new address unasked.

## 1.20.0 · 10 December 2026

Both apps can run under a path, behind a proxy that serves other things on the same host, and the admin console can be hosted on a site that signs people in, with view-only access for everyone but its editors.

- **The user portal under a path.** Give `PUBLIC_URL` a path, such as `https://tools.example.com/portal`, and the portal serves its pages, sign-in and API under it. Its cookies go to that path only, and the redirect URI is the path plus `/auth/callback`. `/healthz` also answers at the root, for container health checks. The Kubernetes files route that path.
- **The admin console under a path.** `ai-user-portal admin --base-path /portal/admin` serves the console under that path, and the printed link includes it.
- **The admin console behind a proxy.** `--public-origin` with `AIUP_PROXY_SECRET` runs the console behind a site that signs people in. The site sends the secret and says who is an editor. There is no launch link, and only `/healthz` answers without the secret.
- **View only.** Anyone the site does not mark as an editor can open every page, sees every secret as `[hidden]`, and cannot change anything. The audit log names the editor behind each change.
- **Setup takes an address with a path.** Sign-in and the deploy check accept the user portal's address with a path. A `?` or `#` part, or a path with characters other than letters, digits and `- . _ ~`, is refused.
- **The demo provider can be a Keycloak at a URL.** Where there is no Docker, set `AIUP_DEMO_KEYCLOAK_URL`, `AIUP_DEMO_KEYCLOAK_PUBLIC_URL` and `AIUP_DEMO_KEYCLOAK_ADMIN_PASSWORD` (and `AIUP_DEMO_KEYCLOAK_ADMIN_USER` if it is not `admin`). Demo then sets up its realm in that Keycloak, under a path if it has one, instead of starting a container. The admin password is never shown or saved. If Keycloak starts again without the realm, the console sets it up again with the same people and passwords. Remove deletes the realm.
- **Another app on the host cannot sign people out.** Under a path, the portal reads its own session cookie first, even when another app on the same host sets a cookie with the same name.
- **Viewers only look.** Opening Demo as a viewer never sets the demo realm up again or changes AI Gateway's keys; an editor opening it does. Secrets stay hidden in every deploy file, whatever characters they contain.
- **One set-up at a time.** Requests that find the demo realm missing at the same moment set it up once, and Remove no longer sets it up again halfway through.
- **A Docker demo is not taken over.** A console set to a Keycloak at a URL leaves a setup that still has the Docker demo alone, and says to remove that demo first.

## 1.19.1 · 10 December 2026

Newer base images for the container image.

- **alpine** from 3.22 to 3.24.

## 1.19.0 · 10 December 2026

Sign-in time limits that admins set, a real sign-out, keys that open only for the key they were made for, and signed releases.

- **Admins set how long a sign-in lasts.** Settings > Sign-in sets how many hours a sign-in lasts (8 by default, at most 168), and after how many idle minutes it ends (60 by default, 0 for never). The user portal and the admin console both keep to them. They go into the deploy files as `SESSION_HOURS` and `SESSION_IDLE_MINUTES` when they differ from the defaults. Everyone signs in again once after this upgrade.
- **A sign-in belongs to its provider.** When the user portal moves to another sign-in provider, as when you leave the demo for your own, sign-ins from the old one end.
- **Sign out signs you out.** Sign out sends a POST from the portal itself. A link on another site can no longer sign anyone out.
- **The preview shows no keys.** The console's preview of the user portal runs without the key delivery key, so it never shows a key, and its sign-ins last an hour. You can run the console on a shared computer.
- **A sealed key opens only for its key.** The value the console seals into a key's description now names the key's ID, so it cannot be copied to another key and opened there. Values sealed before this release still open. A description with more than one sealed value is refused.
- **React comes from the portal.** The user portal and the admin console serve React themselves, and their content security policies allow scripts from no other site.
- **JWT changes are all or nothing.** Turning JWT on or off reads every organisation before it writes any. If a write fails, each organisation gets back what it had. Changes run one at a time, and a key someone else added stays theirs.
- **The demo keeps to its own workspace.** Setup refuses to build the demo in a workspace with the demo's name that it did not make. `down` also takes back keys left from a JWT change that stopped part way.
- `up --yes` prints what setup will do before it does it.
- **Signed releases.** Each release's binaries, `SHA256SUMS` and image carry a build attestation, which `gh attestation verify` checks (Install > Check the download). Releases before this one have none. Deploy files run the image and binaries of the console's own version, not the latest. Actions and base images are pinned, and each release job gets only the permissions it needs.
- Doc links point to the new docs address.

## 1.18.1 · 10 December 2026

Show key shows each key once, even when it is rotated while someone opens a key.

- **Once, even across a rotation.** If a key was rotated while someone in the same workspace was opening a key, the portal could forget that the key's new value had been shown, and show it again. It now forgets a value only after the value has been off its key for a few minutes. A model check of every order of these steps found the problem and checks the fix (`spec/`).
- A request that takes more than a minute shows a key only if the key still holds that value. If the key was rotated meanwhile, it says so, and reloading shows the new one.

## 1.18.0 · 10 December 2026

Security fixes for the admin console, `up` and `down`, and the user portal.

- **The user portal never gets a Superuser.** When Strata Cloud Manager does not say what role the account in the Service account step has, setup checks whether it can change keys. If it can, setup refuses it. Before, a Superuser whose role could not be read went into the deploy files as the user portal's account.
- **No account the console made is forgotten.** When the user portal moves to another account, the console keeps a record of the one it made before. Delete account and `down` delete those too.
- **The launch link stays off the command line.** The browser opener gets a page that only you can read, and that page holds the link. Other users on the computer could read the link from the opener's command line.
- **`up --out` writes secrets only to a private folder.** It refuses a folder that other users can write to, and it never writes into a file that someone put there first.
- **The demo provider runs on 127.0.0.1.** The console, your browser and the user portal reach the demo Keycloak at 127.0.0.1, where Docker publishes it. Before, they used localhost, which another program could answer on ::1. Saved demo settings move to the new address. A demo provider that is already running asks you to stop and start it again.
- **Dev sign-in only works on this computer.** With `DEV_LOGIN_EMAIL`, `serve` listens on 127.0.0.1 only and refuses requests from other computers.
- **People shows conflicting entries.** An email you added by hand for a user ID that the directory gives a different email is listed as a conflict, so you can remove it. The user portal ignores that entry.
- Sign-in refuses an email that is not plain ASCII, and `email_verified` set to `"false"`. Setup sends the sign-in client secret only to a token endpoint on the issuer's address, and never reuses the saved secret for another issuer or client. A service key owner named `__proto__` no longer breaks the page. Sessions last a week at most. Settings cannot hold control characters, and the Ingress host is quoted.

## 1.17.0 · 10 December 2026

Guided model selection, workspace readiness checks, and question routing powered by `/v1/decisions`.

- **Guided model and workspace selection.** On Catalog, describe a use case to get a recommended catalog model, optional workspace suggestion, and guardrail/PII protection flags via Prisma AIRS AI Gateway `/v1/decisions` (`choice`, `score`, and `noul`), with a clean local fallback when `/v1/decisions` is unavailable.
- **Guardrail and onboarding readiness checks.** In the admin console's Settings page, batched `noul` checks evaluate missing budget caps, guardrail policies, key expiration, and SSO readiness, surfacing clear readiness badges instead of brittle heuristics.
- **In-console assistant question routing.** On Getting started, developer questions are classified via `/v1/decisions` (`choice` + `noul`) into quickstart/SDK help, access/key requests, guardrail troubleshooting, or admin escalation before invoking heavier LLM flows.
- **Configurable and stateless.** Gate `/v1/decisions` on a decision-model slug (`DECISIONS_MODEL`), gateway key (`DECISIONS_API_KEY`), and `DECISIONS_ENABLED` flag from Settings or environment variables, with automatic fallback when unconfigured or unsupported.

## 1.16.1 · 10 December 2026

A demo directory you connected yourself gets the whole demo.

- **The demo, not only sync.** When AI Gateway syncs from the console's demo directory, `ai-user-portal-demo`, and this setup did not build the demo there, Your tenant and `up` build it. They map and sync its groups, start the demo sign-in provider and let AI Gateway accept its tokens. Before, they only finished directory sync, so nobody could sign in.
- The demo plan leaves out what is done already: connecting a directory AI Gateway syncs from, and a full sync the directory has had, which now reads "if its people changed".

## 1.16.0 · 10 December 2026

Set up from the terminal, in one command.

- **`up`.** `ai-user-portal up --creds FILE --gateway URL` takes the console's steps without a browser. It makes the user portal's account, scans your tenant and does what the tenant needs: nothing when it is ready, directory sync when a directory has people, a demo tenant when none has. Then it writes the deployment files and prints the command that starts the user portal. Add `--portal-url`, `--sso-issuer` and `--sso-creds` to set up sign-in too.
- **From the install command.** Put `up` and its options after `sh -s --`, and the install command sets up instead of opening the console.
- **Asks before the whole organisation.** Changes to directory sync wait for `--yes`. Without it, `up` lists them and stops. When a step needs you in Strata Cloud Manager, such as a demo directory's full sync, it says what to do and carries on when it is done.
- **Safe to run again.** It picks up where it stopped, and a step that is done changes nothing. It exits 0 when set up, 3 when it waits on you and 1 on an error, so scripts can tell them apart.
- **`down`.** `ai-user-portal down --yes` takes back what setup made: the demo tenant, the JWT keys the console gave AI Gateway, and the user portal's account, which the console deletes. Directory sync to your own directory stays.

## 1.15.0 · 10 December 2026

One account to start with: a Superuser.

- **The console makes the user portal's account.** Give setup's first step a Superuser service account. The console keeps it on this computer as the key admin, and makes the user portal a service account of its own, `ai-user-portal-` and six letters or digits, with View Only Administrator on the tenant and no other role. It waits until the new account signs in, usually a few seconds.
- **The portal never holds the Superuser.** The deploy files carry the account the console made. Checking the step again keeps it while it signs in, and makes a new one if someone removed it.
- A View Only account still works as before: it becomes the user portal's, and setup changes nothing in your tenant until you add a Superuser under Key admin. Each account the console makes goes to `audit.log`.

## 1.14.0 · 10 December 2026

When AI Gateway already takes your sign-in provider's tokens, the user portal leads with a token.

- **Found for you.** Sign-in checks whether AI Gateway takes tokens from your provider already: your organisation's JWKS URL is the provider's, or someone added every signing key it publishes now. The console copies nothing then. When the scan on Your tenant found such a provider, its issuer is filled in.
- **Token first.** The user portal's API keys page becomes Token: Get a token is the first thing people see, and their keys wait behind Use an API key instead. Getting started asks for a token too. The deploy files carry `JWT_AUTH=first`.
- **Your choice.** Pick Token first or Token and keys in setup's sign-in step, or later under JWT on Keys. With JWT turned on by the console, Token and keys stays the default.
- **Checked on deploy.** The deploy check says whether the portal leads the way you chose, and whether AI Gateway still takes your provider's tokens. If someone takes the keys away in Strata Cloud Manager, the next files hand out no tokens.
- Removing people from the console's Cloud Identity Engine directory works. The demo tenant's Remove and an edited list of people sent only each person's ID, which Cloud Identity Engine refuses.

## 1.13.0 · 10 December 2026

On a tenant with no directory, setup builds a demo tenant.

- **People to try it with.** Your tenant fills in two workspaces with a few people each. Rename the workspaces, add or remove people, and choose who is in which.
- **Built in one run.** The console writes the people and groups to its own Cloud Identity Engine directory, creates the workspaces, connects AI Gateway to the directory, maps each group to its workspace and syncs until the people are members. Then it starts the demo sign-in provider with the same people, signs the user portal in with it when you have no provider yet, and lets AI Gateway accept its tokens.
- **One click from you.** Cloud Identity Engine has no API for a directory's full sync. Setup says where to click Full Sync, waits, and carries on by itself.
- **Change it or take it down.** Build again after editing the list, and the directory follows. Remove the demo tenant takes down the sign-in provider, turns off the directory sync it turned on and empties its directory. Workspaces stay, as Strata Cloud Manager cannot delete them, and the next demo reuses them.
- Setup never builds a demo where AI Gateway syncs from another directory, and asks you to type the directory's name before it connects one. Every change goes to `audit.log`.

## 1.12.0 · 10 December 2026

Setup finishes directory sync for you.

- **Connect a directory.** When the Cloud Identity Engine has a directory with people that AI Gateway does not sync, Your tenant offers it. Choose how people are matched, by email address or user principal name, and type the directory's name to confirm, since directory sync is shared by the whole organisation. The console never switches a directory AI Gateway already syncs from.
- **Map groups to workspaces.** The console lists the directory's groups and suggests the workspace with the same name. Pick another, or name a new one and the console makes it with a scope of its own.
- **Sync and see people arrive.** The console runs a full sync and shows each step as it goes, until people are synced. A sync that takes longer carries on by itself.
- The console makes these changes with the key admin account. Each step checks first, so running it again changes nothing. Every change goes to `audit.log`.

## 1.11.0 · 10 December 2026

Setup reads what your tenant already has and says what to do next.

- **Your tenant in setup.** After the service account, the console reads your tenant with the same View Only account: whether the Cloud Identity Engine is active, its directories and how many people each has, which directory AI Gateway syncs, which groups map to which workspaces, how many people are synced, and the account's roles.
- **Tokens your organisation trusts.** The scan finds signing keys someone added for your organisation and a JWKS URL of your own identity provider, and names the likely provider and issuer, such as Okta or Entra ID. The platform's own keys on `paloaltonetworks.com` do not count. The registry credentials and SCIM token that come back with them are never shown.
- **One way forward.** Ready, Finish directory sync, Build a demo tenant, or Activate the Cloud Identity Engine, each with its steps in order. Steps that need someone in Strata Cloud Manager, or change settings for the whole organisation, say so. For now the console shows the steps; make them in Strata Cloud Manager, then scan again.

## 1.10.0 · 10 December 2026

Try sign-in and JWT end to end with a demo identity provider on your own computer.

- **Demo in the console.** Start runs Keycloak in Docker on your computer, open to it alone, and sets it up for the user portal and AI Gateway: a realm, a client, the `completions.write` scope, and the `organisation_id` and `email_id` claims. Add members of your workspaces as its people, each with a password. An outsider in no workspace is there too.
- **Sign in with it.** Use for sign-in points the user portal at the demo provider, and Try it on this machine opens it. Your own sign-in settings are kept, and Back to your provider puts them back.
- **JWT with it.** With a key admin, Turn on JWT copies the demo provider's signing key to your organisation. Get a token shows a person's token, its claims, and whether AI Gateway accepts it, with a request to try it with. The outsider's token shows what AI Gateway tells someone who is in no workspace.
- **See what the provider saw.** Sign-ins lists each sign-in, code exchange and failure, with Keycloak's reason. Open Keycloak goes to its admin console.
- Remove turns JWT off, puts sign-in back, and deletes the container. Deploy warns while the demo provider signs people in, since a user portal deployed elsewhere cannot reach it. Every change goes to `audit.log`.

## 1.9.0 · 10 December 2026

Both apps move their navigation to a sidebar, and the console makes service keys.

- **A sidebar in both apps.** The user portal's sidebar holds the workspace, the four pages and, at the foot, who is signed in with Sign out. The console's holds Deploy, Keys and Settings, with Docs at the foot. On a phone or narrow window, the menu button opens the same sidebar from the left.
- **Make a service key on Keys.** With a key admin, click New service key under Service keys. Name the key, enter its owners by email or by an identifier from your list, and choose when it ends. The console makes the key with the owners' label and seals its value for them, as a hand-off does, so they can show it in the user portal right away. The console never sees the value and never deletes a service key.
- Making a service key goes to `audit.log`, with the key, its label and who it reaches.

## 1.8.0 · 10 December 2026

People and apps can call AI Gateway with tokens from your identity provider, in place of API keys.

- **JWT on Keys.** With a key admin, turn on JWT on Keys. The console reads your identity provider's public signing keys and copies them to your organisation in AI Gateway, next to any keys someone else added. It never changes the organisation's JWKS URL. Keys lists the claims your provider adds to its access tokens, with your organisation ID to copy.
- **A token in the user portal.** On API keys, Get a token asks your identity provider for one, without a sign-in prompt since the person is signed in. The portal shows it with when it expires and a request to try it with, asks AI Gateway whether it accepts it, and says what is missing when it does not. The portal never makes or signs a token, and keeps none.
- **Keys stay current.** When your provider publishes new signing keys, Keys says so, and Update copies them and drops the ones it retired. Turning JWT off removes only the keys the console copied. Every change goes to `audit.log`.
- **Calls with a token count on Overview**, where AI Gateway names the caller by their email.
- The deploy check says whether the portal hands out tokens. Redeploy with the new files from Deploy: they carry `JWT_AUTH=on`, and `JWT_SCOPES` when you change the scope.

## 1.7.0 · 10 December 2026

Hand service keys to the people who own them. Owners see their service keys in the user portal and can show one whenever they need it.

- **Owners by label.** In setup's new Service keys step, name the default metadata keys that say who owns a service key, such as `service_owner`. A label can hold email addresses, or identifiers such as a team name, with a list that matches each one to emails. Paste the list or upload a CSV. Preview shows every labelled key and who would see it, before you save.
- **Service keys in the user portal.** On API keys, below their personal keys, each person sees the service keys whose label names them, with the label, limits and status. Nobody else sees them, and a person sees nothing from a workspace they are not in.
- **Shown as often as needed.** Unlike a personal key, which is shown once, an owner can show a service key's value again and again. Every showing goes to the portal's log, with who, which key and its label.
- **Hand off from Keys.** With a key admin, Keys lists the labelled service keys and who each reaches. Hand off rotates a key and seals its new value for the user portal, bound to that key. The old value works 30 more minutes, and the console never sees the new one. Each hand-off goes to `audit.log`.
- Redeploy with the new files from Deploy. They carry `SERVICE_KEY_METADATA` and, for identifiers, `SERVICE_KEY_OWNERS`. Without them, the portal reads no service keys.

## 1.6.0 · 10 December 2026

Show key shows each key once, as Strata Cloud Manager does with a new key, and the key admin screens say plainly what happens.

- **Seen once, then gone.** Show key first asks, then shows the value with Copy. Once the person closes it, the portal does not show that key again, on any device or replica. Leaving the page while the value is on screen asks first. A rotated key can be shown once more.
- **Every copy of the portal agrees.** The portal records which keys it has shown: in a Docker volume, in systemd's state folder, or in the Kubernetes ConfigMap `ai-user-portal-reveals`, which it may read and update but nothing else. Without a record, a production portal shows no keys rather than show one twice. Redeploy with the new files from Deploy.
- **The deploy check says where the record is,** and warns when the portal keeps it only in memory or cannot reach it.
- **Plain words on Key admin and Keys.** They say what the second account is for, why it needs Superuser, that it stays on your computer, and that each person sees a new key once and you never see it.
- Show key is now a POST from the portal's own address. A page opened before this version asks to be reloaded.

## 1.5.0 · 9 December 2026

People see only the workspaces they are a member of, and someone who is a member of none is told to ask their admin.

- **Membership decides what each person sees.** A workspace shows in the user portal only when the person is in it: in its member list, synced into it from your directory, or added in setup's People step and holding a key there. Everything else stays hidden, including from the API.
- **A clear page for people in no workspace.** "You are not in a workspace yet" names their email, says to ask their admin, and notes that it can take a few minutes to show once they are added.
- **No guessing when Strata Cloud Manager is slow.** If it cannot say in time who is in any workspace, the portal says it could not check and to try again, rather than saying the person is in none. A lookup still holds the page for at most two seconds.
- **Setup is shorter.** The Workspace access step and the groups claim are gone, along with `WORKSPACE_GROUPS` and `OIDC_GROUPS_CLAIM`. Saved settings from earlier versions load and drop them. Redeploy with the new files from Deploy.

## 1.4.0 · 9 December 2026

Sign-in problems show as a plain notice on the sign-in screen instead of a page of raw JSON, and the portal stops gracefully.

- **Every way sign-in can fail has its own notice.** Access denied, a provider that is down or returns an error, a sign-in that took too long, an unverified email, a missing email: each sends the person back to the sign-in screen with one sentence that says what happened and what to do. The portal's log has a matching `sign-in outcome=... reason=...` line.
- **Two tabs can sign in at once.** Each sign-in keeps its own state, so starting a second one no longer breaks the first.
- **Signing out says so,** and a session that ends while the page is open says "Your session ended". Sign out is now a POST from the portal, so another site cannot sign anyone out.
- **The deploy check knows more.** It says when the portal is still starting, when Strata Cloud Manager refuses its service account, and why sign-in could not start.
- **Graceful stop.** On SIGTERM the portal finishes open requests (up to 10 seconds) before it exits, and the generated Kubernetes Deployment waits 5 seconds first, so rollouts drop no requests.
- An ID token without an expiry time is now refused.

## 1.3.1 · 9 December 2026

A slow or unreachable Strata Cloud Manager now gets a clear answer in seconds instead of a page that never loads.

- **Every call has a time limit.** Signing the service account in may take 10 seconds, each management call 15, and the 30-day usage query 30. After that the portal answers "Strata Cloud Manager did not answer in time" rather than waiting on.
- **Unreachable is named as such.** When Strata Cloud Manager cannot be reached, the console says why (refused, unknown host, certificate) wherever it shows an error, including Keys.
- **Every JSON error carries a code.** Next to the sentence, a stable name such as `SIGNED_OUT`, `TIMEOUT` or `LINK_USED`, so scripts can tell errors apart. Show key's codes are now `DELIVERY_OFF` and `NOT_SEALED`.
- **Fewer calls while Strata Cloud Manager is down.** After a failed refresh, the portal serves its last copy for 30 seconds before it asks again, and logs once when that starts and once when it recovers.
- **A clearer used-link message.** Only the newest link the console prints works, and only once; the message now says a newer link may have been printed.

## 1.3.0 · 9 December 2026

An optional key admin lets the console make, rotate and revoke people's keys, and each person opens their new key in the user portal.

- **A Keys page in the console.** Add a second service account with the Superuser role in setup's new Key admin step, and the console lists each workspace's people and their keys. Make a key for one person or for everyone without one, rotate it, set it to end in 7, 30 or 90 days, or revoke it.
- **Only the owner sees the value.** The console never shows a key. It seals each new value into the key's description for that person and workspace; the owner clicks Show key on API keys in the user portal, and nobody else can open it.
- **The user portal still only reads.** It keeps its View Only account and gets one new setting, `KEY_DELIVERY_KEY`, which the console makes. The Superuser account stays on the admin's computer.
- **The deploy check covers it.** Keys reach people passes once the deployed portal holds the delivery key, and Keys warns until it does.
- **Every change is logged.** The console writes each make, rotate, end date and revoke to `audit.log` beside its config, and the portal logs each Show key. Neither holds a key value.
- Setup checks that the key admin can change keys without making one.

## 1.2.2 · 9 December 2026

Setup's People step shows who the portal already recognises.

- **Synced people are listed, marked Directory.** Everyone synced from your directory into your workspaces, with their keys. They need nothing in setup.
- **Workspaces nobody can use are named.** If no one is synced into a workspace, the step says so: developers there see no keys until a directory group is mapped to it.
- **Hand-mapping is only for the rest.** Key holders the directory doesn't name are marked Needs an email, and Add a person covers anyone else.

## 1.2.1 · 9 December 2026

The portal finds each person by their exact email among the workspace's directory-synced members.

- **One exact match.** When someone signs in, the portal looks up their email in the members synced from your directory into the workspace, and takes the one row whose email is exactly theirs. It no longer needs an MCP server in the workspace, or the wildcard checks that went with it.
- **A shorter list of calls.** The MCP people list is off the user portal's allowlist; the members list takes its place, still with the View Only role.
- A workspace with no synced members shows no keys until directory sync maps a group to it. Until then, add people by hand in setup's People step.

## 1.2.0 · 9 December 2026

Both apps look like the rest of the site, and setup walks you through Strata Cloud Manager.

- **A new look.** The user portal and admin console share the site's type, colours, top bar and code blocks. They load fewer scripts, and the usage chart no longer freezes on a phone.
- **The catalog is cards.** Models are grouped by provider, each with its ID to copy. Each MCP server shows its status, sign-in type and URL.
- **Setup lists the Strata Cloud Manager steps.** The service account step links to Identity & Access and names each choice: All Apps & Services, View Only Administrator, no scopes. A failed check reminds you to save the role, which Strata Cloud Manager lets you skip.
- **Sign-in can wait.** Skip it during setup and come back from Settings. Deploy reminds you that developers can't use the user portal until it's set up.
- **An Email claim field** in the Sign-in step, for providers that put the email somewhere other than `email`.
- The apps use the site's white favicon.

## 1.1.8 · 9 December 2026

People are found by their sign-in email, with or without a Strata Cloud Manager account.

- **Nothing to map by hand.** When someone signs in, the portal asks AI Gateway who they are in each workspace and shows their keys. It works for people who were added by email and never had an SCM account.
- **Never someone else's keys.** An email that is only part of another one (ana@ inside diana@) doesn't count as a match. If the gateway's answer could mean more than one person, the portal shows no keys rather than guess.
- **Sign-in doesn't wait on a slow gateway.** Finding someone takes at most 2 seconds. After that the page loads and the lookup finishes for the next visit.
- The workspace needs at least one MCP server for this to work. Until it has one, add its people by hand in setup's People step.

## 1.1.7 · 9 December 2026

The user portal can make only the calls it needs, and the SCM token never leaves the server.

- **A fixed list of calls.** The portal reads workspaces, a person's own user keys, the catalog and logs, and nothing else: no writes, no service keys, no IAM. Anything off the list is refused before a token is even fetched.
- **The token stays on the server.** It appears in no page, response, error message or log line, it is sent only to Palo Alto Networks addresses, and never along a redirect.
- **View Only Administrator, no scopes.** That's the only role the portal's service account needs now. The install guide has the exact steps in Strata Cloud Manager.
- **The catalog shows models and MCP servers, without prices.**
- **Sign-in is stricter.** The provider must name exactly the issuer you set up. The email comes only from the `email` claim, or the claim set in `OIDC_EMAIL_CLAIM` (Entra users without a mail attribute: `preferred_username`), and a token whose email is marked unverified is refused.
- **A Keycloak guide** you can follow from an empty machine to a working sign-in.
- A sharper favicon, and link previews for the site.

## 1.1.6 · 9 December 2026

- Every change is tested, built and scanned for secrets and vulnerable packages before it ships.
- The favicon is the doorway and person, not something that reads as the letter A.

## 1.1.5 · 9 December 2026

- **The admin console no longer crashes on macOS right after install.** Before, it printed its link and then stopped. It now keeps running even when it can't read from the terminal. The only thing lost is Enter for a fresh link.

## 1.1.4 · 9 December 2026

- **Setup catches a wrong Keycloak client secret.** Keycloak reports it differently from other providers, so setup used to accept it.
- Sign-in has been tested end to end against a real Keycloak.

## 1.1.3 · 9 December 2026

- **The catalog lists the workspace's models** instead of a placeholder.

## 1.1.2 · 9 December 2026

A new name: AI User Portal.

- **New look.** One cobalt accent, the doorway mark, light and dark, shared by the site and both apps. The binary, image and config folder are `ai-user-portal`. Your old settings move over by themselves.
- **A lean site.** The install command is front and centre. The docs are two pages: Install and set up, then Deploy and scale. Old links still work.
- **A smaller admin console.** It has Setup, then Deploy and Settings.
- **Faster pages.** Pages appear at once and fill in, and the portal fetches its token and workspace list before anyone asks.
- MIT licence, with a security policy and contribution guide.

## 1.0.1 · 9 December 2026

The first release.

- **Install with one command.** It downloads the build for your machine, checks it, and opens the admin console on your computer.
- **Setup with a check at every step.** Service account, gateway, sign-in, workspace access and people.
- **Deploy from the console.** It writes files for Docker, Kubernetes or a Linux server from your setup, with a local preview and a check of the deployed portal.
- **The user portal.** People sign in with your company's identity provider and see Getting started, Overview, their API keys and the Catalog for each workspace they belong to. It is read-only.
