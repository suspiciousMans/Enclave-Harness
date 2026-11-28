#!/usr/bin/env bash
# End-to-end check against an Enclave OS gateway: one prompt through provider enclave-os.
# Usage: ENCLAVE_BIN=./enclave-cli-x86_64-unknown-linux-gnu scripts/enclave-os-e2e.sh
# Env: ENCLAVE_ENCLAVE_OS_BASE_URL (default http://127.0.0.1:8088/v1), ENCLAVE_DATA_CLASS (default internal),
#      ENCLAVE_AGENT (default enclave-harness), ENCLAVE_E2E_MODEL (default local/default).
set -euo pipefail
BIN="${ENCLAVE_BIN:-enclave}"
export ENCLAVE_ENCLAVE_OS_BASE_URL="${ENCLAVE_ENCLAVE_OS_BASE_URL:-http://127.0.0.1:8088/v1}"
export ENCLAVE_DATA_CLASS="${ENCLAVE_DATA_CLASS:-internal}"
export ENCLAVE_AGENT="${ENCLAVE_AGENT:-enclave-harness}"
export ENCLAVE_HOME="${ENCLAVE_HOME:-$(mktemp -d)}"   # throwaway data folder: no saved keys or config
WS="$(mktemp -d)"
echo "gateway=$ENCLAVE_ENCLAVE_OS_BASE_URL agent=$ENCLAVE_AGENT class=$ENCLAVE_DATA_CLASS"
OUT="$("$BIN" run -m "${ENCLAVE_E2E_MODEL:-local/default}" -w "$WS" "Reply with one short sentence that says hello." 2>&1)" || {
  echo "$OUT"; echo "FAIL: harness run exited non-zero"; exit 1; }
echo "$OUT"
[ -n "$(echo "$OUT" | tr -d '[:space:]')" ] || { echo "FAIL: empty reply"; exit 1; }
echo "PASS"
