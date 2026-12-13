#!/bin/bash
# Cuts the simulator takes into per-segment JPEG frames (30 fps, video time) for reels-lista.html.
# Columns: name clip src_start src_end out_duration
set -e
cd "$(dirname "$0")"
rm -rf frames && mkdir frames
while read -r name clip a b d; do
  [ -z "$name" ] && continue
  mkdir -p frames/$name
  n=$(python3 -c "print(round($d*30))")
  sp=$(python3 -c "print(($b-$a)/$d)")
  ffmpeg -nostdin -v error -y -ss $a -t $(python3 -c "print($b-$a+0.2)") -i $clip \
    -vf "setpts=(PTS-STARTPTS)/$sp,fps=30,scale=720:-1" -frames:v $n -q:v 3 frames/$name/%03d.jpg
  echo "$name $(ls frames/$name | wc -l | tr -d ' ')/$n"
done <<'SEG'
s1 take2.mp4 9.8 14.3 3.75
s2 take2.mp4 28.0 34.4 4.5
s3 take2.mp4 34.4 37.4 3.0
s4 take2.mp4 37.4 42.4 3.75
SEG
