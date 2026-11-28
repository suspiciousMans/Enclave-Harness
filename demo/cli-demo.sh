#!/usr/bin/env bash
# Scripted CLI session for the demo recording.
set -e
type_cmd() { printf '\033[38;5;173m$\033[0m '; for ((i=0;i<${#1};i++)); do printf '%s' "${1:i:1}"; sleep 0.03; done; echo; sleep 0.4; }
cd "$DEMO_ROOT"
type_cmd "enclave templates"
enclave templates; sleep 1.5
type_cmd "enclave models -t demo/template"
enclave models -t demo/template; sleep 1.5
P="Look at the notes folder, read the ops notes, and tell me the two most urgent problems."
type_cmd "enclave run -t demo/template -w ~/demo-ws --yes \"$P\""
enclave run -t demo/template -w ~/demo-ws --yes "$P"
sleep 3
