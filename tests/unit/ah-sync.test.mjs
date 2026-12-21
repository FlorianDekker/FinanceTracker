// AH-koppeling van begin tot eind tegen een nagespeeld doorgeefluik: inloggen, token verversen,
// bonnen ophalen, opslaan en koppelen. Alle gegevens zijn verzonnen; er gaat niets het netwerk op.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'

const SRC = new URL('../../src', import.meta.url).href
const { db } = await import(`${SRC}/db/db.js`)
const C = await import(`${SRC}/utils/ah/client.js`)
const S = await import(`${SRC}/utils/ah/sync.js`)
const { isSecretSettingKey, createBackup } = await import(`${SRC}/utils/backup.js`)
const { removeReceipt, unlinkReceipt } = await import(`${SRC}/hooks/useReceipts.js`)

let pass = 0, fail = 0
async function t(naam, fn) {
  try { await fn(); pass++; console.log(`  ok ${naam}`) }
  catch (e) { fail++; console.log(`  FAIL ${naam}\n    ${e.stack ?? e.message}`) }
}

const PROXY = 'https://luik.example'
const NU = Date.parse('2026-12-21T12:00:00Z')

// ── Nagespeelde AH-server achter het doorgeefluik ───────────────────────────
const ah = {
  bonnen: [],          // { id, dateTime, total, products, discounts }
  geldigeAccess: 'acc-1',
  refresh: 'ref-1',
  teller: 1,
  verzoeken: [],
  weigerVolgende: false,
  geenDetail: new Set(),   // bon-id's waarvoor AH een deelfout geeft (data null, errors gevuld)
  productFout: false,      // productnamen opzoeken geeft 503
  negeerOffset: false,     // de lijst geeft steeds dezelfde eerste pagina
}
const bon = (id, dateTime, products, discounts = null, emballage = 0, methode = 'PINNEN') => ({
  id, dateTime, products, discounts, emballage, methode,
  total: Math.round((products.reduce((s, p) => s + p.amount + (p.deposit ?? 0), 0) + (discounts ?? []).reduce((s, d) => s + d.amount, 0)) * 100) / 100,
})
const antwoord = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

globalThis.fetch = async (url, init) => {
  const pad = String(url).replace(PROXY, '')
  const body = JSON.parse(init.body)
  ah.verzoeken.push({ pad, body, auth: init.headers.Authorization ?? null })
  if (!String(url).startsWith(PROXY)) throw new Error(`onverwacht adres ${url}`)

  if (pad === '/mobile-auth/v1/auth/token') {
    if (body.code !== 'goede-code') return antwoord(400, { fout: 'ongeldige code' })
    return antwoord(200, { access_token: ah.geldigeAccess, refresh_token: ah.refresh, expires_in: 3600 })
  }
  if (pad === '/mobile-auth/v1/auth/token/refresh') {
    if (body.refreshToken !== ah.refresh) return antwoord(401, { fout: 'verlopen' })
    ah.teller += 1
    ah.geldigeAccess = `acc-${ah.teller}`
    ah.refresh = `ref-${ah.teller}`
    return antwoord(200, { access_token: ah.geldigeAccess, refresh_token: ah.refresh, expires_in: 3600 })
  }
  if (pad === '/graphql') {
    if (ah.weigerVolgende) { ah.weigerVolgende = false; return antwoord(401, {}) }
    if (init.headers.Authorization !== `Bearer ${ah.geldigeAccess}`) return antwoord(401, {})
    const q = body.query
    if (q.includes('posReceiptsPage')) {
      const { offset, limit } = body.variables
      const begin = ah.negeerOffset ? 0 : offset
      const lijst = [...ah.bonnen].sort((a, b) => b.dateTime.localeCompare(a.dateTime)).slice(begin, begin + limit)
      return antwoord(200, { data: { posReceiptsPage: { posReceipts: lijst.map(b => ({ id: b.id, dateTime: b.dateTime, totalAmount: { amount: b.total } })) } } })
    }
    if (q.includes('posReceiptDetails')) {
      const b = ah.bonnen.find(x => x.id === body.variables.id)
      if (ah.geenDetail.has(body.variables.id)) return antwoord(200, { data: { posReceiptDetails: null }, errors: [{ message: 'tijdelijk niet beschikbaar' }] })
      return antwoord(200, { data: { posReceiptDetails: b && {
        id: b.id,
        products: b.products.map(p => ({ id: p.id, quantity: p.qty ?? 1, name: p.name, price: null, amount: { amount: p.amount }, deposit: p.deposit ? { amount: p.deposit } : null, weight: null })),
        discounts: b.discounts && b.discounts.map(d => ({ name: d.name, amount: { amount: d.amount } })),
        payments: b.emballage
          ? [{ method: 'EMBALLAGE', amount: { amount: b.emballage } }, { method: 'PINNEN', amount: { amount: Math.round((b.total - b.emballage) * 100) / 100 } }]
          : [{ method: b.methode, amount: { amount: b.total } }],
      } } })
    }
    if (q.includes('productConvertId')) {
      const data = {}
      for (const m of q.matchAll(/(p\d+): productConvertId\(sourceId: (\d+)\)/g)) data[m[1]] = Number(m[2]) === 999 ? null : Number(m[2]) + 5000
      return antwoord(200, { data })
    }
    if (q.includes('product(id:')) {
      if (ah.productFout) return antwoord(503, {})
      const data = {}
      for (const m of q.matchAll(/(p\d+): product\(id: (\d+)\)/g)) data[m[1]] = { id: Number(m[2]), title: `Product ${Number(m[2]) - 5000}`, brand: 'AH', salesUnitSize: '1 st', category: 'Zuivel, eieren/Melk' }
      return antwoord(200, { data })
    }
  }
  return antwoord(404, {})
}

