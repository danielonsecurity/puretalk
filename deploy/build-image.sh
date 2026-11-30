#!/bin/sh
# Builds the PureTalk image (server + web app) from two git repos.
#
#   deploy/build-image.sh <backend repo URL> <backend ref> <webapp repo URL> <webapp ref> [image tag]
#
# Handy for CI on the machine that runs the instance (no registry needed): clone
# both repos at a ref and build the full image.
set -eu
APP_URL=$1 APP_REF=$2 WEB_URL=$3 WEB_REF=$4 TAG=${5:-puretalk-app:latest}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git clone --quiet --depth 1 --branch "$APP_REF" "$APP_URL" "$work/app"
git clone --quiet --depth 1 --branch "$WEB_REF" "$WEB_URL" "$work/webapp"
echo "Building $TAG from $(git -C "$work/app" rev-parse --short HEAD) + webapp $(git -C "$work/webapp" rev-parse --short HEAD)"
docker build --target full --build-context webapp="$work/webapp" -t "$TAG" "$work/app"
