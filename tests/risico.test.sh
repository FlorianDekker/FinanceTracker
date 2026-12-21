#!/usr/bin/env bash
# Controleert .github/risico.sh: valt elk pad in het niveau dat REVIEW.md belooft?
set -euo pipefail
cd "$(dirname "$0")/.."

fout=0
verwacht() {
  local niveau=$1; shift
  local kreeg
  kreeg=$(printf '%s\n' "$@" | bash .github/risico.sh)
  if [ "$kreeg" = "$niveau" ]; then
    echo "ok   $niveau: $*"
  else
    echo "FOUT verwacht $niveau, kreeg $kreeg: $*"
    fout=1
  fi
}

verwacht hoog   src/db/db.js
verwacht hoog   src/utils/backup.js
verwacht hoog   src/utils/importHelpers.js
verwacht hoog   src/utils/parsers/abn.js
verwacht hoog   src/utils/parsers.js
verwacht hoog   src/utils/balanceChain.js
verwacht hoog   public/sw-share.js
verwacht hoog   src/utils/ah/client.js
verwacht hoog   worker/ah-proxy.js
verwacht hoog   vite.config.js
verwacht hoog   .github/workflows/ci.yml
verwacht hoog   .githooks/pre-commit
verwacht hoog   README.md src/db/db.js
verwacht middel src/pages/DashboardPage.jsx
verwacht middel src/utils/balanceSomethingElse.jsx
verwacht middel tests/unit/claims.test.mjs
verwacht middel package-lock.json
verwacht middel eslint.config.js
verwacht middel docs/VAKANTIES.md src/App.jsx
verwacht laag   README.md
verwacht laag   docs/VAKANTIES.md REVIEW.md
verwacht laag   legacy/oud.js

exit $fout
