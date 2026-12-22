// Rekenwerk achter de grafieken (utils/chartMath.js): afgesloten maanden,
// records, vergelijken over dezelfde periode, lege maanden en kleuren.
import assert from 'node:assert/strict'

const SRC = new URL('../../src', import.meta.url).href
const M = await import(`${SRC}/utils/chartMath.js`)

let pass = 0, fail = 0
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  ', name) }
  catch (e) { fail++; console.log('  FOUT', name, '\n       ', e.message) }
}

const catMap = {
  salaris: { type: 'income', role: 'income' },
  boodschappen: { type: 'expense' },
  kleding: { type: 'expense' },
  sparen: { type: 'transfer' },
}
const tx = (date, amount, o = {}) => ({ date, amount, type: 'debit', category: 'boodschappen', ...o })

t('dagstatistiek: lege maand heeft geen piekdag en geen €1', () => {
  const leeg = M.dagStatistiek(Array(30).fill(0), 5)
  assert.equal(leeg.piekDag, null)
  assert.equal(leeg.piekBedrag, 0)
  assert.equal(leeg.average, 0)
  const r = M.dagStatistiek([10, 0, 50, 0, 0, 999], 5)
  assert.equal(r.piekDag, 3)
  assert.equal(r.total, 60)
  assert.equal(r.average, 12, 'per kalenderdag: 60 / 5, ook dagen zonder uitgave')
})

t('weekdag: lege maand geeft null, eigen Sparen telt niet, lokaal geparset', () => {
  const leeg = M.weekdagTotalen([], catMap, null)
  assert.equal(leeg.duurste, null)
  assert.equal(leeg.goedkoopste, null)
  const r = M.weekdagTotalen([
    tx('2026-11-02', 40),                       // maandag
    tx('2026-11-03', 10),                       // dinsdag
    tx('2026-11-03', 4, { type: 'credit' }),    // retour op dinsdag
    tx('2026-11-04', 5000, { category: 'sparen' }),
  ], catMap, null)
  assert.equal(r.totals[0], 40, 'maandag blijft maandag')
  assert.equal(r.totals[1], 6)
  assert.equal(r.totals[2], 0, 'overboeking naar Sparen is geen uitgave')
  assert.equal(r.duurste, 0)
  assert.equal(r.goedkoopste, 1)
})

t('gemiddeld per maand: alleen afgesloten, volledige maanden', () => {
  const txs = [
    tx('2026-09-20', 999),                          // half geïmporteerde eerste maand
    tx('2026-10-02', 300), tx('2026-10-10', 100),
    tx('2026-11-03', 200),
    tx('2026-12-02', 50),                           // lopende maand
    tx('2026-11-05', 1000, { category: 'sparen' }),
  ]
  const r = M.gemiddeldPerMaand(txs, catMap, null, '2026-12-05', 2026)
  assert.equal(r.maanden, 2, 'oktober en november')
  assert.equal(r.perCat.get('boodschappen').avg, 300, '(400 + 200) / 2')
  assert.equal(r.perCat.has('sparen'), false)
  const jan = M.gemiddeldPerMaand(txs, catMap, null, '2027-01-10', 2027)
  assert.equal(jan.jaar, 2026, 'in januari: het vorige jaar')
  assert.equal(jan.maanden, 3)
})

t('trends: gemiddelde over afgesloten maanden, niet gedeeld door currentMonth + 1', () => {
  const rij = [0, 0, 300, 300, 300, 50, 0, 0, 0, 0, 0, 0]          // juni is lopend
  const totalen = [0, 0, 300, 300, 300, 50, 0, 0, 0, 0, 0, 0]
  assert.equal(M.gemiddeldeAfgesloten(rij, 5, totalen), 300, 'maart t/m mei')
  assert.equal(M.gemiddeldeAfgesloten(rij, 0, totalen), null)
})

t('records: goedkoopste maand is niet de lopende of de halve eerste maand', () => {
  const txs = [
    tx('2026-08-28', 15),
    tx('2026-09-02', 400), tx('2026-10-02', 250), tx('2026-10-03', 50, { type: 'credit' }),
    tx('2026-11-02', 20),
    tx('2026-10-15', 3000, { category: 'sparen' }),
    tx('2026-10-25', 2500, { type: 'credit', category: 'salaris' }),
  ]
  const r = M.berekenRecords(txs, catMap, null, '2026-11-10')
  assert.equal(r.goedkoopsteMaand.key, '2026-10')
  assert.equal(r.goedkoopsteMaand.amount, 200, 'retour telt mee')
  assert.equal(r.duursteMaand.key, '2026-09')
  assert.equal(r.grootste.amount, 400, 'Sparen is niet de grootste uitgave')
  assert.equal(r.meest.key, 'boodschappen')
  assert.equal(M.berekenRecords([], catMap, null, '2026-11-10'), null)
})

