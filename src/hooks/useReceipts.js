// Alles wat met bonnetjes te maken heeft: toevoegen (camera, bestand, PDF,
// klembord), uitlezen via de AI-dienst, corrigeren, koppelen aan een transactie
// en opruimen.
//
// Opzet zoals `useClaims.js`: losse async functies op moduleniveau (testbaar en
// overal aanroepbaar) plus een `useReceipts()`-hook die de live queries levert.

import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/db'
import { recordEvent, normalizeMerchant } from '../utils/merchantLearning'
import {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  ONVEILIGE_URL_MELDING,
  ReceiptExtractError,
  extractReceipt,
  isVeiligeBaseUrl,
  nameKey as productKey,
  parseAmount,
  parseDate,
  rond,
  validateReceipt,
} from '../utils/receipts/extract'
import { downscaleImage, isWaarschijnlijkHeic, makeThumb } from '../utils/receipts/image'
import { extractPdfText, renderPdfPages } from '../utils/receipts/pdfText'
import { normalizeGroup } from '../utils/receipts/groups'
import { bestMatch, findTransactionCandidates } from '../utils/receipts/match'
import { receiptItemRows } from '../utils/receipts/items'
import { heeftOnderscheidendeNaam, matchDiscounts } from '../utils/receipts/discounts'
import { receiptImageBytes } from '../utils/backup'

/* ------------------------------------------------------------------ *
 * Instellingen                                                         *
 * ------------------------------------------------------------------ */

// Let op: `isSecretSettingKey` in backup.js weert elke sleutel die met 'ai'
// begint. Zowel `ai` (baseUrl + model) als `aiApiKey` blijven dus vanzelf
// buiten backups — dat is precies de bedoeling voor de sleutel, en voor de
// baseUrl/het model is het onschuldig (die staan zo weer goed).
export const AI_SETTING = 'ai'
export const AI_KEY_SETTING = 'aiApiKey'
export const STORE_IMAGES_SETTING = 'receiptStoreImages'
export const STATS_SETTING = 'receiptStats'
export const GROUP_OVERRIDES_SETTING = 'receiptGroupOverrides'
export const DISCOUNT_LINKS_SETTING = 'receiptDiscountLinks'
export const PERSIST_SETTING = 'receiptPersistRequested'
// Versie van de vorm van `receiptItems`; bij een hogere versie worden alle
// regels één keer opnieuw afgeleid (zie `herbouwBonregels`).
export const ITEMS_VERSION_SETTING = 'receiptItemsVersion'
const ITEMS_VERSION = 2

export const RECEIPT_STATUSES = ['new', 'extracting', 'extracted', 'review', 'linked', 'error']

export const RECEIPT_STATUS_LABELS = {
  new: 'Nog niet uitgelezen',
  extracting: 'Bezig met uitlezen…',
  extracted: 'Uitgelezen',
  review: 'Te controleren',
  linked: 'Gekoppeld',
  error: 'Mislukt',
}

// Prijs per miljoen tokens (together.ai, gemeten september 2026).
export const MODEL_OPTIONS = [
  { id: 'Qwen/Qwen3.5-9B', label: 'Qwen 3.5 9B', hint: 'standaard · snel en goedkoop', in: 0.17, out: 0.25 },
  { id: 'MiniMaxAI/MiniMax-M3', label: 'MiniMax M3', hint: 'tweede kans bij een lastige bon', in: 0.3, out: 1.2 },
  { id: 'moonshotai/Kimi-K3', label: 'Kimi K3', hint: 'groot model, duurder', in: 0.6, out: 2.5 },
]

export const PROVIDER_PRESETS = [
  { id: 'together', label: 'Together.ai', baseUrl: 'https://api.together.xyz/v1', model: DEFAULT_MODEL },
  { id: 'custom', label: 'OpenAI-compatible (aangepast)', baseUrl: '', model: '' },
]

const DEFAULT_AI = { baseUrl: DEFAULT_BASE_URL, apiKey: '', model: DEFAULT_MODEL }
const DEFAULT_STATS = { count: 0, tokensIn: 0, tokensOut: 0, estCost: 0 }

export async function getAiConfig() {
  const [cfg, key] = await Promise.all([db.settings.get(AI_SETTING), db.settings.get(AI_KEY_SETTING)])
  const value = cfg?.value ?? {}
  return {
    baseUrl: String(value.baseUrl ?? '').trim() || DEFAULT_AI.baseUrl,
    model: String(value.model ?? '').trim() || DEFAULT_AI.model,
    // De sleutel staat apart opgeslagen; oude/handmatige rijen met de sleutel in
    // het `ai`-object blijven werken.
    apiKey: String(key?.value ?? value.apiKey ?? ''),
  }
}

/**
 * Slaat baseUrl/model op in `ai` en de sleutel los in `aiApiKey`. Een baseUrl
 * zonder https:// (behalve localhost) wordt geweigerd: de sleutel gaat mee in
 * elke aanroep. Leeg mag wel; dan geldt de standaard.
 */
export async function setAiConfig(patch = {}) {
  const url = String(patch.baseUrl ?? '').trim()
  if (url && !isVeiligeBaseUrl(url)) throw new Error(ONVEILIGE_URL_MELDING)
  const huidig = await getAiConfig()
  const next = { ...huidig, ...patch }
  await db.settings.put({ key: AI_SETTING, value: { baseUrl: next.baseUrl, model: next.model } })
  if ('apiKey' in patch) await db.settings.put({ key: AI_KEY_SETTING, value: String(patch.apiKey ?? '') })
  return next
}

export async function getStoreImages() {
  const row = await db.settings.get(STORE_IMAGES_SETTING)
  return row?.value !== false          // standaard aan
}

export async function setStoreImages(value) {
  await db.settings.put({ key: STORE_IMAGES_SETTING, value: value !== false })
  return value !== false
}

