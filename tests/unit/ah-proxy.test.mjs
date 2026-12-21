// Het doorgeefluik (worker/ah-proxy.js): wie mag aankloppen, wat gaat er door, wat komt er terug.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'

const { handle, toegestaneHerkomsten } = await import(new URL('../../worker/ah-proxy.js', import.meta.url).href)
const C = await import(new URL('../../src/utils/ah/client.js', import.meta.url).href)
const VRAAG = 'query P { p0: product(id: 1) { id title brand salesUnitSize category } }'

let pass = 0, fail = 0
async function t(naam, fn) {
  try { await fn(); pass++; console.log(`  ok ${naam}`) }
  catch (e) { fail++; console.log(`  FAIL ${naam}\n    ${e.stack ?? e.message}`) }
}

const APP = 'https://app.example'
const env = { ALLOWED_ORIGINS: `${APP}, http://localhost:5173/` }
const verzoek = (pad, { method = 'POST', origin = APP, auth = 'Bearer tok', body = JSON.stringify({ query: VRAAG }) } = {}) =>
  new Request(`https://luik.example${pad}`, {
    method,
    headers: { ...(origin ? { Origin: origin } : {}), ...(auth ? { Authorization: auth } : {}), 'Content-Type': 'application/json', Cookie: 'sessie=1' },
    body: method === 'POST' ? body : undefined,
  })

let gezien = null
const ahOk = async (url, init) => { gezien = { url, init }; return new Response('{"data":{"ok":true}}', { status: 200, headers: { 'Content-Type': 'application/json' } }) }

await t('de lijst met herkomsten wordt gelezen zonder spaties en slotstreep', () => {
  assert.deepEqual(toegestaneHerkomsten(env), [APP, 'http://localhost:5173'])
  assert.deepEqual(toegestaneHerkomsten({}), [])
})

await t('een vreemde of ontbrekende herkomst wordt geweigerd en bereikt AH niet', async () => {
  gezien = null
  for (const origin of ['https://kwaad.example', null]) {
    const r = await handle(verzoek('/graphql', { origin }), env, ahOk)
    assert.equal(r.status, 403)
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), null)
  }
  assert.equal((await handle(verzoek('/graphql'), {}, ahOk)).status, 403, 'zonder ALLOWED_ORIGINS mag niemand')
  assert.equal(gezien, null)
})

await t('de voorvraag van de browser krijgt de CORS-headers', async () => {
  const r = await handle(verzoek('/graphql', { method: 'OPTIONS', auth: null }), env, ahOk)
  assert.equal(r.status, 204)
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), APP)
  assert.match(r.headers.get('Access-Control-Allow-Headers'), /authorization/)
})

await t('alleen POST naar de drie bekende paden gaat door', async () => {
  assert.equal((await handle(verzoek('/graphql', { method: 'GET' }), env, ahOk)).status, 405)
  assert.equal((await handle(verzoek('/mobile-services/v1/iets'), env, ahOk)).status, 404)
  assert.equal((await handle(verzoek('/'), env, ahOk)).status, 404)
  for (const pad of ['/graphql', '/mobile-auth/v1/auth/token', '/mobile-auth/v1/auth/token/refresh']) {
    assert.equal((await handle(verzoek(pad), env, ahOk)).status, 200, pad)
  }
})

await t('het verzoek gaat naar AH met de headers van de AH-app en het token, zonder cookies of herkomst', async () => {
  const r = await handle(verzoek('/graphql'), env, ahOk)
  assert.equal(gezien.url, 'https://api.ah.nl/graphql')
  assert.equal(gezien.init.method, 'POST')
  assert.equal(gezien.init.body, JSON.stringify({ query: VRAAG, variables: {} }))
  assert.equal(gezien.init.headers.Authorization, 'Bearer tok')
  assert.equal(gezien.init.headers['x-client-name'], 'appie-ios')
  assert.match(gezien.init.headers['User-Agent'], /^Appie\//)
  assert.equal(gezien.init.headers.Cookie, undefined)
  assert.equal(gezien.init.headers.Origin, undefined)
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), APP)
  assert.equal(r.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await r.json(), { data: { ok: true } })
})

await t('de status van AH komt ongewijzigd terug en een gezipt foutantwoord wordt uitgepakt', async () => {
  const zip = async () => new Response(gzipSync(Buffer.from('{"fout":"kapot"}')), { status: 400 })
  const r = await handle(verzoek('/graphql'), env, zip)
  assert.equal(r.status, 400)
  assert.deepEqual(await r.json(), { fout: 'kapot' })
})

await t('een te groot verzoek en een onbereikbare AH geven een nette fout', async () => {
  assert.equal((await handle(verzoek('/graphql', { body: 'x'.repeat(70_000) }), env, ahOk)).status, 413)
  const r = await handle(verzoek('/graphql'), env, async () => { throw new Error('netwerk') })
  assert.equal(r.status, 502)
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), APP)
})

await t('de vier vragen zoals de app ze stuurt gaan door', async () => {
  const reeks = Array.from({ length: 40 }, (_, i) => 1000 + i)
  for (const query of [C.Q_LIJST, C.Q_BON, C.vraagOmzetten([7]), C.vraagOmzetten(reeks), C.vraagProducten([7]), C.vraagProducten(reeks.slice(0, 25))])
    assert.equal((await handle(verzoek('/graphql', { body: JSON.stringify({ query, variables: { id: 'B1' } }) }), env, ahOk)).status, 200, query)
})

await t('een andere vraag komt er niet door, ook niet onder de naam van een bekende', async () => {
  gezien = null
  const anders = [
    'mutation Wis { x }',
    'query Profiel { member { email } }',
    'query P { member { email address { street } } }',
    'query P { p0: product(id: 1) { id title brand salesUnitSize category } member { email } }',
    'query FetchReceipt($id: String!) { posReceiptDetails(id: $id) { id } member { email } }',
    'query Convert { p0: productConvertId(sourceId: 1) } mutation M { y }',
    '{ x }',
  ]
  for (const query of anders) assert.equal((await handle(verzoek('/graphql', { body: JSON.stringify({ query }) }), env, ahOk)).status, 400, query)
  for (const body of ['geen json', '{}', '[]', JSON.stringify([{ query: VRAAG }])])
    assert.equal((await handle(verzoek('/graphql', { body }), env, ahOk)).status, 400, body)
  assert.equal(gezien, null, 'een geweigerde vraag bereikt AH niet')
})

await t('naar AH gaat alleen de gecontroleerde vraag met haar variabelen', async () => {
  // Een dubbele sleutel: wat hier gecontroleerd is, is ook wat AH te lezen krijgt.
  const body = `{"query":"mutation Wis { x }","query":${JSON.stringify(VRAAG)},"operationName":"Wis","extensions":{"x":1},"variables":{"a":1}}`
  assert.equal((await handle(verzoek('/graphql', { body }), env, ahOk)).status, 200)
  assert.equal(gezien.init.body, JSON.stringify({ query: VRAAG, variables: { a: 1 } }))
})

console.log(`\n${pass} geslaagd, ${fail} mislukt`)
if (fail) process.exit(1)
