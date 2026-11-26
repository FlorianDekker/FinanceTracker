// Eén definitie van uitgave/inkomen/overboeking (spending.js) en welke
// maanden afgesloten zijn — zonder database.
import assert from 'node:assert/strict'

const SRC = new URL('../../src', import.meta.url).href
const S = await import(`${SRC}/utils/spending.js`)

let pass = 0, fail = 0
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  ', name) }
  catch (e) { fail++; console.log('  FOUT', name, '\n       ', e.message) }
}

const catMap = {
  salaris: { type: 'income', role: 'income' },
  boodschappen: { type: 'expense' },
  bankoverschrijving: { type: 'transfer', role: 'transfer' },
  sparen: { type: 'transfer' },          // eigen overboekingscategorie
  voorschot: { type: 'transfer' },
  investeren: { type: 'expense' },
}
const tx = o => ({ date: '2026-09-05', type: 'debit', amount: 100, category: 'boodschappen', ...o })

t('soorten: uitgave, retour, inkomen, overboeking', () => {
  assert.equal(S.txKind(tx(), catMap), 'expense')
  assert.equal(S.txKind(tx({ type: 'credit' }), catMap), 'refund')
  assert.equal(S.txKind(tx({ type: 'credit', category: 'salaris' }), catMap), 'income')
  assert.equal(S.txKind(tx({ category: 'bankoverschrijving' }), catMap), 'transfer')
  assert.equal(S.txKind(tx({ category: 'voorschot' }), { boodschappen: { type: 'expense' } }), 'transfer', 'Voorschot ook zonder type')
  assert.equal(S.txKind(tx({ type: 'credit', category: 'onbekend' }), catMap), null)
})

t('review: een eigen overboekingscategorie "Sparen" is geen uitgave', () => {
  assert.equal(S.txKind(tx({ category: 'sparen', amount: 5000 }), catMap), 'transfer')
  assert.equal(S.isSpending(tx({ category: 'sparen' }), catMap), false)
  // De rol telt ook als het type (nog) expense is.
  assert.equal(S.txKind(tx({ category: 'x' }), { x: { type: 'expense', role: 'transfer' } }), 'transfer')
  assert.equal(S.txKind(tx({ category: 'x' }), { x: { type: 'expense' } }, 'x'), 'transfer', 'meegegeven transferKey')
})

t('declaraties: lopende tellen niet, deeldeclaratie is negatieve uitgave, uitbetaling niets', () => {
  assert.equal(S.txKind(tx({ claimStatus: 'open' }), catMap), null)
  assert.equal(S.txKind(tx({ claimStatus: 'rejected' }), catMap), 'expense')
  assert.equal(S.txKind(tx({ type: 'credit', claimStatus: 'payout', category: 'salaris' }), catMap), null)
  const deel = tx({ type: 'credit', amount: 30, claimStatus: 'submitted' })
  assert.equal(S.txKind(deel, catMap), 'refund')
  assert.equal(S.spendingAmount(deel, catMap), -30)
})

t('netto uitgaven per categorie: retour verlaagt, overboeking en inkomen vallen weg', () => {
  const som = S.sumSpending([
    tx({ amount: 200 }),
    tx({ type: 'credit', amount: 120 }),
    tx({ category: 'sparen', amount: 1000 }),
    tx({ type: 'credit', category: 'salaris', amount: 3000 }),
  ], catMap)
  assert.deepEqual([...som], [['boodschappen', 80]])
})

t('Investeren is een uitgave, alleen isInvestment markeert hem voor de spaarberekening', () => {
  const inv = tx({ category: 'investeren' })
  assert.equal(S.txKind(inv, catMap), 'expense')
  assert.equal(S.isInvestment(inv, catMap), true)
  assert.equal(S.isInvestment(tx(), catMap), false)
  assert.equal(S.isInvestment(tx({ category: 'investeren' }), { investeren: { type: 'transfer' } }), false, 'type Overboeking: gewoon transfer')
})

t('afgesloten maanden: niet de lopende, niet een half geïmporteerde eerste maand', () => {
  const dates = ['2026-03-18', '2026-03-30', '2026-04-02', '2026-05-10', '2026-06-04']
  assert.deepEqual([...S.completeMonths(dates, '2026-06-15')].sort(), ['2026-04', '2026-05'])
  const vroeg = ['2026-03-03', '2026-04-02']
  assert.deepEqual([...S.completeMonths(vroeg, '2026-06-15')].sort(), ['2026-03', '2026-04'], 'begint op de 3e: volledig')
  assert.deepEqual([...S.completeMonths([], '2026-06-15')], [])
})

t('maandreeks tussen twee maanden, over de jaargrens', () => {
  assert.deepEqual(S.monthRange('2025-11', '2026-02'), ['2025-11', '2025-12', '2026-01', '2026-02'])
  assert.deepEqual(S.monthRange('2026-03', '2026-02'), [])
})

console.log(`\n${pass} ok, ${fail} fout`)
process.exit(fail ? 1 : 0)