export async function getReceiptStats() {
  const row = await db.settings.get(STATS_SETTING)
  return { ...DEFAULT_STATS, ...(row?.value ?? {}) }
}

export async function getGroupOverrides() {
  const row = await db.settings.get(GROUP_OVERRIDES_SETTING)
  const value = row?.value
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {}
}

/** Onthoudt een handmatig gekozen groep per genormaliseerde productnaam. */
export async function setGroupOverride(nameKey, group) {
  const key = String(nameKey ?? '').trim()
  if (!key) return null
  const overrides = await getGroupOverrides()
  overrides[key] = normalizeGroup(group)
  await db.settings.put({ key: GROUP_OVERRIDES_SETTING, value: overrides })
  return overrides
}

/** Geleerde groepen winnen altijd van wat het model verzint. */
export function applyGroupOverrides(items, overrides = {}) {
  return (Array.isArray(items) ? items : []).map(item => {
    const key = item?.nameKey || productKey(item?.name)
    const geleerd = overrides[key]
    return geleerd ? { ...item, nameKey: key, group: normalizeGroup(geleerd) } : { ...item, nameKey: key }
  })
}

export async function getDiscountLinks() {
  const row = await db.settings.get(DISCOUNT_LINKS_SETTING)
  const value = row?.value
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {}
}

/**
 * Onthoudt met welk product een korting hoort, per genormaliseerde kortings-
 * naam. `itemNameKey = null` betekent expliciet "los" (geen product) — dat
 * voorkomt dat de heuristiek diezelfde koppeling steeds opnieuw voorstelt.
 */
export async function setDiscountLink(discountNameKey, itemNameKey) {
  const key = String(discountNameKey ?? '').trim()
  if (!key) return null
  const links = await getDiscountLinks()
  links[key] = itemNameKey ? String(itemNameKey) : null
  await db.settings.put({ key: DISCOUNT_LINKS_SETTING, value: links })
  return links
}

/* ------------------------------------------------------------------ *
 * Foutmeldingen in het Nederlands                                      *
 * ------------------------------------------------------------------ */

const FOUT_TEKSTEN = {
  auth: 'De AI-sleutel ontbreekt of wordt geweigerd.',
  quota: 'Het tegoed of de limiet van de AI-dienst is bereikt.',
  network: 'Geen verbinding met de AI-dienst.',
  parse: 'Het antwoord van het model was niet te lezen.',
  validation: 'Er is geen bon herkend.',
}

/** @returns {{ code: string|null, message: string, needsSettings: boolean }} */
export function receiptErrorMessage(err) {
  const code = err instanceof ReceiptExtractError ? err.code : null
  return {
    code,
    message: err?.message || FOUT_TEKSTEN[code] || 'Er ging iets mis bij het uitlezen van deze bon.',
    needsSettings: code === 'auth',
  }
}

/* ------------------------------------------------------------------ *
 * Opslag                                                               *
 * ------------------------------------------------------------------ */

export async function storageEstimate() {
  const [count, bytes] = await Promise.all([db.receipts.count(), receiptImageBytes()])
  let usage = null
  let quota = null
  let persisted = null
  const opslag = typeof navigator !== 'undefined' ? navigator.storage : null
  if (opslag?.estimate) {
    try {
      const e = await opslag.estimate()
      usage = e?.usage ?? null
      quota = e?.quota ?? null
    } catch { /* Safari geeft dit soms niet vrij */ }
  }
  if (opslag?.persisted) {
    try { persisted = await opslag.persisted() } catch { /* idem */ }
  }
  const freeRatio = usage != null && quota ? Math.max(0, 1 - usage / quota) : null
  return { count, bytes, usage, quota, persisted, freeRatio }
}

/**
 * Vraagt iOS/Chrome om de opslag niet zomaar op te ruimen. Eén keer per
 * installatie; het antwoord onthouden we zodat we de gebruiker niet blijven
 * lastigvallen.
 */
export async function requestPersist() {
  const opslag = typeof navigator !== 'undefined' ? navigator.storage : null
  if (!opslag?.persist) return null
  const eerder = await db.settings.get(PERSIST_SETTING)
  if (eerder?.value != null) return eerder.value
  let ok = null
  try { ok = await opslag.persist() } catch { ok = null }
  await db.settings.put({ key: PERSIST_SETTING, value: ok })
  return ok
}

/* ------------------------------------------------------------------ *
 * Bon opslaan                                                          *
 * ------------------------------------------------------------------ */

/**
 * Spiegelt `receipt.items` naar de tabel `receiptItems`.
 * Elke schrijfactie op een bon loopt hierlangs, zodat de twee nooit uit de pas
 * lopen. Bij het verwijderen van een bon gaan de regels dezelfde weg.
 */
export async function syncReceiptItems(receipt) {
  if (!receipt || receipt.id == null) return 0
  const rijen = receiptItemRows(receipt)
  await db.receiptItems.where('receiptId').equals(receipt.id).delete()
  if (rijen.length) await db.receiptItems.bulkAdd(rijen)
  return rijen.length
}

function discountTotalVan(receipt) {
  const uitKortingen = (Array.isArray(receipt?.discounts) ? receipt.discounts : [])
    .reduce((s, d) => s + Math.abs(Number(d?.amount) || 0), 0)
  return rond(uitKortingen)
}

// `editedAt`: met de hand ingevulde regels of kop tellen als "uitgelezen",
// ook als het model er nooit aan te pas kwam (bijv. na een mislukte uitlezing).
function statusVoor(receipt) {
  if (receipt.transactionId != null) return 'linked'
  if (receipt.extractedAt == null && receipt.editedAt == null) return 'new'
  return receipt.validation?.ok === false ? 'review' : 'extracted'
}

