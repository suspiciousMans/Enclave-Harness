#!/usr/bin/env bash
# Scripted CLI session for the demo recording: skills from the shell, then the full-screen UI.
set -e
export TERM="${TERM:-xterm-256color}"
type_cmd() { printf '\033[1m$\033[0m '; for ((i=0;i<${#1};i++)); do printf '%s' "${1:i:1}"; sleep 0.03; done; echo; sleep 0.4; }
cd "$DEMO_ROOT"
type_cmd "enclave skills -t demo/template"
enclave skills -t demo/template; sleep 2.5
printf "\033[2J\033[H"
type_cmd "enclave -t demo/template -w ~/demo-ws"
python3 demo/tui-demo.py enclave -t demo/template -w ~/demo-ws
sleep 1
type_cmd "enclave log -n 8"
enclave log -n 8 -t demo/template; sleep 3
