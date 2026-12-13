#!/bin/bash
# Cuts the Modo Casa take (capture.mjs → take.mp4) into per-segment JPEG frames (30 fps) for reels-casa.html.
# Columns: name src_start src_end out_duration
set -e
cd "$(dirname "$0")"
rm -rf frames && mkdir frames
while read -r name a b d; do
  [ -z "$name" ] && continue
  mkdir -p frames/$name
  n=$(python3 -c "print(round($d*30))")
  sp=$(python3 -c "print(($b-$a)/$d)")
  ffmpeg -nostdin -v error -y -ss $a -t $(python3 -c "print($b-$a+0.2)") -i take.mp4 \
    -vf "setpts=(PTS-STARTPTS)/$sp,fps=30" -frames:v $n -q:v 2 frames/$name/%03d.jpg
  echo "$name $(ls frames/$name | wc -l | tr -d ' ')/$n"
done <<'SEG'
a 0.0 2.9 3.0
b 2.7 6.9 3.0
c 8.0 13.6 3.0
d 15.2 18.2 3.0
SEG