t('vergelijken: lopende maand t/m dezelfde dag van de vorige maand', () => {
  const txs = [
    tx('2026-10-03', 100), tx('2026-10-20', 900),
    tx('2026-11-02', 80),
  ]
  const zelfde = M.vergelijkMaanden(txs, catMap, null, { huidig: '2026-11', vorig: '2026-10', totDag: 5 })
  assert.equal(zelfde.vorig.get('boodschappen'), 100, 'niet de hele oktober (1000)')
  assert.equal(zelfde.huidig.get('boodschappen'), 80)
  const heel = M.vergelijkMaanden(txs, catMap, null, { huidig: '2026-11', vorig: '2026-10' })
  assert.equal(heel.vorig.get('boodschappen'), 1000)
  assert.equal(M.vorigeMaand('2026-01'), '2025-12')
})

t('subcategoriekleuren: altijd geldig #rrggbb, ook bij tien segmenten', () => {
  const kleuren = M.subKleuren('#FF9F0A', 10)
  assert.equal(kleuren.length, 10)
  for (const k of kleuren) assert.match(k, /^#[0-9a-f]{6}$/)
  assert.equal(new Set(kleuren).size, 10, 'allemaal verschillend')
  assert.equal(kleuren[0], '#ff9f0a', 'de eerste is de categoriekleur zelf')
  assert.match(M.subKleuren('ongeldig', 2)[1], /^#[0-9a-f]{6}$/)
})

t('per dag: retour en deeldeclaratie gaan eraf, overboeking en lopende declaratie tellen niet', () => {
  const cm = { ...catMap, voorschot: { type: 'transfer' } }
  const txs = [
    tx('2026-11-01', 100),
    tx('2026-11-01', 30, { type: 'credit' }),
    tx('2026-11-02', 40, { type: 'credit', claimStatus: 'open', synthetic: true }),
    tx('2026-11-03', 25, { claimStatus: 'open' }),
    tx('2026-11-03', 500, { category: 'sparen' }),
    tx('2026-11-03', 2000, { category: 'salaris', type: 'credit' }),
    tx('2026-11-03', 9, { category: 'bestaat_niet' }),
    tx('2026-11-04', 60, { category: 'voorschot' }),
    tx('2026-11-04', 10, { category: 'voorschot', type: 'credit' }),
  ]
  assert.deepEqual(M.uitgavenPerDag(txs, 5, cm, null), [70, -40, 0, 0, 0])
  assert.deepEqual(M.uitgavenPerDag(txs, 5, cm, null, { metVoorschot: true }), [70, -40, 0, 50, 0])
  assert.equal(M.dagBijdrage(txs[3], cm, null), null)
})

t('per subcategorie: retour gaat van de juiste subcategorie en maand af', () => {
  const cat = { key: 'boodschappen', subs: [{ key: 'ah' }, { key: 'lidl' }] }
  const r = M.subcategoriePerMaand([
    tx('2026-01-05', 50, { subcategory: 'ah' }),
    tx('2026-01-09', 20, { subcategory: 'ah', type: 'credit' }),
    tx('2026-02-01', 8),
    tx('2026-03-01', 99),                         // na de laatste maand
    tx('2026-01-01', 77, { category: 'kleding' }),
  ], cat, 2, catMap, null)
  assert.deepEqual(r, { _none: [0, 8], ah: [30, 0], lidl: [0, 0] })
})

t('subcategorieverdeling is netto en telt op tot het dashboardbedrag', () => {
  const cat = { key: 'boodschappen', subs: [{ key: 'ah', label: 'AH' }, { key: 'markt', label: 'Markt' }, { key: 'lidl', label: 'Lidl' }] }
  const txs = [
    tx('2026-05-01', 100, { subcategory: 'ah' }),
    tx('2026-05-02', 30, { subcategory: 'ah', type: 'credit' }),                             // retour
    tx('2026-05-03', 20, { subcategory: 'ah', type: 'credit', claimStatus: 'submitted' }),   // deeldeclaratie
    tx('2026-05-04', 5, { subcategory: 'markt' }),
    tx('2026-05-05', 15, { subcategory: 'markt', type: 'credit' }),                          // per saldo tegoed
    tx('2026-05-06', 8, { subcategory: 'verwijderd' }),
    tx('2026-05-07', 40, { subcategory: 'lidl', claimStatus: 'open' }),                      // telt niet mee
    tx('2026-05-08', 77, { category: 'kleding' }),
  ]
  const r = M.subcategorieVerdeling(txs, cat, catMap, null)
  assert.deepEqual(r.subs, [{ key: 'ah', label: 'AH', amount: 50 }, { key: '_none', label: 'Overig', amount: 8 }])
  assert.deepEqual(r.tegoeden, [{ key: 'markt', label: 'Markt', amount: -10 }])
  assert.equal(r.total, 48)
})

console.log(`\n${pass} ok, ${fail} fout`)
process.exit(fail ? 1 : 0)