const verzoekenNaar = stuk => ah.verzoeken.filter(v => v.pad === stuk || v.body.query?.includes(stuk)).length

// ── Hulpfuncties van de client ──────────────────────────────────────────────
await t('leesCode haalt de code uit een kale code, de appie-regel en een antwoord met rommel', () => {
  assert.equal(C.leesCode('abc.DEF-123_~'), 'abc.DEF-123_~')
  assert.equal(C.leesCode('appie://login-exit?code=abc123'), 'abc123')
  assert.equal(C.leesCode('1:"appie://login-exit?code=abc-123;307;"}'), 'abc-123')
  assert.equal(C.leesCode('  '), '')
  assert.equal(C.leesCode('dit is geen code'), '')
})

await t('het adres van het doorgeefluik moet https zijn (localhost uitgezonderd)', () => {
  assert.equal(C.normaliseerProxyUrl('https://luik.example/'), 'https://luik.example')
  assert.equal(C.normaliseerProxyUrl('http://localhost:8787'), 'http://localhost:8787')
  assert.equal(C.normaliseerProxyUrl('http://luik.example'), null)
  assert.equal(C.normaliseerProxyUrl('geen adres'), null)
  assert.equal(C.normaliseerProxyUrl(''), '')
})

await t('de AH-login geldt als geheim en gaat niet mee in een back-up', async () => {
  assert.equal(isSecretSettingKey(C.AH_TOKENS_SETTING), true)
  assert.equal(isSecretSettingKey(C.AH_PROXY_SETTING), false)
  await db.settings.put({ key: C.AH_TOKENS_SETTING, value: { accessToken: 'GEHEIM-A', refreshToken: 'GEHEIM-R', expiresAt: 1 } })
  const tekst = JSON.stringify(await createBackup())
  assert.ok(!tekst.includes('GEHEIM-A') && !tekst.includes('GEHEIM-R'))
  await db.settings.delete(C.AH_TOKENS_SETTING)
})

// ── Inloggen en verversen ───────────────────────────────────────────────────
await t('zonder doorgeefluik en zonder login is er geen koppeling', async () => {
  assert.equal((await C.getAhConfig()).gekoppeld, false)
  await assert.rejects(() => S.syncAhBonnen({ nu: NU }), /nog niet ingesteld/)
  assert.equal(await S.autoSyncAh({ nu: NU }), null)
})

await t('een foute code geeft een duidelijke melding en bewaart niets', async () => {
  await C.setAhProxyUrl(PROXY + '/')
  await assert.rejects(() => C.loginMetCode('appie://login-exit?code=verkeerd'), /accepteert deze code niet/)
  assert.equal((await C.getAhConfig()).gekoppeld, false)
})

