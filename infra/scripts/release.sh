#!/usr/bin/env bash
# Publishes the release of a deployed commit with the next semantic version. The pull requests
# merged since the last release decide it: the label `major` raises the major version, a `feat/`
# branch the minor version, and anything else the patch version.
set -euo pipefail
sha=${1:?Usage: release.sh <commit>}
repo=repos/${GH_REPO:?}

releases=$(gh api "$repo/releases" --paginate --jq '.[] | [.tag_name, .target_commitish] | @tsv')
if cut -f2 <<<"$releases" | grep -qxF "$sha"; then
	echo "$sha already has a release."
	exit 0
fi
last=$(cut -f1 <<<"$releases" | grep -xE 'v[0-9]+\.[0-9]+\.[0-9]+' | sort -V | tail -n 1 || true)
if [[ -z $last ]]; then
	gh release create v0.1.0 --target "$sha" --generate-notes
	exit 0
fi

# An older commit that is deployed again, as in a rollback, gets no new version.
status=$(gh api "$repo/compare/$last...$sha" --jq .status)
if [[ $status != ahead ]]; then
	echo "$sha is not newer than $last."
	exit 0
fi

pulls=$(gh api "$repo/compare/$last...$sha?per_page=100" --paginate \
	--jq '.commits[].commit.message | capture("^Merge pull request #(?<number>[0-9]+) from ").number')
bump="patch"
for number in $pulls; do
	pull=$(gh api "$repo/pulls/$number" --jq 'if any(.labels[]; .name == "major") then "major" elif .head.ref | startswith("feat/") then "minor" else "patch" end')
	if [[ $pull == major || ($pull == minor && $bump == patch) ]]; then
		bump=$pull
	fi
done

IFS=. read -r major minor patch <<<"${last#v}"
case $bump in
major) next=v$((major + 1)).0.0 ;;
minor) next=v$major.$((minor + 1)).0 ;;
patch) next=v$major.$minor.$((patch + 1)) ;;
esac
gh release create "$next" --target "$sha" --generate-notes --notes-start-tag "$last"
