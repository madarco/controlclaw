#!/bin/bash
# Make a release of the standalone firewall, locally. Publishes nothing: it prints the upload lines.
#
#   standalone/release/release.sh 0.3.0
#   CC_MINISIGN_KEY=~/.minisign/controlclaw.key standalone/release/release.sh 0.3.0   # and sign it
#   standalone/release/release.sh --check 0.3.0   # after signing by hand: check, then the publish lines
#   CC_RELEASE_DIR=<dir> standalone/release/release.sh --check 0.3.0   # a release kept in <dir>
#   CC_RELEASE_FROM=<dir> standalone/release/release.sh 0.3.0   # binaries from a compared two-machine build
#   CC_RELEASE_DRY_RUN=1 CC_RELEASE_PUBKEY_FILE=test.pub CC_MINISIGN_KEY=test.key \
#     standalone/release/release.sh 0.0.1                                             # a try
#
# Releases are built only here, in the private repo: they are pinned by its lockfile and made with
# the role's release script (rust/scripts/release.sh), neither of which the public export has.
#
# Writes, to rust/dist/standalone/<version>/ (a try: rust/dist/standalone-dry/<version>/, and no
# publish lines):
#   <bin>-<arch>-linux-musl, mitm-agent-ui-*   the box binaries and page assets, both architectures,
#                                              built twice and compared (rust/scripts/release.sh)
#   controlclaw-firewall-<version>.oci.tar     the image, both platforms (standalone/docker/build.sh)
#   controlclaw-firewall-<version>.ids         each platform's image id, for an update to check
#   controlclaw-console-<version>.oci.tar      the self-hosted console's image, both platforms, only with
#                                              CC_CONSOLE_IN_RELEASE=1 in release.conf
#                                              (scripts/console-image/build.sh), and its .ids
#   files-ui.tar.gz                            the pages a brain serves (controlclaw brain install)
#   controlclaw-<version>.tgz                  the CLI for npm, with the release URL and key stamped in
#   controlclaw-install-<version>.tar.gz       install.sh and its lib files, with the same stamps
#   SHA256SUMS, SHA256SUMS.minisig             their hashes, and the signature (SIGNING.md)
# The trusted comment of the signature is "controlclaw <version>": install.sh and the CLI check it, so
# an older signed release cannot be served as this one.
set -euo pipefail

CHECK=0
[ "${1:-}" != --check ] || { CHECK=1; shift; }
VERSION="${1:-}"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "usage: release.sh [--check] <major.minor.patch>" >&2; exit 2; }
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
{ [ -f "$REPO/rust/scripts/release.sh" ] && [ -f "$REPO/pnpm-lock.yaml" ]; } \
  || { echo "releases are built in ControlClaw's private repo, not in the public export (no rust/scripts/release.sh or pnpm-lock.yaml here)" >&2; exit 1; }
# shellcheck source=SCRIPTDIR/release.conf
. "$HERE/release.conf"
# shellcheck source=SCRIPTDIR/../lib/firstrun.sh
. "$REPO/standalone/lib/firstrun.sh"
DRY="${CC_RELEASE_DRY_RUN:-0}"
URL="https://github.com/$CC_PUBLIC_REPO/releases/download/v{version}"
OUT="$REPO/rust/dist/standalone/$VERSION"
# A try never lands where a release is looked for, and prints nothing to publish.
[ "$DRY" != 1 ] || OUT="$REPO/rust/dist/standalone-dry/$VERSION"
# --check of a release kept elsewhere (scripts/ship-release.sh keeps it in its state folder, with
# <dir>.commit beside it).
if [ -n "${CC_RELEASE_DIR:-}" ]; then
  [ "$CHECK" = 1 ] || { echo "CC_RELEASE_DIR is for --check only" >&2; exit 1; }
  OUT="${CC_RELEASE_DIR%/}"
fi
COMMENT="controlclaw $VERSION"

# The key the release is checked with. Another one only for a try: a real release is signed with the
# key install.sh and the CLI of this commit carry.
PUBFILE="$HERE/controlclaw.pub"
if [ -n "${CC_RELEASE_PUBKEY_FILE:-}" ]; then
  [ "$DRY" = 1 ] || { echo "CC_RELEASE_PUBKEY_FILE is for a try (CC_RELEASE_DRY_RUN=1) only" >&2; exit 1; }
  PUBFILE="$CC_RELEASE_PUBKEY_FILE"
fi
PUBKEY="$(sed -n 2p "$PUBFILE")"
case "$PUBKEY" in ""|*PLACEHOLDER*) echo "$PUBFILE has no release key yet: see $HERE/SIGNING.md" >&2; exit 1 ;; esac

