// Subcategorie verwijderen in het categorieformulier: de transacties
// verliezen hem ook echt, in dezelfde Dexie-transactie.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'

const SRC = new URL('../../src', import.meta.url).href

let pass = 0, fail = 0
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  ', name) }
  catch (e) { fail++; console.log('  FOUT', name, '\n       ', e.stack ?? e.message) }
}

const { db } = await import(`${SRC}/db/db.js`)
const { buildDefaultCategoryRows } = await import(`${SRC}/constants/categories.js`)
const S = await import(`${SRC}/components/categories/saveCategory.js`)

await db.open()
await db.categories.bulkPut(buildDefaultCategoryRows())

await t('verwijderdeSubs: alleen wat er niet meer is', async () => {
  assert.deepEqual(S.verwijderdeSubs([{ key: 'a' }, { key: 'b' }], [{ key: 'a', label: 'A' }, { label: 'Nieuw' }]), ['b'])
  assert.deepEqual(S.verwijderdeSubs([], [{ key: 'a' }]), [])
})

await t('subcategorie verwijderen wist hem op de transacties van die categorie', async () => {
  const cat = await db.categories.get('boodschappen')
  const ids = await db.transactions.bulkAdd([
    { date: '2026-11-01', amount: 5, type: 'debit', category: 'boodschappen', subcategory: 'eten_onderweg', note: 'Broodje' },
    { date: '2026-11-02', amount: 50, type: 'debit', category: 'boodschappen', subcategory: 'supermarkt', note: 'AH' },
    { date: '2026-11-03', amount: 7, type: 'debit', category: 'reiskosten', subcategory: 'eten_onderweg', note: 'andere categorie' },
  ], { allKeys: true })
  const subs = cat.subs.filter(s => s.key !== 'eten_onderweg')
  const gewist = await S.saveCategoryWithSubs(cat, { label: cat.label, subs })
  assert.equal(gewist, 1)
  const [a, b, c] = await db.transactions.bulkGet(ids)
  assert.equal(a.subcategory, '', 'de transactie verliest de subcategorie')
  assert.equal(b.subcategory, 'supermarkt')
  assert.equal(c.subcategory, 'eten_onderweg', 'een andere categorie blijft ongemoeid')
  const na = await db.categories.get('boodschappen')
  assert.equal(na.subs.some(s => s.key === 'eten_onderweg'), false)
})

console.log(`\n${pass} ok, ${fail} fout`)
process.exit(fail ? 1 : 0)
