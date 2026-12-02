#!/bin/sh
# Convert the driver's recordings to mp4 and make a GIF of the approval-required bug run.
# Usage: make_media.sh RAW_DIR MEDIA_DIR   (needs ffmpeg)
set -eu
RAW=$1; OUT=$2
mkdir -p "$OUT"
for f in "$RAW"/*.webm; do
  ffmpeg -loglevel error -y -i "$f" -c:v libx264 -preset slow -crf 26 -pix_fmt yuv420p \
    -movflags +faststart "$OUT/$(basename "$f" .webm).mp4"
done
cp "$RAW"/*.png "$RAW"/results.json "$OUT"/
ffmpeg -loglevel error -y -i "$RAW/bug-supervised.webm" \
  -vf "fps=8,scale=880:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=bayer" \
  "$OUT/bug-supervised.gif"
ls -l "$OUT"
