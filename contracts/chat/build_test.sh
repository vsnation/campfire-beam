#!/bin/bash
# Build and run the native chat contract test inside a BEAM source tree (default ~/Desktop/Beam/beam-native,
# already configured in build/). Links this directory into bvm/Shaders/pwa_chat and the test into bvm/unittest.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
BEAM_SRC="${BEAM_SRC:-$HOME/Desktop/Beam/beam-native}"
"$HERE/build.sh"
ln -sfn "$HERE" "$BEAM_SRC/bvm/Shaders/pwa_chat"
ln -sf "$HERE/test/chat_test.cpp" "$BEAM_SRC/bvm/unittest/chat_test.cpp"
grep -q "add_test_snippet(chat_test" "$BEAM_SRC/bvm/unittest/CMakeLists.txt" || \
    sed -i '' '1a\
add_test_snippet(chat_test bvm)
' "$BEAM_SRC/bvm/unittest/CMakeLists.txt"
cmake "$BEAM_SRC/build" >/dev/null 2>&1
cmake --build "$BEAM_SRC/build" --target chat_test -j 8 2>&1 | grep -E "error|warning: unused|Linking|Built target chat_test" || true
"$BEAM_SRC/build/bvm/unittest/chat_test" "$BEAM_SRC/bvm/Shaders"
