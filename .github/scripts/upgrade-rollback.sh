#!/usr/bin/env bash
# Upgrades a hosted install from the last published release to this checkout, then rolls it back, in a throwaway kind
# cluster, the way an operator's pipeline would (docs/deploy.html#upgrade):
#
#   1. Install the previous release's ai-user-portal-hosted.yaml and ai-user-portal-rbac.yaml as published, with a
#      setup already in the console's Secret, and publish the portal's settings from its console.
#   2. Apply this checkout's files with the image built from it.
#   3. Apply the previous release's files again, unless this release's upgrade note says its setup moves one way.
#
# After each step, the user portal must serve the revision that was published, and the console must have its setup
# and know that revision is live. release.yml runs it before a release is tagged.
#
#   .github/scripts/upgrade-rollback.sh [vX.Y.Z]     default: the last published release before package.json's version
#
# Needs docker, kind, kubectl, curl, jq, openssl and bun. KEEP=1 leaves the cluster up afterwards.
set -euo pipefail
trap 'echo "Stopped: line $LINENO failed (exit $?)." >&2' ERR
root=$(cd "$(dirname "$0")/../.." && pwd)
repo=PaloAltoNetworks/ai-user-portal
ns=ai-user-portal
cluster=aiup-upgrade
image=ai-user-portal:upgrade-test
origin=https://admin.example.com
for tool in docker kind kubectl curl jq openssl bun; do command -v "$tool" > /dev/null || { echo "Install $tool first." >&2; exit 2; }; done

previous=${1:-$(bun "$root/.github/scripts/upgrade-note.mjs" previous)}
current=$(jq -r .version "$root/package.json")
migration=$(jq -r .state.migration "$root/deploy/upgrade.json")
case "$previous" in v[0-9]*.[0-9]*.[0-9]*) ;; *) echo "Give a release such as v1.33.0, not '$previous'." >&2; exit 2 ;; esac

