#!/usr/bin/env bash
# Fail closed before sending a local review artifact to an external model.
set -euo pipefail
if [[ $# != 1 || ! -f $1 || ! -r $1 ]]; then
  echo 'Usage: scan-model-input.sh <readable-file>' >&2
  exit 2
fi
if ! command -v detect-secrets >/dev/null 2>&1; then
  echo 'detect-secrets unavailable; refusing model input' >&2
  exit 2
fi
# Detect-secrets --string reports each detector without returning the input itself.
# Scan each non-empty line to keep the output bounded and avoid printing payload text.
while IFS= read -r line || [[ -n $line ]]; do
  [[ -z $line ]] && continue
  result=$(detect-secrets scan --string "$line" 2>/dev/null) || {
    echo 'Secret scanner failed; refusing model input' >&2
    exit 2
  }
  if grep -Eq ': True([[:space:]]|$)' <<<"$result"; then
    echo 'Potential secret detected in model input; do not send' >&2
    exit 1
  fi
done < "$1"
echo 'Model input scan passed (detect-secrets)'
