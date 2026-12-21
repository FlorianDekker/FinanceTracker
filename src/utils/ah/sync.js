// Nieuwe AH-bonnen ophalen en als bon in de app zetten, gekoppeld aan de uitgave als die er is.
//
// Instellingen (alle drie gewone instellingen, ze gaan mee in een back-up):
//   ahSync      { vanaf, lastSyncAt, lastAttemptAt, lastResult, lastError, lastErrorSoort, productPogingen }
//   ahSeenIds   bon-id's van AH die al verwerkt zijn, ook als de bon daarna in de app is verwijderd
//   ahProducts  per kassanummer wat AH over het product weet, zodat elk product één keer wordt opgezocht

import { db } from '../../db/db'
import { applyGroupOverrides, addReceiptFromData, getDiscountLinks, getGroupOverrides, linkToTransaction, transactionsAround } from '../../hooks/useReceipts'
import { matchDiscounts } from '../receipts/discounts'
import { dagenVerschil, findTransactionCandidates } from '../receipts/match'
import { validateReceipt } from '../receipts/extract'
import { getAhConfig, haalBon, haalBonnenLijst, haalProducten, zetNummersOm, AhError } from './client'
import { ahBonNaarBon, datumEnTijd, AH_MERCHANT } from './receipt'
import { normalizeMerchant } from '../merchantLearning'

export const AH_SYNC_SETTING = 'ahSync'
export const AH_SEEN_SETTING = 'ahSeenIds'
export const AH_PRODUCTS_SETTING = 'ahProducts'

const PAGINA = 50
export const MAX_PER_KEER = 150
// Noodrem op het bladeren. De gewone rem is dat een pagina zonder nieuwe bonnen het bladeren stopt;
// dit getal moet ruim boven elke echte geschiedenis liggen, anders komen de oudste bonnen nooit aan.
const MAX_PAGINAS = 200
// Zoveel bonnen achter elkaar een fout zonder dat er één lukt: AH is stuk, de ronde stopt.
const MAX_FOUTEN_OP_RIJ = 5
// Zo vaak wacht een bon op productnamen die niet op te zoeken waren; daarna komt hij zonder binnen.
const MAX_PRODUCT_POGINGEN = 2
// Een uitgave hoort bij een bon als hij hooguit zoveel dagen van de bondatum staat.
const VENSTER_DAGEN = 3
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
const AH_MERCHANT_KEY = normalizeMerchant(AH_MERCHANT).merchantKey

/**
 * Staat deze aankoop al als bon in de app, langs een andere weg binnengekomen (bijvoorbeeld gedeeld als pdf)?
 * Bonnen uit de AH-app tellen niet mee: die herkennen we aan hun id, en twee aankopen op één dag met
 * hetzelfde totaal zijn twee bonnen. Een bon van een andere winkel met toevallig hetzelfde totaal ook niet.
 * Eén bon in de app dekt één aankoop: hij onthoudt bij welke AH-bon hij hoort (`ahTweeling`), zodat een
 * tweede aankoop met dezelfde dag en hetzelfde totaal gewoon binnenkomt.
 */
async function bestaatAl(bon) {
  if (!bon.date || bon.total == null) return false
  const opDieDag = await db.receipts.where('date').equals(bon.date).toArray()
  const zelfde = opDieDag.filter(r =>
    r.source !== 'ah' &&
    r.total != null && Math.abs(Number(r.total) - bon.total) < 0.005 &&
    (!r.merchant || r.merchantKey === AH_MERCHANT_KEY || r.merchantKey === 'albertheijn' || IS_AH.test(r.merchant)))
  if (zelfde.some(r => r.ahTweeling === bon.ahId)) return true
  const vrij = zelfde.find(r => !r.ahTweeling)
  if (!vrij) return false
  await db.receipts.update(vrij.id, { ahTweeling: bon.ahId })
  return true
}

const tekstVan = tx => [tx.note, tx.description, tx.name, tx.counterparty].filter(Boolean).join(' ')

