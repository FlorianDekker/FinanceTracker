// AH-koppeling van begin tot eind tegen een nagespeeld doorgeefluik: inloggen, token verversen,
// bonnen ophalen, opslaan en koppelen. Alle gegevens zijn verzonnen; er gaat niets het netwerk op.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'

const SRC = new URL('../../src', import.meta.url).href
const { db } = await import(`${SRC}/db/db.js`)
const C = await import(`${SRC}/utils/ah/client.js`)
const S = await import(`${SRC}/utils/ah/sync.js`)
const { isSecretSettingKey, createBackup } = await import(`${SRC}/utils/backup.js`)
const { removeReceipt, unlinkReceipt, linkToTransaction } = await import(`${SRC}/hooks/useReceipts.js`)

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
  bonFout: new Map(),      // bon-id → wat AH antwoordt in plaats van de bon: 500 of 'leeg' (data null)
  omzetFout: false,        // kassanummers omzetten geeft 503
  refreshStatus: 401,      // waarmee AH een ingetrokken login weigert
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
    if (body.refreshToken !== ah.refresh) return antwoord(ah.refreshStatus, { error: 'invalid_grant' })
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
      const stuk = ah.bonFout.get(body.variables.id)
      if (stuk === 'leeg') return antwoord(200, { data: null, errors: [{ message: 'Cannot return null for non-nullable field' }] })
      if (stuk) return antwoord(stuk, {})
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
      if (ah.omzetFout) return antwoord(503, {})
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

await t('zelf opnieuw koppelen heft "zelf losgemaakt" op', async () => {
  const b10 = await bonVan('B10')
  const tx = await db.transactions.where('date').equals('2026-12-14').filter(x => x.amount === 8.65).first()
  await linkToTransaction(b10.id, tx.id)
  assert.equal((await bonVan('B10')).handmatigLos, false)
  // De maand opnieuw inlezen: de bankregel is nieuw, de bon is weer los zonder dat jij dat deed.
  await db.receipts.update(b10.id, { transactionId: null, status: 'extracted' })
  await db.transactions.update(tx.id, { receiptId: null })
  assert.equal(await S.koppelLosseAhBonnen(), 1)
})

await t('twee losse bonnen met hetzelfde bedrag: de uitgave gaat naar de bon van dezelfde dag, niet naar de oudste', async () => {
  // Gedeelde bonuskaart: de aankoop van dinsdag is met een andere pas betaald en staat niet op het afschrift.
  ah.bonnen.push(
    bon('P1', '2026-12-08T09:00:00.000Z', [{ id: 120, name: 'KAAS', amount: 4.99 }]),
    bon('P2', '2026-12-10T09:00:00.000Z', [{ id: 120, name: 'KAAS', amount: 4.99 }]),
  )
  await S.syncAhBonnen({ nu: NU + 4010 })
  const tx = await db.transactions.add({ date: '2026-12-10', amount: 4.99, type: 'debit', category: 'boodschappen', note: 'Albert Heijn 1234' })
  assert.equal(await S.koppelLosseAhBonnen(), 1)
  assert.equal((await bonVan('P1')).transactionId, null)
  assert.equal((await bonVan('P2')).transactionId, tx)
})

await t('komen beide bonnen in dezelfde ronde binnen als de uitgave er al staat, dan gaat die ook naar de bon van dezelfde dag', async () => {
  ah.bonnen.push(
    bon('R1', '2026-12-05T09:00:00.000Z', [{ id: 122, name: 'JAM', amount: 2.87 }]),
    bon('R2', '2026-12-07T09:00:00.000Z', [{ id: 122, name: 'JAM', amount: 2.87 }]),
  )
  const tx = await db.transactions.add({ date: '2026-12-07', amount: 2.87, type: 'debit', category: 'boodschappen', note: 'Albert Heijn 1234' })
  const r = await S.syncAhBonnen({ nu: NU + 4015 })
  assert.deepEqual([r.nieuw, r.gekoppeld], [2, 1])
  assert.equal((await bonVan('R1')).transactionId, null)
  assert.equal((await bonVan('R2')).transactionId, tx)
})

