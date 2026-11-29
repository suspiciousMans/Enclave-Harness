#!/usr/bin/env bash
# Scripted CLI session for the demo recording, with a real local model:
# 1. skills from the shell, 2. a full task in the full-screen UI with an approval,
# 3. the file it wrote, 4. a second task in plain mode, 5. the audit log.
set -e
export TERM="${TERM:-xterm-256color}"
type_cmd() { printf '\033[1m$\033[0m '; for ((i=0;i<${#1};i++)); do printf '%s' "${1:i:1}"; sleep 0.03; done; echo; sleep 0.4; }
scene() { printf '\033[2J\033[H\n \033[38;5;255m━━\033[0m \033[1m%s\033[0m  \033[38;5;246m%s\033[0m\n\n' "$1" "$2"; sleep 1.6; }
cd "$DEMO_ROOT"

scene "1 / 5  Skills" "Reusable instructions the assistant loads when a task matches"
type_cmd "enclave skills -t demo/template"
enclave skills -t demo/template; sleep 3

scene "2 / 5  A task, start to finish" "Full-screen UI · local model · the write waits for a permit"
type_cmd "enclave -t demo/template -w ~/demo-ws"
python3 demo/tui-demo.py enclave -t demo/template -w ~/demo-ws
sleep 1

scene "3 / 5  The result" "Written to the workspace only after approval"
type_cmd "cat ~/demo-ws/action-items.md"
cat ~/demo-ws/action-items.md 2>/dev/null || echo "(no file was written)"
sleep 4

scene "4 / 5  Plain mode" "One task from a script or pipe: enclave run"
type_cmd "enclave run -t demo/template -w ~/demo-ws \"/draft-email to the team from action-items.md, owners and due dates\""
enclave run -t demo/template -w ~/demo-ws "/draft-email to the team from action-items.md, owners and due dates" < /dev/null || true
sleep 4

scene "5 / 5  Audit log" "Every tool call, who allowed it and what happened"
type_cmd "enclave log -n 10"
enclave log -n 10 -t demo/template; sleep 4
