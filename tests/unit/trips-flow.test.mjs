// De hele vakantieketen op de echte database: aanmaken met transacties, een
// Splitser-settlement importeren (inclusief tweede import), de koppeling met de
// bank, de kosten en het opruimen bij verwijderen.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SRC = new URL('../../src', import.meta.url).href
const FIXTURE = new URL('../../docs/voorbeelden/splitser-parijs.txt', import.meta.url)

let pass = 0, fail = 0
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  ', name) }
  catch (e) { fail++; console.log('  FOUT', name, '\n       ', e.message) }
}

const { db } = await import(`${SRC}/db/db.js`)
const T = await import(`${SRC}/hooks/useTrips.js`)
const S = await import(`${SRC}/utils/trips/splitser.js`)
const K = await import(`${SRC}/utils/trips/costs.js`)
const { buildDefaultCategoryRows } = await import(`${SRC}/constants/categories.js`)

await db.open()
await db.categories.bulkPut(buildDefaultCategoryRows({ vakantie: 300 }))

const parsed = S.parseSplitserPdf(readFileSync(FIXTURE, 'utf8'))
// Alles in de Vakantie-bak; de echte app gebruikt hier categorizeWithLearning.
const categorize = async row => ({ category: /baguette|supermarkt|hummus|cola/i.test(row.description) ? 'boodschappen' : 'vakantie', subcategory: '' })

const pin = (date, amount, land, note) => ({
  date, amount, type: 'debit', category: 'vakantie', subcategory: '',
  note: `${note} Pasvolgnr: 01 Land: ${land}`, tripId: null,
})

const ids = await db.transactions.bulkAdd([
  pin('2026-07-13', 58.5, 'FRA', 'RESTAURANT INDIA PARIS'),
  pin('2026-07-12', 22.9, 'FRA', 'CAFE DU COIN'),
  { date: '2026-07-11', amount: 45, type: 'debit', category: 'reiskosten', subcategory: '', note: 'NS INTERNATIONAL', tripId: null },
  { date: '2026-07-15', amount: 22.97, type: 'credit', category: 'bankoverschrijving', subcategory: '', note: 'Yonathan verrekening', tripId: null, tripRole: 'settlement' },
  { date: '2026-07-13', amount: 30, type: 'debit', category: 'reiskosten', subcategory: '', note: 'TAXI WERKBEZOEK', claimStatus: 'open', tripId: null },
  { date: '2026-05-02', amount: 20, type: 'debit', category: 'boodschappen', subcategory: '', note: 'ALBERT HEIJN', tripId: null },
], { allKeys: true })
const [indiaas, cafe, trein, verrekening, declaratie, thuis] = ids

let tripId

console.log('\n--- vakantie aanmaken ---')
await t('createTrip koppelt de gekozen transacties', async () => {
  tripId = await T.createTrip({
    name: 'Parijs',
    from: '2026-07-11',
    to: '2026-07-14',
    countries: ['FRA'],
    note: 'met Dani en Yonathan',
    transactionIds: [indiaas, cafe, trein, verrekening, declaratie],
  })
  const trip = await db.trips.get(tripId)
  assert.equal(trip.name, 'Parijs')
  assert.deepEqual(trip.countries, ['FRA'])
  assert.equal(trip.splitser, null)
  const gekoppeld = await db.transactions.where('tripId').equals(tripId).toArray()
  assert.equal(gekoppeld.length, 5)
  assert.equal((await db.transactions.get(thuis)).tripId, null, 'de rest blijft ongemoeid')
})

