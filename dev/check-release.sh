#!/usr/bin/env bash
# Checks a published release from this computer, the way someone installing it would. It downloads the release
# without a GitHub token into a new temporary folder and verifies it with cosign (.github/scripts/verify-release.sh,
# as the release itself does). Only then does it run this computer's binary, and the image pulled by digest, and check
# that both report the release's version.
#
#   dev/check-release.sh [vX.Y.Z]      default: the latest release
#
# Needs curl, jq and cosign, and docker for the image (NO_DOCKER=1 skips it).
set -euo pipefail
trap 'echo "Stopped: line $LINENO failed (exit $?)." >&2' ERR
repo=PaloAltoNetworks/ai-user-portal
image=ghcr.io/paloaltonetworks/ai-user-portal
root=$(cd "$(dirname "$0")/.." && pwd)

version=${1:-$(curl -fsSI "https://github.com/$repo/releases/latest" | tr -d '\r' | sed -n 's#^[Ll]ocation: .*/tag/##p')}
case "$version" in v[0-9]*.[0-9]*.[0-9]*) ;; *) echo "Give a version such as v1.31.1, not '$version'." >&2; exit 2 ;; esac
for tool in curl jq cosign; do command -v "$tool" > /dev/null || { echo "Install $tool first." >&2; exit 2; }; done

dir=$(mktemp -d "${TMPDIR:-/tmp}/aiup-$version-XXXXXX")
echo "== downloading $version into $dir"
base="https://github.com/$repo/releases/download/$version"
cd "$dir"
for f in linux-x64 linux-arm64 darwin-arm64 darwin-x64 hosted.yaml rbac.yaml namespace.yaml kustomize.tar.gz binaries.cdx.json image.cdx.json; do
  curl -fsSLO "$base/ai-user-portal-$f" && curl -fsSLO "$base/ai-user-portal-$f.sigstore.json"
done
curl -fsSLO "$base/ai-user-portal-binaries.sbom.sigstore.json" && curl -fsSLO "$base/ai-user-portal-image.sbom.sigstore.json"
curl -fsSLO "$base/SHA256SUMS" && curl -fsSLO "$base/SHA256SUMS.sigstore.json"
# The upgrade note, from v1.34.0 on.
if grep -q ' ai-user-portal-upgrade.json$' SHA256SUMS; then
  curl -fsSLO "$base/ai-user-portal-upgrade.json" && curl -fsSLO "$base/ai-user-portal-upgrade.json.sigstore.json"
fi

# The image the release's install file pins. verify-release.sh checks that pin, and the image's attestations.
digest=$(grep -oE "image: $image(:[^@ ]+)?@sha256:[0-9a-f]{64}" ai-user-portal-hosted.yaml | head -1 | sed 's/.*@//' || true)
[ -n "$digest" ] || { echo "ai-user-portal-hosted.yaml pins no image by digest." >&2; exit 1; }
CERT_REF="refs/tags/$version" CERT_TRIGGER=push "$root/.github/scripts/verify-release.sh" "$dir" "$image@$digest"

case "$(uname -s)" in Darwin) os=darwin ;; Linux) os=linux ;; *) echo "No binary for $(uname -s)." >&2; exit 2 ;; esac
case "$(uname -m)" in arm64 | aarch64) arch=arm64 ;; x86_64 | amd64) arch=x64 ;; *) echo "No binary for $(uname -m)." >&2; exit 2 ;; esac
bin="ai-user-portal-$os-$arch"
echo "== $bin --version"
chmod +x "$bin"
got=$("./$bin" --version)
[ "v$got" = "$version" ] || { echo "$bin reports $got, not ${version#v}." >&2; exit 1; }

if [ "${NO_DOCKER:-}" = 1 ]; then
  echo "Skipped the image (NO_DOCKER=1)."
else
  echo "== $image:$version is $digest, and reports $version"
  docker pull -q "$image:$version" > /dev/null
  docker image inspect --format '{{join .RepoDigests "\n"}}' "$image:$version" | grep -qx "$image@$digest" \
    || { echo "$image:$version is not $digest." >&2; exit 1; }
  got=$(docker run --rm "$image@$digest" ai-user-portal --version)
  [ "v$got" = "$version" ] || { echo "The image reports $got, not ${version#v}." >&2; exit 1; }
fi

rm -rf "$dir"
if [ "${NO_DOCKER:-}" = 1 ]; then what="the $os-$arch binary reports it"; else what="the $os-$arch binary and the image report it"; fi
echo "Release $version checks out: verified with cosign, and $what."
