// AH-koppeling van begin tot eind tegen een nagespeeld doorgeefluik: inloggen, token verversen,
// bonnen ophalen, opslaan en koppelen. Alle gegevens zijn verzonnen; er gaat niets het netwerk op.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'

const SRC = new URL('../../src', import.meta.url).href
const { db } = await import(`${SRC}/db/db.js`)
const C = await import(`${SRC}/utils/ah/client.js`)
const S = await import(`${SRC}/utils/ah/sync.js`)
const { isSecretSettingKey, createBackup } = await import(`${SRC}/utils/backup.js`)
const { removeReceipt } = await import(`${SRC}/hooks/useReceipts.js`)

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
}
const bon = (id, dateTime, products, discounts = null, emballage = 0) => ({
  id, dateTime, products, discounts, emballage,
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
      const lijst = [...ah.bonnen].sort((a, b) => b.dateTime.localeCompare(a.dateTime)).slice(offset, offset + limit)
      return antwoord(200, { data: { posReceiptsPage: { posReceipts: lijst.map(b => ({ id: b.id, dateTime: b.dateTime, totalAmount: { amount: b.total } })) } } })
    }
    if (q.includes('posReceiptDetails')) {
      const b = ah.bonnen.find(x => x.id === body.variables.id)
      return antwoord(200, { data: { posReceiptDetails: b && {
        id: b.id,
        products: b.products.map(p => ({ id: p.id, quantity: p.qty ?? 1, name: p.name, price: null, amount: { amount: p.amount }, deposit: p.deposit ? { amount: p.deposit } : null, weight: null })),
        discounts: b.discounts && b.discounts.map(d => ({ name: d.name, amount: { amount: d.amount } })),
        payments: b.emballage
          ? [{ method: 'EMBALLAGE', amount: { amount: b.emballage } }, { method: 'PINNEN', amount: { amount: Math.round((b.total - b.emballage) * 100) / 100 } }]
          : [{ method: 'PINNEN', amount: { amount: b.total } }],
      } } })
    }
    if (q.includes('productConvertId')) {
      const data = {}
      for (const m of q.matchAll(/(p\d+): productConvertId\(sourceId: (\d+)\)/g)) data[m[1]] = Number(m[2]) === 999 ? null : Number(m[2]) + 5000
      return antwoord(200, { data })
    }
    if (q.includes('product(id:')) {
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
  assert.deepEqual(r, { nieuw: 2, gekoppeld: 1, alAanwezig: 0, meer: false })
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
  assert.deepEqual(r, { nieuw: 0, gekoppeld: 0, alAanwezig: 0, meer: false })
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
  assert.deepEqual(r, { nieuw: 0, gekoppeld: 0, alAanwezig: 1, meer: false })
  assert.equal(await db.receipts.where('date').equals('2026-12-18').count(), 1)
})

await t('met ingeleverd statiegeld koppelt de bon op het gepinde bedrag', async () => {
  ah.bonnen.push(bon('B5', '2026-12-19T09:00:00.000Z', [{ id: 106, name: 'COLA', qty: 2, amount: 3, deposit: 0.3 }], null, 1.35))
  const tx = await db.transactions.add({ date: '2026-12-19', amount: 1.95, type: 'debit', category: 'boodschappen', note: 'Albert Heijn 1234' })
  const r = await S.syncAhBonnen({ nu: NU + 3500 })
  assert.deepEqual(r, { nieuw: 1, gekoppeld: 1, alAanwezig: 0, meer: false })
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
  assert.deepEqual(r, { nieuw: 2, gekoppeld: 0, alAanwezig: 0, meer: false })
  const opDieDag = await db.receipts.where('date').equals('2026-12-17').toArray()
  assert.deepEqual(opDieDag.map(b => b.ahId).sort(), ['B6', 'B7'])
})

await t('automatisch ophalen wacht zes uur na de vorige ronde en gooit nooit', async () => {
  ah.bonnen.push(bon('B4', '2026-12-20T09:00:00.000Z', [{ id: 105, name: 'THEE', amount: 1.99 }]))
  assert.equal(await S.autoSyncAh({ nu: NU + 60_000 }), null)
  const r = await S.autoSyncAh({ nu: NU + S.AUTO_INTERVAL_MS + 4000 })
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

console.log(`\n${pass} geslaagd, ${fail} mislukt`)
if (fail) process.exit(1)