console.log('\n--- Splitser importeren ---')
await t('16 regels erbij, met mijn aandeel en een categorie', async () => {
  const uit = await T.importSplitserRows(tripId, {
    rows: parsed.rows, myName: 'Florian', fileName: 'splitser-parijs.pdf', categorize,
  })
  assert.deepEqual(uit, { added: 16, kept: 0, removed: 0 })
  const items = await db.tripItems.where('tripId').equals(tripId).toArray()
  assert.equal(items.length, 16)
  assert.equal(K.round2(items.reduce((s, i) => s + i.myShare, 0)), 141.79)
  assert.equal(items.every(i => i.source === 'splitser'), true)
  assert.equal(items.find(i => i.description === 'Hummus').category, 'boodschappen')
  assert.equal(items.find(i => i.description === 'Avondeten indiaas').category, 'vakantie')
})
await t('het importlogboek en mijn naam staan op de vakantie', async () => {
  const trip = await db.trips.get(tripId)
  assert.equal(trip.splitser.myName, 'Florian')
  assert.equal(trip.splitser.imported.length, 1)
  assert.equal(trip.splitser.imported[0].fileName, 'splitser-parijs.pdf')
  assert.equal(trip.splitser.imported[0].rows, 16)
})
await t('regels die ik voorschoot zijn aan hun bankregel gekoppeld', async () => {
  const items = await db.tripItems.where('tripId').equals(tripId).toArray()
  assert.deepEqual(items.find(i => i.description === 'Avondeten indiaas').matchedTxIds, [indiaas])
  assert.deepEqual(items.find(i => i.description === 'Eerste dag uitgaven').matchedTxIds, [cafe])
  // Regels van Dani horen nooit bij een afschrijving van mij.
  assert.deepEqual(items.find(i => i.description === 'Eten libanees').matchedTxIds, [])
  assert.equal(items.filter(i => i.matchedTxIds.length).length, 2)
})

console.log('\n--- de cijfers ---')
await t('myCost = mijn Splitser-aandeel + de niet-gedekte bankregels', async () => {
  const items = await db.tripItems.where('tripId').equals(tripId).toArray()
  const txs = await db.transactions.where('tripId').equals(tripId).toArray()
  const c = K.tripCosts({ items, transactions: txs, from: '2026-07-11', to: '2026-07-14' })
  assert.equal(c.splitserShare, 141.79)
  assert.equal(c.bankNotCovered, 45, 'alleen de trein is niet via Splitser gelopen')
  assert.equal(c.myCost, 186.79)
  assert.equal(c.bankOut, 126.4, 'de lopende declaratie telt niet mee')
  assert.equal(c.bankIn, 22.97)
  assert.equal(c.bankNet, 103.43)
  assert.equal(c.reconcile, -83.36)
  assert.equal(c.days, 4)
  assert.equal(c.openClaimCount, 1)
  assert.equal(K.round2(c.perCategory.reduce((s, r) => s + r.amount, 0)), c.myCost)
})

console.log('\n--- handmatig bijsturen ---')
await t('één bankregel mag bij twee Splitser-regels horen', async () => {
  const alle = await db.tripItems.where('tripId').equals(tripId).toArray()
  const item = alle.find(i => i.description === 'Eten libanees')
  const indiaasItem = alle.find(i => i.description === 'Avondeten indiaas')
  await T.toggleTripItemMatch(item.id, indiaas)
  const na = await db.tripItems.where('tripId').equals(tripId).toArray()
  assert.deepEqual(na.find(i => i.id === item.id).matchedTxIds, [indiaas])
  assert.deepEqual(na.find(i => i.id === indiaasItem.id).matchedTxIds, [indiaas], 'de eerste koppeling blijft staan')
  const groep = K.matchGroup(item.id, na, await db.transactions.toArray())
  assert.deepEqual(groep.items.map(i => i.id).sort(), [item.id, indiaasItem.id].sort())
  assert.equal(groep.txSum, 58.5)
  // Nog een keer tikken zet hem weer uit.
  await T.toggleTripItemMatch(item.id, indiaas)
  assert.deepEqual((await db.tripItems.get(item.id)).matchedTxIds, [])
  assert.deepEqual((await db.tripItems.get(indiaasItem.id)).matchedTxIds, [indiaas])
})
await t('één Splitser-regel mag twee bankregels hebben', async () => {
  const item = (await db.tripItems.where('tripId').equals(tripId).toArray())
    .find(i => i.description === 'Avondeten indiaas')
  await T.toggleTripItemMatch(item.id, trein)
  assert.deepEqual((await db.tripItems.get(item.id)).matchedTxIds, [indiaas, trein])
  const c = K.tripCosts({
    items: await db.tripItems.where('tripId').equals(tripId).toArray(),
    transactions: await db.transactions.where('tripId').equals(tripId).toArray(),
  })
  assert.equal(c.bankNotCovered, 0, 'de trein telt nu als gedekt')
  assert.ok(c.coveredTxIds.includes(trein))
  await T.clearTripItemMatches(item.id)
  assert.deepEqual((await db.tripItems.get(item.id)).matchedTxIds, [])
  await T.toggleTripItemMatch(item.id, indiaas)
})
await t('contant zetten haalt de koppelingen weg, koppelen haalt contant weg', async () => {
  const item = (await db.tripItems.where('tripId').equals(tripId).toArray())
    .find(i => i.description === 'Eerste dag uitgaven')
  await T.setTripItemNoBank(item.id, true)
  let na = await db.tripItems.get(item.id)
  assert.deepEqual(na.matchedTxIds, [])
  assert.equal(na.noBank, true)
  await T.toggleTripItemMatch(item.id, cafe)
  na = await db.tripItems.get(item.id)
  assert.deepEqual(na.matchedTxIds, [cafe])
  assert.equal(na.noBank, false)
})
await t('categorie van een regel bijwerken', async () => {
  const item = (await db.tripItems.where('tripId').equals(tripId).toArray())
    .find(i => i.description === 'Toeristenbelasting')
  await T.updateTripItem(item.id, { category: 'woning', subcategory: '' })
  assert.equal((await db.tripItems.get(item.id)).category, 'woning')
  await T.updateTripItem(item.id, { category: 'vakantie', subcategory: '' })
})

