// AH-kassabon → bon van de app (utils/ah/receipt.js). Alle gegevens hieronder zijn verzonnen.
import assert from 'node:assert/strict'

const SRC = new URL('../../src', import.meta.url).href
const { ahBonNaarBon, datumEnTijd, groepVanAhCategorie, pinBedrag } = await import(`${SRC}/utils/ah/receipt.js`)
const { receiptItemRows } = await import(`${SRC}/utils/receipts/items.js`)

let pass = 0, fail = 0
function t(naam, fn) {
  try { fn(); pass++; console.log(`  ok ${naam}`) }
  catch (e) { fail++; console.log(`  FAIL ${naam}\n    ${e.stack ?? e.message}`) }
}

const kop = { id: 'AH-BON-1', dateTime: '2026-12-21T17:03:10.000Z', totalAmount: { amount: 8.47 } }
const detail = {
  id: 'AH-BON-1',
  products: [
    { id: 1001, quantity: 2, name: 'AH HV MELK', price: null, amount: { amount: 2.58 } },
    { id: 1002, quantity: 1, name: 'KOMKOMMER', price: { amount: 0.99 }, amount: { amount: 0.99 } },
    { id: 1003, quantity: 1, name: 'PILS KRAT', price: null, amount: { amount: 5.9 } },
  ],
  discounts: [{ name: 'BONUS PILS', amount: { amount: -1 } }],
  payments: [{ method: 'PINNEN', amount: { amount: 8.47 } }],
}
const producten = {
  1001: { title: 'AH Halfvolle melk', brand: 'AH', size: '1 l', category: 'Zuivel, eieren/Melk', webId: 501 },
  1002: { title: 'AH Komkommer', brand: 'AH', size: 'per stuk', category: 'Groente, aardappelen/Komkommer', webId: 502 },
  1003: { webId: null },
}

t('kop: winkel, Nederlandse datum en tijd, totaal, herkomst', () => {
  const bon = ahBonNaarBon(kop, detail, producten)
  assert.equal(bon.merchant, 'Albert Heijn')
  assert.equal(bon.merchantKey, 'albertheijn')
  assert.equal(bon.date, '2026-12-21')
  assert.equal(bon.time, '18:03')
  assert.equal(bon.total, 8.47)
  assert.equal(bon.source, 'ah')
  assert.equal(bon.ahId, 'AH-BON-1')
})

t('regels: volledige productnaam als AH die kent, anders de bonnaam', () => {
  const { items } = ahBonNaarBon(kop, detail, producten)
  assert.deepEqual(items.map(i => i.name), ['AH Halfvolle melk', 'AH Komkommer', 'PILS KRAT'])
  assert.deepEqual(items.map(i => i.ahName), ['AH HV MELK', 'KOMKOMMER', 'PILS KRAT'])
  assert.deepEqual(items.map(i => i.group), ['zuivel_eieren', 'groente_fruit', 'overig'])
  assert.equal(items[0].ahProductId, 501)
  assert.equal(items[2].ahProductId, undefined)
})

t('prijs per stuk: uit de bon, of het regelbedrag gedeeld door het aantal', () => {
  const { items } = ahBonNaarBon(kop, detail, producten)
  assert.deepEqual(items.map(i => [i.qty, i.unitPrice, i.price]), [[2, 1.29, 2.58], [1, 0.99, 0.99], [1, 5.9, 5.9]])
})

t('kortingen worden positief bewaard en de bon telt op tot het totaal', () => {
  const bon = ahBonNaarBon(kop, detail, producten)
  assert.deepEqual(bon.discounts, [{ name: 'BONUS PILS', amount: 1 }])
  assert.equal(bon.validation.ok, true)
  assert.equal(bon.validation.diff, 0)
})

t('zonder kortingen en zonder productgegevens werkt het ook', () => {
  const bon = ahBonNaarBon({ ...kop, totalAmount: { amount: 9.47 } }, { ...detail, discounts: null, payments: null })
  assert.equal(bon.discounts.length, 0)
  assert.equal(bon.items[0].name, 'AH HV MELK')
  assert.equal(bon.validation.ok, true)
})

t('een bon die niet optelt krijgt validation.ok = false', () => {
  const bon = ahBonNaarBon({ ...kop, totalAmount: { amount: 20 } }, detail, producten)
  assert.equal(bon.validation.ok, false)
})

t('de regels komen in receiptItems terecht met de korting erbij', () => {
  const bon = { ...ahBonNaarBon(kop, detail, producten), id: 7 }
  const rijen = receiptItemRows(bon)
  assert.equal(rijen.length, 4)
  assert.equal(rijen.filter(r => r.isDiscount).length, 1)
  const som = rijen.reduce((s, r) => s + r.price, 0)
  assert.ok(Math.abs(som - 8.47) < 0.005)
})

