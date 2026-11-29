#!/usr/bin/env python3
"""Shorten spinner-only stretches in an asciinema v2 cast so waits on a CPU model don't drag.
Small events that arrive in quick succession (spinner ticks) are packed 30ms apart; real pauses,
typing and screen changes keep their timing (agg's --idle-time-limit then caps long pauses).
Usage: tighten-cast.py in.cast out.cast"""
import json, sys
src, dst = sys.argv[1], sys.argv[2]
lines = open(src, encoding="utf-8").read().splitlines()
out = [lines[0]]
t_in_prev = 0.0
t_out = 0.0
prev_small = False
for raw in lines[1:]:
    t, kind, data = json.loads(raw)
    delay = t - t_in_prev
    t_in_prev = t
    small = len(data) < 700
    if small and prev_small and 0.06 < delay <= 0.2:
        delay = 0.03
    t_out += delay
    prev_small = small
    out.append(json.dumps([round(t_out, 6), kind, data]))
open(dst, "w", encoding="utf-8").write("\n".join(out) + "\n")
print(f"{t_in_prev:.0f}s -> {t_out:.0f}s")