console.log('\n--- tweede import ---')
await t('bestaande regels houden hun categorie en koppeling', async () => {
  const voor = (await db.tripItems.where('tripId').equals(tripId).toArray())
    .find(i => i.description === 'Eerste dag uitgaven')
  const rows = [...parsed.rows.filter(r => r.description !== 'Omtbijt'),
    { date: '2026-07-13', description: 'Vergeten rondje', amount: 9, payer: 'Florian', participants: [{ name: 'Florian', share: 4.5 }, { name: 'Dani', share: 4.5 }] }]
  // Zonder bevestiging verdwijnt er niets (en wordt er niets geschreven).
  await assert.rejects(
    () => T.importSplitserRows(tripId, { rows, myName: 'Florian', fileName: 'v2.pdf', categorize }),
    err => err.code === 'SPLITSER_REMOVAL_UNCONFIRMED' && err.removed === 1)
  assert.equal(await db.tripItems.where('tripId').equals(tripId).count(), 16, 'niets weggegooid')
  assert.equal((await db.trips.get(tripId)).splitser.imported.length, 1, 'niets bijgeschreven')
  const uit = await T.importSplitserRows(tripId, { rows, myName: 'Florian', fileName: 'v2.pdf', categorize, confirmRemoval: true })
  assert.deepEqual(uit, { added: 1, kept: 15, removed: 1 })
  const items = await db.tripItems.where('tripId').equals(tripId).toArray()
  assert.equal(items.length, 16)
  assert.equal(items.some(i => i.description === 'Omtbijt'), false)
  const na = items.find(i => i.description === 'Eerste dag uitgaven')
  assert.equal(na.id, voor.id)
  assert.deepEqual(na.matchedTxIds, voor.matchedTxIds)
  assert.equal((await db.trips.get(tripId)).splitser.imported.length, 2)
})

console.log('\n--- selectie en opruimen ---')
await t('setTripTransactions haalt een transactie weg', async () => {
  await T.setTripTransactions(tripId, [indiaas, cafe, trein, verrekening])
  assert.equal((await db.transactions.get(declaratie)).tripId, null)
  assert.equal((await db.transactions.where('tripId').equals(tripId).count()), 4)
})
await t('splitserName is een instelling met Florian als standaard', async () => {
  assert.equal(await T.getSplitserName(), 'Florian')
  await T.setSplitserName('Flo')
  assert.equal(await T.getSplitserName(), 'Flo')
  await T.setSplitserName('Florian')
})
await t('verwijderen laat de transacties staan, zonder vakantie', async () => {
  await T.deleteTrip(tripId)
  assert.equal(await db.trips.get(tripId), undefined)
  assert.equal(await db.tripItems.where('tripId').equals(tripId).count(), 0)
  assert.equal((await db.transactions.get(indiaas)).tripId, null)
  assert.equal(await db.transactions.count(), 6, 'geen transactie verdwenen')
})


