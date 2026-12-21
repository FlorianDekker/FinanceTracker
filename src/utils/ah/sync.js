// Nieuwe AH-bonnen ophalen en als bon in de app zetten, gekoppeld aan de uitgave als die er is.
//
// Instellingen (alle drie gewone instellingen, ze gaan mee in een back-up):
//   ahSync      { vanaf, lastSyncAt, lastAttemptAt, lastResult, lastError, lastErrorSoort }
//   ahSeenIds   bon-id's van AH die al verwerkt zijn, ook als de bon daarna in de app is verwijderd
//   ahProducts  per kassanummer wat AH over het product weet, zodat elk product één keer wordt opgezocht

import { db } from '../../db/db'
import { applyGroupOverrides, addReceiptFromData, getDiscountLinks, getGroupOverrides, linkToTransaction, transactionsAround } from '../../hooks/useReceipts'
import { matchDiscounts } from '../receipts/discounts'
import { bestMatch } from '../receipts/match'
import { validateReceipt } from '../receipts/extract'
import { getAhConfig, haalBon, haalBonnenLijst, haalProducten, zetNummersOm, AhError } from './client'
import { ahBonNaarBon, datumEnTijd } from './receipt'

export const AH_SYNC_SETTING = 'ahSync'
export const AH_SEEN_SETTING = 'ahSeenIds'
export const AH_PRODUCTS_SETTING = 'ahProducts'

const PAGINA = 50
export const MAX_PER_KEER = 150
// Rem op het bladeren: verandert AH de lijst, dan mag dat geen eindeloze reeks verzoeken worden.
const MAX_PAGINAS = 12
// Details in groepjes ophalen en meteen opslaan, zodat een afgebroken ronde niet alles kwijt is.
const GROEP = 10
// Niet vaker dan dit vanzelf ophalen; "Nu ophalen" in de instellingen kan altijd.
export const AUTO_INTERVAL_MS = 6 * 60 * 60 * 1000

/** Eén regel over de uitkomst van een ophaalronde, voor de melding en de instellingen. */
export function ahResultaatTekst(r) {
  if (!r) return ''
  const mislukt = r.mislukt ? `${r.mislukt} niet gelukt, die ${r.mislukt === 1 ? 'komt' : 'komen'} de volgende keer opnieuw` : ''
  if (!r.nieuw && !r.alAanwezig) return mislukt ? `Geen nieuwe AH-bonnen · ${mislukt}.` : 'Geen nieuwe AH-bonnen.'
  const delen = []
  if (r.nieuw) delen.push(`${r.nieuw} ${r.nieuw === 1 ? 'nieuwe AH-bon' : 'nieuwe AH-bonnen'}, ${r.gekoppeld} gekoppeld aan een uitgave`)
  if (r.alAanwezig) delen.push(`${r.alAanwezig} stond${r.alAanwezig === 1 ? '' : 'en'} al in de app`)
  if (mislukt) delen.push(mislukt)
  return delen.join(' · ') + (r.meer ? ' · er zijn er meer, haal nog een keer op' : '')
}

const lees = async (key, standaard) => (await db.settings.get(key))?.value ?? standaard

export async function getAhSyncState() {
  return lees(AH_SYNC_SETTING, {})
}

async function zetSyncState(patch) {
  const huidig = await getAhSyncState()
  const nieuw = { ...huidig, ...patch }
  await db.settings.put({ key: AH_SYNC_SETTING, value: nieuw })
  return nieuw
}

/** Vanaf welke dag bonnen worden opgehaald (jjjj-mm-dd). */
export async function setAhVanaf(datum) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(datum ?? ''))) throw new Error('Kies een geldige datum.')
  return zetSyncState({ vanaf: datum })
}

/** Standaard: de dag van de oudste transactie in de app, maar hooguit een jaar terug. */
export async function standaardVanaf(nu = Date.now()) {
  const jaarTerug = new Date(nu - 365 * 864e5).toISOString().slice(0, 10)
  const oudste = await db.transactions.orderBy('date').first()
  const datum = oudste?.date && oudste.date > jaarTerug ? oudste.date : jaarTerug
  return datum
}

const IS_AH = /albert\s*heijn|\bah\b/i

/**
 * Staat deze aankoop al als bon in de app, langs een andere weg binnengekomen (bijvoorbeeld gedeeld als pdf)?
 * Bonnen uit de AH-app tellen niet mee: die herkennen we aan hun id, en twee aankopen op één dag met
 * hetzelfde totaal zijn twee bonnen. Een bon van een andere winkel met toevallig hetzelfde totaal ook niet.
 */
async function bestaatAl(bon) {
  if (!bon.date || bon.total == null) return false
  const opDieDag = await db.receipts.where('date').equals(bon.date).toArray()
  return opDieDag.some(r =>
    r.source !== 'ah' &&
    r.total != null && Math.abs(Number(r.total) - bon.total) < 0.005 &&
    (!r.merchant || r.merchantKey === 'albertheijn' || IS_AH.test(r.merchant)))
}