/**
 * De enige schrijfroute voor de inhoud van een bon: leest binnen één
 * Dexie-rw-transactie de ACTUELE rij, laat `muteer(bon)` er een patch van
 * maken, schrijft die en spiegelt de regels naar `receiptItems`. Zo kan een
 * koppeling of correctie die tussendoor gebeurde (uitlezen duurt 3–60 s) niet
 * meer door een verouderde kopie worden overschreven.
 *
 * `muteer` mag alleen Dexie-werk awaiten (geen fetch): ander async werk sluit
 * de transactie. Geeft `muteer` niets terug, dan wordt er niets geschreven.
 * Tabellen die `muteer` daarnaast gebruikt (bijv. `db.settings`) gaan via
 * `tabellen` mee in de transactie.
 *
 * @returns {Promise<object>} de bon zoals hij daarna in de database staat
 */
export async function schrijfBon(receiptId, muteer, { tabellen = [] } = {}) {
  return db.transaction('rw', [db.receipts, db.receiptItems, ...tabellen], async () => {
    const bon = await db.receipts.get(receiptId)
    if (!bon) throw new Error('Deze bon bestaat niet meer.')
    const patch = await muteer(bon)
    if (!patch) return bon
    const bijgewerkt = { ...bon, ...patch, id: receiptId }
    await db.receipts.update(receiptId, patch)
    await syncReceiptItems(bijgewerkt)
    return bijgewerkt
  })
}

// Met "afbeeldingen bewaren" uit mogen de foto's weg zodra de bon klopt. Zolang
// hij niet klopt, blijven ze: daar moet nog naar gekeken, en misschien
// opnieuw uitgelezen worden — en dat kan alleen met de invoer erbij.
function beeldenWeg(samen, bewaarBeelden) {
  if (bewaarBeelden || samen.validation?.ok !== true) return {}
  if (!(samen.pages?.length) && samen.pdf == null && samen.thumb == null) return {}
  return { pages: [], pdf: null, thumb: null }
}

function isPdf(file) {
  return (file?.type ?? '').includes('pdf') || /\.pdf$/i.test(file?.name ?? '')
}

/**
 * Maakt een bon aan. Met `transactionId` loopt het koppelen via hetzelfde pad
 * als `linkToTransaction` en in dezelfde Dexie-transactie: beide kanten gezet,
 * een eventuele oude bon van die transactie los, status 'linked'.
 */
async function nieuweBon(data, transactionId = null) {
  const rij = {
    transactionId: null,
    source: data.source ?? 'file',
    pages: data.pages ?? [],
    pdf: data.pdf ?? null,
    thumb: data.thumb ?? null,
    capturedAt: Date.now(),
    merchant: null,
    merchantKey: '',
    date: null,
    time: null,
    total: null,
    currency: 'EUR',
    items: [],
    discounts: [],
    discountTotal: 0,
    rawText: data.rawText ?? '',
    model: null,
    extractedAt: null,
    status: 'new',
    error: null,
  }
  const id = await db.transaction('rw', db.receipts, db.transactions, db.receiptItems, async () => {
    const nieuwId = await db.receipts.add(rij)
    if (transactionId != null) await koppelBinnen(nieuwId, transactionId)
    return nieuwId
  })
  // Bij de eerste bon meteen om persistente opslag vragen.
  requestPersist().catch(() => {})
  return id
}

/**
 * Zet een bon in de app waarvan de inhoud al bekend is (bijvoorbeeld uit de
 * AH-koppeling): geen afbeelding en geen uitlezing door het model. De regels
 * gaan in dezelfde Dexie-transactie mee naar `receiptItems`.
 *
 * @param {object} bon  kop, `items`, `discounts` en `validation`; zie utils/ah/receipt.js
 * @returns {Promise<number>} het id van de nieuwe bon
 */
export async function addReceiptFromData(bon) {
  const nu = Date.now()
  const rij = {
    transactionId: null,
    pages: [],
    pdf: null,
    thumb: null,
    capturedAt: nu,
    time: null,
    currency: 'EUR',
    rawText: '',
    error: null,
    ...bon,
    items: Array.isArray(bon.items) ? bon.items : [],
    discounts: Array.isArray(bon.discounts) ? bon.discounts : [],
    extractedAt: nu,
  }
  rij.discountTotal = discountTotalVan(rij)
  rij.status = statusVoor(rij)
  return db.transaction('rw', db.receipts, db.receiptItems, async () => {
    const id = await db.receipts.add(rij)
    await syncReceiptItems({ ...rij, id })
    return id
  })
}

/**
 * Voegt foto's en/of PDF's toe. Meerdere afbeeldingen in één keer gelden als
 * meerdere stukken van dezelfde bon (zo leest het model ze ook uit); elke PDF
 * wordt een eigen bon. Met `transactionId` wordt alleen de eerst aangemaakte
 * bon gekoppeld: een transactie heeft er maar één.
 *
 * @returns {Promise<number[]>} de id's van de aangemaakte bonnen
 */
export async function addReceiptFromFiles(files, source = 'file', { transactionId = null } = {}) {
  const lijst = Array.from(files ?? []).filter(Boolean)
  if (!lijst.length) throw new Error('Er is geen bestand gekozen.')

  const ids = []
  const afbeeldingen = []
  let koppelAan = transactionId
  const neemKoppeling = () => { const t = koppelAan; koppelAan = null; return t }
  for (const file of lijst) {
    if (isPdf(file)) ids.push(await addReceiptFromPdf(file, { transactionId: neemKoppeling() }))
    else afbeeldingen.push(file)
  }
  if (afbeeldingen.length) {
    const pages = []
    for (const file of afbeeldingen) {
      try {
        pages.push(await downscaleImage(file, { maxSide: 1600, quality: 0.8 }))
      } catch (err) {
        if (isWaarschijnlijkHeic(file)) {
          throw new Error('Deze HEIC-foto kon niet worden gelezen. Maak in Instellingen → Camera → Formaten de keuze "Meest compatibel", of deel de foto als JPEG.')
        }
        throw err
      }
    }
    ids.push(await nieuweBon({ source, pages, thumb: await makeThumb(pages[0]) }, neemKoppeling()))
  }
  return ids
}