console.log('\n--- automatisch koppelen (alleen wat al aan de reis hangt) ---')
const TX = await import(`${SRC}/hooks/useTransactions.js`)
const regelVan = (date, description, amount) => ({
  date, description, amount, payer: 'Florian',
  participants: [{ name: 'Florian', share: K.round2(amount / 2) }, { name: 'Sterre', share: K.round2(amount / 2) }],
})
const pinLos = (date, amount, note, extra = {}) => ({
  date, amount, type: 'debit', category: 'boodschappen', subcategory: '', note,
  claimStatus: null, claimBatchId: null, tripId: null, ...extra,
})

await t('automatch trekt een losse betaling met hetzelfde bedrag níet de vakantie in', async () => {
  const tripId = await T.createTrip({ name: 'Brugge-test', from: '2026-07-21', to: '2026-07-22', countries: ['BEL'], transactionIds: [] })
  const losId = await db.transactions.add(pinLos('2026-07-23', 29.3, 'LE PAIN QUOTIDIEN BRUGGE Land: BEL'))
  await T.importSplitserRows(tripId, { rows: [regelVan('2026-07-22', 'Le pain quotidien', 29.3)], myName: 'Florian' })
  assert.equal((await db.transactions.get(losId)).tripId, null, 'de losse betaling blijft los')
  const item = (await db.tripItems.where('tripId').equals(tripId).toArray())[0]
  assert.deepEqual(item.matchedTxIds, [], 'en wordt niet gekoppeld')

  // Hangt hij wél aan de reis, dan koppelt de volgende opening hem (bank boekt
  // een dag later: mag).
  await T.setTripTransactions(tripId, [losId])
  assert.deepEqual((await db.tripItems.get(item.id)).matchedTxIds, [losId])
})

await t('een met de hand losgehaalde koppeling komt bij de volgende opening niet terug', async () => {
  const tripId = await T.createTrip({ name: 'Gent-test', from: '2026-08-01', to: '2026-08-02', transactionIds: [] })
  const txId = await db.transactions.add(pinLos('2026-08-01', 12, 'FRITUUR GENT', { tripId }))
  await T.importSplitserRows(tripId, { rows: [regelVan('2026-08-01', 'Frietjes', 12)], myName: 'Florian' })
  const item = (await db.tripItems.where('tripId').equals(tripId).toArray())[0]
  assert.deepEqual((await db.tripItems.get(item.id)).matchedTxIds, [txId], 'eerst automatisch gekoppeld')

  await T.toggleTripItemMatch(item.id, txId)
  let na = await db.tripItems.get(item.id)
  assert.deepEqual(na.matchedTxIds, [])
  assert.deepEqual(na.rejectedTxIds, [txId], 'de afwijzing is onthouden')
  assert.equal(await T.autoMatchTripItems(tripId), 0, 'TripDetailSheet opent opnieuw: niets teruggezet')
  assert.deepEqual((await db.tripItems.get(item.id)).matchedTxIds, [])

  // Met de hand weer aanvinken mag wel, en haalt de afwijzing weg.
  await T.toggleTripItemMatch(item.id, txId)
  na = await db.tripItems.get(item.id)
  assert.deepEqual(na.matchedTxIds, [txId])
  assert.deepEqual(na.rejectedTxIds, [])

  // "Nog niet gekoppeld" onthoudt ook.
  await T.clearTripItemMatches(item.id)
  assert.equal(await T.autoMatchTripItems(tripId), 0)
  assert.deepEqual((await db.tripItems.get(item.id)).rejectedTxIds, [txId])
})