# --check runs on the host that signs, often a Mac: no GNU find or sha256sum, and LibreSSL as openssl.
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
# The signature: with OpenSSL 3, the very check install.sh and the CLI make (cc_minisign_verify).
# Without it (macOS has LibreSSL), with minisign, which the signing host has; the prehashed form,
# which install.sh and the CLI require, is then checked by its algorithm bytes ("ED").
verify_signature() {
  case "$(openssl version 2>/dev/null)" in
    "OpenSSL "[3-9].*)
      cc_minisign_verify "$PUBKEY" "$OUT/SHA256SUMS" "$OUT/SHA256SUMS.minisig" || return 1
      echo "  signature: good, key $PUBFILE, checked with $(openssl version | cut -d' ' -f1-2) as install.sh does"
      return ;;
  esac
  command -v minisign >/dev/null || { echo "checking the signature needs OpenSSL 3 or minisign" >&2; return 1; }
  [ "$(sed -n 2p "$OUT/SHA256SUMS.minisig" | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read().strip())[:2].decode("latin1"))')" = ED ] \
    || { echo "not a prehashed signature (minisign -H)" >&2; return 1; }
  minisign -V -q -P "$PUBKEY" -m "$OUT/SHA256SUMS" -x "$OUT/SHA256SUMS.minisig" || return 1
  echo "  signature: good, key $PUBFILE, prehashed, checked with minisign -V (no OpenSSL 3 here)"
}

