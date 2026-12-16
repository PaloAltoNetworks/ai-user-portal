#!/usr/bin/env bash
# Verifies a release the way docs/install.html#verify tells a consumer to: with cosign and the release's own
# files, and no GitHub login. release.yml runs it on the files it is about to publish, and again on the
# published downloads.
#
#   verify-release.sh DIR IMAGE@sha256:DIGEST
#
# DIR holds the release's files, each next to its Sigstore bundle <file>.sigstore.json. Every file must carry
# build provenance from release.yml in this repository, for the ref and trigger below; SHA256SUMS must match;
# the hosted install file must pin IMAGE by that digest; and the image's own attestation must verify.
# The SBOMs (ai-user-portal-binaries.cdx.json, ai-user-portal-image.cdx.json) must be attested, by the same
# workflow, against the binaries and the image, and be exactly what those attestations hold.
# CERT_REF is the release's tag, refs/tags/vX.Y.Z; CERT_TRIGGER is push, the tag's push (docs/install.html#verify).
set -euo pipefail
dir=$1 image=$2
repo=PaloAltoNetworks/ai-user-portal
ref=${CERT_REF:?set CERT_REF to the release tag, refs/tags/vX.Y.Z}
trigger=${CERT_TRIGGER:-push}
case "$image" in *@sha256:????????????????????????????????????????????????????????????????) ;; *) echo "::error::Name the image by digest, not '$image'"; exit 2 ;; esac

id=(
  --certificate-identity "https://github.com/$repo/.github/workflows/release.yml@$ref"
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
  --certificate-github-workflow-repository "$repo"
  --certificate-github-workflow-ref "$ref"
  --certificate-github-workflow-trigger "$trigger"
)
flags=(--type https://slsa.dev/provenance/v1 "${id[@]}")
sbom=(--type https://cyclonedx.org/bom "${id[@]}")
# The SBOM an attestation holds, sorted, to compare with the published file.
predicate() { jq -r .dsseEnvelope.payload "$1" | base64 -d | jq -S .predicate; }

cd "$dir"
n=0
for f in ai-user-portal-* SHA256SUMS; do
  case "$f" in *.sigstore.json) continue ;; esac
  [ -f "$f.sigstore.json" ] || { echo "::error::$f has no Sigstore bundle ($f.sigstore.json)"; exit 1; }
  echo "== $f"
  cosign verify-blob-attestation "${flags[@]}" --bundle "$f.sigstore.json" "$f"
  n=$((n + 1))
done
# Releases before v1.34.0 have no upgrade note; release.yml sets UPGRADE_NOTE=required for the ones it makes.
want=11
if [ "${UPGRADE_NOTE:-}" = required ] || [ -f ai-user-portal-upgrade.json ]; then
  want=12
  [ -f ai-user-portal-upgrade.json ] || { echo "::error::The release has no ai-user-portal-upgrade.json"; exit 1; }
fi
[ "$n" -ge "$want" ] || { echo "::error::Only $n files to verify; this release has $want"; exit 1; }

echo "== SHA256SUMS"
sha256sum -c SHA256SUMS

echo "== the install file pins $image"
want=${image#*@}
pinned=$(grep -oE 'image: [^ ]+' ai-user-portal-hosted.yaml | sed 's/^image: //' | sort -u)
for p in $pinned; do
  [ "${p##*@}" = "$want" ] || { echo "::error::ai-user-portal-hosted.yaml pins $p, not $want"; exit 1; }
done
[ -n "$pinned" ] || { echo "::error::ai-user-portal-hosted.yaml pins no image"; exit 1; }

echo "== $image"
cosign verify-attestation "${flags[@]}" "$image" > /dev/null

echo "== SBOM of the binaries"
for b in ai-user-portal-linux-x64 ai-user-portal-linux-arm64 ai-user-portal-darwin-arm64 ai-user-portal-darwin-x64; do
  cosign verify-blob-attestation "${sbom[@]}" --bundle ai-user-portal-binaries.sbom.sigstore.json "$b"
done
diff <(predicate ai-user-portal-binaries.sbom.sigstore.json) <(jq -S . ai-user-portal-binaries.cdx.json) > /dev/null \
  || { echo "::error::ai-user-portal-binaries.cdx.json is not the SBOM that was attested"; exit 1; }

echo "== SBOM of the image, from the release and from the registry"
cosign verify-blob-attestation "${sbom[@]}" --bundle ai-user-portal-image.sbom.sigstore.json --digest "${want#sha256:}" --digestAlg sha256
diff <(predicate ai-user-portal-image.sbom.sigstore.json) <(jq -S . ai-user-portal-image.cdx.json) > /dev/null \
  || { echo "::error::ai-user-portal-image.cdx.json is not the SBOM that was attested"; exit 1; }
cosign verify-attestation "${sbom[@]}" "$image" > /dev/null
echo "Verified $n files, SHA256SUMS, the image and both SBOMs, as $ref ($trigger)."
