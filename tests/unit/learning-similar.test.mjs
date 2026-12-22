// Leren van categorieën: "vergelijkbare winkel" voor namen van meer woorden,
// de historie één keer per import laden, en terugkerend op transactiedatum.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
const SRC = new URL('../../src', import.meta.url).href
const { db } = await import(`${SRC}/db/db.js`)
const L = await import(`${SRC}/utils/merchantLearning.js`)

let pass = 0, fail = 0
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  ', name) }
  catch (e) { fail++; console.log('  FOUT', name, '\n       ', e.stack ?? e.message) }
}

await db.open()
const leeg = () => db.merchantHistory.clear()

/* ── vergelijkbare winkel ─────────────────────────────────────────── */

await t('nieuwe events bewaren de woorden van de naam en de transactiedatum', async () => {
  await leeg()
  await L.recordEvent('Albert Heijn 1234', 'boodschappen', 'supermarkt', 30, 'debit', null, null, { date: '2026-08-14' })
  const [ev] = await db.merchantHistory.toArray()
  assert.deepEqual(ev.tokens, ['albert', 'heijn', '1234'])
  assert.equal(ev.txDate, '2026-08-14')
  assert.equal(ev.dayOfMonth, 14)
})

await t('zonder datum: geen txDate, wel tokens (bestaande aanroepers)', async () => {
  await leeg()
  await L.recordEvent('Albert Heijn 1234', 'boodschappen', '', 30, 'debit', null, null)
  const [ev] = await db.merchantHistory.toArray()
  assert.equal('txDate' in ev, false)
  assert.ok(Array.isArray(ev.tokens))
})

await t('4× "Albert Heijn 1234" geleerd → "Albert Heijn Utrecht" is vergelijkbaar (was null)', async () => {
  await leeg()
  for (let i = 0; i < 4; i++) await L.recordEvent('Albert Heijn 1234', 'boodschappen', 'supermarkt', 30, 'debit', null, null)
  const p = await L.predictCategory('Albert Heijn Utrecht', 28, 'debit', '')
  assert.ok(p, 'een voorspelling')
  assert.equal(p.source, 'similar')
  assert.equal(p.cat, 'boodschappen')
  assert.ok(p.confidence <= 0.6, 'vergelijkbaar blijft afgetopt')
})

await t('oude events zonder tokens: benadering via de aaneengeschreven sleutel', async () => {
  await leeg()
  for (let i = 0; i < 4; i++) {
    await db.merchantHistory.add({
      merchantKey: 'albertheijn1234', baseKey: 'albertheijn', category: 'boodschappen', subcategory: '',
      amount: 30, dayOfMonth: 1, type: 'debit', remiTokens: [], wasCorrection: false, previousCategory: '',
      timestamp: Date.now() - i * 1000,
    })
  }
  const p = await L.predictCategory('Albert Heijn Utrecht', 28, 'debit', '')
  assert.equal(p?.source, 'similar')
  assert.equal(p?.cat, 'boodschappen')
  assert.equal(await L.predictCategory('Utrecht Centraal', 28, 'debit', ''), null, 'geen gedeelde woorden → niets')
})

await t('knownTokens: benadering deelt alleen woorden van 3+ tekens en houdt de rest apart', () => {
  assert.deepEqual(L.knownTokens({ baseKey: 'albertheijn' }, ['albert', 'heijn', 'utrecht']), ['albert', 'heijn'])
  assert.deepEqual(L.knownTokens({ baseKey: 'jumbocity' }, ['jumbo']), ['jumbo', 'city'])
  assert.deepEqual(L.knownTokens({ baseKey: 'kruidvat' }, ['ns']), ['kruidvat'], 'korte woorden matchen niet als losse letters')
  assert.deepEqual(L.knownTokens({ tokens: ['albert', 'heijn', '1234'] }, ['x']), ['albert', 'heijn'])
})

/* ── historie één keer per import ─────────────────────────────────── */

