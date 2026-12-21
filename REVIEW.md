# Review

FinanceTracker heeft één ontwikkelaar. De review komt daarom van een agent met een schone context,
en het risico van de wijziging bepaalt hoe grondig die is. Een wijziging valt in het hoogste niveau
waarvan ze een pad raakt.

## Risiconiveaus

| Risico | Paden | Review vóór de merge |
|---|---|---|
| Hoog | `src/db/`, `src/utils/backup.js`, `importHelpers.js`, `parsers.js`, `parsers/`, `balance.js`, `balanceChain.js`, `healthCheck.js`, `src/utils/ah/`, `worker/`, `public/sw-share.js`, `vite.config.js`, `.github/`, `.githooks/` | Review met Opus op de pull request. Florian leest elke bevinding. Vóór de deploy een back-up uit de app, daarna uitproberen op de telefoon. |
| Middel | de rest van `src/`, `tests/`, `public/`, `package.json`, `package-lock.json`, configuratie | Review met Opus op de pull request. |
| Laag | `docs/`, `legacy/`, `*.md` | Geen review; de tests volstaan. |

Elke pull request krijgt automatisch een label met het niveau (`risico: hoog`, `risico: middel` of
`risico: laag`), ook als concept. De paden staan op één plek: `.github/risico.sh`, gecontroleerd door
`tests/risico.test.sh`. De review zelf start als de pull request geen concept meer is, of opnieuw met
het label `review-opnieuw`.

Waarom deze paden hoog zijn: alle gegevens staan alleen in de browser op één toestel. Een fout in het
schema, de back-up of de import kost data of verschuift bedragen zonder dat het opvalt, en een fout in
de service worker of de build bereikt de telefoon vanzelf bij de volgende update.

## Waar een reviewer op let

- **Database:** een schemawijziging in `src/db/db.js` heeft een nieuwe versie met een migratie nodig,
  en een back-up van de vorige versie moet nog terug te zetten zijn.
- **Bedragen:** geld gaat in centen of wordt afgerond bij het vergelijken. Let op het teken (af of
  bij), komma tegenover punt, en bedragen die stil `NaN` of 0 worden.
- **Import:** een regel mag niet dubbel binnenkomen en niet stil wegvallen. Ontdubbelen gaat per
  rekening en per aantal; een bestaande regel houdt zijn categorie en omschrijving.
- **Saldo:** blijft de ketencontrole (`balanceChain.js`) kloppen met wat de wijziging opslaat?
- **Stille fouten:** een `catch` zonder melding aan de gebruiker in een pad dat data schrijft is een
  bevinding.
- **AH-koppeling:** de logintokens staan alleen in `ahTokens` (geheim, niet in back-ups) en gaan
  alleen naar het ingestelde doorgeefluik. Geen token in een logregel, foutmelding of URL.
- **Privacy:** de repo is openbaar. Geen echte transacties, namen, rekeningnummers of sleutels in
  code, tests, voorbeelden of logregels.
- **Tests:** de unit-tests dekken de rekenlogica en de database, niet de schermen. Zeg erbij wat ze
  niet afdekken.

## Poorten

- Voor elke commit: `.githooks/pre-commit` (aanzetten met `git config core.hooksPath .githooks`):
  de repo-scan, en bij code ook lint en unit-tests.
- Op elke pull request: `.github/workflows/ci.yml` (lint, unit-tests, repo-scan, build, actionlint
  op de workflows en de test op de risiconiveaus).
- Voor elke deploy: `npm run deploy` weigert bij rode lint, tests of repo-scan.
- Niet geautomatiseerd: de e2e-tests (`npm run test:e2e`) en de proef op de telefoon.

## Eenmalig instellen

De review draait op een Claude-abonnement. Zet het token als geheim op de repo:

```
claude setup-token
gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo FlorianDekker/FinanceTracker
```

Het token is een jaar geldig. Zonder dit geheim faalt de workflow Review; de overige controles
draaien gewoon.