await t('bij gelijke kandidaten wint de transactie die al aan de reis hangt', async () => {
  const items = [{ id: 1, date: '2026-08-10', amount: 20, payer: 'Florian' }]
  const txs = [
    { id: 7, date: '2026-08-10', amount: 20, type: 'debit', tripId: null },
    { id: 8, date: '2026-08-10', amount: 20, type: 'debit', tripId: 42 },
  ]
  assert.equal(K.suggestMatches(items, txs, 'Florian', { tripId: 42 }).get(1), 8)
  assert.equal(K.suggestMatches(items, [...txs].reverse(), 'Florian', { tripId: 42 }).get(1), 8)
  assert.equal(K.suggestMatches([{ ...items[0], rejectedTxIds: [8] }], txs, 'Florian', { tripId: 42 }).get(1), 7,
    'een afgewezen transactie doet niet mee')
  assert.equal(K.suggestMatches(items, [{ ...txs[1], tripRole: 'settlement' }], 'Florian', { tripId: 42 }).size, 0,
    'een verrekening is nooit de betaling van een regel')
})

console.log('\n--- verweesde verwijzingen ---')
await t('verwijderen haalt de id uit matchedTxIds; undo zet hem terug', async () => {
  const tripId = await T.createTrip({ name: 'Antwerpen-test', from: '2026-08-05', to: '2026-08-06', transactionIds: [] })
  const txId = await db.transactions.add(pinLos('2026-08-05', 18, 'BAKKER ANTWERPEN', { tripId }))
  await T.importSplitserRows(tripId, { rows: [regelVan('2026-08-05', 'Bakker', 18)], myName: 'Florian' })
  const item = (await db.tripItems.where('tripId').equals(tripId).toArray())[0]
  assert.deepEqual((await db.tripItems.get(item.id)).matchedTxIds, [txId])

  const weg = await TX.deleteTransaction(txId)
  assert.deepEqual((await db.tripItems.get(item.id)).matchedTxIds, [], 'geen verwijzing naar een verdwenen transactie')
  await TX.restoreTransaction(weg)
  assert.deepEqual((await db.tripItems.get(item.id)).matchedTxIds, [txId], 'undo zet de koppeling terug')
  const terug = await db.transactions.get(txId)
  assert.equal(TX.TRIP_LINKS_FIELD in terug, false, 'het undo-veld komt niet in de database')
  assert.equal(terug.tripId, tripId)

  // Zelfde voor verwijderen in bulk.
  const weg2 = await TX.bulkDeleteTransactions([txId])
  assert.deepEqual((await db.tripItems.get(item.id)).matchedTxIds, [])
  await TX.restoreTransactions(weg2)
  assert.deepEqual((await db.tripItems.get(item.id)).matchedTxIds, [txId])
})

await t('loskoppelen van de reis en verhuizen naar een andere reis ruimen de koppeling op', async () => {
  const tripA = await T.createTrip({ name: 'Lille-test', from: '2026-08-08', to: '2026-08-09', transactionIds: [] })
  const tripB = await T.createTrip({ name: 'Rijsel-test', from: '2026-08-08', to: '2026-08-09', transactionIds: [] })
  const txId = await db.transactions.add(pinLos('2026-08-08', 33, 'CAFE LILLE', { tripId: tripA }))
  await T.importSplitserRows(tripA, { rows: [regelVan('2026-08-08', 'Cafe', 33)], myName: 'Florian' })
  const itemA = (await db.tripItems.where('tripId').equals(tripA).toArray())[0]
  assert.deepEqual((await db.tripItems.get(itemA.id)).matchedTxIds, [txId])

  // Uit de selectie van de reis halen.
  await T.setTripTransactions(tripA, [])
  assert.deepEqual((await db.tripItems.get(itemA.id)).matchedTxIds, [], 'losgekoppeld van de reis = los van de regel')

  // Terug, opnieuw gekoppeld, en dan via een regel van reis B verhuisd.
  await T.setTripTransactions(tripA, [txId])
  await T.toggleTripItemMatch(itemA.id, txId)   // weer los (afgewezen)
  await T.toggleTripItemMatch(itemA.id, txId)   // en weer vast
  assert.deepEqual((await db.tripItems.get(itemA.id)).matchedTxIds, [txId])
  await T.importSplitserRows(tripB, { rows: [regelVan('2026-08-09', 'Diner', 50)], myName: 'Florian' })
  const itemB = (await db.tripItems.where('tripId').equals(tripB).toArray())[0]
  await T.toggleTripItemMatch(itemB.id, txId)
  assert.equal((await db.transactions.get(txId)).tripId, tripB, 'de transactie verhuist naar reis B')
  assert.deepEqual((await db.tripItems.get(itemB.id)).matchedTxIds, [txId])
  assert.deepEqual((await db.tripItems.get(itemA.id)).matchedTxIds, [], 'en reis A wijst er niet meer naar')
})

