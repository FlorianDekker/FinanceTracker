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

// De vier vragen die de app stelt (src/utils/ah/client.js). Al het andere, en alles wat iets
// wijzigt, komt er niet door.
const VRAGEN = /^\s*query\s+(FetchPosReceipts|FetchReceipt|Convert|P)\b/

function graphqlToegestaan(body) {
  let vraag
  try { vraag = JSON.parse(body)?.query } catch { return false }
  return typeof vraag === 'string' && VRAGEN.test(vraag) && !/\b(mutation|subscription)\b/.test(vraag)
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

  const body = await request.text()
  if (body.length > MAX_BODY) return json(413, { fout: 'Verzoek te groot.' }, kop)
  if (pad === '/graphql' && !graphqlToegestaan(body)) return json(400, { fout: 'Deze vraag is niet toegestaan.' }, kop)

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
