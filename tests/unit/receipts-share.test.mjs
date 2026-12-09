// De deel-inbox van Android (public/sw-share.js schrijft, shareInbox.js leest):
// groeperen per deelactie en pas na verwerking per rij opruimen. De rijen
// zetten we hier zelf in de aparte IndexedDB, zoals de service worker dat doet.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'

const SRC = new URL('../../src', import.meta.url).href
const S = await import(`${SRC}/utils/receipts/shareInbox.js`)

let n = 0
const ok = msg => { n++; console.log('  ok ' + msg) }

const bestand = naam => new Blob([naam], { type: 'image/jpeg' })

function zetInInbox(rijen) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('FinanceTrackerShare', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('shareInbox', { keyPath: 'id', autoIncrement: true })
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction('shareInbox', 'readwrite')
      for (const rij of rijen) tx.objectStore('shareInbox').add(rij)
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => reject(tx.error)
    }
    req.onerror = () => reject(req.error)
  })
}

/* ---------------- groeperen (puur) ---------------- */
{
  const groepen = S.groepeerShareRijen([
    { id: 3, file: bestand('c'), batchId: 'b2', receivedAt: 2000 },
    { id: 1, file: bestand('a'), batchId: 'b1', receivedAt: 1000 },
    { id: 2, file: bestand('b'), batchId: 'b1', receivedAt: 1000 },
  ])
  assert.deepEqual(groepen.map(g => g.batchId), ['b1', 'b2'], 'oudste deelactie eerst')
  assert.deepEqual(groepen.map(g => g.ids), [[1, 2], [3]])
  ok('rijen met batchId worden per deelactie gegroepeerd')

  const oud = S.groepeerShareRijen([
    { id: 1, file: bestand('a'), receivedAt: 1000 },
    { id: 2, file: bestand('b'), receivedAt: 1003 },
    { id: 3, file: bestand('c'), receivedAt: 60_000 },
  ])
  assert.deepEqual(oud.map(g => g.ids), [[1, 2], [3]], 'zonder batchId: dicht op elkaar = één actie')
  ok('oude rijen zonder batchId groeperen op ontvangsttijd')
}

/* ---------------- lezen en per groep opruimen ---------------- */
{
  assert.deepEqual(await S.takeShareBatches(), [], 'lege inbox')
  ok('een lege of nog niet bestaande inbox geeft []')

  await zetInInbox([
    { file: bestand('foto1'), name: 'a.jpg', type: 'image/jpeg', receivedAt: 1000, batchId: 'x' },
    { file: bestand('foto2'), name: 'b.jpg', type: 'image/jpeg', receivedAt: 1000, batchId: 'x' },
    { file: bestand('pdf'), name: 'c.pdf', type: 'application/pdf', receivedAt: 5000, batchId: 'y' },
  ])
  const eerste = await S.takeShareBatches()
  assert.equal(eerste.length, 2, 'twee deelacties, niet één bon van alles')
  assert.equal(eerste[0].files.length, 2)

  // Alleen de eerste groep is verwerkt; de tweede moet blijven staan.
  await S.deleteShareRows(eerste[0].ids)
  const daarna = await S.takeShareBatches()
  assert.equal(daarna.length, 1)
  assert.equal(daarna[0].batchId, 'y', 'een niet-verwerkte deelactie blijft in de inbox')
  ok('takeShareBatches leegt niets; deleteShareRows haalt alleen verwerkte rijen weg')

  await S.deleteShareRows(daarna[0].ids)
  assert.deepEqual(await S.takeShareBatches(), [])
  ok('na verwerking van alles is de inbox leeg')
}

console.log(`\n${n} checks`)