/** Wat er voor deze bon op het afschrift hoort te staan; `null` als er niet gepind is. */
function gepind(bon) {
  const betalingen = bon.payments ?? []
  if (betalingen.length && !betalingen.some(b => b.method === 'PINNEN')) return null
  const bedrag = Number(bon.cardAmount ?? bon.total)
  return bedrag > 0 ? bedrag : null
}

const losseAhBonnen = async () =>
  (await db.receipts.where('merchantKey').equals(AH_MERCHANT_KEY).toArray())
    .filter(r => r.source === 'ah' && r.transactionId == null && !r.handmatigLos)

/**
 * Koppelt de bon aan de uitgave als er precies één past: een uitgave bij Albert Heijn met het
 * gepinde bedrag, binnen drie dagen; staan er meer, dan alleen als er precies één op de dag van de
 * bon zelf staat. Is er niet gepind (contant, cadeaukaart), dan staat de aankoop niet op het
 * afschrift en blijft de bon los. Een bon die je zelf hebt losgemaakt blijft los.
 *
 * Het moet ook andersom kloppen: past er nog een losse AH-bon even goed bij die uitgave (een
 * aankoop van iemand anders op dezelfde bonuskaart, met hetzelfde bedrag), dan koppelen we niets.
 * @param los de losse AH-bonnen, als de aanroeper die al heeft
 */
