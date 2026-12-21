// Praten met de server achter de AH-app, via het eigen doorgeefluik (worker/ah-proxy.js).
// Niet-officiële API: AH kan hem zonder aankondiging wijzigen. Zie docs/ah-koppeling.md.
//
// Wat hier bewaard wordt staat alleen in de database op dit toestel:
//   ahProxyUrl  het adres van het doorgeefluik
//   ahTokens    { accessToken, refreshToken, expiresAt }; geheim, gaat in geen enkele back-up mee
//               (zie isSecretSettingKey in utils/backup.js)

import { db } from '../../db/db'

export const AH_PROXY_SETTING = 'ahProxyUrl'
export const AH_TOKENS_SETTING = 'ahTokens'
export const AH_CLIENT_ID = 'appie-ios'
export const AH_LOGIN_URL = 'https://login.ah.nl/login?client_id=appie-ios&response_type=code&redirect_uri=appie://login-exit'

const TIMEOUT_MS = 30_000
// Verversen krijgt meer tijd: AH trekt het oude refresh-token in zodra het nieuwe is uitgegeven, dus
// een antwoord dat we zelf afbreken kost een nieuwe login.
const TIMEOUT_VERVERSEN_MS = 90_000
// Een token dat bijna verloopt nu al verversen, zodat het niet halverwege een reeks verzoeken ophoudt.
const MARGE_MS = 60_000

export class AhError extends Error {
  /** @param {'config'|'auth'|'netwerk'|'server'} soort */
  constructor(soort, message, status = null) {
    super(message)
    this.name = 'AhError'
    this.soort = soort
    this.status = status
  }
}

/** Alleen https, behalve op localhost: de tokens gaan over deze verbinding. */
export function normaliseerProxyUrl(invoer) {
  const s = String(invoer ?? '').trim().replace(/\/+$/, '')
  if (!s) return ''
  let url
  try { url = new URL(s) } catch { return null }
  const lokaal = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  if (url.protocol !== 'https:' && !(lokaal && url.protocol === 'http:')) return null
  return url.origin + url.pathname.replace(/\/+$/, '')
}

/**
 * Haalt de inlogcode uit wat de gebruiker plakt: de kale code, de regel
 * `appie://login-exit?code=…` of een stuk antwoord uit DevTools met rommel erachter.
 */
export function leesCode(invoer) {
  const s = String(invoer ?? '').trim()
  if (!s) return ''
  const m = /[?&]code=([A-Za-z0-9._~-]+)/.exec(s)
  if (m) return m[1]
  return /^[A-Za-z0-9._~-]+$/.test(s) ? s : ''
}

export async function getAhConfig() {
  const [proxy, tokens] = await Promise.all([db.settings.get(AH_PROXY_SETTING), db.settings.get(AH_TOKENS_SETTING)])
  return {
    proxyUrl: proxy?.value ?? '',
    tokens: tokens?.value ?? null,
    gekoppeld: Boolean(proxy?.value && tokens?.value?.refreshToken),
  }
}

export async function setAhProxyUrl(invoer) {
  const url = normaliseerProxyUrl(invoer)
  if (url === null) throw new AhError('config', 'Het adres van het doorgeefluik moet met https:// beginnen.')
  if (url) await db.settings.put({ key: AH_PROXY_SETTING, value: url })
  else {
    // Zonder adres is er geen koppeling meer; dan ook geen login laten liggen.
    await db.settings.delete(AH_PROXY_SETTING)
    await db.settings.delete(AH_TOKENS_SETTING)
  }
  return url
}

/** Verwijdert de tokens van dit toestel. Bonnen die al zijn opgehaald blijven staan. */
export async function ontkoppelAh() {
  await db.settings.delete(AH_TOKENS_SETTING)
}

async function bewaarTokens(data, nu = Date.now()) {
  if (!data?.access_token || !data?.refresh_token) throw new AhError('auth', 'AH gaf geen geldig token terug.')
  const tokens = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: nu + Math.max(0, Number(data.expires_in) || 0) * 1000,
  }
  await db.settings.put({ key: AH_TOKENS_SETTING, value: tokens })
  return tokens
}

