#!/usr/bin/env bash
# Bepaalt het risiconiveau van een pull request volgens REVIEW.md.
# Invoer: de gewijzigde bestanden, een per regel, op stdin. Uitvoer: hoog, middel of laag.
# Een wijziging valt in het hoogste niveau waarvan ze een pad raakt.
# Gebruikt door risico.yml (label op de pull request) en review.yml (naam van de reviewstap).
set -euo pipefail

bestanden=$(cat)

# Hoog: alles waar een fout data kost of bedragen verschuift zonder dat het opvalt (database,
# back-up, import en bankparsers, saldo), de service worker, en alles waarmee gebouwd,
# gepubliceerd of gecontroleerd wordt. Ook de AH-koppeling: daar gaan logintokens doorheen.
hoog='^(src/db/|src/utils/ah/|worker/|src/utils/(backup|importHelpers|balance|balanceChain|healthCheck|parsers)\.js$|src/utils/parsers/|public/sw-share\.js$|vite\.config\.js$|\.github/|\.githooks/)'
# Middel: de rest van de code, de tests en de afhankelijkheden.
middel='^(src/|tests/|public/|package(-lock)?\.json$|index\.html$|[a-z]+\.config\.js$|\.npmrc$)'

if echo "$bestanden" | grep -qE "$hoog"; then
  echo hoog
elif echo "$bestanden" | grep -qE "$middel"; then
  echo middel
else
  echo laag
fi
