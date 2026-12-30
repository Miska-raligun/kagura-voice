#!/usr/bin/env bash
# Runs under the version-specific Actions lock after installation tests.
set -euo pipefail
tag="v${VERSION:?}"
repo="repos/${GITHUB_REPOSITORY:?}"
shopt -s nullglob
files=(out/*)
if [[ "$PLATFORM" == macos- && ${#files[@]} == 0 ]]; then
  echo "::warning::No validated macOS artifact available"
  exit 0
fi
(( ${#files[@]} > 0 ))
if [[ "$PLATFORM" == windows ]]; then
  test -s "out/Kagura-Setup-$VERSION.exe"
fi

if gh release view "$tag" >/dev/null 2>&1; then
  # Retries may update this exact release only.
  test "$(gh api "$repo/commits/$tag" --jq .sha)" = "$GITHUB_SHA"
  gh release upload "$tag" "${files[@]}" --clobber
else
  [[ "$PLATFORM" == windows ]]
  python3 server/scripts/release-notes.py server/packaging/RELEASE_NOTES.md "$VERSION" > notes.md
  args=()
  if [[ "$VERSION" == *-* ]]; then args+=(--prerelease); fi
  gh release create "$tag" --target "$GITHUB_SHA" --title "Kagura $VERSION" \
    --notes-file notes.md "${args[@]}" "${files[@]}"
fi

# Include previously uploaded platforms and verify the new bytes before replacing sums.
gh api "$repo/releases/tags/$tag" | jq -er '
  [.assets[] | select(.name != "SHA256SUMS")] | sort_by(.name)[] |
  if .state == "uploaded" and (.digest | test("^sha256:[0-9a-f]{64}$"))
  then (.digest[7:] + "  " + .name) else error("Missing release digest") end
' > SHA256SUMS
(cd out && sha256sum --check --ignore-missing ../SHA256SUMS)
for file in "${files[@]}"; do
  grep -Fx -- "$(cd out && sha256sum -- "${file##*/}")" SHA256SUMS
done
gh release upload "$tag" SHA256SUMS --clobber