export const MAX_PDF_PAGINAS = 4

/**
 * Een tekst-PDF (de AH-app levert die) wordt zowel gerenderd als uitgelezen:
 * het beeld geeft de layout en het logo, de tekst de exacte bedragen. Gemeten
 * scoorde die combinatie als enige in alle varianten 10/10. Van een tekst-PDF
 * gaat alleen pagina 1 als beeld mee (de tekst dekt de rest); van een scan-PDF
 * alle pagina's, tot `MAX_PDF_PAGINAS`.
 */
export async function addReceiptFromPdf(file, { transactionId = null } = {}) {
  const buffer = await file.arrayBuffer()
  let rawText = ''
  try {
    const uit = await extractPdfText(buffer)
    rawText = uit.isTextPdf ? uit.text : ''
  } catch { /* scan-PDF of kapotte PDF: dan alleen het beeld */ }

  const pages = []
  let thumb = null
  try {
    const beelden = await renderPdfPages(buffer, { maxPages: rawText ? 1 : MAX_PDF_PAGINAS, maxSide: 1600, quality: 0.8 })
    pages.push(...beelden)
    thumb = await makeThumb(beelden[0])
  } catch (err) {
    if (!rawText) throw new Error(`Deze PDF kon niet worden gelezen: ${err.message}`)
  }

  return nieuweBon({
    source: 'pdf',
    pages,
    pdf: new Blob([buffer], { type: 'application/pdf' }),
    thumb,
    rawText,
  }, transactionId)
}

/**
 * De iPhone-route: de Shortcut zet het bonnetje op het klembord, hier halen we
 * het eraf. iOS levert `image/png`; MiniMax weigert PNG-data-URL's, dus alles
 * gaat sowieso door de canvas-omzetting naar JPEG.
 */
export async function addReceiptFromClipboard({ transactionId = null } = {}) {
  if (!navigator?.clipboard?.read) {
    throw new Error('Deze browser kan het klembord niet uitlezen. Gebruik "Uit bestand" of maak een foto.')
  }
  let items
  try {
    items = await navigator.clipboard.read()
  } catch (err) {
    throw new Error(`Het klembord kon niet worden gelezen: ${err?.message ?? 'geen toestemming'}.`)
  }
  const blobs = []
  for (const item of items ?? []) {
    const type = (item.types ?? []).find(t => t === 'image/png' || t === 'image/jpeg' || t.startsWith('image/'))
    if (!type) continue
    blobs.push(await item.getType(type))
  }
  if (!blobs.length) {
    throw new Error('Er staat geen afbeelding op het klembord. Deel de bon eerst via de Shortcut "Naar Budget".')
  }
  return addReceiptFromFiles(blobs, 'paste', { transactionId })
}

/**
 * Plak-vangnet: het `paste`-event levert de afbeelding zonder extra
 * toestemmingsvraag, omdat de plakactie zelf de toestemming is.
 */
export async function addReceiptFromPasteEvent(event, { transactionId = null } = {}) {
  const items = Array.from(event?.clipboardData?.items ?? [])
  const blobs = items.filter(i => i.kind === 'file' && (i.type ?? '').startsWith('image/')).map(i => i.getAsFile()).filter(Boolean)
  if (!blobs.length) return []
  return addReceiptFromFiles(blobs, 'paste', { transactionId })
}

/* ------------------------------------------------------------------ *
 * Uitlezen                                                             *
 * ------------------------------------------------------------------ */

function kostenVan(usage, model) {
  const prijs = MODEL_OPTIONS.find(m => m.id === model) ?? { in: 0.2, out: 0.6 }
  const inTok = Number(usage?.prompt_tokens) || 0
  const uitTok = Number(usage?.completion_tokens) || 0
  return { inTok, uitTok, cost: (inTok * prijs.in + uitTok * prijs.out) / 1_000_000 }
}

async function telStatsOp(usage, model) {
  const { inTok, uitTok, cost } = kostenVan(usage, model)
  const huidig = await getReceiptStats()
  const value = {
    count: (huidig.count ?? 0) + 1,
    tokensIn: (huidig.tokensIn ?? 0) + inTok,
    tokensOut: (huidig.tokensOut ?? 0) + uitTok,
    estCost: Math.round(((huidig.estCost ?? 0) + cost) * 1e6) / 1e6,
  }
  await db.settings.put({ key: STATS_SETTING, value })
  return value
}

export const GEEN_INVOER_MELDING = 'Van deze bon zijn geen afbeelding en geen tekst meer bewaard, dus opnieuw uitlezen kan niet. Corrigeer de bon hieronder met de hand.'
export const ONDERBROKEN_MELDING = 'Het uitlezen is onderbroken (de app werd gesloten of herladen). Probeer het opnieuw.'

/** Is er nog invoer (foto's of PDF-tekst) om deze bon (opnieuw) uit te lezen? */
export function kanOpnieuwUitlezen(bon) {
  return (Array.isArray(bon?.pages) && bon.pages.length > 0) || !!String(bon?.rawText ?? '').trim()
}

// Bonnen die in déze pagina-sessie worden uitgelezen. Een 'extracting'-bon die
// hier niet in staat, is van een eerdere (gesloten of herladen) sessie.
const lopend = new Set()

