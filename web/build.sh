#!/bin/sh
# Build the browser (WebAssembly) version of Bloodblocks into web/surface.wasm.
# Needs the Blood 0.0.26 compiler, Clang with the wasm32 target, and wasm-ld.
#   BLOOD_CC=/path/to/clang BLOOD_WASM_LD=/path/to/wasm-ld web/build.sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
blood=${BLOOD:-blood}
cd "$root"
"$blood" pkg fetch
"$blood" build --cdylib --target wasm32-unknown-unknown -o web/surface.wasm
echo "built $root/web/surface.wasm"