work=$(mktemp -d "${TMPDIR:-/tmp}/aiup-upgrade-XXXXXX")
forwards=()
stop_forwards() { for p in "${forwards[@]:-}"; do [ -n "$p" ] && kill "$p" 2> /dev/null || true; done; forwards=(); }
cleanup() {
  local code=$?
  stop_forwards
  # On failure, what each app said. Neither logs a secret value.
  if [ "$code" != 0 ] && kubectl config get-contexts "kind-$cluster" > /dev/null 2>&1; then
    echo "== what the cluster shows"
    kubectl --context "kind-$cluster" -n "$ns" get pods -o wide || true
    for d in aiup-console aiup-portal; do
      echo "-- $d"
      kubectl --context "kind-$cluster" -n "$ns" logs "deploy/$d" --all-containers --tail=60 2>&1 || true
    done
    echo "-- the portal's /healthz"
    kubectl --context "kind-$cluster" -n "$ns" get --raw "/api/v1/namespaces/$ns/services/aiup-portal:80/proxy/healthz" 2>&1 || true
    echo
  fi
  if [ "${KEEP:-}" = 1 ]; then echo "Left the cluster kind-$cluster up (KEEP=1)."; else kind delete cluster --name "$cluster" > /dev/null 2>&1 || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

echo "== $previous's install and permissions files"
base="https://github.com/$repo/releases/download/$previous"
for f in ai-user-portal-hosted.yaml ai-user-portal-rbac.yaml SHA256SUMS; do curl -fsSL -o "$work/prev-$f" "$base/$f"; done
for f in ai-user-portal-hosted.yaml ai-user-portal-rbac.yaml; do
  want=$(awk -v f="$f" '$2 == f { print $1 }' "$work/prev-SHA256SUMS")
  got=$( (sha256sum "$work/prev-$f" 2> /dev/null || shasum -a 256 "$work/prev-$f") | cut -d' ' -f1)
  [ -n "$want" ] && [ "$want" = "$got" ] || { echo "$f of $previous does not match its SHA256SUMS." >&2; exit 1; }
done

echo "== v$current, built from this checkout"
docker build -q -t "$image" "$root" > /dev/null
sed "s|ghcr.io/paloaltonetworks/ai-user-portal@IMAGE_DIGEST|docker.io/library/$image|g" "$root/deploy/hosted.yaml" > "$work/cur-hosted.yaml"
cp "$root/deploy/rbac.yaml" "$work/cur-rbac.yaml"
if grep -q 'IMAGE_DIGEST' <(grep 'image:' "$work/cur-hosted.yaml"); then echo "An image in the install file was not replaced." >&2; exit 1; fi

echo "== a kind cluster"
kind delete cluster --name "$cluster" > /dev/null 2>&1 || true
kind create cluster --name "$cluster" --wait 120s
kind load docker-image "$image" --name "$cluster"
k() { kubectl --context "kind-$cluster" "$@"; }
k apply -f "$root/deploy/namespace.yaml"

# The console's keys, and a setup sealed the way the console seals it. Setup itself needs a live tenant, which this
# cluster has not got. Strata Cloud Manager's addresses are a closed port on each pod itself (the portal accepts only
# paloaltonetworks.com or loopback there), and the rest are under .invalid, so nothing leaves the cluster.
proxy=$(openssl rand -hex 24)
key=$(openssl rand -base64 32)
k -n "$ns" create secret generic aiup-console-env --from-literal=AIUP_PROXY_SECRET="$proxy" --from-literal=AIUP_STATE_KEY="$key"
cat > "$work/seed.mjs" << EOF
import crypto from 'node:crypto';
import { emptyConfig } from '$root/src/console/config.js';
import { sealState, stateKey } from '$root/src/console/console-state.js';
import { newDeliveryKey } from '$root/src/shared/seal.js';
const s = () => crypto.randomBytes(32).toString('base64url');
const c = emptyConfig();
c.endpoints = { authUrl: 'https://localhost:9/oauth2/access_token', controlUrl: 'https://localhost:9/ai_gw', workspaceUrl: 'https://localhost:9/airs/workspace/v1' };
Object.assign(c.scm, { clientId: 'upgrade-test@123.iam.panserviceaccount.com', clientSecret: s(), tsgId: '1234567890' });
Object.assign(c.gateway, { url: 'https://gateway.invalid/v1', portalName: 'Upgrade test' });
Object.assign(c.portal, { publicUrl: 'https://portal.invalid', sessionSecret: s(), deliveryKey: newDeliveryKey() });
Object.assign(c.sso, { issuer: 'https://idp.invalid/realms/test', clientId: 'portal', clientSecret: s() });
c.steps = { ...c.steps, scm: 'x', gateway: 'x', sso: 'x' };
c.setupDone = true;
process.stdout.write(sealState(JSON.stringify(c), stateKey(process.env.AIUP_STATE_KEY), '$ns/aiup-console-state'));
EOF
state=$(AIUP_STATE_KEY="$key" bun "$work/seed.mjs")
k -n "$ns" create secret generic aiup-console-state --from-literal=state="$state"

# A port forward to the console, made again after each rollout (a forward ends with its pod). The portal is asked
# through its Service, as people reach it, so only ready pods answer.
forward() {
  stop_forwards
  k -n "$ns" port-forward svc/aiup-console 18400:80 > /dev/null 2>&1 & forwards+=($!)
  for _ in $(seq 1 30); do
    curl -fsS -o /dev/null -H "x-aiup-proxy-secret: $proxy" http://127.0.0.1:18400/healthz 2> /dev/null && return 0
    sleep 1
  done
  echo "Could not reach the console through a port forward." >&2; exit 1
}
portal_health() { k get --raw "/api/v1/namespaces/$ns/services/aiup-portal:80/proxy/healthz"; }
console() { curl -sS --fail-with-body -H "x-aiup-proxy-secret: $proxy" -H 'x-aiup-role: editor' -H 'x-aiup-user: upgrade-test@example.com' "$@"; }
# Each Deployment rolled out, and its old pods gone, so nothing older answers.
rollout() {
  local d want
  for d in "$@"; do
    k -n "$ns" rollout status "deploy/$d" --timeout=300s
    want=$(k -n "$ns" get "deploy/$d" -o jsonpath='{.spec.replicas}')
    for _ in $(seq 1 60); do
      [ "$(k -n "$ns" get pods -l "app=$d" --no-headers 2> /dev/null | wc -l | tr -d ' ')" = "$want" ] && break
      sleep 2
    done
  done
}

# The portal serves label on every replica the Service reaches, at version; the console has its setup, with label live.
expect() {
  local label=$1 version=$2 h me pub
  for _ in 1 2 3 4 5 6; do
    h=$(portal_health)
    [ "$(jq -r .configRevision <<< "$h")" = "$label" ] || { echo "The portal serves $(jq -r .configRevision <<< "$h"), not $label: $h" >&2; exit 1; }
    [ "$(jq -r .version <<< "$h")" = "$version" ] || { echo "The portal runs $(jq -r .version <<< "$h"), not $version." >&2; exit 1; }
  done
  me=$(console http://127.0.0.1:18400/api/admin/me)
  [ "$(jq -r .config.portalName <<< "$me")" = 'Upgrade test' ] || { echo "The console lost its setup: $me" >&2; exit 1; }
  pub=$(console http://127.0.0.1:18400/api/publish)
  [ "$(jq -r .live.label <<< "$pub")" = "$label" ] || { echo "The console says $(jq -r .live.label <<< "$pub") is live, not $label." >&2; exit 1; }
  echo "Portal $version serves $label; the console has its setup and knows $label is live."
}

echo "== install $previous and publish"
k apply -f "$work/prev-ai-user-portal-rbac.yaml" -f "$work/prev-ai-user-portal-hosted.yaml"
rollout aiup-console
forward
console -X POST -H 'content-type: application/json' -H "origin: $origin" -d '{}' http://127.0.0.1:18400/api/publish > /dev/null
for _ in $(seq 1 120); do
  pub=$(console http://127.0.0.1:18400/api/publish)
  [ "$(jq -r '.run.step' <<< "$pub")" = done ] && break
  sleep 2
done
label=$(jq -r '.live.label // empty' <<< "$pub")
[ -n "$label" ] || { echo "Publish did not finish: $pub" >&2; exit 1; }
# The checks reach for a tenant that is not there; that they ran is enough here.
jq -c '{ run: (.run | { kind, step, label, ok, error }), live, lastGood }' <<< "$pub"
jq -r '.run.checks[]? | "  check: \(.name): \(if .ok then "passed" else "failed (expected: no tenant)" end)"' <<< "$pub"
rollout aiup-portal
forward
expect "$label" "${previous#v}"

echo "== upgrade to v$current"
k apply -f "$work/cur-rbac.yaml" -f "$work/cur-hosted.yaml"
rollout aiup-console aiup-portal
forward
expect "$label" "$current"

if [ "$migration" = one-way ]; then
  echo "== no rollback: deploy/upgrade.json says the setup moves one way"
  exit 0
fi
echo "== roll back to $previous"
k apply -f "$work/prev-ai-user-portal-rbac.yaml" -f "$work/prev-ai-user-portal-hosted.yaml"
rollout aiup-console aiup-portal
forward
expect "$label" "${previous#v}"
echo "Upgrade from $previous to v$current and back: the portal kept serving $label and the console kept its setup."
