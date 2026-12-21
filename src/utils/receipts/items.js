// De regels van een bon platgeslagen naar de tabel `receiptItems`.
//
// `receipts.items` is de waarheid (die komt uit het model en wordt daar ook
// gecorrigeerd); `receiptItems` is een afgeleide kopie waarop we kunnen zoeken
// en aggregeren ("wat kostte olijfolie vorig jaar", "hoeveel ging er naar
// zuivel"). Alles loopt via deze ene functie, zodat de twee nooit uit elkaar
// kunnen lopen.

import { nameKey } from './extract'
import { normalizeGroup } from './groups'
import { netItems } from './discounts'

function rond(n) {
  const r = Math.round((Number(n) + Number.EPSILON) * 100) / 100
  return r === 0 ? 0 : r
}

/**
 * Verdeelt het totaal van de losse kortingen (zonder `itemIndex`) naar rato
 * over de productregels, op basis van hun bedrag ná gekoppelde korting. In
 * centen, met de afrondingsrest op de grootste regel, zodat de aandelen exact
 * optellen. Een regel gaat nooit onder 0; wat niet past, wordt niet verdeeld.
 *
 * @param {number[]} basis  nettobedragen per productregel (≥ 0)
 * @param {number}   los    totaal van de losse kortingen (≥ 0)
 * @returns {number[]} aandeel per regel
 */
export function verdeelLosseKorting(basis, los) {
  const centen = basis.map(b => Math.max(0, Math.round((Number(b) || 0) * 100)))
  const som = centen.reduce((s, c) => s + c, 0)
  const teVerdelen = Math.min(Math.round((Number(los) || 0) * 100), som)
  if (som <= 0 || teVerdelen <= 0) return basis.map(() => 0)
  const aandelen = centen.map(c => Math.floor((c * teVerdelen) / som))
  let rest = teVerdelen - aandelen.reduce((s, a) => s + a, 0)
  // Rest per cent naar de regels met de meeste ruimte (grootste eerst).
  const volgorde = centen.map((c, i) => i).sort((a, b) => centen[b] - centen[a])
  for (let k = 0; rest > 0 && k < volgorde.length * 2; k++) {
    const i = volgorde[k % volgorde.length]
    if (aandelen[i] < centen[i]) { aandelen[i] += 1; rest -= 1 }
  }
  return aandelen.map(a => a / 100)
}

/**
 * @returns {Array<object>} rijen voor `receiptItems` (zonder id)
 *
 * Productregels krijgen naast de brutoprijs `discount`/`netPrice`/
 * `netUnitPrice` (via `netItems`, alleen de gekoppelde korting) en
 * `looseDiscount`: hun aandeel in de losse kortingen. Zo tellen de groepen in
 * de inzichten op tot het bontotaal.
 *
 * Kortingen komen altijd uit `receipt.discounts` — één rij per korting, met
 * negatieve prijs, `isDiscount` en `itemIndex` (null = los). Kortingsregels in
 * `receipt.items` (`isDiscount`, uit een negatieve regel van het model) slaan
 * we over: `normalizeReceipt` heeft die al in `discounts` gezet, en
 * `validateReceipt` telt ze ook niet. Zo hangt het resultaat niet af van de
 * vorm waarin het model de kortingen aanlevert.
 */
export function receiptItemRows(receipt) {
  if (!receipt || receipt.id == null) return []
  const items = Array.isArray(receipt.items) ? receipt.items : []
  const kortingen = Array.isArray(receipt.discounts) ? receipt.discounts : []
  const genetto = netItems(items, kortingen)
  const producten = genetto.filter(item => !item?.isDiscount)
  const losTotaal = kortingen
    .filter(d => d?.itemIndex == null || d.itemIndex < 0 || d.itemIndex >= items.length || items[d.itemIndex]?.isDiscount)
    .reduce((s, d) => s + Math.abs(Number(d?.amount) || 0), 0)
  const aandelen = verdeelLosseKorting(producten.map(i => Number(i?.netPrice ?? i?.price) || 0), losTotaal)

  // Gekopieerd van de bon zodat een zoekopdracht op productnaam meteen datum,
  // winkel en transactie bij de hand heeft zonder join.
  const kop = {
    receiptId: receipt.id,
    date: receipt.date ?? '',
    merchantKey: receipt.merchantKey ?? '',
    merchant: receipt.merchant ?? '',
    transactionId: receipt.transactionId ?? null,
  }

  const productRijen = producten.map((item, i) => ({
    receiptId: receipt.id,
    name: String(item?.name ?? ''),
    nameKey: item?.nameKey || nameKey(item?.name),
    qty: Number.isFinite(Number(item?.qty)) && Number(item.qty) > 0 ? Number(item.qty) : 1,
    unitPrice: item?.unitPrice ?? null,
    price: item?.price ?? null,
    discount: item?.discount ?? 0,
    looseDiscount: aandelen[i] ?? 0,
    netPrice: item?.netPrice ?? item?.price ?? null,
    netUnitPrice: item?.netUnitPrice ?? item?.unitPrice ?? null,
    group: normalizeGroup(item?.group),
    isDiscount: false,
    ...kop,
  }))

  const kortingRijen = kortingen
    .map(d => ({ d, bedrag: rond(Math.abs(Number(d?.amount) || 0)) }))
    .filter(({ bedrag }) => bedrag > 0)
    .map(({ d, bedrag }) => ({
      receiptId: receipt.id,
      name: String(d?.name ?? 'Korting'),
      nameKey: nameKey(d?.name),
      qty: 1,
      unitPrice: -bedrag,
      price: -bedrag,
      discount: 0,
      looseDiscount: 0,
      netPrice: -bedrag,
      netUnitPrice: -bedrag,
      group: 'statiegeld_korting',
      isDiscount: true,
      itemIndex: Number.isInteger(d?.itemIndex) ? d.itemIndex : null,
      ...kop,
    }))

  return [...productRijen, ...kortingRijen]
}