/**
 * Leest één bon uit en slaat het resultaat op.
 * Status: `extracting` → `extracted` (validatie klopt) of `review` (verschil),
 * of `linked` als de bon intussen gekoppeld is (of `autoLink` precies één
 * exacte transactie vond). Mislukt het, dan krijgt een bon die al eens goed
 * was uitgelezen zijn vorige status terug; een nieuwe bon wordt `error` met
 * een NL-melding.
 *
 * De netwerkaanroep zit bewust buiten elke Dexie-transactie; het resultaat
 * wordt via `schrijfBon` op de ACTUELE rij gezet.
 */
export async function extractReceiptById(receiptId, { model, signal, language = 'nl', autoLink: koppelAutomatisch = true } = {}) {
  const bon = await db.receipts.get(receiptId)
  if (!bon) throw new Error('Deze bon bestaat niet meer.')
  if (lopend.has(receiptId)) throw new Error('Deze bon wordt al uitgelezen.')
  // Vooraf weigeren: anders gooit extractReceipt "geen bon meegegeven" en
  // belandt een goede bon op "Mislukt".
  if (!kanOpnieuwUitlezen(bon)) throw new ReceiptExtractError('validation', GEEN_INVOER_MELDING)

  const ai = await getAiConfig()
  if (!ai.apiKey) {
    throw new ReceiptExtractError('auth', 'Er is nog geen API-sleutel ingesteld. Vul hem in bij Instellingen → AI & bonnetjes.')
  }
  const gekozenModel = model || ai.model
  const [overrides, links, bewaarBeelden] = await Promise.all([getGroupOverrides(), getDiscountLinks(), getStoreImages()])

  lopend.add(receiptId)
  let bijgewerkt
  try {
    await db.receipts.update(receiptId, { status: 'extracting', extractingSince: Date.now(), error: null })
    const uit = await extractReceipt({
      images: bon.pages ?? [],
      text: bon.rawText || undefined,
      ai: { ...ai, model: gekozenModel },
      signal,
      language,
    })
    // De aanroep is betaald, ook als het opslaan hierna nog misgaat.
    await telStatsOp(uit.raw?.usage, gekozenModel).catch(() => {})

    const items = applyGroupOverrides(uit.items, overrides)
    const discounts = matchDiscounts(items, uit.discounts, { learned: links })
    const validation = validateReceipt({ ...uit, items })
    bijgewerkt = await schrijfBon(receiptId, actueel => {
      const patch = {
        merchant: uit.merchant,
        // normalizeMerchant geeft { merchantKey, baseKey, tokens } terug; alleen
        // de string hoort in de index.
        merchantKey: uit.merchant ? normalizeMerchant(uit.merchant).merchantKey : '',
        date: uit.date,
        time: uit.time,
        total: uit.total,
        currency: uit.currency,
        items,
        discounts,
        discountTotal: discountTotalVan({ discounts }),
        validation,
        model: uit.raw?.model ?? gekozenModel,
        extractedAt: Date.now(),
        extractingSince: null,
        error: null,
      }
      // statusVoor op de actuele rij: een koppeling van tijdens het uitlezen blijft staan.
      patch.status = statusVoor({ ...actueel, ...patch })
      return { ...patch, ...beeldenWeg({ ...actueel, ...patch }, bewaarBeelden) }
    })
  } catch (err) {
    const { message } = receiptErrorMessage(err)
    await db.transaction('rw', db.receipts, async () => {
      const actueel = await db.receipts.get(receiptId)
      if (!actueel) return
      await db.receipts.update(receiptId, actueel.extractedAt != null || actueel.editedAt != null
        ? { status: statusVoor(actueel), extractingSince: null, error: null }
        : { status: 'error', extractingSince: null, error: message })
    }).catch(() => {})
    throw err
  } finally {
    lopend.delete(receiptId)
  }

  if (koppelAutomatisch && bijgewerkt.transactionId == null) {
    try {
      const res = await autoLink(receiptId)
      if (res.linked) bijgewerkt = (await db.receipts.get(receiptId)) ?? bijgewerkt
    } catch { /* automatisch koppelen is een extraatje; de uitlezing zelf is gelukt */ }
  }
  return bijgewerkt
}

export const HANGEND_NA_MS = 2 * 60_000

/**
 * Een bon die op 'extracting' staat terwijl er in deze sessie niets loopt, is
 * blijven hangen (app gesloten of herladen tijdens het uitlezen). Na
 * `naMs` krijgt hij zijn vorige status terug, of 'error' met een melding als
 * hij nog nooit was uitgelezen — dan staat hij weer bij "Te controleren".
 * Loopt de uitlezing in een ander tabblad tóch nog, dan zet die het
 * eindresultaat er gewoon overheen.
 *
 * @returns {Promise<number>} aantal herstelde bonnen
 */
export async function herstelHangendeUitlezingen({ nu = Date.now(), naMs = HANGEND_NA_MS } = {}) {
  return db.transaction('rw', db.receipts, async () => {
    const hangend = await db.receipts.where('status').equals('extracting').toArray()
    let aantal = 0
    for (const bon of hangend) {
      if (lopend.has(bon.id)) continue
      const sinds = Number(bon.extractingSince) || 0
      if (sinds && nu - sinds < naMs) continue
      await db.receipts.update(bon.id, bon.extractedAt != null || bon.editedAt != null
        ? { status: statusVoor(bon), extractingSince: null }
        : { status: 'error', extractingSince: null, error: ONDERBROKEN_MELDING })
      aantal++
    }
    return aantal
  })
}

/**
 * Leidt `receiptItems` één keer opnieuw af als de vorm van die rijen is
 * veranderd (`ITEMS_VERSION`). Geen Dexie-schemawijziging nodig: het is een
 * afgeleide tabel.
 *
 * @returns {Promise<number>} aantal opnieuw gespiegelde bonnen
 */
