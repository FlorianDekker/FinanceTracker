// Spaarpercentage: maandpercentage, gewogen periodepercentage en het
// voortschrijdend gemiddelde — zonder database.
import assert from 'node:assert/strict'

const SRC = new URL('../../src', import.meta.url).href
const S = await import(`${SRC}/utils/savings.js`)

let pass = 0, fail = 0
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  ', name) }
  catch (e) { fail++; console.log('  FOUT', name, '\n       ', e.message) }
}

const rij = (month, income, expenses) => ({ year: 2026, month, income, expenses })

t('maandpercentage: null zonder inkomen, negatief kan', () => {
  assert.equal(S.monthRate(rij(1, 0, 500)), null)
  assert.equal(S.monthRate(rij(2, 2000, 1500)), 0.25)
  assert.equal(S.monthRate(rij(3, 1000, 1200)), -0.2)
  assert.equal(S.pct(S.monthRate(rij(1, 0, 500))), null)
  assert.equal(S.pct(0.256), 26)
})

t('periodepercentage is gewogen: 2000/6000, niet het gemiddelde van 50% en 25%', () => {
  const rows = [rij(1, 2000, 1000), rij(3, 4000, 3000)]
  const p = S.periodSavings(rows, { lopend: '2026-11' })
  assert.equal(p.income, 6000)
  assert.equal(p.expenses, 4000)
  assert.equal(p.saved, 2000)
  assert.equal(S.pct(p.rate), 33)
})

t('review: een AFGESLOTEN maand zonder inkomen telt gewoon mee', () => {
  // nov €6.000 in / €2.000 uit, dec €0 in / €2.000 uit. In januari kijkend is
  // december voorbij: die €2.000 ging echt van het spaargeld af.
  const rows = [{ year: 2025, month: 11, income: 6000, expenses: 2000 }, { year: 2025, month: 12, income: 0, expenses: 2000 }]
  const p = S.periodSavings(rows, { lopend: '2026-01' })
  assert.equal(p.saved, 2000, 'niet €4.000')
  assert.equal(S.pct(p.rate), 33, 'niet 67%')
  assert.equal(p.months, 2)
  assert.equal(p.monthsWithIncome, 1)
})

t('alleen de LOPENDE maand zonder salaris blijft buiten beschouwing', () => {
  const rows = [{ year: 2025, month: 11, income: 6000, expenses: 2000 }, { year: 2025, month: 12, income: 0, expenses: 2000 }]
  const p = S.periodSavings(rows, { lopend: '2025-12' })
  assert.equal(p.saved, 4000, 'in december zelf is het salaris er nog niet')
  assert.equal(S.pct(p.rate), 67)
  assert.equal(p.months, 1)
  // Zodra het salaris binnen is, telt de lopende maand wél mee.
  const q = S.periodSavings([{ year: 2025, month: 12, income: 3000, expenses: 2000 }], { lopend: '2025-12' })
  assert.equal(q.saved, 1000)
  assert.equal(S.isPendingMonth({ year: 2025, month: 12, income: 0 }, '2025-12'), true)
  assert.equal(S.isPendingMonth({ year: 2025, month: 11, income: 0 }, '2025-12'), false)
})

t('periodepercentage: null zonder enig inkomen', () => {
  assert.equal(S.periodSavings([rij(1, 0, 100)], { lopend: '2026-11' }).rate, null)
  assert.equal(S.periodSavings([]).rate, null)
})

t('voortschrijdend gemiddelde kijkt n rijen terug; lopende maand zonder salaris telt niet', () => {
  const rows = [rij(1, 1000, 500), rij(2, 1000, 900), rij(3, 1000, 700), rij(4, 0, 300)]
  const r = S.rollingRates(rows, 2, { lopend: '2026-04' }).map(S.pct)
  assert.deepEqual(r, [50, 30, 20, 30], 'april is lopend en zonder inkomen: gemiddelde van alleen maart')
  const later = S.rollingRates(rows, 2, { lopend: '2026-06' }).map(S.pct)
  assert.deepEqual(later, [50, 30, 20, 0], 'april afgesloten: (1000 - 1000) / 1000')
})

console.log(`\n${pass} ok, ${fail} fout`)
process.exit(fail ? 1 : 0)