await t('inloggen met een goede code bewaart de tokens', async () => {
  await C.loginMetCode('appie://login-exit?code=goede-code;307')
  const { tokens, gekoppeld } = await C.getAhConfig()
  assert.equal(gekoppeld, true)
  assert.equal(tokens.accessToken, 'acc-1')
  assert.equal(tokens.refreshToken, 'ref-1')
})

await t('een verlopen token wordt ververst en het nieuwe paar wordt bewaard', async () => {
  const { tokens } = await C.getAhConfig()
  await db.settings.put({ key: C.AH_TOKENS_SETTING, value: { ...tokens, expiresAt: 0 } })
  const [a, b] = await Promise.all([C.geldigToken(), C.geldigToken()])
  assert.equal(a, 'acc-2')
  assert.equal(b, 'acc-2', 'twee gelijktijdige vragen delen één verversing')
  assert.equal(verzoekenNaar('/mobile-auth/v1/auth/token/refresh'), 1)
  assert.equal((await C.getAhConfig()).tokens.refreshToken, 'ref-2')
})

await t('weigert AH een token dat nog geldig leek, dan wordt één keer ververst en opnieuw gevraagd', async () => {
  ah.weigerVolgende = true
  const lijst = await C.haalBonnenLijst(0, 10)
  assert.deepEqual(lijst, [])
  assert.equal((await C.getAhConfig()).tokens.accessToken, 'acc-3')
})

// ── Ophalen ─────────────────────────────────────────────────────────────────
await t('nieuwe bonnen worden opgeslagen met regels en gekoppeld aan de uitgave met hetzelfde bedrag', async () => {
  ah.bonnen = [
    bon('B1', '2026-12-10T17:00:00.000Z', [{ id: 101, name: 'MELK', amount: 1.29 }, { id: 102, name: 'BROOD', amount: 2.5 }]),
    bon('B2', '2026-12-15T11:00:00.000Z', [{ id: 101, name: 'MELK', qty: 2, amount: 2.58 }, { id: 999, name: 'STATIEGELD', amount: 0.25 }], [{ name: 'BONUS', amount: -0.5 }]),
    bon('OUD', '2026-10-01T11:00:00.000Z', [{ id: 103, name: 'KAAS', amount: 4 }]),
  ]
  const tx1 = await db.transactions.add({ date: '2026-12-10', amount: 3.79, type: 'debit', category: 'boodschappen', note: 'Albert Heijn 1234' })
  await db.transactions.add({ date: '2026-12-16', amount: 99, type: 'debit', category: 'boodschappen', note: 'Iets anders' })
  await S.setAhVanaf('2026-12-01')

  const voortgang = []
  const r = await S.syncAhBonnen({ nu: NU, onVoortgang: (k, n) => voortgang.push(`${k}/${n}`) })
  assert.deepEqual(r, { nieuw: 2, gekoppeld: 1, alAanwezig: 0, meer: false, mislukt: 0 })
  assert.deepEqual(voortgang, ['1/2', '2/2'])

  const bonnen = await db.receipts.orderBy('date').toArray()
  assert.deepEqual(bonnen.map(b => [b.ahId, b.date, b.total, b.status]), [['B1', '2026-12-10', 3.79, 'linked'], ['B2', '2026-12-15', 2.33, 'extracted']])
  assert.equal(bonnen[0].transactionId, tx1)
  assert.equal((await db.transactions.get(tx1)).receiptId, bonnen[0].id)
  assert.deepEqual(bonnen[0].items.map(i => i.name), ['Product 101', 'Product 102'])
  assert.deepEqual(bonnen[1].items.map(i => i.name), ['Product 101', 'STATIEGELD'], 'zonder koppeling blijft de bonnaam staan')
  assert.equal(bonnen[1].discounts[0].amount, 0.5)
  assert.equal(await db.receiptItems.where('receiptId').equals(bonnen[1].id).count(), 3)
  assert.equal((await db.transactions.get(tx1)).category, 'boodschappen', 'de categorie van de uitgave blijft ongemoeid')
})