async function post(proxyUrl, pad, body, token = null, timeoutMs = TIMEOUT_MS) {
  if (!proxyUrl) throw new AhError('config', 'Er is nog geen doorgeefluik ingesteld.')
  const stop = new AbortController()
  let timer
  // De tijdslimiet geldt voor het hele verzoek, ook voor het binnenhalen van het antwoord zelf.
  const limiet = new Promise((_, weiger) => { timer = setTimeout(() => { stop.abort(); weiger(new Error('te laat')) }, timeoutMs) })
  let antwoord
  let data = null
  try {
    antwoord = await Promise.race([fetch(proxyUrl + pad, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal: stop.signal,
    }), limiet])
    const tekst = await Promise.race([antwoord.text(), limiet])
    try { data = JSON.parse(tekst) } catch { /* geen JSON: hieronder afgehandeld op status */ }
  } catch {
    throw new AhError('netwerk', 'Het doorgeefluik is niet bereikbaar. Controleer het adres en je verbinding.')
  } finally {
    clearTimeout(timer)
  }
  if (antwoord.status === 401) throw new AhError('auth', 'AH weigert de login. Log opnieuw in.', 401)
  if (antwoord.status === 403) throw new AhError('server', 'AH weigert het doorgeefluik (403). Dat ligt niet aan je login of je instellingen.', 403)
  if (!antwoord.ok || data == null) throw new AhError('server', `AH gaf een fout (${antwoord.status}).`, antwoord.status)
  return data
}

/** Wisselt de eenmalige inlogcode in voor tokens en bewaart ze op dit toestel. */
export async function loginMetCode(invoer) {
  const code = leesCode(invoer)
  if (!code) throw new AhError('auth', 'Hier staat geen inlogcode in. Plak de regel die begint met appie://login-exit?code=')
  const { proxyUrl } = await getAhConfig()
  let data
  try {
    data = await post(proxyUrl, '/mobile-auth/v1/auth/token', { clientId: AH_CLIENT_ID, code })
  } catch (err) {
    // Alleen een afgewezen code zo noemen; bij een storing hoeft er geen nieuwe code te komen.
    if (err instanceof AhError && (err.soort === 'auth' || err.status === 400)) {
      throw new AhError('auth', 'AH accepteert deze code niet. Een code werkt één keer en maar kort; log opnieuw in en plak de nieuwe.', err.status)
    }
    throw err
  }
  await bewaarTokens(data)
}

// Eén verversing tegelijk: AH geeft bij verversen een nieuw refresh-token, en twee gelijktijdige
// verversingen met hetzelfde oude token kunnen elkaar ongeldig maken.
let verversing = null

/** Een bruikbaar access-token; ververst en bewaart het nieuwe paar als het oude verlopen is. */
export async function geldigToken({ nu = Date.now(), forceer = false } = {}) {
  const { proxyUrl, tokens } = await getAhConfig()
  if (!tokens?.refreshToken) throw new AhError('auth', 'Je bent nog niet ingelogd bij AH.')
  if (!forceer && tokens.accessToken && tokens.expiresAt - MARGE_MS > nu) return tokens.accessToken
  verversing ??= (async () => {
    try {
      const data = await post(proxyUrl, '/mobile-auth/v1/auth/token/refresh', { clientId: AH_CLIENT_ID, refreshToken: tokens.refreshToken }, null, TIMEOUT_VERVERSEN_MS)
      // Intussen ontkoppeld of opnieuw ingelogd: dit antwoord hoort bij een login die er niet meer is.
      const nu2 = (await getAhConfig()).tokens
      if (nu2?.refreshToken !== tokens.refreshToken) throw new AhError('auth', 'Je bent niet meer ingelogd bij AH.')
      return (await bewaarTokens(data, nu)).accessToken
    } catch (err) {
      // Een ingetrokken of verlopen login: AH antwoordt daar met 400 of 401 op.
      if (err instanceof AhError && (err.status === 400 || err.status === 401)) {
        throw new AhError('auth', 'AH weigert de login. Log opnieuw in.', err.status)
      }
      throw err
    } finally {
      verversing = null
    }
  })()
  return verversing
}

