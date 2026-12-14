#!/usr/bin/env bash
# Writes 50 seconds of quiet music for waiting callers: hold-music.sh out.wav
# Generated note by note, so there is nothing to license. Replace the file with your own music (WAV, 8000 Hz, mono, 16 bit) if you hold the rights.
set -euo pipefail
OUT=$1; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
n=0
for round in 1 2 3 4; do for chord in "261.6 329.6 392.0 523.3" "220.0 261.6 329.6 440.0" "174.6 220.0 261.6 349.2" "196.0 246.9 293.7 392.0"; do
  set -- $chord
  for f in $1 $2 $3 $4 $3 $2 $1 $3; do n=$((n+1)); sox -n -r 8000 -c 1 -b 16 "$T/$(printf %03d $n).wav" synth 0.78 pluck "$f" fade t 0.01 0.78 0.25 vol 0.35; done
done; done
sox "$T"/*.wav -r 8000 -c 1 -b 16 "$OUT" lowpass 2500 reverb 35 gain -n -12 fade t 1 -0 2