await t('een tweede ronde haalt niets dubbel op en zoekt bekende producten niet opnieuw op', async () => {
  const voor = ah.verzoeken.length
  const r = await S.syncAhBonnen({ nu: NU + 1000 })
  assert.deepEqual(r, { nieuw: 0, gekoppeld: 0, alAanwezig: 0, meer: false, mislukt: 0 })
  assert.equal(await db.receipts.count(), 2)
  assert.equal(ah.verzoeken.length - voor, 1, 'alleen de lijst is opgevraagd')
})

await t('een bon die je in de app verwijdert komt niet terug', async () => {
  const b2 = await db.receipts.where('date').equals('2026-12-15').first()
  await removeReceipt(b2.id)
  await S.syncAhBonnen({ nu: NU + 2000 })
  assert.equal(await db.receipts.count(), 1)
})

await t('een aankoop die al als bon in de app staat (zelfde dag en totaal) wordt overgeslagen', async () => {
  await db.receipts.add({ date: '2026-12-18', total: 6.5, merchant: 'Albert Heijn', merchantKey: 'albert heijn', items: [], discounts: [], status: 'extracted', transactionId: null })
  ah.bonnen.push(bon('B3', '2026-12-18T09:00:00.000Z', [{ id: 104, name: 'KOFFIE', amount: 6.5 }]))
  const r = await S.syncAhBonnen({ nu: NU + 3000 })
  assert.deepEqual(r, { nieuw: 0, gekoppeld: 0, alAanwezig: 1, meer: false, mislukt: 0 })
  assert.equal(await db.receipts.where('date').equals('2026-12-18').count(), 1)
})

await t('met ingeleverd statiegeld koppelt de bon op het gepinde bedrag', async () => {
  ah.bonnen.push(bon('B5', '2026-12-19T09:00:00.000Z', [{ id: 106, name: 'COLA', qty: 2, amount: 3, deposit: 0.3 }], null, 1.35))
  const tx = await db.transactions.add({ date: '2026-12-19', amount: 1.95, type: 'debit', category: 'boodschappen', note: 'Albert Heijn 1234' })
  const r = await S.syncAhBonnen({ nu: NU + 3500 })
  assert.deepEqual(r, { nieuw: 1, gekoppeld: 1, alAanwezig: 0, meer: false, mislukt: 0 })
  const b5 = await db.receipts.where('date').equals('2026-12-19').first()
  assert.deepEqual([b5.total, b5.cardAmount, b5.transactionId, b5.status], [3.3, 1.95, tx, 'linked'])
  assert.deepEqual(b5.items.map(i => [i.name, i.price]), [['Product 106', 3], ['Statiegeld', 0.3]])
  assert.equal(b5.validation.ok, true)
})

await t('twee AH-aankopen op één dag met hetzelfde totaal worden allebei opgeslagen', async () => {
  ah.bonnen.push(
    bon('B6', '2026-12-17T08:00:00.000Z', [{ id: 107, name: 'KOFFIE', amount: 2.49 }]),
    bon('B7', '2026-12-17T15:00:00.000Z', [{ id: 107, name: 'KOFFIE', amount: 2.49 }]),
  )
  const r = await S.syncAhBonnen({ nu: NU + 3700 })
  assert.deepEqual(r, { nieuw: 2, gekoppeld: 0, alAanwezig: 0, meer: false, mislukt: 0 })
  const opDieDag = await db.receipts.where('date').equals('2026-12-17').toArray()
  assert.deepEqual(opDieDag.map(b => b.ahId).sort(), ['B6', 'B7'])
})

// ── Koppelen ────────────────────────────────────────────────────────────────
const bonVan = ahId => db.receipts.filter(r => r.ahId === ahId).first()

await t('een contant betaalde bon wordt niet aan een uitgave met hetzelfde bedrag gehangen', async () => {
  ah.bonnen.push(bon('B8', '2026-12-11T09:00:00.000Z', [{ id: 108, name: 'TAART', amount: 25 }], null, 0, 'CONTANT'))
  await db.transactions.add({ date: '2026-12-11', amount: 25, type: 'debit', category: 'verzorging', note: 'Kapper De Schaar' })
  await db.transactions.add({ date: '2026-12-11', amount: 25, type: 'debit', category: 'boodschappen', note: 'Albert Heijn 1234' })
  const r = await S.syncAhBonnen({ nu: NU + 3800 })
  assert.deepEqual([r.nieuw, r.gekoppeld], [1, 0])
  assert.equal((await bonVan('B8')).transactionId, null)
})

