// Samenvoegen van een backup telt per sleutel: twee identieke transacties in
// één backup zijn twee echte betalingen en blijven er twee, en verwijzingen
// naar de tweede (hier: een Splitser-regel) gaan niet verloren.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
const SRC = new URL('../../src', import.meta.url).href
const { db } = await import(`${SRC}/db/db.js`)
const B = await import(`${SRC}/utils/backup.js`)

let pass = 0, fail = 0
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  ', name) }
  catch (e) { fail++; console.log('  FOUT', name, '\n       ', e.stack ?? e.message) }
}

await db.open()

const koffie = { date: '2026-09-10', amount: 3.5, type: 'debit', category: 'uit_eten', subcategory: '', note: 'Koffiebar Fictief' }

const backup = () => ({
  app: 'FinanceTracker',
  schemaVersion: db.verno,
  tables: {
    trips: [{ id: 7, name: 'Gent', from: '2026-09-09', to: '2026-09-11', countries: ['BEL'], note: '', createdAt: 1, splitser: null }],
    transactions: [
      { id: 3, ...koffie, tripId: 7 },
      { id: 4, ...koffie, tripId: 7 },
    ],
    tripItems: [
      { id: 5, tripId: 7, date: '2026-09-10', description: 'Tweede koffie', amount: 3.5, payer: 'Florian', participants: [], myShare: 3.5, category: 'uit_eten', subcategory: '', matchedTxIds: [4], source: 'splitser' },
    ],
  },
})

await t('twee identieke transacties in één backup worden er twee', async () => {
  const r = await B.restoreBackup(backup(), { mode: 'merge' })
  assert.equal(r.stats.transactions.added, 2)
  assert.equal(r.stats.transactions.skipped, 0)
  assert.equal(await db.transactions.count(), 2)
})

await t('de verwijzing naar de tweede transactie gaat mee', async () => {
  const [item] = await db.tripItems.toArray()
  assert.equal(item.matchedTxIds.length, 1, 'verwijzing niet weggevallen')
  const tx = await db.transactions.get(item.matchedTxIds[0])
  assert.ok(tx, 'wijst naar een bestaande transactie')
  assert.equal(tx.note, koffie.note)
})

await t('nog een keer samenvoegen voegt niets toe (N = M)', async () => {
  const r = await B.restoreBackup(backup(), { mode: 'merge' })
  assert.equal(r.stats.transactions.added, 0)
  assert.equal(r.stats.transactions.skipped, 2)
  assert.equal(await db.transactions.count(), 2)
  assert.equal(await db.tripItems.count(), 1)
})

await t('één al aanwezig, twee in de backup: er komt er precies één bij', async () => {
  await db.transaction('rw', db.transactions, db.trips, db.tripItems, async () => {
    await Promise.all([db.transactions.clear(), db.trips.clear(), db.tripItems.clear()])
  })
  const bestaandId = await db.transactions.add({ ...koffie })
  const r = await B.restoreBackup(backup(), { mode: 'merge' })
  assert.equal(r.stats.transactions.added, 1)
  assert.equal(r.stats.transactions.skipped, 1)
  assert.equal(await db.transactions.count(), 2)

  // De backup-transactie 3 valt samen met de bestaande, 4 is nieuw: de
  // Splitser-regel hoort aan de nieuwe te hangen, niet aan niets.
  const [item] = await db.tripItems.toArray()
  assert.equal(item.matchedTxIds.length, 1)
  assert.notEqual(item.matchedTxIds[0], bestaandId)
  assert.ok(await db.transactions.get(item.matchedTxIds[0]))
})

await t('de batch wijst na samenvoegen naar zijn hernummerde uitbetaling; loskoppelen heropent hem', async () => {
  const { detachPayout } = await import(`${SRC}/hooks/useClaims.js`)
  const bron = () => ({
    app: 'FinanceTracker', schemaVersion: db.verno,
    tables: {
      transactions: [
        { id: 1, date: '2026-03-01', amount: 50, type: 'debit', category: 'reiskosten', subcategory: '', note: 'Trein Fictief', claimStatus: 'paid', claimBatchId: 1 },
        { id: 2, date: '2026-04-01', amount: 50, type: 'credit', category: 'salaris', subcategory: '', note: 'Werk Fictief', claimStatus: 'payout', claimBatchId: 1 },
      ],
      claimBatches: [{ id: 1, name: 'Fictief', createdAt: 5, status: 'closed', expectedTotal: 50, paidTransactionId: 2, paidAmount: 50 }],
    },
  })
  for (const oudKapot of [false, true]) {
    await Promise.all([db.transactions.clear(), db.claimBatches.clear()])
    await db.transactions.bulkAdd([{ ...koffie }, { ...koffie, amount: 4 }])
    await B.restoreBackup(bron(), { mode: 'merge' })
    const payout = (await db.transactions.toArray()).find(x => x.claimStatus === 'payout')
    const [batch] = await db.claimBatches.toArray()
    assert.equal(batch.paidTransactionId, payout.id)
    // Zo zag het eruit na samenvoegen met een oudere versie van de app.
    if (oudKapot) await db.claimBatches.update(batch.id, { paidTransactionId: 99999 })
    await detachPayout(payout.id)
    assert.equal((await db.claimBatches.get(batch.id)).status, 'submitted')
  }
})

console.log(`\n${pass} geslaagd, ${fail} mislukt`)
process.exit(fail ? 1 : 0)