const tekstVan = tx => [tx.note, tx.description, tx.name, tx.counterparty].filter(Boolean).join(' ')

/**
 * Koppelt de bon aan de uitgave als er precies één past: een uitgave bij Albert Heijn met het
 * gepinde bedrag, binnen drie dagen. Is er niet gepind (contant, cadeaukaart), dan staat de aankoop
 * niet op het afschrift en blijft de bon los. Een bon die je zelf hebt losgemaakt blijft los.
 */
async function koppel(id, bon) {
  try {
    if (bon.handmatigLos || bon.transactionId != null) return false
    const betalingen = bon.payments ?? []
    if (betalingen.length && !betalingen.some(b => b.method === 'PINNEN')) return false
    const bedrag = bon.cardAmount ?? bon.total
    if (bedrag == null || !(bedrag > 0)) return false
    const kandidaten = (await transactionsAround(bon.date, 30)).filter(tx => IS_AH.test(tekstVan(tx)))
    const beste = bestMatch({ ...bon, id, total: bedrag }, kandidaten)
    if (!beste) return false
    await linkToTransaction(id, beste.id)
    return true
  } catch {
    return false
  }
}

/**
 * Probeert losse AH-bonnen alsnog te koppelen. De bon is er meestal eerder dan de bankregel, dus dit
 * loopt bij elke ronde en bij het openen van de app. Werkt alleen met wat al op het toestel staat.
 * @returns {Promise<number>} aantal gekoppelde bonnen
 */
export async function koppelLosseAhBonnen() {
  const los = await db.receipts.filter(r => r.source === 'ah' && r.transactionId == null && !r.handmatigLos).toArray()
  let aantal = 0
  for (const bon of los) if (await koppel(bon.id, bon)) aantal += 1
  return aantal
}

// Eén ophaalronde tegelijk, ook als het scherm en de automatische start elkaar kruisen.
let lopend = null

/**
 * @param {{ onVoortgang?: (klaar: number, totaal: number) => void, nu?: number, opnieuw?: boolean }} opties
 *        `opnieuw`: loopt er al een ronde, wacht die dan af en start daarna een nieuwe (de knop in de
 *        instellingen, waar net een andere begindatum gekozen kan zijn).
 * @returns {Promise<{ nieuw: number, gekoppeld: number, alAanwezig: number, mislukt: number, meer: boolean }>}
 */
export function syncAhBonnen(opties = {}) {
  if (lopend && opties.opnieuw) {
    return lopend.catch(() => {}).then(() => syncAhBonnen({ ...opties, opnieuw: false }))
  }
  lopend ??= metSlot(() => voerUit(opties)).finally(() => { lopend = null })
  return lopend
}

/** Ook tussen tabbladen maar één ronde tegelijk, waar de browser dat kan. */
function metSlot(fn) {
  const sloten = globalThis.navigator?.locks
  if (!sloten?.request) return fn()
  return sloten.request('financetracker-ah-sync', { ifAvailable: true }, slot => {
    if (!slot) throw new AhError('config', 'Er loopt al een ophaalronde in een ander venster.')
    return fn()
  })
}

/** Zoekt de producten op die nog niet in de eigen lijst staan en bewaart wat gevonden is. */
async function vulProductenAan(producten, details) {
  const onbekend = [...new Set(details.flatMap(d => (d.detail?.products ?? []).map(p => p?.id)).filter(id => id != null && !(String(id) in producten)))]
  if (!onbekend.length) return
  let web
  const mislukt = new Set()
  try {
    web = await zetNummersOm(onbekend)
  } catch (err) {
    // Productnamen zijn een aanvulling: zonder blijft de bonnaam staan en zoeken we later opnieuw.
    if (err instanceof AhError && err.soort === 'auth') throw err
    return
  }
  const info = await haalProducten(Object.values(web).filter(Boolean), { mislukt })
  let gewijzigd = false
  for (const sku of onbekend) {
    const webId = web[sku] ?? null
    // Mislukt opzoeken niet onthouden, anders blijft de afgekorte bonnaam voorgoed staan.
    if (webId != null && mislukt.has(Number(webId))) continue
    const p = webId != null ? info[webId] : null
    // "Niet gevonden" wel onthouden, anders wordt statiegeld bij elke ronde opnieuw opgezocht.
    producten[String(sku)] = p ? { ...p, webId } : { webId }
    gewijzigd = true
  }
  if (gewijzigd) await db.settings.put({ key: AH_PRODUCTS_SETTING, value: producten })
}

