// Nieuwe AH-bonnen ophalen en als bon in de app zetten, gekoppeld aan de uitgave als die er is.
//
// Instellingen (alle drie gewone instellingen, ze gaan mee in een back-up):
//   ahSync      { vanaf, lastSyncAt, lastResult, lastError }
//   ahSeenIds   bon-id's van AH die al verwerkt zijn, ook als de bon daarna in de app is verwijderd
//   ahProducts  per kassanummer wat AH over het product weet, zodat elk product één keer wordt opgezocht

import { db } from '../../db/db'
import { applyGroupOverrides, addReceiptFromData, autoLink, getDiscountLinks, getGroupOverrides, linkToTransaction, transactionsAround } from '../../hooks/useReceipts'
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
// Niet vaker dan dit vanzelf ophalen; "Nu ophalen" in de instellingen kan altijd.
export const AUTO_INTERVAL_MS = 6 * 60 * 60 * 1000

/** Eén regel over de uitkomst van een ophaalronde, voor de melding en de instellingen. */
export function ahResultaatTekst(r) {
  if (!r) return ''
  if (!r.nieuw && !r.alAanwezig) return 'Geen nieuwe AH-bonnen.'
  const delen = []
  if (r.nieuw) delen.push(`${r.nieuw} ${r.nieuw === 1 ? 'nieuwe AH-bon' : 'nieuwe AH-bonnen'}, ${r.gekoppeld} gekoppeld aan een uitgave`)
  if (r.alAanwezig) delen.push(`${r.alAanwezig} stond${r.alAanwezig === 1 ? '' : 'en'} al in de app`)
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

/**
 * Staat deze aankoop al als bon in de app, langs een andere weg binnengekomen (bijvoorbeeld gedeeld als pdf)?
 * Bonnen uit de AH-app tellen niet mee: die herkennen we aan hun id, en twee aankopen op één dag met
 * hetzelfde totaal zijn twee bonnen.
 */
async function bestaatAl(bon) {
  if (!bon.date || bon.total == null) return false
  const opDieDag = await db.receipts.where('date').equals(bon.date).toArray()
  return opDieDag.some(r => r.source !== 'ah' && r.total != null && Math.abs(Number(r.total) - bon.total) < 0.005)
}

/**
 * Koppelt de bon aan de uitgave als er precies één past. Eerst op het bontotaal; is een deel met
 * ingeleverd statiegeld of een cadeaukaart betaald, dan op het gepinde bedrag.
 */
async function koppel(id, bon) {
  try {
    if ((await autoLink(id)).linked) return true
    if (bon.cardAmount == null || bon.total == null || Math.abs(bon.cardAmount - bon.total) < 0.005) return false
    const beste = bestMatch({ ...bon, id, total: bon.cardAmount }, await transactionsAround(bon.date, 30))
    if (!beste) return false
    await linkToTransaction(id, beste.id)
    return true
  } catch {
    return false
  }
}

// Eén ophaalronde tegelijk, ook als het scherm en de automatische start elkaar kruisen.
let lopend = null

/**
 * @param {{ onVoortgang?: (klaar: number, totaal: number) => void, nu?: number }} opties
 * @returns {Promise<{ nieuw: number, gekoppeld: number, alAanwezig: number, meer: boolean }>}
 */
export function syncAhBonnen(opties = {}) {
  lopend ??= voerUit(opties).finally(() => { lopend = null })
  return lopend
}

async function voerUit({ onVoortgang, nu = Date.now() } = {}) {
  const { gekoppeld } = await getAhConfig()
  if (!gekoppeld) throw new AhError('config', 'De AH-koppeling is nog niet ingesteld.')

  try {
    const staat = await getAhSyncState()
    const vanaf = staat.vanaf ?? await standaardVanaf(nu)
    const gezien = new Set(await lees(AH_SEEN_SETTING, []))

    // 1. Bladeren door de lijst (nieuwste eerst) tot vóór `vanaf`.
    const teDoen = []
    let meer = false
    for (let offset = 0; ; offset += PAGINA) {
      const pagina = await haalBonnenLijst(offset, PAGINA)
      let teOud = false
      for (const kop of pagina) {
        const { date } = datumEnTijd(kop.dateTime)
        if (date && date < vanaf) { teOud = true; continue }
        if (!gezien.has(String(kop.id))) teDoen.push(kop)
      }
      if (teOud || pagina.length < PAGINA) break
      if (teDoen.length >= MAX_PER_KEER) { meer = true; break }
    }
    if (teDoen.length > MAX_PER_KEER) { meer = true; teDoen.length = MAX_PER_KEER }
    // Oudste eerst: breekt een ronde halverwege af, dan gaat de volgende verder waar deze ophield.
    teDoen.reverse()

    // 2. Details ophalen.
    const details = []
    for (const [i, kop] of teDoen.entries()) {
      details.push({ kop, detail: await haalBon(String(kop.id)) })
      onVoortgang?.(i + 1, teDoen.length)
    }

    // 3. Onbekende producten opzoeken (één keer per kassanummer, daarna uit de eigen lijst).
    const producten = { ...(await lees(AH_PRODUCTS_SETTING, {})) }
    const onbekend = [...new Set(details.flatMap(d => (d.detail?.products ?? []).map(p => p?.id)).filter(id => id != null && !(String(id) in producten)))]
    if (onbekend.length) {
      const web = await zetNummersOm(onbekend)
      const info = await haalProducten(Object.values(web).filter(Boolean))
      for (const sku of onbekend) {
        const webId = web[sku] ?? null
        const p = webId != null ? info[webId] : null
        // Ook "niet gevonden" onthouden, anders wordt statiegeld bij elke ronde opnieuw opgezocht.
        producten[String(sku)] = p ? { ...p, webId } : { webId }
      }
      await db.settings.put({ key: AH_PRODUCTS_SETTING, value: producten })
    }

    // 4. Opslaan en koppelen, bon voor bon; na elke bon is die als verwerkt genoteerd.
    const [overrides, links] = await Promise.all([getGroupOverrides(), getDiscountLinks()])
    const uit = { nieuw: 0, gekoppeld: 0, alAanwezig: 0, meer }
    for (const { kop, detail } of details) {
      if (detail) {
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
      }
      gezien.add(String(kop.id))
      await db.settings.put({ key: AH_SEEN_SETTING, value: [...gezien] })
    }

    await zetSyncState({ vanaf, lastSyncAt: nu, lastResult: uit, lastError: null })
    return uit
  } catch (err) {
    await zetSyncState({ lastAttemptAt: nu, lastError: err instanceof AhError ? err.message : 'Ophalen mislukt.' }).catch(() => {})
    throw err
  }
}

/** Vanzelf ophalen als de koppeling er is en de vorige ronde lang genoeg geleden is. Gooit nooit. */
export async function autoSyncAh({ nu = Date.now() } = {}) {
  try {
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