/** Eén GraphQL-verzoek. Bij een geweigerd token één keer verversen en opnieuw proberen. */
export async function graphql(query, variables = {}) {
  const { proxyUrl } = await getAhConfig()
  const vraag = async token => {
    const data = await post(proxyUrl, '/graphql', { query, variables }, token)
    if (data.errors?.length && !data.data) throw new AhError('server', `AH gaf een fout: ${String(data.errors[0]?.message ?? 'onbekend').slice(0, 120)}`)
    return data.data ?? data
  }
  try {
    return await vraag(await geldigToken())
  } catch (err) {
    if (!(err instanceof AhError) || err.status !== 401) throw err
    return vraag(await geldigToken({ forceer: true }))
  }
}

export const Q_LIJST = `query FetchPosReceipts($offset: Int!, $limit: Int!) {
  posReceiptsPage(pagination: {offset: $offset, limit: $limit}) {
    posReceipts { id dateTime totalAmount { amount } }
  }
}`

export const Q_BON = `query FetchReceipt($id: String!) {
  posReceiptDetails(id: $id) {
    id
    products { id quantity name price { amount } amount { amount } deposit { amount } weight { amount unit } }
    discounts { name amount { amount } }
    payments { method amount { amount } }
  }
}`

/** Bonnen, nieuwste eerst. */
export async function haalBonnenLijst(offset = 0, limit = 50) {
  const data = await graphql(Q_LIJST, { offset, limit })
  return data?.posReceiptsPage?.posReceipts ?? []
}

export async function haalBon(id) {
  const data = await graphql(Q_BON, { id })
  return data?.posReceiptDetails ?? null
}

const alleenGetallen = ids => [...new Set(ids.map(Number).filter(n => Number.isInteger(n) && n > 0))]

function stukken(lijst, grootte) {
  const uit = []
  for (let i = 0; i < lijst.length; i += grootte) uit.push(lijst.slice(i, i + grootte))
  return uit
}

// De nummers zijn tot gehele getallen teruggebracht, dus invoegen in de query is veilig. Het
// doorgeefluik laat precies deze vorm door (worker/ah-proxy.js).
export const vraagOmzetten = nummers => `query Convert { ${nummers.map((n, i) => `p${i}: productConvertId(sourceId: ${n})`).join(' ')} }`
export const vraagProducten = nummers => `query P { ${nummers.map((n, i) => `p${i}: product(id: ${n}) { id title brand salesUnitSize category }`).join(' ')} }`

/**
 * Kassanummers → webshopnummers, in groepen via aliassen. Zonder koppeling: `null`.
 * Nummers waarvan het opzoeken zelf mislukte komen in `mislukt` en ontbreken in het resultaat.
 */
export async function zetNummersOm(kassaNummers, { mislukt = new Set() } = {}) {
  const uit = {}
  for (const deel of stukken(alleenGetallen(kassaNummers), 40)) {
    let data
    try {
      data = await graphql(vraagOmzetten(deel))
    } catch (err) {
      if (err instanceof AhError && err.soort === 'auth') throw err
      deel.forEach(n => mislukt.add(n))
      continue
    }
    deel.forEach((n, i) => { uit[n] = data?.[`p${i}`] ?? null })
  }
  return uit
}

/**
 * Webshopnummers → { title, brand, size, category }. Een onbekend product ontbreekt in het resultaat.
 * Nummers waarvan het opzoeken zelf mislukte komen in `mislukt`, zodat de aanroeper "bestaat niet"
 * en "nu even niet gelukt" uit elkaar kan houden.
 */
export async function haalProducten(webNummers, { mislukt = new Set() } = {}) {
  const uit = {}
  for (const deel of stukken(alleenGetallen(webNummers), 25)) {
    let data
    try {
      data = await graphql(vraagProducten(deel))
    } catch (err) {
      // Productnamen zijn een aanvulling: zonder blijft de bonnaam staan. Een loginfout wel doorgeven.
      if (err instanceof AhError && err.soort === 'auth') throw err
      deel.forEach(n => mislukt.add(n))
      continue
    }
    deel.forEach((n, i) => {
      const p = data?.[`p${i}`]
      if (p) uit[n] = { title: p.title ?? '', brand: p.brand ?? '', size: p.salesUnitSize ?? '', category: p.category ?? '' }
    })
  }
  return uit
}