export async function herbouwBonregels({ forceer = false } = {}) {
  const versie = await db.settings.get(ITEMS_VERSION_SETTING)
  if (!forceer && Number(versie?.value) >= ITEMS_VERSION) return 0
  return db.transaction('rw', db.receipts, db.receiptItems, db.settings, async () => {
    const ids = await db.receipts.toCollection().primaryKeys()
    for (const id of ids) {
      const bon = await db.receipts.get(id)
      if (bon) await syncReceiptItems(bon)
    }
    await db.settings.put({ key: ITEMS_VERSION_SETTING, value: ITEMS_VERSION })
    return ids.length
  })
}

/** Onderhoud bij het openen van de bonnen: hangende uitlezingen en oude regels. Gooit nooit. */
export async function onderhoudBonnen() {
  const [hersteld, herbouwd] = await Promise.all([
    herstelHangendeUitlezingen().catch(() => 0),
    herbouwBonregels().catch(() => 0),
  ])
  return { hersteld, herbouwd }
}

const TEST_TIMEOUT_MS = 20_000

/** Kleine tekst-only aanroep om sleutel, baseUrl en model te controleren. */
export async function testAiConnection({ baseUrl, apiKey, model, timeoutMs = TEST_TIMEOUT_MS } = {}) {
  const ai = { ...(await getAiConfig()), ...Object.fromEntries(Object.entries({ baseUrl, apiKey, model }).filter(([, v]) => v != null && v !== '')) }
  if (!ai.apiKey) throw new ReceiptExtractError('auth', 'Vul eerst een API-sleutel in.')
  if (!isVeiligeBaseUrl(ai.baseUrl)) throw new ReceiptExtractError('network', ONVEILIGE_URL_MELDING)
  const start = Date.now()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  let res
  let tekst
  try {
    res = await fetch(`${String(ai.baseUrl).replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ai.apiKey}` },
      body: JSON.stringify({
        model: ai.model,
        messages: [{ role: 'user', content: 'Antwoord met exact het woord: ok' }],
        max_tokens: 8,
        temperature: 0,
        chat_template_kwargs: { enable_thinking: false },
      }),
      signal: ctrl.signal,
    })
    tekst = await res.text()
  } catch (err) {
    if (ctrl.signal.aborted) {
      throw new ReceiptExtractError('network', `De AI-dienst antwoordde niet binnen ${Math.round(timeoutMs / 1000)} seconden.`, { cause: err })
    }
    throw new ReceiptExtractError('network', 'Geen verbinding met de AI-dienst. Controleer de URL en je internetverbinding.', { cause: err })
  } finally {
    clearTimeout(timer)
  }
  if (res.status === 401 || res.status === 403) {
    throw new ReceiptExtractError('auth', 'De API-sleutel werd geweigerd.', { status: res.status, detail: tekst.slice(0, 200) })
  }
  if (!res.ok) {
    throw new ReceiptExtractError('network', `De AI-dienst gaf een fout terug (${res.status}).`, { status: res.status, detail: tekst.slice(0, 200) })
  }
  let antwoord = ''
  try { antwoord = JSON.parse(tekst)?.choices?.[0]?.message?.content ?? '' } catch { /* niet erg */ }
  return { ok: true, latencyMs: Date.now() - start, model: ai.model, answer: String(antwoord).trim().slice(0, 40) }
}

/* ------------------------------------------------------------------ *
 * Corrigeren                                                           *
 * ------------------------------------------------------------------ */

function normaliseerItem(item) {
  const naam = String(item?.name ?? '').trim()
  const qty = Number(item?.qty)
  const price = item?.price == null || item.price === '' ? null : rond(Number(item.price))
  const unitPrice = item?.unitPrice == null || item.unitPrice === '' ? null : rond(Number(item.unitPrice))
  const aantal = Number.isFinite(qty) && qty > 0 ? qty : 1
  return {
    name: naam,
    nameKey: productKey(naam),
    qty: aantal,
    price: Number.isFinite(price) ? price : null,
    unitPrice: Number.isFinite(unitPrice) ? unitPrice : (Number.isFinite(price) ? rond(price / aantal) : null),
    group: normalizeGroup(item?.group),
    isDiscount: item?.isDiscount === true,
  }
}

/**
 * Patch voor elke handmatige correctie: validatie en status opnieuw, de
 * foutmelding weg (de bon is nu met de hand bijgewerkt) en — met "afbeeldingen
 * bewaren" uit — de foto's alsnog weg zodra een uitgelezen bon klopt.
 */
function correctiePatch(bon, wijziging, bewaarBeelden) {
  const samen = { ...bon, ...wijziging }
  const patch = { ...wijziging, editedAt: Date.now(), error: null }
  patch.validation = validateReceipt(samen)
  patch.discountTotal = discountTotalVan(samen)
  patch.status = bon.status === 'extracting' ? 'extracting' : statusVoor({ ...samen, ...patch })
  if (bon.extractedAt != null) Object.assign(patch, beeldenWeg({ ...samen, ...patch }, bewaarBeelden))
  return patch
}

/**
 * Slaat gecorrigeerde regels op, spiegelt ze naar `receiptItems` en onthoudt
 * elke handmatig gewijzigde groep per `nameKey` — het model is daar volgens de
 * meting het minst betrouwbaar in, dus leren we het zelf.
 *
 * Let op: `discounts[].itemIndex` verwijst naar posities in `items`. Gebruik
 * voor toevoegen/verwijderen `addReceiptItem`/`removeReceiptItem`, die de
 * kortingskoppelingen meeschuiven.
 */
