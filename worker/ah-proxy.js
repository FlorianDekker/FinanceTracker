// Doorgeefluik voor de AH-koppeling (Cloudflare Worker).
//
// De server achter de AH-app weigert verzoeken vanuit een browser (geen CORS). Dit programma
// staat ertussen: het neemt een verzoek van FinanceTracker aan, stuurt het door naar AH met de
// headers van de AH-app, en geeft het antwoord terug met de CORS-headers die de browser nodig
// heeft. Het bewaart niets en logt niets: tokens en bonnen gaan er alleen doorheen.
//
// Instellen en uitrollen: zie docs/ah-koppeling.md. Hier staan geen geheimen in.

const AH = 'https://api.ah.nl'

// Alleen wat de app nodig heeft; al het andere wordt geweigerd.
const PADEN = new Set([
  '/graphql',
  '/mobile-auth/v1/auth/token',
  '/mobile-auth/v1/auth/token/refresh',
])

const AH_HEADERS = {
  'User-Agent': 'Appie/9.28 (iPhone17,3; iPhone; CPU OS 26_1 like Mac OS X)',
  'x-client-name': 'appie-ios',
  'x-client-version': '9.28',
  'x-application': 'AHWEBSHOP',
  Accept: 'application/json',
  'Content-Type': 'application/json',
}

const MAX_BODY = 64 * 1024

// De vier vragen die de app stelt (src/utils/ah/client.js), letterlijk. Al het andere komt er niet
// door: een andere vraag onder dezelfde naam niet, en ook niets wat iets wijzigt. Een test houdt
// deze lijst gelijk aan wat de app stuurt.
const plat = s => String(s).replace(/\s+/g, ' ').trim()
const VASTE_VRAGEN = new Set([
  'query FetchPosReceipts($offset: Int!, $limit: Int!) { posReceiptsPage(pagination: {offset: $offset, limit: $limit}) { posReceipts { id dateTime totalAmount { amount } } } }',
  'query FetchReceipt($id: String!) { posReceiptDetails(id: $id) { id products { id quantity name price { amount } amount { amount } deposit { amount } weight { amount unit } } discounts { name amount { amount } } payments { method amount { amount } } } }',
])
const REEKS_VRAGEN = [
  /^query Convert \{ (p\d+: productConvertId\(sourceId: \d+\) )+\}$/,
  /^query P \{ (p\d+: product\(id: \d+\) \{ id title brand salesUnitSize category \} )+\}$/,
]

/**
 * Geeft het verzoek terug zoals het naar AH mag, of `null`. Alleen `query` en `variables` gaan
 * door, opnieuw opgeschreven: wat AH leest is zo precies wat hier is gecontroleerd.
 */
export function graphqlVerzoek(body) {
  let inhoud
  try { inhoud = JSON.parse(body) } catch { return null }
  if (!inhoud || typeof inhoud !== 'object' || Array.isArray(inhoud) || typeof inhoud.query !== 'string') return null
  const vraag = plat(inhoud.query)
  if (!VASTE_VRAGEN.has(vraag) && !REEKS_VRAGEN.some(r => r.test(vraag))) return null
  const variables = inhoud.variables && typeof inhoud.variables === 'object' && !Array.isArray(inhoud.variables) ? inhoud.variables : {}
  return JSON.stringify({ query: inhoud.query, variables })
}

/** De herkomsten die mogen aankloppen: `ALLOWED_ORIGINS` in wrangler.toml, komma-gescheiden. */
export function toegestaneHerkomsten(env) {
  return String(env?.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(Boolean)
}

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
    'Cache-Control': 'no-store',
  }
}

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

/** AH stuurt foutantwoorden soms gezipt terug zonder dat erbij te zeggen. */
async function pakUit(buffer) {
  const bytes = new Uint8Array(buffer)
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return buffer
  const stroom = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Response(stroom).arrayBuffer()
}

export async function handle(request, env, fetchImpl = fetch) {
  const origin = request.headers.get('Origin') ?? ''
  const toegestaan = toegestaneHerkomsten(env)
  // Zonder herkomst of met een vreemde herkomst: geen CORS-headers, de browser blokkeert het zelf.
  if (!origin || !toegestaan.includes(origin)) return json(403, { fout: 'Deze herkomst is niet toegestaan.' })

  const kop = cors(origin)
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: kop })
  if (request.method !== 'POST') return json(405, { fout: 'Alleen POST.' }, kop)

  const pad = new URL(request.url).pathname.replace(/\/+$/, '')
  if (!PADEN.has(pad)) return json(404, { fout: 'Onbekend pad.' }, kop)

  let body = await request.text()
  if (body.length > MAX_BODY) return json(413, { fout: 'Verzoek te groot.' }, kop)
  if (pad === '/graphql') {
    body = graphqlVerzoek(body)
    if (body == null) return json(400, { fout: 'Deze vraag is niet toegestaan.' }, kop)
  }

  const headers = { ...AH_HEADERS }
  const auth = request.headers.get('Authorization')
  if (auth) headers.Authorization = auth

  let antwoord
  try {
    antwoord = await fetchImpl(AH + pad, { method: 'POST', headers, body })
  } catch {
    return json(502, { fout: 'AH is niet bereikbaar.' }, kop)
  }
  const inhoud = await pakUit(await antwoord.arrayBuffer())
  return new Response(inhoud, {
    status: antwoord.status,
    headers: { 'Content-Type': antwoord.headers.get('Content-Type') ?? 'application/json', ...kop },
  })
}

export default {
  fetch: (request, env) => handle(request, env),
}
