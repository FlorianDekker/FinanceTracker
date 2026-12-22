// Pure kern van useRecurring: welke posten zijn terugkerend, wanneer is een
// prijs gestegen, wanneer is er iets gemist en wat blijft er buiten beschouwing.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'

const SRC = new URL('../../src', import.meta.url).href
const { detecteerVasteLasten, groepSleutel, mediaan } = await import(`${SRC}/utils/recurring.js`)

let n = 0
const ok = msg => { n++; console.log('  ok ' + msg) }

const tx = (date, amount, extra = {}) => ({
  date, amount, type: 'debit', category: 'abonnementen', subcategory: 'spotify', note: '', ...extra,
})
const vind = (posten, deel) => posten.find(p => p.id.includes(deel))

/* ---------------- mediaan ---------------- */
assert.equal(mediaan([5]), 5)
assert.equal(mediaan([1, 2, 3]), 2)
assert.equal(mediaan([1, 2, 3, 10]), 2.5)
assert.equal(mediaan([]), 0)
ok('mediaan: oneven het middelste, even het gemiddelde van de twee middelste')

/* ---------------- detectie ---------------- */
{
  const txs = [
    tx('2026-01-15', 10.99), tx('2026-02-15', 10.99), tx('2026-03-15', 10.99),
    // eenmalig: maar een maand
    tx('2026-02-03', 42, { subcategory: '' }),
  ]
  const posten = detecteerVasteLasten(txs, { maand: '2026-03', today: '2026-03-20' })
  assert.equal(posten.length, 1, 'alleen de post met >= 2 verschillende maanden')
  assert.equal(posten[0].amount, 10.99)
  assert.equal(posten[0].monthCount, 3)
  assert.equal(posten[0].perJaar, 10.99 * 12)
  assert.equal(posten[0].paid, true, 'in maart is er betaald')
  assert.equal(posten[0].verwachteDag, 15)
  ok('terugkerend vanaf twee verschillende maanden, eenmalige uitgaven vallen af')
}

{
  // Twee betalingen in dezelfde maand is geen abonnement
  const posten = detecteerVasteLasten([tx('2026-01-05', 9), tx('2026-01-25', 9)], { maand: '2026-01' })
  assert.equal(posten.length, 0)
  ok('twee betalingen binnen een maand tellen niet als terugkerend')
}

/* ---------------- groepering op omschrijving ---------------- */
{
  const txs = [
    tx('2026-01-15', 10.99, { note: 'Spotify AB' }),
    tx('2026-02-15', 10.99, { note: 'Spotify AB' }),
    tx('2026-03-15', 11.99, { note: 'Spotify AB' }),
  ]
  const posten = detecteerVasteLasten(txs, { maand: '2026-03', today: '2026-03-20' })
  assert.equal(posten.length, 1, 'een prijswijziging splitst de post niet')
  assert.equal(posten[0].verhoogd, true)
  assert.ok(Math.abs(posten[0].verschil - 1) < 1e-9, 'verschil is 1,00')
  assert.equal(posten[0].lastAmount, 11.99)
  assert.equal(posten[0].vorigBedrag, 10.99)
  assert.equal(posten[0].amount, 10.99, 'maandbedrag blijft de mediaan')
  ok('omschrijving houdt Spotify een regel en markeert de prijsstijging')
}

{
  // Zonder omschrijving groepeert het afgeronde bedrag: huur en energie
  // blijven los, maar 21,99 en 22,20 horen bij elkaar.
  assert.equal(groepSleutel(tx('2026-01-01', 21.99)), 'abonnementen|spotify|#22')
  assert.equal(groepSleutel(tx('2026-01-01', 22.20)), 'abonnementen|spotify|#22')
  assert.notEqual(groepSleutel(tx('2026-01-01', 8)), groepSleutel(tx('2026-01-01', 816)))
  ok('zonder omschrijving groepeert het op het afgeronde bedrag')
}

{
  const txs = [
    tx('2026-01-15', 10, { note: 'Spotify' }),
    tx('2026-02-15', 10, { note: 'Spotify' }),
    tx('2026-01-10', 10, { note: 'Netflix' }),
    tx('2026-02-10', 10, { note: 'Netflix' }),
  ]
  const posten = detecteerVasteLasten(txs, { maand: '2026-02' })
  assert.equal(posten.length, 2, 'zelfde bedrag, andere omschrijving = twee posten')
  ok('verschillende merchants met hetzelfde bedrag blijven gescheiden')
}

{
  const txs = [
    tx('2026-01-15', 11.99, { note: 'Spotify' }),
    tx('2026-02-15', 10.99, { note: 'Spotify' }),
  ]
  const posten = detecteerVasteLasten(txs, { maand: '2026-02' })
  assert.equal(posten[0].verhoogd, false, 'goedkoper is geen stijging')
  assert.equal(posten[0].verschil, 0)
  ok('een prijsverlaging levert geen badge op')
}

