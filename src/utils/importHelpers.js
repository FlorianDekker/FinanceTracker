import { db } from '../db/db'
import { bulkAddTransactions } from '../hooks/useTransactions'
import { bulkRecordEvents } from './merchantLearning'
import { normalizeAccount } from './ownTransfers'

// Build dedup key for a transaction.
// Zonder `note` blijft de sleutel identiek aan de oude vorm (bankimport);
// backup/restore geeft de omschrijving wel mee, zodat twee losse betalingen van
// hetzelfde bedrag op dezelfde dag niet ten onrechte als duplicaat gelden.
export function dedupKey(date, amount, type, note) {
  const base = `${date}|${amount}|${type}`
  return note === undefined ? base : `${base}|${note}`
}

/**
 * Splitst geïmporteerde rijen in nieuw en al-aanwezig. Puur, zonder Dexie.
 *
 * Sleutel is datum + bedrag + type, maar er wordt geteld: staan er N rijen
 * met een sleutel in het bestand en M in de database, dan zijn er hooguit
 * min(N, M) duplicaat; de rest is echt nieuw (twee koffies van €3,50 op één
 * dag). Bovendien moet de rekening passen:
 *  - een bestaande transactie mét rekening matcht alleen een nieuwe rij met
 *    dezelfde rekening (genormaliseerd) of een rij zonder rekening;
 *  - een bestaande transactie zónder rekening (handmatig ingevoerd) matcht
 *    elke rij: "eerst handmatig ingevoerd, later geïmporteerd".
 * Volgorde van koppelen: eerst gelijke rekening, dan handmatige, en rijen
 * zonder rekening als laatste (die kunnen met alles), zodat zo veel mogelijk
 * echte duplicaten gevonden worden.
 *
 * @param parsed   rijen uit het bestand ({ date, amount, type, account? })
 * @param existing transacties uit de database ({ date, amount, type, account? })
 * @returns {{ fresh: object[], duplicates: object[] }} beide in bestandsvolgorde
 */
export function splitDuplicates(parsed, existing) {
  const pool = new Map()   // sleutel → bestaande rekeningen (null = handmatig) die nog vrij zijn
  for (const tx of existing ?? []) {
    const key = dedupKey(tx.date, tx.amount, tx.type)
    if (!pool.has(key)) pool.set(key, [])
    pool.get(key).push(normalizeAccount(tx.account))
  }

  const rows = (parsed ?? []).map(tx => ({ tx, key: dedupKey(tx.date, tx.amount, tx.type), account: normalizeAccount(tx.account) }))
  const dubbel = new Set()
  const koppel = (row, past) => {
    const vrij = pool.get(row.key)
    const i = vrij ? vrij.findIndex(past) : -1
    if (i < 0) return
    vrij.splice(i, 1)
    dubbel.add(row)
  }
  // 1. zelfde rekening, 2. rij met rekening tegen een handmatige transactie,
  // 3. rij zonder rekening tegen wat er over is (liefst handmatig).
  for (const row of rows) if (row.account) koppel(row, a => a === row.account)
  for (const row of rows) if (row.account && !dubbel.has(row)) koppel(row, a => a === null)
  for (const row of rows) {
    if (row.account || dubbel.has(row)) continue
    koppel(row, a => a === null)
    if (!dubbel.has(row)) koppel(row, () => true)
  }

  return {
    fresh: rows.filter(r => !dubbel.has(r)).map(r => r.tx),
    duplicates: rows.filter(r => dubbel.has(r)).map(r => r.tx),
  }
}

/**
 * Alle transacties, voor splitDuplicates en voor de rekeningen (IBAN's,
 * "Revolut Current", …) die de app al van jou kent; zie ownTransfers.js.
 */
export function getExistingTransactions() {
  return db.transactions.toArray()
}

/**
 * Slaat een beoordeelde import op: transacties én leergeschiedenis in één
 * Dexie-transactie, zodat een fout halverwege niet de helft achterlaat.
 * @param txs      rijen zoals ze de database in gaan (zonder reviewvelden)
 * @param reviewed dezelfde rijen mét reviewvelden (merchant, remi,
 *                 _originalCategory) — daar leert bulkRecordEvents van
 * @returns ids van de nieuwe transacties, in dezelfde volgorde als `txs`
 */
export function saveImport(txs, reviewed) {
  return db.transaction('rw', db.transactions, db.merchantHistory, async () => {
    const ids = await bulkAddTransactions(txs)
    await bulkRecordEvents(reviewed)
    return ids
  })
}

// Serialize all transactions back to CSV
export async function exportToCsv() {
  const txs = await db.transactions.orderBy('date').toArray()
  const header = 'date,amount,type,category,subcategory,note\n'
  const rows = txs.map(t => {
    const note = String(t.note ?? '').replace(/"/g, '""')
    return `${t.date},${t.amount},${t.type},${t.category},${t.subcategory},"${note}"`
  })
  return header + rows.join('\n')
}