console.log('\n--- verrekening als rol ---')
await t('setTripTxRole zet en wist de rol; tripCosts telt hem buiten de eigen kosten', async () => {
  const tripId = await T.createTrip({ name: 'Rome-test', from: '2026-09-01', to: '2026-09-03', transactionIds: [] })
  const hotelDeel = await db.transactions.add(pinLos('2026-09-04', 200, 'Tikkie Sterre hotel', { tripId, category: 'bankoverschrijving' }))
  await T.importSplitserRows(tripId, {
    rows: [{ date: '2026-09-01', description: 'Hotel', amount: 400, payer: 'Sterre',
      participants: [{ name: 'Florian', share: 200 }, { name: 'Sterre', share: 200 }] }],
    myName: 'Florian',
  })
  const kosten = async () => K.tripCosts({
    items: await db.tripItems.where('tripId').equals(tripId).toArray(),
    transactions: await db.transactions.where('tripId').equals(tripId).toArray(),
  })
  assert.equal((await kosten()).myCost, 400, 'zonder rol telt de overboeking als eigen uitgave')
  await T.setTripTxRole(hotelDeel, 'settlement')
  assert.equal((await db.transactions.get(hotelDeel)).tripRole, 'settlement')
  const c = await kosten()
  assert.equal(c.myCost, 200)
  assert.equal(c.reconcile, 0)
  await T.setTripTxRole(hotelDeel, null)
  assert.equal((await db.transactions.get(hotelDeel)).tripRole, null)
})

console.log('\n--- herimport: diff en behoud ---')
await t('een hernoemde regel (zelfde datum + bedrag) houdt categorie en koppeling', async () => {
  const tripId = await T.createTrip({ name: 'Porto-test', from: '2026-10-01', to: '2026-10-02', transactionIds: [] })
  const txId = await db.transactions.add(pinLos('2026-10-01', 42, 'TABERNA PORTO', { tripId }))
  const v1 = [regelVan('2026-10-01', 'Taberna', 42), regelVan('2026-10-02', 'Ijs', 6)]
  await T.importSplitserRows(tripId, { rows: v1, myName: 'Florian', categorize })
  const voor = (await db.tripItems.where('tripId').equals(tripId).toArray()).find(i => i.description === 'Taberna')
  await T.updateTripItem(voor.id, { category: 'woning', subcategory: '' })
  assert.deepEqual(voor.matchedTxIds, [txId])

  const v2 = [regelVan('2026-10-01', 'Taberna do Largo', 42), regelVan('2026-10-02', 'Ijs', 6)]
  const d = S.diffSplitserRows(await db.tripItems.where('tripId').equals(tripId).toArray(), v2)
  assert.equal(d.toRemove.length, 0, 'niets verdwijnt, dus geen bevestiging nodig')
  assert.deepEqual(d.kept.filter(k => k.changed).map(k => k.id), [voor.id])
  const uit = await T.importSplitserRows(tripId, { rows: v2, myName: 'Florian', categorize })
  assert.deepEqual(uit, { added: 0, kept: 2, removed: 0 })
  const na = await db.tripItems.get(voor.id)
  assert.equal(na.description, 'Taberna do Largo')
  assert.equal(na.category, 'woning', 'de eigen categorie blijft')
  assert.deepEqual(na.matchedTxIds, [txId], 'de koppeling blijft')
})

console.log(`\n${pass} geslaagd, ${fail} mislukt`)
process.exit(fail ? 1 : 0)