async function koppel(id, bon, los = null) {
  try {
    if (bon.handmatigLos || bon.transactionId != null) return false
    const bedrag = gepind(bon)
    if (bedrag == null) return false
    const uitgaven = (await transactionsAround(bon.date, VENSTER_DAGEN)).filter(tx => IS_AH.test(tekstVan(tx)))
    const exact = findTransactionCandidates({ ...bon, id, total: bedrag }, uitgaven, { days: VENSTER_DAGEN }).filter(k => k.exact)
    const zelfdeDag = exact.filter(k => k.dayDiff === 0)
    const keuze = zelfdeDag.length === 1 ? zelfdeDag[0] : (!zelfdeDag.length && exact.length === 1 ? exact[0] : null)
    if (!keuze) return false
    const zelfdeBedrag = r => { const b = gepind(r); return b != null && Math.abs(b - bedrag) < 0.005 }
    const pastOok = r => keuze.dayDiff === 0
      ? r.date === bon.date
      : (dagenVerschil(r.date, keuze.date) ?? Infinity) <= VENSTER_DAGEN
    const anderen = (los ?? await losseAhBonnen()).filter(r => r.id !== id && r.transactionId == null)
    if (anderen.some(r => zelfdeBedrag(r) && pastOok(r))) return false
    // Vlak voor het koppelen nog eens kijken: een ander venster kan de uitgave net hebben vergeven.
    const nu = await db.transactions.get(keuze.id)
    if (!nu || (nu.receiptId != null && nu.receiptId !== id)) return false
    await linkToTransaction(id, keuze.id)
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
  const los = await losseAhBonnen()
  let aantal = 0
  for (const bon of los) {
    if (!await koppel(bon.id, bon, los)) continue
    bon.transactionId = -1               // niet meer los, voor de bonnen die hierna komen
    aantal += 1
  }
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

/**
 * Zoekt de producten op die nog niet in de eigen lijst staan en bewaart wat gevonden is.
 * @returns {Promise<Set<string>>} kassanummers waarvan het opzoeken nu niet lukte
 */
async function vulProductenAan(producten, details) {
  const nietGelukt = new Set()
  const onbekend = [...new Set(details.flatMap(d => (d.detail?.products ?? []).map(p => p?.id)).filter(id => id != null && !(String(id) in producten)))]
  if (!onbekend.length) return nietGelukt
  const misluktSku = new Set()
  const misluktWeb = new Set()
  const web = await zetNummersOm(onbekend, { mislukt: misluktSku })
  const info = await haalProducten(Object.values(web).filter(Boolean), { mislukt: misluktWeb })
  let gewijzigd = false
  for (const sku of onbekend) {
    const webId = web[sku] ?? null
    // Mislukt opzoeken niet onthouden, anders blijft de afgekorte bonnaam voorgoed staan.
    if (misluktSku.has(Number(sku)) || (webId != null && misluktWeb.has(Number(webId)))) { nietGelukt.add(String(sku)); continue }
    const p = webId != null ? info[webId] : null
    // "Niet gevonden" wel onthouden, anders wordt statiegeld bij elke ronde opnieuw opgezocht.
    producten[String(sku)] = p ? { ...p, webId } : { webId }
    gewijzigd = true
  }
  if (gewijzigd) await db.settings.put({ key: AH_PRODUCTS_SETTING, value: producten })
  return nietGelukt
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
    const pogingen = { ...(staat.productPogingen ?? {}) }
    let klaar = 0
    let gelukt = 0
    let foutenOpRij = 0
    for (let i = 0; i < teDoen.length; i += GROEP) {
      const details = []
      for (const kop of teDoen.slice(i, i + GROEP)) {
        let detail = null
        try {
          detail = await haalBon(String(kop.id))
          gelukt += 1
          foutenOpRij = 0
        } catch (err) {
          // Eén bon waar AH een fout op geeft mag de bonnen erna niet tegenhouden. Geen verbinding,
          // geen login of AH die op alles een fout geeft: dan heeft doorgaan geen zin.
          if (!(err instanceof AhError) || err.soort !== 'server') throw err
          foutenOpRij += 1
          if (!gelukt && foutenOpRij >= MAX_FOUTEN_OP_RIJ) throw err
        }
        details.push({ kop, detail })
        klaar += 1
        onVoortgang?.(klaar, teDoen.length)
      }
      const zonderNaam = await vulProductenAan(producten, details)

      for (const { kop, detail } of details) {
        // Geen inhoud teruggekregen: niet als verwerkt noteren, de volgende ronde probeert het opnieuw.
        if (!detail) { uit.mislukt += 1; continue }
        // Productnamen nu niet op te zoeken: de bon wacht een ronde, anders houdt hij voorgoed de
        // afgekorte kassanaam en de groep "overig". Na een paar keer komt hij zonder binnen.
        const bonId = String(kop.id)
        if ((detail.products ?? []).some(p => zonderNaam.has(String(p?.id))) && (pogingen[bonId] ?? 0) < MAX_PRODUCT_POGINGEN) {
          pogingen[bonId] = (pogingen[bonId] ?? 0) + 1
          await zetSyncState({ productPogingen: pogingen })
          uit.mislukt += 1
          continue
        }
        if (bonId in pogingen) {
          delete pogingen[bonId]
          await zetSyncState({ productPogingen: pogingen })
        }
        const ruw = ahBonNaarBon(kop, detail, producten)
        if (await bestaatAl(ruw)) {
          uit.alAanwezig += 1
        } else {
          const items = applyGroupOverrides(ruw.items, overrides)
          const discounts = matchDiscounts(items, ruw.discounts, { learned: links })
          const bon = { ...ruw, items, discounts }
          bon.validation = validateReceipt(bon)
          // Koppelen gebeurt na de ronde, voor alle losse bonnen samen: dan weegt een bon van een
          // latere dag met hetzelfde bedrag mee in de keuze.
          await addReceiptFromData(bon)
          uit.nieuw += 1
        }
        gezien.add(String(kop.id))
        await db.settings.put({ key: AH_SEEN_SETTING, value: [...gezien] })
      }
    }
    // De nieuwe bonnen, en bonnen uit eerdere rondes waar de bankregel intussen van binnen is.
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
    // Kost geen verzoek en heeft geen login nodig: koppelt bonnen waar sinds de vorige keer een
    // bankregel bij is gekomen. Ook als de koppeling met AH intussen is verbroken.
    await koppelLosseAhBonnen().catch(() => 0)
    const { gekoppeld } = await getAhConfig()
    if (!gekoppeld) return null
    const staat = await getAhSyncState()
    const laatst = Math.max(staat.lastSyncAt ?? 0, staat.lastAttemptAt ?? 0)
    if (nu - laatst < AUTO_INTERVAL_MS) return null
    return await syncAhBonnen({ nu })
  } catch {
    return null
  }
}