t('statiegeld wordt een eigen regel, zodat de bon optelt tot wat je betaald hebt', () => {
  const metFles = {
    ...detail,
    products: [...detail.products, { id: 1004, quantity: 6, name: 'COLA BLIK', price: null, amount: { amount: 4.5 }, deposit: { amount: 0.9 }, weight: null }],
  }
  const bon = ahBonNaarBon({ ...kop, totalAmount: { amount: 13.87 } }, metFles, producten)
  const statiegeld = bon.items.at(-1)
  assert.deepEqual([statiegeld.name, statiegeld.group, statiegeld.qty, statiegeld.unitPrice, statiegeld.price], ['Statiegeld', 'statiegeld_korting', 6, 0.15, 0.9])
  assert.equal(bon.items.at(-2).price, 4.5, 'het product zelf houdt zijn eigen bedrag')
  assert.equal(bon.validation.ok, true)
})

t('gewicht van een afgewogen product blijft bewaard', () => {
  const gewogen = { ...detail, products: [{ id: 1002, quantity: 1, name: 'BANANEN', price: null, amount: { amount: 8.47 }, weight: { amount: 0.842, unit: 'KG' } }], discounts: null }
  assert.deepEqual(ahBonNaarBon(kop, gewogen, producten).items[0].weight, { amount: 0.842, unit: 'KG' })
})

t('gepind bedrag: het bontotaal, of minder als ingeleverd statiegeld een deel betaalde', () => {
  assert.equal(ahBonNaarBon(kop, detail, producten).cardAmount, 8.47)
  const metEmballage = { ...detail, payments: [{ method: 'EMBALLAGE', amount: { amount: 1.35 } }, { method: 'PINNEN', amount: { amount: 7.12 } }] }
  assert.equal(ahBonNaarBon(kop, metEmballage, producten).cardAmount, 7.12)
  assert.equal(pinBedrag([], 5), 5)
  assert.equal(pinBedrag(null, null), null)
})

t('tijdstip in UTC valt op de Nederlandse kalenderdag, zomer en winter', () => {
  assert.deepEqual(datumEnTijd('2026-12-21T23:30:00.000Z'), { date: '2026-12-22', time: '00:30' })
  assert.deepEqual(datumEnTijd('2026-07-01T22:15:00.000Z'), { date: '2026-07-02', time: '00:15' })
  assert.deepEqual(datumEnTijd('2026-07-01T10:00:00.000Z'), { date: '2026-07-01', time: '12:00' })
  assert.deepEqual(datumEnTijd('geen datum'), { date: null, time: null })
})

t('categoriepad van AH naar productgroep', () => {
  const verwacht = {
    'Groente, aardappelen/Gesneden verspakketten': 'groente_fruit',
    'Fruit, verse sappen/Appels': 'groente_fruit',
    'Frisdrank, sappen, water/Cola': 'dranken',
    'Koffie, thee/Koffiebonen': 'dranken',
    'Vegetarisch, vegan en plantaardig/Burgers': 'vlees_vis_vega',
    'Vlees/Kip': 'vlees_vis_vega',
    'Zuivel, eieren/Yoghurt': 'zuivel_eieren',
    'Kaas/Geraspte kaas': 'zuivel_eieren',
    'Bakkerij/Brood': 'brood_bakkerij',
    'Ontbijtgranen, beleg/Pindakaas': 'brood_bakkerij',
    'Borrel, chips, snacks/Chips': 'snacks_snoep',
    'Koek, snoep, chocolade/Repen': 'snacks_snoep',
    'Bier, wijn, aperitieven/Pils': 'alcohol',
    'Diepvries/IJs': 'diepvries',
    'Huishouden/Vaatwas': 'huishouden',
    'Drogisterij/Tandpasta': 'verzorging',
    'Baby en kind/Luiers': 'baby',
    'Huisdier/Kattenvoer': 'huisdier',
    'Salades, pizza, maaltijden/Pizza': 'kant_en_klaar',
    'Soepen, sauzen, kruiden, olie/Olijfolie': 'overig',
    'Pasta, rijst, wereldkeuken/Pasta': 'overig',
    '': 'overig',
  }
  for (const [pad, groep] of Object.entries(verwacht)) assert.equal(groepVanAhCategorie(pad), groep, pad)
  assert.equal(groepVanAhCategorie(null), 'overig')
})

console.log(`\n${pass} geslaagd, ${fail} mislukt`)
if (fail) process.exit(1)