/* ---------------- gemist ---------------- */
{
  const txs = [tx('2026-01-10', 10, { note: 'Spotify' }), tx('2026-02-10', 10, { note: 'Spotify' })]

  const voor = detecteerVasteLasten(txs, { maand: '2026-03', today: '2026-03-12' })
  assert.equal(voor[0].gemist, false, 'binnen de speling van vijf dagen nog niet gemist')

  const na = detecteerVasteLasten(txs, { maand: '2026-03', today: '2026-03-20' })
  assert.equal(na[0].paid, false)
  assert.equal(na[0].gemist, true, 'dag + 5 voorbij zonder afschrijving')

  const betaald = detecteerVasteLasten([...txs, tx('2026-03-10', 10, { note: 'Spotify' })],
    { maand: '2026-03', today: '2026-03-20' })
  assert.equal(betaald[0].gemist, false, 'wel betaald = niet gemist')

  const opgezegd = detecteerVasteLasten(txs, { maand: '2026-09', today: '2026-09-20' })
  assert.equal(opgezegd.length, 0, 'maanden stil = opgezegd: de post vervalt helemaal')
  ok('gemist: pas na de gebruikelijke dag + 5 dagen, en niet voor opgezegde posten')
}

/* ---------------- interval en verval (review) ---------------- */
{
  const { vasteLastenTotalen, bepaalInterval, vervalDagen, leesVenster } = await import(`${SRC}/utils/recurring.js`)
  assert.equal(bepaalInterval(['2026-01', '2026-02', '2026-03']), 1)
  assert.equal(bepaalInterval(['2026-01', '2026-02', '2026-04', '2026-05']), 1, 'één overgeslagen maand blijft maandelijks')
  assert.equal(bepaalInterval(['2026-02', '2026-05', '2026-08']), 3)
  assert.equal(bepaalInterval(['2025-01', '2026-01']), 12)
  assert.equal(bepaalInterval(['2023-01', '2026-01']), null, 'drie jaar ertussen is geen ritme')
  assert.equal(vervalDagen(1), 70)
  assert.deepEqual(leesVenster('2026-11'), { van: '2024-10-01', tot: '2026-11-31' })
  ok('interval uit de tussenpozen; maandpost vervalt na 70 dagen')

  // Het voorbeeld uit de review, bekeken op 20 november 2026.
  const txs = [
    tx('2024-01-05', 12, { note: 'Netflix' }), tx('2024-02-05', 12, { note: 'Netflix' }),
    tx('2025-01-10', 600, { subcategory: 'zorgverzekering', note: 'Jaarpremie' }),
    tx('2026-01-10', 600, { subcategory: 'zorgverzekering', note: 'Jaarpremie' }),
    tx('2026-10-03', 10, { note: 'Spotify' }), tx('2026-11-03', 10, { note: 'Spotify' }),
  ]
  const posten = detecteerVasteLasten(txs, { maand: '2026-11', today: '2026-11-20' })
  assert.equal(vind(posten, 'netflix'), undefined, 'Netflix is sinds feb 2024 opgezegd')
  const premie = vind(posten, 'jaarpremie')
  assert.equal(premie.interval, 12)
  assert.equal(premie.perJaar, 600, 'niet €7.200')
  assert.equal(premie.perMaand, 50)
  assert.equal(premie.verwacht, false, 'een jaarpost valt in januari, niet in november')
  assert.equal(premie.gemist, false)
  assert.equal(premie.volgende, '2027-01')
  const t = vasteLastenTotalen(posten)
  assert.equal(t.openTotaal, 0, 'niet €612')
  assert.equal(t.maandTotaal, 60, 'Spotify €10 + jaarpremie €50/mnd, niet €622')
  assert.equal(t.jaarTotaal, 720)

  // In januari 2027 is de jaarpremie wél verwacht en (nog) open.
  const jan = vasteLastenTotalen(detecteerVasteLasten(txs, { maand: '2027-01', today: '2027-01-02' }))
  assert.equal(jan.open.map(p => p.amount).join(','), '600,10', 'jaarpremie verwacht; Spotify (60 dagen stil) ook nog')
  assert.equal(jan.openTotaal, 610)
  ok('review-scenario: opgezegde post valt weg, jaarpremie telt als €50/mnd en alleen in januari')
}

{
  const kwartaal = [
    tx('2026-02-15', 90, { note: 'Waterschap' }), tx('2026-05-15', 90, { note: 'Waterschap' }), tx('2026-08-15', 90, { note: 'Waterschap' }),
  ]
  const okt = detecteerVasteLasten(kwartaal, { maand: '2026-10', today: '2026-10-25' })
  assert.equal(okt[0].interval, 3)
  assert.equal(okt[0].verwacht, false)
  assert.equal(okt[0].gemist, false, 'tussenmaand van een kwartaalpost is niet gemist')
  assert.equal(okt[0].perJaar, 360)
  const nov = detecteerVasteLasten(kwartaal, { maand: '2026-11', today: '2026-11-25' })
  assert.equal(nov[0].verwacht, true)
  assert.equal(nov[0].gemist, true, 'in november wel: dag 15 + 5 is voorbij')
  ok('kwartaalpost: alleen in de maand van zijn ritme verwacht')
}

