/**
 * Inkomen, uitgaven en gespaard per maand — los van Dexie en React zodat het
 * testbaar is (en zodat Vermogen dezelfde cijfers gebruikt als de grafieken).
 *
 * Wat uitgave, inkomen of overboeking is, komt uit `txKind` (spending.js),
 * dezelfde definitie als het dashboard en de andere grafieken:
 *  - lopende declaraties en uitbetalingen tellen niet mee (`countsInTotals`);
 *  - overboekingen (rol of type 'transfer', en Voorschot) vallen weg;
 *  - een bijschrijving in een uitgavencategorie (retour, verkoop) is een
 *    *negatieve uitgave*, geen inkomen;
 *  - een bijschrijving in een inkomstencategorie is inkomen;
 *  - alle andere afschrijvingen zijn uitgaven.
 *
 * Eén uitzondering, alleen hier in de spaarberekening: beleggen in de
 * seed-categorie Investeren (type 'expense') is vermogensopbouw. Het telt
 * niet in `expenses` maar apart in `invested`, en daardoor als gespaard.
 */
import { txKind, spendingAmount, isInvestment } from './spending'

/** 'YYYY-MM' voor een jaar/maand-paar. */
export function monthKey(year, month) {
  return `${year}-${String(month).padStart(2, '0')}`
}

/**
 * De maanden die een venster beslaat, oudste eerst.
 * @param window  aantal maanden terug t/m nu; zonder venster alle maanden van
 *                het lopende jaar (jan t/m de huidige maand).
 */
export function cashflowMonths({ window: venster = null, now = new Date() } = {}) {
  const jaar = now.getFullYear()
  const maand = now.getMonth() + 1
  const months = []
  if (venster) {
    for (let i = venster - 1; i >= 0; i--) {
      const d = new Date(jaar, maand - 1 - i, 1)
      months.push({ year: d.getFullYear(), month: d.getMonth() + 1 })
    }
  } else {
    for (let m = 1; m <= maand; m++) months.push({ year: jaar, month: m })
  }
  return months
}

/**
 * @param txs          transacties (mogen meer maanden beslaan dan gevraagd)
 * @param catMap       { [key]: { type: 'income' | 'expense' | ... } }
 * @param transferKey  sleutel van de categorie met rol 'transfer' (of null)
 * @param months       [{ year, month }] — bepaalt de rijen én hun volgorde
 * @returns [{ year, month, income, expenses, invested, saved, savingsRate, rate }]
 *
 * `invested` is het netto belegde bedrag (Investeren); het zit niet in
 * `expenses` en telt daardoor mee in `saved`.
 * `saved`/`savingsRate` zijn afgekapt op 0 voor de gestapelde balken;
 * `rate` is het eerlijke maandpercentage (negatief kan, null zonder inkomen).
 */
export function cashflowPerMonth(txs, catMap, transferKey, months) {
  const emmers = new Map()
  for (const { year, month } of months ?? []) {
    emmers.set(monthKey(year, month), { income: 0, expenses: 0, invested: 0 })
  }

  for (const tx of txs ?? []) {
    const emmer = emmers.get(String(tx?.date ?? '').slice(0, 7))
    if (!emmer) continue
    const kind = txKind(tx, catMap, transferKey)
    if (kind === 'income') emmer.income += Number(tx.amount) || 0
    else if (isInvestment(tx, catMap, transferKey)) emmer.invested += spendingAmount(tx, catMap, transferKey)
    else if (kind === 'expense' || kind === 'refund') emmer.expenses += spendingAmount(tx, catMap, transferKey)
  }

  return (months ?? []).map(({ year, month }) => {
    const emmer = emmers.get(monthKey(year, month))
    const income = emmer.income
    const expenses = Math.max(0, emmer.expenses)
    const saved = Math.max(0, income - expenses)
    return {
      year,
      month,
      income,
      expenses,
      invested: emmer.invested,
      saved,
      savingsRate: income > 0 ? saved / income : 0,
      rate: income > 0 ? (income - expenses) / income : null,
    }
  })
}
