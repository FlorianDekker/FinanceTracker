// Importeren: welke rijen zijn echt al in de app (splitDuplicates), en
// opslaan van transacties + leergeschiedenis in één keer (saveImport).
// Alle bedragen, namen en IBAN's zijn verzonnen.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
const SRC = new URL('../../src', import.meta.url).href
const { db } = await import(`${SRC}/db/db.js`)
const { splitDuplicates, saveImport } = await import(`${SRC}/utils/importHelpers.js`)

let pass = 0, fail = 0
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  ', name) }
  catch (e) { fail++; console.log('  FOUT', name, '\n       ', e.stack ?? e.message) }
}

const ABN = 'NL01TEST0123456789'
const REV = 'Revolut Current'
const rij = (merchant, account, extra = {}) => ({ date: '2026-09-10', amount: 10, type: 'debit', merchant, ...(account ? { account } : {}), ...extra })
const namen = rows => rows.map(r => r.merchant)

/* ── splitDuplicates ──────────────────────────────────────────────── */

await t('€10 bij ABN staat er al: dezelfde €10 bij Revolut is nieuw (viel weg)', () => {
  const { fresh, duplicates } = splitDuplicates([rij('Bakker', ABN), rij('Kapper', REV)], [rij('Bakker', ABN)])
  assert.deepEqual(namen(duplicates), ['Bakker'])
  assert.deepEqual(namen(fresh), ['Kapper'])
})

await t('tellen per sleutel: 3 in het bestand, 1 in de app → 2 nieuw', () => {
  const file = [rij('Koffie 1', ABN), rij('Koffie 2', ABN), rij('Koffie 3', ABN)]
  const { fresh, duplicates } = splitDuplicates(file, [rij('Koffie', ABN)])
  assert.equal(duplicates.length, 1)
  assert.deepEqual(namen(fresh), ['Koffie 2', 'Koffie 3'], 'de eerste valt samen, de rest blijft in bestandsvolgorde')
})

await t('zelfde bestand twee keer importeren: alles duplicaat', () => {
  const file = [rij('Koffie 1', ABN), rij('Koffie 2', ABN)]
  const { fresh, duplicates } = splitDuplicates(file, file)
  assert.equal(fresh.length, 0)
  assert.equal(duplicates.length, 2)
})

await t('handmatig ingevoerd (geen rekening), later geïmporteerd: duplicaat', () => {
  const { fresh, duplicates } = splitDuplicates([rij('Bakker', ABN)], [{ date: '2026-09-10', amount: 10, type: 'debit', note: 'bakker' }])
  assert.equal(fresh.length, 0)
  assert.equal(duplicates.length, 1)
})

await t('bestaande met rekening matcht geen andere rekening, wel een rij zonder rekening', () => {
  assert.equal(splitDuplicates([rij('X', REV)], [rij('X', ABN)]).fresh.length, 1)
  assert.equal(splitDuplicates([rij('X')], [rij('X', ABN)]).duplicates.length, 1)
})

await t('rekeningen worden genormaliseerd (spaties, hoofdletters)', () => {
  const { duplicates } = splitDuplicates([rij('X', 'nl01test0123456789')], [rij('X', 'NL01 TEST 0123 4567 89')])
  assert.equal(duplicates.length, 1)
})

await t('andere datum, bedrag of richting is nooit duplicaat', () => {
  const bestaand = [rij('X', ABN)]
  assert.equal(splitDuplicates([rij('X', ABN, { date: '2026-09-11' })], bestaand).fresh.length, 1)
  assert.equal(splitDuplicates([rij('X', ABN, { amount: 10.01 })], bestaand).fresh.length, 1)
  assert.equal(splitDuplicates([rij('X', ABN, { type: 'credit' })], bestaand).fresh.length, 1)
})

await t('rijen zonder rekening koppelen als laatste, zodat er niets onnodig nieuw wordt', () => {
  // App: één handmatige en één ABN-transactie. Bestand: eerst een rij zonder
  // rekening, dan een Revolut-rij. De Revolut-rij kan alleen de handmatige
  // hebben; de rij zonder rekening neemt dan de ABN-transactie.
  const { fresh, duplicates } = splitDuplicates([rij('Zonder'), rij('Rev', REV)], [rij('Hand'), rij('Abn', ABN)])
  assert.equal(fresh.length, 0)
  assert.deepEqual(namen(duplicates), ['Zonder', 'Rev'], 'bestandsvolgorde blijft')
})

await t('lege invoer', () => {
  assert.deepEqual(splitDuplicates([], []), { fresh: [], duplicates: [] })
  assert.equal(splitDuplicates([rij('X', ABN)], []).fresh.length, 1)
})

/* ── saveImport ───────────────────────────────────────────────────── */

await db.open()

const reviewed = [
  { date: '2026-09-01', amount: 30, type: 'debit', category: 'boodschappen', subcategory: '', note: 'Albert Heijn 1234', merchant: 'Albert Heijn 1234', remi: '', _originalCategory: 'boodschappen', _rid: 0 },
  // In de review aangepast: was 'overige_kosten', werd 'uit_eten'.
  { date: '2026-09-02', amount: 12, type: 'debit', category: 'uit_eten', subcategory: '', note: 'Snackbar Fictief', merchant: 'Snackbar Fictief', remi: '', _originalCategory: 'overige_kosten', _rid: 1 },
]
// Zoals stripReviewFields in ImportPage: reviewvelden gaan niet de database in.
const strip = tx => {
  const out = { ...tx }
  for (const veld of ['merchant', 'remi', '_originalCategory', '_rid']) delete out[veld]
  return out
}

await t('saveImport slaat transacties en per rij precies één leer-event op', async () => {
  const ids = await saveImport(reviewed.map(strip), reviewed)
  assert.equal(ids.length, 2)
  assert.equal(await db.transactions.count(), 2)
  const evs = await db.merchantHistory.toArray()
  assert.equal(evs.length, 2, 'een gecorrigeerde rij telt één keer, niet twee')
  const snack = evs.find(e => e.baseKey === 'snackbarfictief')
  assert.equal(snack.category, 'uit_eten')
  assert.equal(snack.wasCorrection, true)
  assert.equal(snack.previousCategory, 'overige_kosten')
  assert.equal(snack.txDate, '2026-09-02')
  const tx = await db.transactions.get(ids[1])
  assert.equal('merchant' in tx, false, 'reviewvelden gaan niet de database in')
  assert.ok(tx.importedAt > 0)
})

await t('saveImport is één transactie: faalt het leren, dan staan er ook geen transacties', async () => {
  await db.transactions.clear()
  await db.merchantHistory.clear()
  const tabel = db.merchantHistory
  const orig = tabel.bulkAdd
  tabel.bulkAdd = () => Promise.reject(new Error('schijf vol (test)'))
  try {
    await assert.rejects(() => saveImport(reviewed.map(strip), reviewed), /schijf vol/)
  } finally {
    tabel.bulkAdd = orig
  }
  assert.equal(await db.transactions.count(), 0, 'teruggedraaid')
  assert.equal(await db.merchantHistory.count(), 0)
})

console.log(`\n${pass} geslaagd, ${fail} mislukt`)
process.exit(fail ? 1 : 0)