async function voerUit({ onVoortgang, nu = Date.now() } = {}) {
  const { gekoppeld } = await getAhConfig()
  if (!gekoppeld) throw new AhError('config', 'De AH-koppeling is nog niet ingesteld.')

  try {
    const staat = await getAhSyncState()
    const vanaf = staat.vanaf ?? await standaardVanaf(nu)
    const gezien = new Set(await lees(AH_SEEN_SETTING, []))
    // Bonnen die al in de app staan herkennen aan hun AH-id, ook als de lijst hierboven achterloopt
    // (app afgesloten tussen opslaan en noteren, of een tweede venster).
    const inApp = new Set((await db.receipts.filter(r => r.source === 'ah' && r.ahId != null).toArray()).map(r => String(r.ahId)))

    // 1. Bladeren door de lijst (nieuwste eerst) tot vóór `vanaf`.
    const teDoen = []
    const dezeRonde = new Set()
    let meer = false
    for (let p = 0; ; p += 1) {
      if (p >= MAX_PAGINAS) { meer = true; break }
      const pagina = await haalBonnenLijst(p * PAGINA, PAGINA)
      let teOud = false
      let nieuwOpPagina = 0
      for (const kop of pagina) {
        const id = String(kop?.id ?? '')
        if (!id || dezeRonde.has(id)) continue
        dezeRonde.add(id)
        nieuwOpPagina += 1
        const { date } = datumEnTijd(kop.dateTime)
        if (date && date < vanaf) { teOud = true; continue }
        if (!gezien.has(id) && !inApp.has(id)) teDoen.push(kop)
      }
      // Geen enkel nieuw id: de lijst herhaalt zich, verder bladeren heeft geen zin.
      if (teOud || pagina.length < PAGINA || nieuwOpPagina === 0) break
      if (teDoen.length >= MAX_PER_KEER) { meer = true; break }
    }
    if (teDoen.length > MAX_PER_KEER) { meer = true; teDoen.length = MAX_PER_KEER }
    // Oudste eerst: breekt een ronde halverwege af, dan gaat de volgende verder waar deze ophield.
    teDoen.reverse()

    // 2. In groepjes: details ophalen, producten opzoeken, opslaan en koppelen. Na elke bon is die
    //    als verwerkt genoteerd.
    const producten = { ...(await lees(AH_PRODUCTS_SETTING, {})) }
    const [overrides, links] = await Promise.all([getGroupOverrides(), getDiscountLinks()])
    const uit = { nieuw: 0, gekoppeld: 0, alAanwezig: 0, mislukt: 0, meer }
    let klaar = 0
    for (let i = 0; i < teDoen.length; i += GROEP) {
      const details = []
      for (const kop of teDoen.slice(i, i + GROEP)) {
        details.push({ kop, detail: await haalBon(String(kop.id)) })
        klaar += 1
        onVoortgang?.(klaar, teDoen.length)
      }
      await vulProductenAan(producten, details)

      for (const { kop, detail } of details) {
        // Geen inhoud teruggekregen: niet als verwerkt noteren, de volgende ronde probeert het opnieuw.
        if (!detail) { uit.mislukt += 1; continue }
        const ruw = ahBonNaarBon(kop, detail, producten)
        if (await bestaatAl(ruw)) {
          uit.alAanwezig += 1
        } else {
          const items = applyGroupOverrides(ruw.items, overrides)
          const discounts = matchDiscounts(items, ruw.discounts, { learned: links })
          const bon = { ...ruw, items, discounts }
          bon.validation = validateReceipt(bon)
          const id = await addReceiptFromData(bon)
          uit.nieuw += 1
          if (await koppel(id, bon)) uit.gekoppeld += 1
        }
        gezien.add(String(kop.id))
        await db.settings.put({ key: AH_SEEN_SETTING, value: [...gezien] })
      }
    }
    // Bonnen uit eerdere rondes waar de bankregel intussen van binnen is.
    uit.gekoppeld += await koppelLosseAhBonnen()

    // `vanaf` alleen vastleggen als hij nog ontbrak: een datum die intussen in de instellingen is
    // gekozen mag hier niet worden teruggedraaid.
    const huidig = await getAhSyncState()
    await zetSyncState({ ...(huidig.vanaf ? {} : { vanaf }), lastSyncAt: nu, lastResult: uit, lastError: null, lastErrorSoort: null })
    return uit
  } catch (err) {
    const bekend = err instanceof AhError
    await zetSyncState({ lastAttemptAt: nu, lastError: bekend ? err.message : 'Ophalen mislukt.', lastErrorSoort: bekend ? err.soort : null }).catch(() => {})
    throw err
  }
}

/** Na opnieuw inloggen: de oude foutmelding weghalen. */
export async function wisAhFout() {
  await zetSyncState({ lastError: null, lastErrorSoort: null })
}

/** Vanzelf ophalen als de koppeling er is en de vorige ronde lang genoeg geleden is. Gooit nooit. */
export async function autoSyncAh({ nu = Date.now() } = {}) {
  try {
    const { gekoppeld } = await getAhConfig()
    if (!gekoppeld) return null
    // Kost geen verzoek: koppelt bonnen waar sinds de vorige keer een bankregel bij is gekomen.
    await koppelLosseAhBonnen().catch(() => 0)
    const staat = await getAhSyncState()
    const laatst = Math.max(staat.lastSyncAt ?? 0, staat.lastAttemptAt ?? 0)
    if (nu - laatst < AUTO_INTERVAL_MS) return null
    return await syncAhBonnen({ nu })
  } catch {
    return null
  }
}