export async function updateReceiptItems(receiptId, items, { learnGroups = true } = {}) {
  const nieuw = (Array.isArray(items) ? items : []).map(normaliseerItem)
  const bewaarBeelden = await getStoreImages()

  return schrijfBon(receiptId, async bon => {
    if (learnGroups) {
      const oud = new Map((bon.items ?? []).map(i => [i.nameKey || productKey(i.name), i.group]))
      const overrides = await getGroupOverrides()
      let gewijzigd = false
      for (const item of nieuw) {
        if (!item.nameKey) continue
        const voor = oud.get(item.nameKey)
        if (voor !== undefined && voor !== item.group && overrides[item.nameKey] !== item.group) {
          overrides[item.nameKey] = item.group
          gewijzigd = true
        }
      }
      if (gewijzigd) await db.settings.put({ key: GROUP_OVERRIDES_SETTING, value: overrides })
    }
    return correctiePatch(bon, { items: nieuw }, bewaarBeelden)
  }, { tabellen: [db.settings] })
}

/** Een regel achteraan toevoegen (bijv. een product dat het model miste). */
export async function addReceiptItem(receiptId, item) {
  const nieuw = normaliseerItem(item)
  const bewaarBeelden = await getStoreImages()
  return schrijfBon(receiptId, bon => correctiePatch(bon, { items: [...(bon.items ?? []), nieuw] }, bewaarBeelden))
}

/**
 * Verwijdert regel `index`. Kortingen die aan die regel hingen worden los;
 * kortingen op latere regels schuiven een plek op.
 */
export async function removeReceiptItem(receiptId, index) {
  const bewaarBeelden = await getStoreImages()
  return schrijfBon(receiptId, bon => {
    const items = Array.isArray(bon.items) ? bon.items : []
    if (!Number.isInteger(index) || index < 0 || index >= items.length) return null
    const discounts = (Array.isArray(bon.discounts) ? bon.discounts : []).map(d => {
      if (d?.itemIndex == null) return d
      if (d.itemIndex === index) return { ...d, itemIndex: null }
      return d.itemIndex > index ? { ...d, itemIndex: d.itemIndex - 1 } : d
    })
    return correctiePatch(bon, { items: items.filter((_, i) => i !== index), discounts }, bewaarBeelden)
  })
}

/**
 * Handmatige koppeling van een korting aan een productregel (of `null` =
 * "los"). Spiegelt meteen naar `receiptItems` (nettoprijzen) en onthoudt de
 * keuze per kortingsnaam, zodat de heuristiek dezelfde koppeling voortaan
 * zelf voorstelt — ook als de productnaam op de bon net weer anders luidt.
 * Een kortingsnaam zonder onderscheidende woorden ("BONUS") wordt niet
 * onthouden: anders gaat voortaan elke "BONUS" naar dit ene product.
 */
export async function updateDiscountLink(receiptId, discountIndex, itemIndex) {
  const bewaarBeelden = await getStoreImages()
  return schrijfBon(receiptId, async bon => {
    const discounts = Array.isArray(bon.discounts) ? bon.discounts : []
    if (discountIndex < 0 || discountIndex >= discounts.length) return null

    const items = Array.isArray(bon.items) ? bon.items : []
    const doel = itemIndex != null ? items[itemIndex] : null
    const nieuweItemIndex = doel ? itemIndex : null
    const nieuweDiscounts = discounts.map((d, i) => (i === discountIndex ? { ...d, itemIndex: nieuweItemIndex } : d))

    const naam = discounts[discountIndex]?.name
    const dKey = productKey(naam)
    if (dKey && heeftOnderscheidendeNaam(naam)) {
      await setDiscountLink(dKey, doel ? (doel.nameKey || productKey(doel.name)) : null)
    }
    return correctiePatch(bon, { discounts: nieuweDiscounts }, bewaarBeelden)
  }, { tabellen: [db.settings] })
}

/** Kopregel corrigeren (winkel, datum, tijd, totaal). */
export async function updateReceiptFields(receiptId, fields = {}) {
  const wijziging = { ...fields }
  if ('merchant' in wijziging) {
    wijziging.merchant = String(wijziging.merchant ?? '').trim() || null
    wijziging.merchantKey = wijziging.merchant ? normalizeMerchant(wijziging.merchant).merchantKey : ''
  }
  if ('date' in wijziging) {
    const ruw = String(wijziging.date ?? '').trim()
    wijziging.date = ruw ? parseDate(ruw) : null
    if (ruw && !wijziging.date) throw new Error('Deze datum bestaat niet.')
  }
  if ('total' in wijziging) {
    const ruw = wijziging.total
    const bedrag = ruw == null || ruw === '' ? null : parseAmount(ruw)
    if (ruw != null && ruw !== '' && bedrag == null) throw new Error('Dit totaalbedrag is niet te lezen.')
    wijziging.total = bedrag == null ? null : rond(Math.abs(bedrag))
  }
  const bewaarBeelden = await getStoreImages()
  return schrijfBon(receiptId, bon => correctiePatch(bon, wijziging, bewaarBeelden))
}

/* ------------------------------------------------------------------ *
 * Koppelen                                                             *
 * ------------------------------------------------------------------ */