{
  // Een maand in het verleden bekijken: latere betalingen tellen niet mee.
  const txs = [tx('2026-01-10', 10, { note: 'Spotify' }), tx('2026-02-10', 10, { note: 'Spotify' }), tx('2026-03-10', 12, { note: 'Spotify' })]
  const feb = detecteerVasteLasten(txs, { maand: '2026-02', today: '2026-11-20' })
  assert.equal(feb.length, 1, 'in februari was hij actief')
  assert.equal(feb[0].paid, true)
  assert.equal(feb[0].verhoogd, false, 'de stijging van maart bestond toen nog niet')
  ok('een maand in het verleden kijkt zoals het toen was')
}

/* ---------------- uitsluitingen ---------------- */
{
  const txs = [
    tx('2026-01-15', 10, { note: 'Spotify' }),
    tx('2026-02-15', 10, { note: 'Spotify' }),
    // declaraties: voorgeschoten werkkosten tellen niet als vaste last
    tx('2026-01-20', 30, { note: 'NS', claimStatus: 'open' }),
    tx('2026-02-20', 30, { note: 'NS', claimStatus: 'submitted' }),
    // overboeking naar de spaarrekening
    tx('2026-01-01', 200, { category: 'bankoverschrijving', subcategory: '', note: 'Sparen' }),
    tx('2026-02-01', 200, { category: 'bankoverschrijving', subcategory: '', note: 'Sparen' }),
    // bijschrijving
    tx('2026-01-25', 50, { type: 'credit', note: 'Terug' }),
    tx('2026-02-25', 50, { type: 'credit', note: 'Terug' }),
  ]
  const posten = detecteerVasteLasten(txs, { maand: '2026-02', transferKey: 'bankoverschrijving' })
  assert.equal(posten.length, 1)
  assert.equal(posten[0].label, 'Spotify')
  assert.equal(vind(posten, 'bankoverschrijving'), undefined, 'overboekingen tellen niet mee')
  ok('declaraties, overboekingen en bijschrijvingen vallen buiten de vaste lasten')
}

{
  const txs = [
    tx('2026-01-15', 10, { note: 'Spotify' }),
    tx('2026-02-15', 10, { note: 'Spotify' }),
    tx('2026-01-16', 40, { category: 'boodschappen', subcategory: 'supermarkt', note: 'AH' }),
    tx('2026-02-16', 40, { category: 'boodschappen', subcategory: 'supermarkt', note: 'AH' }),
  ]
  const alles = detecteerVasteLasten(txs, { maand: '2026-02' })
  assert.equal(alles.length, 2, 'zonder filter doen alle categorieen mee')
  const beperkt = detecteerVasteLasten(txs, { maand: '2026-02', categoryKeys: new Set(['abonnementen']) })
  assert.equal(beperkt.length, 1)
  assert.equal(beperkt[0].category, 'abonnementen')
  ok('categoryKeys beperkt de detectie tot de vaste-lastcategorieen')
}

/* ---------------- sortering en labels ---------------- */
{
  const txs = [
    tx('2026-01-15', 10, { note: 'Spotify' }), tx('2026-02-15', 10, { note: 'Spotify' }),
    tx('2026-01-01', 800, { category: 'woning', subcategory: 'huur' }),
    tx('2026-02-01', 800, { category: 'woning', subcategory: 'huur' }),
  ]
  const catMap = { woning: { label: 'Woning', icon: '🏠', subs: [{ key: 'huur', label: 'Huur' }] } }
  const posten = detecteerVasteLasten(txs, { maand: '2026-02', catMap })
  assert.deepEqual(posten.map(p => p.amount), [800, 10], 'hoogste maandbedrag eerst')
  assert.equal(posten[0].label, 'Huur')
  assert.equal(posten[0].icon, '🏠')
  assert.equal(posten[1].icon, '📄', 'onbekende categorie krijgt een neutraal icoon')
  ok('sortering op maandbedrag en labels uit de categorielijst')
}

{
  const { vasteLastenTotalen } = await import(`${SRC}/utils/recurring.js`)
  const txs = [
    tx('2026-01-15', 10, { note: 'Spotify' }), tx('2026-02-15', 10, { note: 'Spotify' }),
    tx('2026-01-10', 25, { note: 'Sportclub' }), tx('2026-02-10', 25, { note: 'Sportclub' }), tx('2026-03-10', 25, { note: 'Sportclub' }),
  ]
  const posten = detecteerVasteLasten(txs, { maand: '2026-03', today: '2026-04-20' })
  const dicht = vasteLastenTotalen(posten, { afgesloten: true })
  assert.equal(dicht.openTotaal, 0, 'een voorbije maand verwacht niets meer')
  assert.equal(dicht.open.length, 1, 'wel zichtbaar wat niet langskwam')
  assert.equal(vasteLastenTotalen(posten).openTotaal, 10, 'lopende maand ongewijzigd')
  ok('afgesloten maand: niets meer te verwachten')
}

console.log(`\n${n} checks`)