await t('een uitgave bij een andere winkel met hetzelfde bedrag telt niet; komt de AH-regel later, dan koppelt de bon alsnog', async () => {
  ah.bonnen.push(bon('B9', '2026-12-12T09:00:00.000Z', [{ id: 109, name: 'SOEP', amount: 4.44 }]))
  await db.transactions.add({ date: '2026-12-12', amount: 4.44, type: 'debit', category: 'uit eten', note: 'Snackbar De Hoek' })
  const r = await S.syncAhBonnen({ nu: NU + 3900 })
  assert.deepEqual([r.nieuw, r.gekoppeld], [1, 0])
  const tx = await db.transactions.add({ date: '2026-12-13', amount: 4.44, type: 'debit', category: 'boodschappen', note: 'AH to go 5521 AMSTERDAM' })
  assert.equal(await S.koppelLosseAhBonnen(), 1)
  assert.equal((await bonVan('B9')).transactionId, tx)
})

await t('wijkt het gepinde bedrag af van het totaal, dan telt alleen het gepinde bedrag', async () => {
  ah.bonnen.push(bon('B10', '2026-12-14T09:00:00.000Z', [{ id: 110, name: 'WIJN', amount: 10 }], null, 1.35))
  await db.transactions.add({ date: '2026-12-14', amount: 10, type: 'debit', category: 'uit eten', note: 'Albert Heijn 9999' })
  const tx = await db.transactions.add({ date: '2026-12-14', amount: 8.65, type: 'debit', category: 'boodschappen', note: 'ALBERT HEIJN 1234' })
  const r = await S.syncAhBonnen({ nu: NU + 4000 })
  assert.deepEqual([r.nieuw, r.gekoppeld], [1, 1])
  assert.equal((await bonVan('B10')).transactionId, tx)
})

await t('een bon die je zelf losmaakt wordt niet vanzelf opnieuw gekoppeld', async () => {
  const b10 = await bonVan('B10')
  await unlinkReceipt(b10.id)
  assert.equal(await S.koppelLosseAhBonnen(), 0)
  assert.equal((await bonVan('B10')).transactionId, null)
})

// ── Fouten onderweg ─────────────────────────────────────────────────────────
await t('geeft AH even geen inhoud voor een bon, dan komt die de volgende ronde alsnog binnen', async () => {
  ah.bonnen.push(bon('B11', '2026-12-13T09:00:00.000Z', [{ id: 111, name: 'RIJST', amount: 1.11 }]))
  ah.geenDetail.add('B11')
  const r1 = await S.syncAhBonnen({ nu: NU + 4100 })
  assert.deepEqual([r1.nieuw, r1.mislukt], [0, 1])
  assert.match(S.ahResultaatTekst(r1), /1 niet gelukt/)
  ah.geenDetail.clear()
  const r2 = await S.syncAhBonnen({ nu: NU + 4200 })
  assert.deepEqual([r2.nieuw, r2.mislukt], [1, 0])
})

await t('mislukt het opzoeken van een productnaam, dan wordt het de volgende keer opnieuw geprobeerd', async () => {
  ah.bonnen.push(bon('B12', '2026-12-13T10:00:00.000Z', [{ id: 201, name: 'AH HALFV MLK', amount: 1.19 }]))
  ah.productFout = true
  await S.syncAhBonnen({ nu: NU + 4300 })
  assert.equal((await bonVan('B12')).items[0].name, 'AH HALFV MLK')
  assert.equal('201' in (await db.settings.get(S.AH_PRODUCTS_SETTING)).value, false)
  ah.productFout = false
  ah.bonnen.push(bon('B13', '2026-12-13T11:00:00.000Z', [{ id: 201, name: 'AH HALFV MLK', amount: 1.19 }]))
  await S.syncAhBonnen({ nu: NU + 4400 })
  assert.equal((await bonVan('B13')).items[0].name, 'Product 201')
})

