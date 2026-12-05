#!/usr/bin/env bash
# Builds the chat contract and app shader with clang (wasm32), against BEAM's shader headers at the
# hotfix tag (beam-7.5.14548). The contract's bytes decide its shader id, and so the contract id.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
BEAM_SRC="${BEAM_SRC:-$HOME/Desktop/Beam/beam-native}"
CLANG="${CLANG:-/opt/homebrew/opt/llvm/bin/clang}"
FLAGS=(-O3 --target=wasm32 -std=c++17 -fno-rtti -fno-exceptions -nostdlib
  -Wl,--export-dynamic,--no-entry,--allow-undefined -I "$BEAM_SRC/bvm/Shaders" -I "$here")
"$CLANG" "${FLAGS[@]}" "$here/contract.cpp" -o "$here/contract.wasm"
[[ -f "$here/app.cpp" ]] && "$CLANG" "${FLAGS[@]}" "$here/app.cpp" -o "$here/app.wasm"
shasum -a 256 "$here"/*.wasm
