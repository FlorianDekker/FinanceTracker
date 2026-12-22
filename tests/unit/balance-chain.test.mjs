// Ketencontrole (sluiten de banksaldi op elkaar aan?) en gezondheidscheck.
// Alle bedragen, namen en rekeningnummers zijn verzonnen.
import assert from 'node:assert/strict'
const SRC = new URL('../../src', import.meta.url).href
const { balanceChains, chainForAccount, looseRows } = await import(`${SRC}/utils/balanceChain.js`)
const { healthCheck } = await import(`${SRC}/utils/healthCheck.js`)

let pass = 0, fail = 0
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  ', name) }
  catch (e) { fail++; console.log('  FOUT', name, '\n       ', e.stack ?? e.message) }
}

const ACC = 'NL01TEST0000000001'
let volg = 1
// Bouwt een sluitende reeks bankregels vanaf een beginsaldo.
function reeks(start, regels, account = ACC) {
  let saldo = Math.round(start * 100)
  return regels.map(([date, amount, type = 'debit', note = 'x']) => {
    saldo += (type === 'credit' ? 1 : -1) * Math.round(amount * 100)
    return { id: volg++, date, amount, type, note, account, balance: saldo / 100, category: 'boodschappen' }
  })
}

t('een sluitende reeks heeft geen gaten', () => {
  const txs = reeks(1000, [['2026-09-01', 12.5], ['2026-09-01', 30], ['2026-09-03', 2000, 'credit'], ['2026-09-04', 99.99]])
  const r = balanceChains(txs)
  assert.equal(r.ok, true)
  assert.equal(r.accounts.length, 1)
  assert.equal(r.accounts[0].breaks.length, 0)
  assert.equal(r.accounts[0].startBalance, 1000)
  assert.equal(r.accounts[0].endBalance, 2857.51)
  assert.equal(r.accounts[0].closedSince, '2026-09-01')
})

t('volgorde binnen een dag doet er niet toe (bestand nieuw → oud)', () => {
  const txs = reeks(500, [['2026-09-01', 10], ['2026-09-01', 20], ['2026-09-01', 5, 'credit'], ['2026-09-02', 7]])
  // id's omdraaien: zo komt een bestand binnen dat van nieuw naar oud loopt.
  const om = txs.map((tx, i) => ({ ...tx, id: 100 - i }))
  assert.equal(balanceChains(om).ok, true)
})

t('een ontbrekende bankregel geeft één gat met het juiste bedrag en de juiste periode', () => {
  const alle = reeks(1000, [['2026-09-01', 10], ['2026-09-05', 45.5], ['2026-09-09', 20], ['2026-09-12', 5]])
  const txs = alle.filter(tx => tx.amount !== 45.5)      // de regel van 5 september ontbreekt
  const r = balanceChains(txs)
  assert.equal(r.ok, false)
  assert.equal(r.openBreaks, 1)
  const gat = r.accounts[0].breaks[0]
  assert.equal(gat.from, '2026-09-01')
  assert.equal(gat.to, '2026-09-09')
  assert.equal(gat.diff, -45.5, 'er ging 45,50 af die niet in de app staat')
  assert.equal(gat.unexplained, -45.5)
  assert.equal(r.unexplained, 45.5)
  assert.equal(r.accounts[0].closedSince, '2026-09-09', 'vanaf daar sluit hij weer')
})

t('een regel zonder saldo in dezelfde periode verklaart het gat', () => {
  const alle = reeks(1000, [['2026-09-01', 10], ['2026-09-05', 45.5], ['2026-09-09', 20]])
  const txs = alle.filter(tx => tx.amount !== 45.5)
  const oud = { id: 900, date: '2026-09-05', amount: 45.5, type: 'debit', note: 'oude import', category: 'boodschappen' }
  const r = balanceChains([...txs, oud])
  assert.equal(r.ok, true, 'verklaard = geen open gat')
  assert.equal(r.accounts[0].breaks.length, 1)
  assert.equal(r.accounts[0].breaks[0].explained, true)
  assert.equal(r.accounts[0].breaks[0].looseCount, 1)
})

t('regels zonder saldo op de randdagen tellen alleen mee als ze het gat sluiten', () => {
  const alle = reeks(1000, [['2026-09-01', 10], ['2026-09-09', 30], ['2026-09-09', 20]])
  const txs = alle.filter(tx => tx.amount !== 30)
  const rand = [
    { id: 901, date: '2026-09-09', amount: 30, type: 'debit', note: 'hoort erbij' },
    { id: 902, date: '2026-09-01', amount: 8, type: 'debit', note: 'contant, niet van de bank' },
  ]
  const r = balanceChains([...txs, ...rand])
  assert.equal(r.accounts[0].breaks[0].explained, true)
})

t('een dubbele bankregel (zelfde saldo twee keer) breekt de keten', () => {
  const txs = reeks(1000, [['2026-09-01', 10], ['2026-09-02', 25], ['2026-09-03', 5]])
  const dubbel = { ...txs[1], id: 950 }
  const r = balanceChains([...txs, dubbel])
  assert.equal(r.ok, false)
  assert.equal(r.accounts[0].breaks[0].diff, 25, 'de app telt 25 te veel af')
})

