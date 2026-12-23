#!/usr/bin/env bash
# Publishes a release of a commit on main if it has changesets that the last release lacks.
# The last tag holds the current version, so nothing has to be pushed to main.
# It changes the working tree. Run it in a fresh checkout with all tags.
set -euo pipefail
sha=${1:?Usage: release.sh <commit>}
cd "$(dirname "$0")/../.."
manifest=apps/agent/package.json

last=$(git for-each-ref --count=1 --sort=-version:refname --format='%(refname:short)' 'refs/tags/v*')
: "${last:?There is no release tag to count from}"
for file in .changeset/*.md; do
	if git cat-file -e "$last:$file" 2>/dev/null; then
		rm "$file"
	fi
done
updated=$(jq --tab --arg version "${last#v}" '.version = $version' "$manifest")
printf '%s\n' "$updated" >"$manifest"
pnpm exec changeset version

version=$(jq -er .version "$manifest")
if [[ v$version == "$last" ]]; then
	echo "Nothing to release since $last."
	exit 0
fi
notes=$(awk -v heading="## $version" '/^## / { on = $0 == heading; next } on' apps/agent/CHANGELOG.md)
gh release create "v$version" --target "$sha" --title "v$version" --notes "$notes"
