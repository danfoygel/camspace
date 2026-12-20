#!/usr/bin/env bash
# Fetch the upstream open camera-spec datasets at pinned commits into data/raw/.
# Re-run with UPDATE=1 to move to each repo's latest commit instead (then update the pins).
set -euo pipefail
cd "$(dirname "$0")/.."
RAW=data/raw
mkdir -p "$RAW"

# name  repo-url  pinned-commit
SOURCES=(
  "opd      https://github.com/open-product-data/digital-cameras.git  ef88b8381775c8c8c812c10cd02790a42dbdf757"
  "cdb      https://github.com/imigueldiaz/cameras_db.git              9f65f5e38a5a06edfb60ac4f1aa69c1f703a9b5c"
  "jw       https://github.com/jwillmer/dslr-model-spec-db.git        cf7c19d46d450c124bba798814d697c1b99b448c"
  "lensfun  https://github.com/lensfun/lensfun.git                    f6becae1fff2016dd4efeaef9373b4d43b995a4c"
  "mvg      https://github.com/openMVG/CameraSensorSizeDatabase.git   07da7acbf97348405cf859ce76a00ac642ba1fc5"
)

for line in "${SOURCES[@]}"; do
  read -r name url sha <<<"$line"
  dir="$RAW/$name"
  if [ ! -d "$dir/.git" ]; then
    git clone --quiet --filter=blob:none "$url" "$dir"
  fi
  git -C "$dir" fetch --quiet origin
  if [ "${UPDATE:-0}" = "1" ]; then
    git -C "$dir" checkout --quiet --detach origin/HEAD
  else
    git -C "$dir" checkout --quiet --detach "$sha"
  fi
  echo "$name $(git -C "$dir" rev-parse HEAD)"
done