await t('withRecentHistory laadt de historie één keer voor alle onbekende rijen', async () => {
  await leeg()
  await L.recordEvent('Albert Heijn 1234', 'boodschappen', '', 30, 'debit', null, null)
  const tabel = db.merchantHistory
  const orig = tabel.orderBy
  let geladen = 0
  tabel.orderBy = function (...args) { geladen++; return orig.apply(this, args) }
  try {
    const namen = ['Albert Heijn Utrecht', 'Albert Heijn Zeist', 'Onbekend Een', 'Onbekend Twee', 'Onbekend Drie']
    await Promise.all(namen.map(n => L.predictCategory(n, 10, 'debit', '')))
    assert.equal(geladen, 5, 'zonder snapshot: elke onbekende rij laadt opnieuw')

    geladen = 0
    const r = await L.withRecentHistory(() => Promise.all(namen.map(n => L.predictCategory(n, 10, 'debit', ''))))
    assert.equal(geladen, 1, 'met snapshot: één keer')
    assert.equal(r[0]?.cat, 'boodschappen', 'de snapshot levert dezelfde voorspelling')

    geladen = 0
    await L.predictCategory('Onbekend Vier', 10, 'debit', '')
    assert.equal(geladen, 1, 'na afloop is de snapshot weer los')
  } finally {
    tabel.orderBy = orig
  }
})

/* ── terugkerend op transactiedatum ───────────────────────────────── */

await t('drie maanden historie in één import wordt terugkerend (transactiedatum telt)', async () => {
  await leeg()
  await L.bulkRecordEvents([
    { merchant: 'Streamingdienst Fictief', category: 'abonnementen', subcategory: 'streaming', amount: 13.99, type: 'debit', date: '2026-07-03' },
    { merchant: 'Streamingdienst Fictief', category: 'abonnementen', subcategory: 'streaming', amount: 13.99, type: 'debit', date: '2026-08-03' },
    { merchant: 'Streamingdienst Fictief', category: 'abonnementen', subcategory: 'streaming', amount: 13.99, type: 'debit', date: '2026-09-03' },
  ])
  const evs = await db.merchantHistory.toArray()
  assert.deepEqual(evs.map(e => e.txDate), ['2026-07-03', '2026-08-03', '2026-09-03'])
  const p = await L.predictCategory('Streamingdienst Fictief', 13.99, 'debit', '')
  assert.equal(p.source, 'recurring')
  assert.equal(p.isRecurring, true)
})

await t('alles in dezelfde maand is (nog) niet terugkerend', async () => {
  await leeg()
  await L.bulkRecordEvents([
    { merchant: 'Bakker Fictief', category: 'boodschappen', subcategory: '', amount: 4, type: 'debit', date: '2026-09-03' },
    { merchant: 'Bakker Fictief', category: 'boodschappen', subcategory: '', amount: 4, type: 'debit', date: '2026-09-10' },
  ])
  const p = await L.predictCategory('Bakker Fictief', 4, 'debit', '')
  assert.notEqual(p?.source, 'recurring')
})

/* ── terugkerend: de laatste keuze wint ───────────────────────────── */

const sport = (category, date, van, type = 'debit') => ({
  merchant: 'Sportclub Fictief', category, subcategory: '', amount: 25, type, date,
  ...(van ? { _originalCategory: van } : {}),
})

await t('na correcties wint de nieuwe categorie, niet de oudste', async () => {
  await leeg()
  await L.bulkRecordEvents([sport('hobbys', '2026-01-03'), sport('hobbys', '2026-02-03')])
  await L.bulkRecordEvents([sport('abonnementen', '2026-03-03', 'hobbys'), sport('abonnementen', '2026-04-03', 'hobbys')])
  const p = await L.predictCategory('Sportclub Fictief', 25, 'debit', '')
  assert.equal(p.cat, 'abonnementen')
  assert.equal(p.source, 'recurring')
})

await t('één correctie haalt de zekerheid van de oude categorie weg', async () => {
  await leeg()
  await L.bulkRecordEvents([sport('hobbys', '2026-01-03'), sport('hobbys', '2026-02-03')])
  await L.bulkRecordEvents([sport('abonnementen', '2026-03-03', 'hobbys')])
  const p = await L.predictCategory('Sportclub Fictief', 25, 'debit', '')
  assert.notEqual(p.source, 'recurring')
  assert.ok(p.confidence < 0.98)
})

await t('terugbetalingen maken een afschrijving niet terugkerend', async () => {
  await leeg()
  await L.bulkRecordEvents([sport('hobbys', '2026-01-03', null, 'credit'), sport('hobbys', '2026-02-03', null, 'credit')])
  assert.notEqual((await L.predictCategory('Sportclub Fictief', 25, 'debit', '')).source, 'recurring')
})

console.log(`\n${pass} geslaagd, ${fail} mislukt`)
process.exit(fail ? 1 : 0)