await t('een bon van een andere winkel met dezelfde dag en hetzelfde totaal houdt de AH-bon niet tegen', async () => {
  await db.receipts.add({ date: '2026-12-16', total: 7.77, merchant: 'Jumbo', merchantKey: 'jumbo', items: [], discounts: [], status: 'extracted', transactionId: null })
  ah.bonnen.push(bon('B14', '2026-12-16T09:00:00.000Z', [{ id: 112, name: 'PIZZA', amount: 7.77 }]))
  const r = await S.syncAhBonnen({ nu: NU + 4500 })
  assert.deepEqual([r.nieuw, r.alAanwezig], [1, 0])
})

await t('herhaalt AH steeds dezelfde pagina, dan stopt het bladeren en komt geen bon dubbel binnen', async () => {
  for (let i = 0; i < 50; i += 1) ah.bonnen.push(bon(`X${i}`, `2026-12-21T10:${String(i).padStart(2, '0')}:00.000Z`, [{ id: 113, name: 'APPEL', amount: 0.5 }]))
  ah.negeerOffset = true
  const voor = verzoekenNaar('posReceiptsPage')
  const r = await S.syncAhBonnen({ nu: NU + 4600 })
  ah.negeerOffset = false
  assert.equal(r.nieuw, 50)
  assert.equal(verzoekenNaar('posReceiptsPage') - voor, 2, 'na één herhaalde pagina is het bladeren gestopt')
  const ids = (await db.receipts.filter(b => String(b.ahId).startsWith('X')).toArray()).map(b => b.ahId)
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(ids.length, 50)
})

await t('een bon die al in de app staat komt niet opnieuw binnen als de lijst met verwerkte bonnen achterloopt', async () => {
  const gezien = (await db.settings.get(S.AH_SEEN_SETTING)).value
  await db.settings.put({ key: S.AH_SEEN_SETTING, value: gezien.filter(id => id !== 'B14') })
  const r = await S.syncAhBonnen({ nu: NU + 4700 })
  assert.equal(r.nieuw, 0)
  assert.equal(await db.receipts.filter(b => b.ahId === 'B14').count(), 1)
})

await t('een begindatum die tijdens een lopende ronde wordt gekozen blijft staan', async () => {
  const ronde = S.syncAhBonnen({ nu: NU + 4800 })
  await S.setAhVanaf('2026-11-15')
  await ronde
  assert.equal((await S.getAhSyncState()).vanaf, '2026-11-15')
  await S.setAhVanaf('2026-12-01')
})

await t('automatisch ophalen wacht zes uur na de vorige ronde en gooit nooit', async () => {
  ah.bonnen.push(bon('B4', '2026-12-20T09:00:00.000Z', [{ id: 105, name: 'THEE', amount: 1.99 }]))
  assert.equal(await S.autoSyncAh({ nu: NU + 60_000 }), null)
  const r = await S.autoSyncAh({ nu: NU + S.AUTO_INTERVAL_MS + 10_000 })
  assert.equal(r.nieuw, 1)
  ah.refresh = 'ingetrokken'
  ah.geldigeAccess = 'weg'
  assert.equal(await S.autoSyncAh({ nu: NU + 3 * S.AUTO_INTERVAL_MS }), null)
  assert.match((await S.getAhSyncState()).lastError, /Log opnieuw in/)
})

await t('ontkoppelen haalt de login weg en laat de bonnen staan', async () => {
  const aantal = await db.receipts.count()
  await C.ontkoppelAh()
  assert.equal((await C.getAhConfig()).gekoppeld, false)
  assert.equal(await db.receipts.count(), aantal)
})

await t('terugzetten met samenvoegen houdt twee AH-bonnen met dezelfde dag en hetzelfde totaal uit elkaar', async () => {
  const kopie = await createBackup()
  await db.receipts.clear()
  await db.receiptItems.clear()
  const { restoreBackup } = await import(`${SRC}/utils/backup.js`)
  await restoreBackup(kopie, { mode: 'merge' })
  const opDieDag = await db.receipts.where('date').equals('2026-12-17').toArray()
  assert.deepEqual(opDieDag.map(b => b.ahId).sort(), ['B6', 'B7'])
})

console.log(`\n${pass} geslaagd, ${fail} mislukt`)
if (fail) process.exit(1)