# The signature over SHA256SUMS: this commit's key, the prehashed form, this version's trusted
# comment, and every asset matching its line. Then what to publish (none for a try).
check_and_print() {
  [ -f "$OUT/SHA256SUMS.minisig" ] || { echo "no $OUT/SHA256SUMS.minisig: sign SHA256SUMS first" >&2; exit 1; }
  verify_signature || { echo "the signature does not match $PUBFILE" >&2; exit 1; }
  [ "$(sed -n 3p "$OUT/SHA256SUMS.minisig")" = "trusted comment: $COMMENT" ] \
    || { echo "the signature's trusted comment is not \"$COMMENT\"" >&2; exit 1; }
  echo "  trusted comment: \"$COMMENT\""
  (cd "$OUT" && sha256 -c --status SHA256SUMS) || { echo "an asset in $OUT does not match SHA256SUMS" >&2; exit 1; }
  echo "  assets: all $(wc -l < "$OUT/SHA256SUMS" | tr -d ' ') in SHA256SUMS match ($(du -sh "$OUT" | cut -f1) hashed)"
  # Everything in the folder is published: nothing may be there that the signature does not cover.
  extra="$(cd "$OUT" && find . -mindepth 1 -maxdepth 1 ! -name SHA256SUMS ! -name SHA256SUMS.minisig | sed 's|^\./||' \
    | LC_ALL=C sort | comm -23 - <(sed 's/^[0-9a-f]*  //' SHA256SUMS | LC_ALL=C sort))"
  [ -z "$extra" ] || { echo "$OUT has files SHA256SUMS does not list, which would be published unsigned: $extra" >&2; exit 1; }
  echo "  no file in the folder that SHA256SUMS does not list"
  [ -s "$OUT.commit" ] || { echo "no $OUT.commit: the commit the release was built from is unknown" >&2; exit 1; }
  echo "signed and checked: $OUT/SHA256SUMS.minisig"
  if [ "$DRY" = 1 ]; then echo "a try ($OUT): nothing to publish"; return; fi
  cat <<EOF

Release $VERSION in $OUT. Nothing is published. To publish (host):
  gh release create v$VERSION --repo $CC_PUBLIC_REPO --title "ControlClaw firewall $VERSION" \\
    --notes "Built from controlclaw $(cat "$OUT.commit")." $OUT/*
  npm publish $OUT/$CC_NPM_NAME-$VERSION.tgz --access public
  skopeo copy --all oci-archive:$OUT/controlclaw-firewall-$VERSION.oci.tar docker://$CC_IMAGE:$VERSION
EOF
  [ ! -f "$OUT/controlclaw-console-$VERSION.oci.tar" ] || echo "  skopeo copy --all oci-archive:$OUT/controlclaw-console-$VERSION.oci.tar docker://$CC_CONSOLE_IMAGE:$VERSION"
}
if [ "$CHECK" = 1 ]; then
  [ -f "$OUT/SHA256SUMS" ] || { echo "no release in $OUT" >&2; exit 1; }
  check_and_print
  exit 0
fi
[ ! -e "$OUT" ] || { echo "$OUT exists: version $VERSION was made already" >&2; exit 1; }
[ -n "${CC_MINISIGN_KEY:-}" ] || command -v minisign >/dev/null || echo "note: no minisign here; sign SHA256SUMS on the machine that has the key" >&2
# What this script packs itself must be the commit it names too (rust/scripts/release.sh checks
# rust/, apps/firewall-panel, packages/ and the lockfile).
if [ "$DRY" != 1 ] && [ -n "$(git -C "$REPO" status --porcelain -- standalone)" ]; then
  echo "standalone/ has changes that are not committed; a release is built from a commit" >&2
  exit 1
fi

WORK="$(mktemp -d)"
# A release that stops before its assets are all made is removed, so the version can be made again.
# One that is built but fails to sign is kept: sign it by hand, then --check.
done=0
trap 'rm -rf "$WORK"; [ "$done" = 1 ] || rm -rf "$OUT"' EXIT

# 1. The box binaries: the role's release script, without the role's vars. Or, with CC_RELEASE_FROM,
# a standalone build of this version that was made on two machines and compared already
# (scripts/ship-release.sh standalone): its files must match its SHA256SUMS.
if [ -n "${CC_RELEASE_FROM:-}" ]; then
  if [ ! -s "$CC_RELEASE_FROM/SHA256SUMS" ] || [ -e "$CC_RELEASE_FROM/rust_release.yml" ]; then
    echo "$CC_RELEASE_FROM is not a standalone build (build-release.sh with CC_RELEASE_STANDALONE=1)" >&2; exit 1
  fi
  (cd "$CC_RELEASE_FROM" && sha256 -c --status SHA256SUMS) || { echo "a file in $CC_RELEASE_FROM does not match its SHA256SUMS" >&2; exit 1; }
  mkdir -p "$OUT"
  cp -a "$CC_RELEASE_FROM"/. "$OUT"/
else
  CC_RELEASE_STANDALONE=1 CC_RELEASE_REPO="$CC_PUBLIC_REPO" CC_RELEASE_OUT="$OUT" "$REPO/rust/scripts/release.sh" "$VERSION"
fi
# The commit's time for the image's and the install archive's timestamps. The image is still not
# byte-for-byte reproducible: its Alpine packages are not pinned (docs/plans/standalone-backlog.md).
SOURCE_DATE_EPOCH="$(git -C "$REPO" log -1 --format=%ct)"; export SOURCE_DATE_EPOCH

# 2. The image, from those binaries.
echo "==> image"
CC_IMAGE_OUT="$WORK/image" TAG="$VERSION" "$REPO/standalone/docker/build.sh" --release "$OUT" >/dev/null
mv "$WORK/image/controlclaw-firewall.oci.tar" "$OUT/controlclaw-firewall-$VERSION.oci.tar"
# Each platform's image id (its config's digest, what `docker image inspect --format {{.Id}}` says,
# the same before and after a registry): signed with the rest, so an update from the console takes
# the image it pulled by tag only when its id is this one (packages/cli/src/adopt.ts).
"$REPO/scripts/console-image/image-ids.py" "$OUT/controlclaw-firewall-$VERSION.oci.tar" > "$OUT/controlclaw-firewall-$VERSION.ids"
[ -s "$OUT/controlclaw-firewall-$VERSION.ids" ] || { echo "no image ids in the OCI archive" >&2; exit 1; }

# 2b. The self-hosted console's image (docs/standalone/quickstart-console.md), both platforms, from
# this commit's open source edition; its .ids beside it, signed with the rest. `controlclaw console
# up` of this version pulls it.
# Only with CC_CONSOLE_IN_RELEASE=1 (release.conf): not in the release, not built, not signed.
if [ "${CC_CONSOLE_IN_RELEASE:-0}" = 1 ]; then
  echo "==> console image"
  "$REPO/scripts/console-image/build.sh" --ref HEAD --oci "$OUT/controlclaw-console-$VERSION.oci.tar" --version "$VERSION" >/dev/null
  [ -s "$OUT/controlclaw-console-$VERSION.ids" ] || { echo "no image ids for the console's image" >&2; exit 1; }
else
  echo "==> console image: not in this release (CC_CONSOLE_IN_RELEASE=0 in release.conf)"
fi

# The stamps: the release URL and key, in a copy only. The repo's files keep their defaults.
stamp_cli() {
  sed -i -e "s|^const RELEASE_URL = \"\";|const RELEASE_URL = \"$URL\";|" \
    -e "s|^const RELEASE_PUBKEY = \"\";|const RELEASE_PUBKEY = \"$PUBKEY\";|" "$1"
  grep -q "^const RELEASE_PUBKEY = \"$PUBKEY\";" "$1" || { echo "could not stamp $1" >&2; exit 1; }
}
stamp_install() {
  sed -i -e "s|^BASE_URL_DEFAULT=.*|BASE_URL_DEFAULT=https://github.com/$CC_PUBLIC_REPO/releases/download|" \
    -e "s|^RELEASE_PUBKEY=\"\"|RELEASE_PUBKEY=\"$PUBKEY\"|" "$1"
  grep -q "^RELEASE_PUBKEY=\"$PUBKEY\"" "$1" || { echo "could not stamp $1" >&2; exit 1; }
}

# 3. The CLI: a copy of packages/cli with the npm name, the version and the stamps, packed by npm.
echo "==> CLI"
cp -r "$REPO/packages/cli" "$WORK/cli"
rm -rf "$WORK/cli/node_modules" "$WORK/cli/dist"
cp "$REPO/standalone/oss/root/LICENSE" "$WORK/cli/LICENSE"
ln -s "$REPO/packages/cli/node_modules" "$WORK/cli/node_modules"
stamp_cli "$WORK/cli/src/release.ts"
# shellcheck disable=SC2016 # JS, not shell
node -e '
  const fs = require("fs"), p = process.argv[1], j = JSON.parse(fs.readFileSync(p, "utf8"));
  j.name = process.argv[2]; j.version = process.argv[3]; j.files = [...j.files, "LICENSE"];
  j.repository = { type: "git", url: `git+https://github.com/${process.argv[4]}.git`, directory: "packages/cli" };
  fs.writeFileSync(p, JSON.stringify(j, null, 2) + "\n");
' "$WORK/cli/package.json" "$CC_NPM_NAME" "$VERSION" "$CC_PUBLIC_REPO"
(cd "$WORK/cli" && ./node_modules/.bin/tsup >/dev/null && npm pack --quiet --pack-destination "$OUT" >/dev/null)
[ -f "$OUT/$CC_NPM_NAME-$VERSION.tgz" ] || { echo "npm pack made no $CC_NPM_NAME-$VERSION.tgz" >&2; exit 1; }
tar -xOzf "$OUT/$CC_NPM_NAME-$VERSION.tgz" package/dist/index.js | grep -F "$PUBKEY" >/dev/null || { echo "the packed CLI has no release key" >&2; exit 1; }

# 4. install.sh with its lib files next to it, as it looks for them.
echo "==> install script"
I="$WORK/controlclaw-install-$VERSION"; mkdir -p "$I"
cp "$REPO/standalone/install/install.sh" "$REPO"/standalone/lib/* "$I/"
stamp_install "$I/install.sh"
tar --sort=name --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner -C "$WORK" -cf - "controlclaw-install-$VERSION" \
  | gzip -n > "$OUT/controlclaw-install-$VERSION.tar.gz"

# 4b. The pages a brain serves (controlclaw brain install | connect, docs/standalone/brain.md): the
# vm-agent's page bundle, which the CLI downloads as files-ui.tar.gz and checks like the vm-agent.
echo "==> the brain's pages"
(cd "$REPO/apps/saas" && node scripts/build-box-files.mjs >/dev/null)
[ -f "$REPO/apps/saas/dist-box/files-ui/brain.js" ] || { echo "build-box-files.mjs made no brain.js" >&2; exit 1; }
tar --sort=name --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner -C "$REPO/apps/saas/dist-box" -cf - files-ui \
  | gzip -n > "$OUT/files-ui.tar.gz"

# 5. The hashes of every asset, then the signature over them.
(cd "$OUT" && rm SHA256SUMS && find . -maxdepth 1 -type f ! -name 'SHA256SUMS*' | sed 's|^\./||' | LC_ALL=C sort | xargs sha256sum > SHA256SUMS)
# The commit, beside the folder (not an asset), for the release notes --check prints.
git -C "$REPO" rev-parse HEAD > "$OUT.commit"
done=1
if [ -n "${CC_MINISIGN_KEY:-}" ]; then
  minisign -S -H -s "$CC_MINISIGN_KEY" -m "$OUT/SHA256SUMS" -t "$COMMENT" \
    || { echo "not signed: $OUT is built; sign SHA256SUMS by hand, then: standalone/release/release.sh --check $VERSION" >&2; exit 1; }
  check_and_print
else
  echo "not signed yet: on the machine with the key, from $OUT:"
  echo "  minisign -S -H -s <key> -m SHA256SUMS -t \"$COMMENT\""
  echo "then: standalone/release/release.sh --check $VERSION"
fi