// Alle transacties rond de bondatum; ruim genomen zodat de kiezer ook
// "andere transactie" kan aanbieden zonder een tweede query.
export async function transactionsAround(date, days = 30) {
  if (!date) return db.transactions.orderBy('date').reverse().limit(200).toArray()
  const d = new Date(`${String(date).slice(0, 10)}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return []
  const iso = ms => new Date(d.getTime() + ms).toISOString().slice(0, 10)
  return db.transactions.where('date').between(iso(-days * 86400000), iso(days * 86400000), true, true).toArray()
}

export async function findCandidates(receipt, { days = 3, windowDays = 30 } = {}) {
  const txs = await transactionsAround(receipt?.date, windowDays)
  return findTransactionCandidates(receipt, txs, { days })
}

/**
 * Het eigenlijke koppelen. Moet binnen een rw-transactie over receipts,
 * transactions en receiptItems draaien (`linkToTransaction`, `nieuweBon`).
 */
async function koppelBinnen(receiptId, transactionId) {
  const bon = await db.receipts.get(receiptId)
  if (!bon) throw new Error('Deze bon bestaat niet meer.')
  const tx = await db.transactions.get(transactionId)
  if (!tx) throw new Error('Deze transactie bestaat niet meer.')

  // Eén bon per transactie en één transactie per bon: oude koppelingen los,
  // ook op de gespiegelde regels van de oude bon.
  if (tx.receiptId != null && tx.receiptId !== receiptId) {
    const oud = await db.receipts.get(tx.receiptId)
    if (oud) {
      await db.receipts.update(oud.id, { transactionId: null, status: statusVoor({ ...oud, transactionId: null }) })
      await db.receiptItems.where('receiptId').equals(oud.id).modify({ transactionId: null })
    }
  }
  if (bon.transactionId != null && bon.transactionId !== transactionId) {
    await db.transactions.update(bon.transactionId, { receiptId: null })
  }

  await db.receipts.update(receiptId, { transactionId, status: 'linked', handmatigLos: false })
  await db.transactions.update(transactionId, { receiptId })
  await db.receiptItems.where('receiptId').equals(receiptId).modify({ transactionId })
  return { bon, tx }
}

/**
 * Koppelt bon en transactie aan elkaar en laat `merchantLearning` meekijken:
 * de winkelnaam van de bon is vaak schoner dan de omschrijving van de bank.
 */
export async function linkToTransaction(receiptId, transactionId) {
  const { bon, tx } = await db.transaction('rw', db.receipts, db.transactions, db.receiptItems,
    () => koppelBinnen(receiptId, transactionId))

  // Buiten de transactie: een mislukte leerstap mag de koppeling niet terugdraaien.
  if (bon.merchant && tx.category) {
    recordEvent(bon.merchant, tx.category, tx.subcategory ?? '', tx.amount, tx.type, null, null)
  }
  return { receiptId, transactionId }
}

export async function unlinkReceipt(receiptId) {
  return db.transaction('rw', db.receipts, db.transactions, db.receiptItems, async () => {
    const bon = await db.receipts.get(receiptId)
    if (!bon) return false
    if (bon.transactionId != null) await db.transactions.update(bon.transactionId, { receiptId: null })
    // `handmatigLos`: het automatisch koppelen van AH-bonnen (utils/ah/sync.js) laat deze bon met rust.
    await db.receipts.update(receiptId, { transactionId: null, status: statusVoor({ ...bon, transactionId: null }), handmatigLos: true })
    await db.receiptItems.where('receiptId').equals(receiptId).modify({ transactionId: null })
    return true
  })
}

export async function removeReceipt(receiptId) {
  return db.transaction('rw', db.receipts, db.transactions, db.receiptItems, async () => {
    const bon = await db.receipts.get(receiptId)
    if (!bon) return false
    if (bon.transactionId != null) await db.transactions.update(bon.transactionId, { receiptId: null })
    await db.receiptItems.where('receiptId').equals(receiptId).delete()
    await db.receipts.delete(receiptId)
    return true
  })
}

/**
 * Precies één uitgave binnen ±3 dagen met hetzelfde bedrag (op de cent) →
 * meteen koppelen. Anders een kandidatenlijst voor de kiezer.
 */
export async function autoLink(receiptId, { days = 3 } = {}) {
  const bon = await db.receipts.get(receiptId)
  if (!bon) throw new Error('Deze bon bestaat niet meer.')
  const txs = await transactionsAround(bon.date, 30)
  const beste = bestMatch(bon, txs, { days })
  if (beste) {
    await linkToTransaction(receiptId, beste.id)
    return { linked: true, transaction: beste, candidates: [] }
  }
  return { linked: false, transaction: null, candidates: findTransactionCandidates(bon, txs, { days }) }
}

/* ------------------------------------------------------------------ *
 * Live queries                                                         *
 * ------------------------------------------------------------------ */

export function useAiConfig() {
  return useLiveQuery(getAiConfig, [], null)
}

export function useReceiptStats() {
  return useLiveQuery(getReceiptStats, [], DEFAULT_STATS)
}

export function useStoreImages() {
  return useLiveQuery(getStoreImages, [], true)
}

export function useReceiptForTransaction(transactionId) {
  return useLiveQuery(
    () => (transactionId == null ? null : db.receipts.where('transactionId').equals(transactionId).first().then(r => r ?? null)),
    [transactionId],
    undefined,
  )
}

export function useReceipt(receiptId) {
  return useLiveQuery(() => (receiptId == null ? null : db.receipts.get(receiptId).then(r => r ?? null)), [receiptId], undefined)
}

/** De hele bonnetjes-API voor een scherm: live lijsten + alle acties. */
export function useReceipts({ limit = 200 } = {}) {
  const all = useLiveQuery(
    () => db.receipts.orderBy('id').reverse().limit(limit).toArray(),
    [limit],
    null,
  )
  const aiConfig = useAiConfig()
  const stats = useReceiptStats()

  const lijst = all ?? []
  return {
    all,
    loading: all === null,
    unlinked: lijst.filter(r => r.transactionId == null && r.status !== 'error'),
    review: lijst.filter(r => r.status === 'review'),
    byTransaction: id => lijst.find(r => r.transactionId === id) ?? null,
    aiConfig,
    hasKey: !!aiConfig?.apiKey,
    stats,
    setAiConfig,
    addReceiptFromFiles,
    addReceiptFromPdf,
    addReceiptFromClipboard,
    addReceiptFromPasteEvent,
    extract: extractReceiptById,
    canExtract: kanOpnieuwUitlezen,
    linkToTransaction,
    unlink: unlinkReceipt,
    removeReceipt,
    updateItems: updateReceiptItems,
    addItem: addReceiptItem,
    removeItem: removeReceiptItem,
    updateFields: updateReceiptFields,
    updateDiscountLink,
    autoLink,
    findCandidates,
    storageEstimate,
    requestPersist,
  }
}
