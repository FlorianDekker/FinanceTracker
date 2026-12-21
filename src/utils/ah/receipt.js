// Een kassabon uit de AH-app omzetten naar het bon-object van deze app. Puur rekenwerk, geen
// netwerk en geen database. Vorm van de AH-gegevens: zie docs/ah-koppeling.md.

import { nameKey, rond, validateReceipt } from '../receipts/extract'
import { FALLBACK_GROUP } from '../receipts/groups'
import { normalizeMerchant } from '../merchantLearning'

export const AH_MERCHANT = 'Albert Heijn'
export const AH_MODEL = 'ah-app'

// Het eerste stuk van het categoriepad van AH → productgroep van de app. Volgorde telt: de
// eerste regel die past wint, dus het specifieke staat boven het algemene.
const GROEP_REGELS = [
  [/bier|wijn|aperitie|sterke drank/, 'alcohol'],
  [/diepvries/, 'diepvries'],
  [/baby/, 'baby'],
  [/huisdier/, 'huisdier'],
  [/drogisterij|verzorging|gezondheid/, 'verzorging'],
  [/huishoud|schoonma|wasmiddel/, 'huishouden'],
  [/koken, tafelen|vrije tijd|non.?food|kantoor|speelgoed/, 'non_food'],
  [/vegetarisch|vegan|plantaardig|vlees|vis\b|kip|gevogelte/, 'vlees_vis_vega'],
  [/groente|aardappel|fruit/, 'groente_fruit'],
  [/zuivel|eieren|kaas/, 'zuivel_eieren'],
  [/bakkerij|brood|ontbijt|beleg/, 'brood_bakkerij'],
  [/frisdrank|sappen|water|koffie|thee/, 'dranken'],
  [/borrel|chips|snack|koek|snoep|chocola/, 'snacks_snoep'],
  [/salade|pizza|maaltijd/, 'kant_en_klaar'],
]

/** `Groente, aardappelen/Gesneden verspakketten` → `groente_fruit`. Onbekend → `overig`. */
export function groepVanAhCategorie(categorie) {
  const top = String(categorie ?? '').split('/')[0].toLowerCase()
  if (!top) return FALLBACK_GROUP
  for (const [patroon, groep] of GROEP_REGELS) if (patroon.test(top)) return groep
  return FALLBACK_GROUP
}

const AMSTERDAM = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Amsterdam',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})

/** AH geeft het tijdstip in UTC; de bon hoort op de Nederlandse kalenderdag. */
export function datumEnTijd(dateTime) {
  const d = new Date(dateTime)
  if (Number.isNaN(d.getTime())) return { date: null, time: null }
  const [date, time] = AMSTERDAM.format(d).split(' ')
  return { date, time: time?.slice(0, 5) ?? null }
}

/**
 * Wat er van de bankrekening ging. Meestal het bontotaal, maar ingeleverd statiegeld (EMBALLAGE)
 * of een cadeaukaart betaalt een deel; dan staat op het afschrift alleen het gepinde bedrag.
 */
export function pinBedrag(payments, total) {
  const pin = (payments ?? []).filter(b => b.method === 'PINNEN')
  if (!pin.length) return total == null ? null : rond(total)
  return rond(pin.reduce((s, b) => s + (Number(b.amount) || 0), 0))
}

const bedrag = geld => {
  const n = Number(geld?.amount)
  return Number.isFinite(n) ? n : null
}

/**
 * @param {{id: string, dateTime: string, totalAmount: {amount: number}}} kop   rij uit de bonnenlijst
 * @param {{products: object[], discounts: object[]|null, payments: object[]|null}} detail
 * @param {Record<string, {title?: string, brand?: string, size?: string, category?: string, webId?: number}>} producten
 *        per kassanummer wat AH over het product weet; ontbreekt het, dan blijft de bonnaam staan
 * @returns het bon-object zonder id, klaar voor `addReceiptFromData`
 */
export function ahBonNaarBon(kop, detail, producten = {}) {
  const { date, time } = datumEnTijd(kop?.dateTime)

  const items = []
  for (const p of detail?.products ?? []) {
    const totaal = bedrag(p?.amount)
    if (totaal == null) continue
    const qty = Number(p?.quantity) > 0 ? Number(p.quantity) : 1
    const info = producten[String(p?.id)] ?? null
    const bonNaam = String(p?.name ?? '').trim()
    const naam = info?.title?.trim() || bonNaam || 'Onbekend product'
    const stuk = bedrag(p?.price)
    const item = {
      name: naam,
      nameKey: nameKey(naam),
      qty,
      unitPrice: rond(stuk ?? totaal / qty),
      price: rond(totaal),
      group: totaal < 0 ? 'statiegeld_korting' : groepVanAhCategorie(info?.category),
      isDiscount: false,
      ahSku: p?.id ?? null,
      ahName: bonNaam,
    }
    if (info?.webId != null) item.ahProductId = info.webId
    if (info?.size) item.size = info.size
    if (info?.brand) item.brand = info.brand
    if (Number(p?.weight?.amount) > 0) item.weight = { amount: Number(p.weight.amount), unit: String(p.weight.unit ?? '') }
    items.push(item)

    // Statiegeld staat bij AH als los bedrag op de productregel (het totaal voor die regel, niet
    // per stuk) en zit niet in `amount`. Als eigen regel telt de bon op tot wat je betaald hebt.
    const statiegeld = bedrag(p?.deposit)
    if (statiegeld) {
      items.push({
        name: 'Statiegeld',
        nameKey: nameKey('Statiegeld'),
        qty,
        unitPrice: rond(statiegeld / qty),
        price: rond(statiegeld),
        group: 'statiegeld_korting',
        isDiscount: false,
        ahSku: null,
        ahName: `STATIEGELD ${bonNaam}`.trim(),
      })
    }
  }

  // AH levert kortingen als negatief bedrag; de app bewaart ze positief in `discounts`.
  const discounts = (detail?.discounts ?? [])
    .map(k => ({ name: String(k?.name ?? 'Korting').trim() || 'Korting', amount: rond(Math.abs(bedrag(k?.amount) ?? 0)) }))
    .filter(k => k.amount > 0)

  const payments = (detail?.payments ?? [])
    .map(b => ({ method: String(b?.method ?? ''), amount: rond(bedrag(b?.amount) ?? 0) }))
    .filter(b => b.method || b.amount)

  const total = bedrag(kop?.totalAmount)
  const bon = {
    source: 'ah',
    ahId: String(kop?.id ?? detail?.id ?? ''),
    merchant: AH_MERCHANT,
    merchantKey: normalizeMerchant(AH_MERCHANT).merchantKey,
    date,
    time,
    total: total == null ? null : rond(total),
    currency: 'EUR',
    items,
    discounts,
    payments,
    cardAmount: pinBedrag(payments, total),
    model: AH_MODEL,
  }
  return { ...bon, validation: validateReceipt(bon) }
}
