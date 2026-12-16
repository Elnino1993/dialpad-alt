#!/usr/bin/env bash
# Builds whisper.cpp (whisper-cli for transcripts, whisper-server for live text) and downloads its models into /opt/whisper. Safe to run again. Used by install.sh and the test stand.
#   sudo bash whisper.sh [small|turbo]
set -euo pipefail
MODEL=${1:-small}; OUT=/opt/whisper; SRC=/usr/local/src/switchyard/whisper
REV=${WHISPER_REV:-v1.9.6}; COMMIT=96ec4d9823e9d0211944172da35f9f29134af990
install -d "$OUT" /usr/local/src/switchyard
if [ "$(cat "$OUT/.built" 2>/dev/null)" != "$COMMIT" ] || [ ! -x "$OUT/whisper-server" ]; then
  [ -d "$SRC/.git" ] || git init -q "$SRC"
  git -C "$SRC" fetch -q --depth 1 https://github.com/ggml-org/whisper.cpp.git "refs/tags/$REV"; git -C "$SRC" checkout -q -f FETCH_HEAD
  [ "$(git -C "$SRC" rev-parse HEAD)" = "$COMMIT" ] || { echo "Unexpected source: $(git -C "$SRC" rev-parse HEAD)" >&2; exit 1; }
  cmake -S "$SRC" -B "$SRC/build" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=ON >/dev/null
  cmake --build "$SRC/build" -j"$(nproc)" --target whisper-cli whisper-server >/dev/null
  install -m 0755 "$SRC/build/bin/whisper-cli" "$SRC/build/bin/whisper-server" "$OUT/"; echo "$COMMIT" > "$OUT/.built"
fi
get() { # file, address, checksum
  [ -f "$OUT/$1" ] && echo "$3  $OUT/$1" | sha256sum -c --status && return
  curl -fsSL --retry 3 -o "$OUT/$1.part" "$2"; echo "$3  $OUT/$1.part" | sha256sum -c --status || { echo "Wrong checksum for $1" >&2; exit 1; }
  mv "$OUT/$1.part" "$OUT/$1"
}
HF=https://huggingface.co
get vad.bin $HF/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin 29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf
case "$MODEL" in
  small) get small.bin $HF/ggerganov/whisper.cpp/resolve/main/ggml-small.en-q5_1.bin bfdff4894dcb76bbf647d56263ea2a96645423f1669176f4844a1bf8e478ad30;;
  turbo) get turbo.bin $HF/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin 394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2;;
  *) echo "small or turbo"; exit 1;;
esac
ln -sf "$MODEL.bin" "$OUT/model.bin"; chmod a+r "$OUT"/*.bin
echo "whisper.cpp is ready, model: $MODEL"
