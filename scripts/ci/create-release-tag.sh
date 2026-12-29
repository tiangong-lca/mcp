#!/usr/bin/env bash
# Creates and pushes the release tag ONLY after quality and release gates have passed.
set -euo pipefail

: "${GITHUB_STEP_SUMMARY:=/dev/null}"

EXPECTED_REPOSITORY="${EXPECTED_REPOSITORY:-tiangong-lca/mcp}"
EXPECTED_REPOSITORY_ID="${EXPECTED_REPOSITORY_ID:-958965033}"
EXPECTED_REPOSITORY_OWNER_ID="${EXPECTED_REPOSITORY_OWNER_ID:-327771381}"

if [ "${GITHUB_REPOSITORY}" != "${EXPECTED_REPOSITORY}" ] ||
  { [ -n "${EVENT_REPOSITORY_ID:-}" ] && [ "${EVENT_REPOSITORY_ID}" != "${EXPECTED_REPOSITORY_ID}" ]; } ||
  { [ -n "${EVENT_REPOSITORY_OWNER_ID:-}" ] && [ "${EVENT_REPOSITORY_OWNER_ID}" != "${EXPECTED_REPOSITORY_OWNER_ID}" ]; }; then
  echo "::error::Refusing to tag outside canonical repository binding: ${GITHUB_REPOSITORY}."
  exit 1
fi

if [ -z "${TAG_NAME:-}" ] || [[ "${TAG_NAME}" != v* ]] || [ -z "${RELEASE_HEAD:-}" ]; then
  echo "::error::TAG_NAME (v*) and RELEASE_HEAD are required."
  exit 1
fi

git fetch --force origin +refs/heads/main:refs/remotes/origin/main
git fetch --force origin '+refs/tags/*:refs/tags/*'

if ! git merge-base --is-ancestor "${RELEASE_HEAD}" origin/main; then
  echo "::error::Release target ${RELEASE_HEAD} is not an ancestor of origin/main."
  exit 1
fi

package_version="$(git show "${RELEASE_HEAD}:package.json" | node -e "const fs = require('fs'); const pkg = JSON.parse(fs.readFileSync(0, 'utf8')); console.log(pkg.version);")"
expected_tag="v${package_version}"
if [ "${TAG_NAME}" != "${expected_tag}" ]; then
  echo "::error::TAG_NAME ${TAG_NAME} does not match package.json version ${package_version} at ${RELEASE_HEAD}."
  exit 1
fi

existing_tag_sha="$(git ls-remote --tags origin "refs/tags/${TAG_NAME}" | awk '{print $1}')"
if [ -n "${existing_tag_sha}" ]; then
  git fetch --force origin "refs/tags/${TAG_NAME}:refs/tags/${TAG_NAME}"
  existing_tag_commit="$(git rev-list -n 1 "${TAG_NAME}")"
  if [ "${existing_tag_commit}" != "${RELEASE_HEAD}" ]; then
    echo "::error::Tag ${TAG_NAME} already points to ${existing_tag_commit}, not ${RELEASE_HEAD}."
    exit 1
  fi
  echo "tag_created=false" >> "$GITHUB_OUTPUT"
  echo "::notice::Tag ${TAG_NAME} already points to ${RELEASE_HEAD}; continuing."
  exit 0
fi

git tag "${TAG_NAME}" "${RELEASE_HEAD}"
git push origin "refs/tags/${TAG_NAME}"
echo "tag_created=true" >> "$GITHUB_OUTPUT"
echo "::notice::Created post-gate release tag ${TAG_NAME} on ${RELEASE_HEAD}."

{
  echo "### Release tag"
  echo "- tag: \`${TAG_NAME}\`"
  echo "- target: \`${RELEASE_HEAD}\`"
  echo "- created: \`true\`"
} >> "$GITHUB_STEP_SUMMARY"
