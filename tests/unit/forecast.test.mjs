// Forecast: vaste lasten niet lineair doortrekken, variabele uitgaven in de
// eerste dagen dempen met het gemiddelde van eerdere maanden.
import assert from 'node:assert/strict'

const SRC = new URL('../../src', import.meta.url).href
const F = await import(`${SRC}/utils/forecast.js`)

let pass = 0, fail = 0
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  ', name) }
  catch (e) { fail++; console.log('  FOUT', name, '\n       ', e.message) }
}

t('review: €1.000 huur op 2 november wordt geen €15.000', () => {
  const v = F.voorspelCategorie({ spent: 1000, dag: 2, dagenInMaand: 30, isFixed: true, nogVerwacht: 0 })
  assert.equal(v, 1000)
  const metOpen = F.voorspelCategorie({ spent: 1000, dag: 2, dagenInMaand: 30, isFixed: true, nogVerwacht: 85 })
  assert.equal(metOpen, 1085, 'plus de vaste lasten die nog komen')
})

t('variabel in de eerste dagen: vooral het gemiddelde van eerdere maanden', () => {
  // dag 2: €100 boodschappen (lineair: €1.500), gemiddeld €400
  const v = F.voorspelCategorie({ spent: 100, dag: 2, dagenInMaand: 30, gemiddeld: 400 })
  assert.ok(v > 400 && v < 600, `gedempt: ${v}`)
  // aan het einde van de maand weegt het eigen tempo vrijwel volledig
  const laat = F.voorspelCategorie({ spent: 580, dag: 29, dagenInMaand: 30, gemiddeld: 400 })
  assert.ok(Math.abs(laat - 600) < 2, `laat in de maand: ${laat}`)
  // zonder historie: lineair
  assert.equal(F.voorspelCategorie({ spent: 100, dag: 10, dagenInMaand: 30 }), 300)
  // maand voorbij: exact
  assert.equal(F.voorspelCategorie({ spent: 123, dag: 30, dagenInMaand: 30, gemiddeld: 999 }), 123)
})

t('gemiddelde per categorie over maanden met data; retouren en overboekingen volgens spending.js', () => {
  const catMap = { boodschappen: { type: 'expense' }, sparen: { type: 'transfer' } }
  const txs = [
    { date: '2026-09-03', amount: 300, type: 'debit', category: 'boodschappen' },
    { date: '2026-10-03', amount: 500, type: 'debit', category: 'boodschappen' },
    { date: '2026-10-04', amount: 100, type: 'credit', category: 'boodschappen' },
    { date: '2026-10-05', amount: 999, type: 'debit', category: 'sparen' },
  ]
  const g = F.gemiddeldePerCategorie(txs, catMap, null, ['2026-08', '2026-09', '2026-10'])
  assert.equal(g.get('boodschappen'), 350, '(300 + 400) / 2: augustus had nog geen data')
  assert.equal(g.has('sparen'), false)
})

t('maandvoorspelling: vaste en variabele categorieën samen', () => {
  const cats = [
    { key: 'woning', spent: 1000, budget: 1000, isFixed: true },
    { key: 'abonnementen', spent: 0, budget: 50, isFixed: true },
    { key: 'boodschappen', spent: 0, budget: 400, isFixed: false },
  ]
  const r = F.voorspelMaand(cats, {
    dag: 2, dagenInMaand: 30,
    open: [{ category: 'abonnementen', amount: 12 }],
    gemiddelden: new Map([['boodschappen', 300]]),
  })
  const per = Object.fromEntries(r.cats.map(c => [c.key, c.forecast]))
  assert.equal(per.woning, 1000)
  assert.equal(per.abonnementen, 12)
  assert.equal(per.boodschappen, 261, '28 dagen × (2/30 × 0 + 28/30 × 10 per dag)')
  assert.equal(r.total, 1273)
})

console.log(`\n${pass} ok, ${fail} fout`)
process.exit(fail ? 1 : 0)
