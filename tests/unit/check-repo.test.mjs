// De repo-scan (tests/check-repo.mjs) moet de bekende vormen van een lek vangen en de
// testdata met rust laten. De voorbeelden hieronder worden pas tijdens de test samengesteld,
// zodat dit bestand zelf niet door de scan valt.
import assert from 'node:assert/strict'
import { ibanGeldig, scanTekst, VERBODEN_NAAM } from '../check-repo.mjs'

let pass = 0, fail = 0
function t(naam, fn) {
  try { fn(); pass++; console.log(`  ok ${naam}`) }
  catch (e) { fail++; console.log(`  FAIL ${naam}\n    ${e.message}`) }
}

// Het bekende voorbeeldnummer uit de IBAN-documentatie, in stukken zodat het hier niet als geheel staat.
const VOORBEELD_IBAN = ['NL91', 'ABNA', '0417', '1643', '00'].join('')

t('een IBAN dat de controle doorstaat is geldig, testnummers niet', () => {
  assert.equal(ibanGeldig(VOORBEELD_IBAN), true)
  assert.equal(ibanGeldig('NL01TEST0123456789'), false)
  assert.equal(ibanGeldig('NL91RABO0300065432'), false)
})

t('een geldig rekeningnummer in een bestand is een bevinding, met het regelnummer', () => {
  const uit = scanTekst('test.mjs', `regel een\nrekening ${VOORBEELD_IBAN}\n`)
  assert.equal(uit.length, 1)
  assert.match(uit[0], /^test\.mjs:2 /)
  assert.ok(!uit[0].includes(VOORBEELD_IBAN), 'de waarde zelf staat niet in de melding')
})

t('testnummers en gewone code geven geen bevinding', () => {
  assert.deepEqual(scanTekst('a.js', 'const iban = "NL01TEST0123456789"\nconst sk = "sk-kort"\n'), [])
})

t('tokens en sleutels worden herkend', () => {
  const lang = 'a1B2c3D4e5'.repeat(4)
  assert.equal(scanTekst('a.js', `x = "${'ghp' + '_' + lang}"`).length, 1)
  assert.equal(scanTekst('a.js', `x = "${'sk-ant' + '-' + lang}"`).length, 1)
  // Nieuwere OpenAI-sleutels hebben streepjes en liggende streepjes in het lange deel.
  assert.equal(scanTekst('a.js', `x = "${'sk-proj' + '-' + lang.slice(0, 30) + '-' + lang.slice(0, 30) + '_c_c'}"`).length, 1)
  assert.equal(scanTekst('a.js', `${'-----BEGIN'} RSA PRIVATE KEY-----`).length, 1)
})

t('back-ups, bankexports en sleutelbestanden mogen niet gevolgd worden', () => {
  for (const naam of ['financetracker-backup-2026-11-30.json', 'data/Transactions2026.csv', '.env', '.env.local', 'together.key', 'sub/id_rsa', 'tokens.json', 'ah-tokens.json', 'worker/.ah-tokens.json', 'tokens.local.json', 'mijn-token.json', 'worker/.dev.vars'])
    assert.ok(VERBODEN_NAAM.test(naam), naam)
  for (const naam of ['package.json', 'src/utils/backup.js', 'docs/voorbeelden/splitser-brugge.txt', 'tests/unit/key.test.mjs', 'src/utils/tokenizer.js', 'tokens.md'])
    assert.ok(!VERBODEN_NAAM.test(naam), naam)
})

console.log(`\n${pass} geslaagd, ${fail} mislukt`)
if (fail) process.exit(1)
