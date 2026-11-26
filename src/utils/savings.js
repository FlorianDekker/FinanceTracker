/**
 * Spaarpercentage-rekenwerk, los van Dexie en React zodat het testbaar is.
 * Een rij is { year, month, income, expenses } zoals useCashflowData ze levert.
 * Beleggen (Investeren) zit al niet in `expenses` maar telt als gespaard; zie
 * cashflow.js.
 *
 * Twee percentages die je uit elkaar moet houden:
 *  - per maand:   (inkomen − uitgaven) ÷ inkomen, kan negatief zijn, en is
 *                 `null` zolang er die maand nog geen inkomen is (geen 0%!)
 *  - over een periode: totaal gespaard ÷ totaal inkomen. Dat is een gewogen
 *                 gemiddelde. Alle maanden tellen mee, ook een afgesloten
 *                 maand zonder inkomen: die uitgaven zijn echt van je
 *                 spaargeld af gegaan. Alleen de LOPENDE maand zonder inkomen
 *                 blijft buiten beschouwing: daar is het salaris gewoon nog
 *                 niet binnen.
 */

const pad = n => String(n).padStart(2, '0')

/** 'YYYY-MM' van de lopende maand. */
function huidigeMaand(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}`
}

/** Spaarpercentage van één maand als fractie; null zonder inkomen. */
export function monthRate(row) {
  const income = Number(row?.income) || 0
  if (income <= 0) return null
  return (income - (Number(row?.expenses) || 0)) / income
}

/**
 * Is dit de lopende maand en is het salaris nog niet binnen? Alleen zo'n rij
 * laten we weg uit een periodetotaal.
 * @param lopend 'YYYY-MM' van de lopende maand
 */
export function isPendingMonth(row, lopend) {
  if ((Number(row?.income) || 0) > 0) return false
  return `${row?.year}-${pad(row?.month)}` === lopend
}

/**
 * Gewogen spaarpercentage over meerdere maanden, plus de totalen erachter.
 * `months` is het aantal meegetelde maanden (voor een gemiddelde per maand),
 * `monthsWithIncome` het deel daarvan met inkomen.
 * @param lopend 'YYYY-MM' van de lopende maand (standaard: nu)
 */
export function periodSavings(rows, { lopend = huidigeMaand() } = {}) {
  let income = 0
  let expenses = 0
  let months = 0
  let monthsWithIncome = 0
  for (const r of rows ?? []) {
    if (isPendingMonth(r, lopend)) continue
    income += Number(r?.income) || 0
    expenses += Number(r?.expenses) || 0
    months += 1
    if ((Number(r?.income) || 0) > 0) monthsWithIncome += 1
  }
  const saved = income - expenses
  return { income, expenses, saved, months, monthsWithIncome, rate: income > 0 ? saved / income : null }
}

/** Per rij het gewogen percentage over de laatste `n` rijen (voortschrijdend). */
export function rollingRates(rows, n = 12, opts = {}) {
  const lijst = rows ?? []
  return lijst.map((_, i) => periodSavings(lijst.slice(Math.max(0, i - n + 1), i + 1), opts).rate)
}

/** Fractie → heel percentage; null blijft null. */
export function pct(rate) {
  return rate == null || !Number.isFinite(rate) ? null : Math.round(rate * 100)
}