await t('één pdf-bon dekt één aankoop: de tweede AH-bon van die dag met hetzelfde totaal komt wel binnen', async () => {
  const pdf = await db.receipts.add({ date: '2026-12-09', total: 10, merchant: 'Albert Heijn', merchantKey: 'albert heijn', items: [], discounts: [], status: 'extracted', transactionId: null })
  ah.bonnen.push(
    bon('T1', '2026-12-09T09:00:00.000Z', [{ id: 123, name: 'NOTEN', amount: 10 }], null, 0, 'CONTANT'),
    bon('T2', '2026-12-09T15:00:00.000Z', [{ id: 123, name: 'NOTEN', amount: 10 }], null, 0, 'CONTANT'),
  )
  const r = await S.syncAhBonnen({ nu: NU + 4017 })
  assert.deepEqual([r.nieuw, r.alAanwezig], [1, 1])
  assert.equal(await bonVan('T1'), undefined)
  assert.equal((await bonVan('T2')).total, 10)
  assert.equal((await db.receipts.get(pdf)).ahTweeling, 'T1')
})

await t('past een uitgave even goed bij twee losse bonnen, dan wordt er niets gekoppeld', async () => {
  ah.bonnen.push(
    bon('Q1', '2026-12-04T09:00:00.000Z', [{ id: 121, name: 'VLA', amount: 3.21 }]),
    bon('Q2', '2026-12-06T09:00:00.000Z', [{ id: 121, name: 'VLA', amount: 3.21 }]),
  )
  await S.syncAhBonnen({ nu: NU + 4020 })
  await db.transactions.add({ date: '2026-12-05', amount: 3.21, type: 'debit', category: 'boodschappen', note: 'Albert Heijn 1234' })
  assert.equal(await S.koppelLosseAhBonnen(), 0)
  // Komt er een uitgave bij op de dag van de tweede bon, dan is die van die bon; de eerste blijft los.
  await db.transactions.add({ date: '2026-12-06', amount: 3.21, type: 'debit', category: 'boodschappen', note: 'Albert Heijn 1234' })
  assert.equal(await S.koppelLosseAhBonnen(), 1)
  assert.equal((await bonVan('Q1')).transactionId, null)
  assert.notEqual((await bonVan('Q2')).transactionId, null)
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

await t('een bon waar AH een fout op geeft houdt de bonnen erna niet tegen', async () => {
  ah.bonnen.push(
    bon('K1', '2026-12-02T09:00:00.000Z', [{ id: 111, name: 'RIJST', amount: 1.12 }]),
    bon('K2', '2026-12-02T10:00:00.000Z', [{ id: 111, name: 'RIJST', amount: 1.13 }]),
    bon('K3', '2026-12-02T11:00:00.000Z', [{ id: 111, name: 'RIJST', amount: 1.14 }]),
  )
  ah.bonFout.set('K1', 500).set('K2', 'leeg')
  const r = await S.syncAhBonnen({ nu: NU + 4250 })
  assert.deepEqual([r.nieuw, r.mislukt], [1, 2])
  assert.equal((await bonVan('K3')).total, 1.14)
  ah.bonFout.clear()
  const r2 = await S.syncAhBonnen({ nu: NU + 4260 })
  assert.deepEqual([r2.nieuw, r2.mislukt], [2, 0])
})

await t('geeft AH op elke bon een fout, dan stopt de ronde na een paar pogingen', async () => {
  for (let i = 0; i < 8; i += 1) {
    ah.bonnen.push(bon(`S${i}`, `2026-12-03T10:0${i}:00.000Z`, [{ id: 111, name: 'RIJST', amount: 1.2 + i / 100 }]))
    ah.bonFout.set(`S${i}`, 500)
  }
  const voor = verzoekenNaar('posReceiptDetails')
  await assert.rejects(() => S.syncAhBonnen({ nu: NU + 4270 }), /AH gaf een fout \(500\)/)
  assert.equal(verzoekenNaar('posReceiptDetails') - voor, 5)
  ah.bonFout.clear()
  assert.equal((await S.syncAhBonnen({ nu: NU + 4280 })).nieuw, 8)
})

await t('lukt het opzoeken van productnamen niet, dan wacht de bon een ronde en komt hij daarna met de volle naam', async () => {
  ah.bonnen.push(bon('B12', '2026-12-13T10:00:00.000Z', [{ id: 201, name: 'AH HALFV MLK', amount: 1.19 }]))
  ah.productFout = true
  try {
    const r = await S.syncAhBonnen({ nu: NU + 4300 })
    assert.deepEqual([r.nieuw, r.mislukt], [0, 1])
    assert.equal(await bonVan('B12'), undefined)
    assert.equal('201' in (await db.settings.get(S.AH_PRODUCTS_SETTING)).value, false)
  } finally { ah.productFout = false }
  const r2 = await S.syncAhBonnen({ nu: NU + 4310 })
  assert.deepEqual([r2.nieuw, r2.mislukt], [1, 0])
  assert.equal((await bonVan('B12')).items[0].name, 'Product 201')
  assert.deepEqual((await S.getAhSyncState()).productPogingen, {})
})

await t('blijft het opzoeken mislukken, dan komt de bon na twee keer wachten met de kassanaam binnen', async () => {
  ah.bonnen.push(bon('B13', '2026-12-13T11:00:00.000Z', [{ id: 202, name: 'AH KWARK', amount: 1.59 }, { id: 101, name: 'MELK', amount: 1.29 }]))
  ah.omzetFout = true
  try {
    assert.equal((await S.syncAhBonnen({ nu: NU + 4320 })).mislukt, 1)
    assert.equal((await S.syncAhBonnen({ nu: NU + 4330 })).mislukt, 1)
    const r = await S.syncAhBonnen({ nu: NU + 4340 })
    assert.deepEqual([r.nieuw, r.mislukt], [1, 0])
  } finally { ah.omzetFout = false }
  assert.deepEqual((await bonVan('B13')).items.map(i => i.name), ['AH KWARK', 'Product 101'])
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
  // AH weigert een ingetrokken login met 400 of 401; in beide gevallen moet het inlogveld terugkomen.
  for (const [i, status] of [400, 401].entries()) {
    ah.refreshStatus = status
    await S.wisAhFout()
    assert.equal(await S.autoSyncAh({ nu: NU + (3 + i) * S.AUTO_INTERVAL_MS }), null)
    const staat = await S.getAhSyncState()
    assert.match(staat.lastError, /Log opnieuw in/)
    assert.equal(staat.lastErrorSoort, 'auth', String(status))
  }
})

await t('ontkoppelen haalt de login weg en laat de bonnen staan', async () => {
  const aantal = await db.receipts.count()
  await C.ontkoppelAh()
  assert.equal((await C.getAhConfig()).gekoppeld, false)
  assert.equal(await db.receipts.count(), aantal)
})

await t('ook zonder login worden losse bonnen nog gekoppeld als de bankregel binnenkomt', async () => {
  const b4 = await bonVan('B4')
  assert.equal(b4.transactionId, null)
  const tx = await db.transactions.add({ date: '2026-12-20', amount: 1.99, type: 'debit', category: 'boodschappen', note: 'Albert Heijn 1234' })
  assert.equal(await S.autoSyncAh({ nu: NU + 9 * S.AUTO_INTERVAL_MS }), null)
  assert.equal((await bonVan('B4')).transactionId, tx)
})

await t('het adres van het doorgeefluik leegmaken haalt ook de login weg', async () => {
  await db.settings.put({ key: C.AH_TOKENS_SETTING, value: { accessToken: 'a', refreshToken: 'r', expiresAt: 1 } })
  await C.setAhProxyUrl('')
  assert.equal(await db.settings.get(C.AH_TOKENS_SETTING), undefined)
})

await t('samenvoegen ziet de AH-bon en de gedeelde pdf van dezelfde aankoop als één bon', async () => {
  const { restoreBackup } = await import(`${SRC}/utils/backup.js`)
  const b4 = await bonVan('B4')
  const pdf = { ...b4, id: 9001, items: [], transactionId: null }
  for (const veld of ['ahId', 'source', 'payments', 'cardAmount']) delete pdf[veld]
  const kopie = await createBackup()
  kopie.tables.receipts = [pdf]
  kopie.tables.receiptItems = []
  kopie.tables.transactions = []
  const aantal = await db.receipts.count()
  await restoreBackup(kopie, { mode: 'merge' })
  assert.equal(await db.receipts.count(), aantal, 'de pdf-bon komt er niet naast')
  // Andersom: de pdf staat er al, de AH-bon komt uit de back-up.
  const metAh = await createBackup()
  await db.receipts.delete(b4.id)
  const pdfId = await db.receipts.add({ ...pdf, id: undefined })
  await restoreBackup(metAh, { mode: 'merge' })
  assert.equal(await db.receipts.count(), aantal)
  await db.receipts.delete(pdfId)
  await db.receipts.put(b4)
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
