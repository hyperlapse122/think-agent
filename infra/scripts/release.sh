#!/usr/bin/env bash
# Publishes the release of a deployed commit if its version has none yet. Changesets writes the
# version and the notes.
set -euo pipefail
sha=${1:?Usage: release.sh <commit>}
agent=$(cd "$(dirname "$0")/../../apps/agent" && pwd)
version=$(jq -er .version "$agent/package.json")
tag=v$version

tags=$(gh api "repos/${GH_REPO:?}/releases" --paginate --jq '.[].tag_name')
if grep -qxF "$tag" <<<"$tags"; then
	echo "$tag is already released."
	exit 0
fi
notes=$(awk -v heading="## $version" '/^## / { on = $0 == heading; next } on' "$agent/CHANGELOG.md")
if [[ -z $notes ]]; then
	echo "CHANGELOG.md has no notes for $version." >&2
	exit 1
fi
gh release create "$tag" --target "$sha" --title "$tag" --notes "$notes"