t('twee rekeningen worden los van elkaar gecontroleerd', () => {
  const a = reeks(1000, [['2026-09-01', 10], ['2026-09-02', 10]], 'NL01TEST0000000001')
  const b = reeks(50, [['2026-09-01', 10], ['2026-09-04', 10]], 'Revolut Current').filter((_, i) => i !== 0)
  const r = balanceChains([...a, ...b])
  assert.equal(r.accounts.length, 2)
  assert.equal(r.ok, true, 'een rekening die later begint heeft geen gat')
})

t('een synthetische deeldeclaratie is geen bankgeld en verklaart niets', () => {
  const synth = { id: 1, date: '2026-09-05', amount: 45.5, type: 'credit', note: 'deel', category: 'boodschappen', claimStatus: 'open' }
  assert.equal(looseRows([synth]).length, 0)
  assert.deepEqual(chainForAccount('x', [], []).breaks, [])
})

/* ── gezondheidscheck ─────────────────────────────────────────────── */

const cats = [{ key: 'boodschappen', type: 'expense' }, { key: 'salaris', type: 'income' }]
const tx = (id, extra = {}) => ({ id, date: '2026-09-10', amount: 10, type: 'debit', category: 'boodschappen', note: `winkel ${id}`, ...extra })
const sleutels = lijst => lijst.map(b => b.key)

t('een schone administratie levert geen bevindingen', () => {
  assert.deepEqual(healthCheck({ transactions: [tx(1), tx(2)], categories: cats }), [])
})

t('foute bedragen, datums en categorieën', () => {
  const r = healthCheck({
    transactions: [tx(1, { amount: 0 }), tx(2, { amount: -5 }), tx(3, { amount: 12.345 }), tx(4, { date: '2026-13-40' }), tx(5, { category: 'bestaatniet' })],
    categories: cats,
  })
  assert.deepEqual(sleutels(r), ['bedrag', 'datum', 'categorie'])
  assert.equal(r[0].count, 3)
  assert.deepEqual(r[2].txIds, [5])
})

t('verweesde verwijzingen: bon, vakantie, Splitser-regel, batch', () => {
  const r = healthCheck({
    transactions: [tx(1, { receiptId: 7 }), tx(2, { tripId: 9 }), tx(3, { claimStatus: 'payout', claimBatchId: 4, type: 'credit' }), tx(4, { tripId: 1 })],
    categories: cats,
    receipts: [{ id: 8, transactionId: 99 }],
    trips: [{ id: 1 }],
    tripItems: [{ id: 1, tripId: 1, matchedTxIds: [4] }, { id: 2, tripId: 1, matchedTxIds: [2] }],
    claimBatches: [],
  })
  assert.deepEqual(sleutels(r).sort(), ['batch-wees', 'bon', 'splitser', 'vakantie'])
  assert.equal(r.find(b => b.key === 'bon').count, 2)
  assert.equal(r.find(b => b.key === 'splitser').count, 1)
})

t('ingediende batch met een verouderd totaal', () => {
  const r = healthCheck({
    transactions: [tx(1, { claimStatus: 'submitted', claimBatchId: 1, amount: 25 }), tx(2, { claimStatus: 'rejected', claimBatchId: 1, amount: 10 }),
      tx(3, { claimStatus: 'payout', claimBatchId: 2, type: 'credit' })],
    categories: cats,
    claimBatches: [{ id: 1, status: 'submitted', expectedTotal: 35 }, { id: 2, status: 'closed', expectedTotal: 999 }],
  })
  assert.deepEqual(sleutels(r), ['batch-totaal'])
  assert.equal(r[0].count, 1)
})

t('mogelijk dubbel: alleen als er een regel zonder banksaldo bij zit', () => {
  const tweeBank = [tx(1, { note: 'Koffie', balance: 100, account: ACC }), tx(2, { note: 'Koffie', balance: 90, account: ACC })]
  assert.deepEqual(healthCheck({ transactions: tweeBank, categories: cats }), [], 'twee bankregels zijn twee echte boekingen')
  const verdacht = [tx(1, { note: 'Koffie', balance: 100, account: ACC }), tx(2, { note: 'koffie ' })]
  const r = healthCheck({ transactions: verdacht, categories: cats })
  assert.deepEqual(sleutels(r), ['dubbel'])
  assert.equal(r[0].count, 1)
  assert.deepEqual(r[0].txIds, [1, 2])
})

t('afgehandelde declaratie zonder uitbetaling, en een uitbetaling op Af', () => {
  const item = tx(1, { claimStatus: 'paid', claimBatchId: 1 })
  const batch = { id: 1, status: 'closed', expectedTotal: 10, paidTransactionId: 2 }
  const r = healthCheck({ transactions: [item], categories: cats, claimBatches: [batch] })
  assert.deepEqual(sleutels(r), ['batch-betaling'])
  assert.deepEqual([r[0].count, r[0].txIds], [1, [1]])
  const goed = tx(2, { claimStatus: 'payout', claimBatchId: 1, type: 'credit' })
  assert.deepEqual(healthCheck({ transactions: [item, goed], categories: cats, claimBatches: [batch] }), [])
  assert.deepEqual(sleutels(healthCheck({ transactions: [item, { ...goed, type: 'debit' }], categories: cats, claimBatches: [batch] })), ['uitbetaling-af'])
})

console.log(`\n${pass} ok, ${fail} fout`)
process.exit(fail ? 1 : 0)
