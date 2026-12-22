// Gedeelde bouwstenen voor alle bankparsers: datums, bedragen, merchant-schoonmaak
// en de vorm van één geparste transactie.

/* ── Datums ───────────────────────────────────────────────────────────── */

const MAAND = /^(0[1-9]|1[0-2])$/
const DAG = /^(0[1-9]|[12]\d|3[01])$/

const iso = (y, m, d) => `${y}-${m}-${d}`
const pad = v => String(v).padStart(2, '0')

/**
 * Zet een datum uit een bankbestand om naar 'YYYY-MM-DD'.
 * Herkent zonder hint: YYYY-MM-DD(THH:MM), YYYYMMDD, DD-MM-YYYY, DD/MM/YYYY,
 * DD.MM.YYYY en YYYY/MM/DD. Met `format` wordt die volgorde afgedwongen.
 * Geeft '' terug als er niets plausibels in zit.
 */
export function toIsoDate(value, format = '') {
  const raw = String(value ?? '').trim()
  if (!raw) return ''

  // Alleen het datumdeel; Revolut levert 'YYYY-MM-DD HH:MM:SS'.
  const s = raw.split(/[ T]/)[0]
  const digits = s.replace(/\D/g, '')

  if (format === 'YYYYMMDD') return fromCompact(digits)
  if (format === 'YYYY-MM-DD') {
    const m = s.match(/^(\d{4})\D(\d{1,2})\D(\d{1,2})$/)
    return m ? valid(m[1], pad(m[2]), pad(m[3])) : fromCompact(digits)
  }
  if (format === 'DD-MM-YYYY' || format === 'DD/MM/YYYY') {
    const m = s.match(/^(\d{1,2})\D(\d{1,2})\D(\d{4})$/)
    return m ? valid(m[3], pad(m[2]), pad(m[1])) : ''
  }

  let m = s.match(/^(\d{4})\D(\d{1,2})\D(\d{1,2})$/)
  if (m) return valid(m[1], pad(m[2]), pad(m[3]))

  m = s.match(/^(\d{1,2})\D(\d{1,2})\D(\d{4})$/)
  if (m) return valid(m[3], pad(m[2]), pad(m[1]))

  if (digits.length === 8) return fromCompact(digits)
  return ''
}

function fromCompact(digits) {
  if (digits.length !== 8) return ''
  // 20260901 (YYYYMMDD) of 01092026 (DDMMYYYY)
  if (/^(19|20)\d{2}$/.test(digits.slice(0, 4))) {
    return valid(digits.slice(0, 4), digits.slice(4, 6), digits.slice(6, 8))
  }
  return valid(digits.slice(4, 8), digits.slice(2, 4), digits.slice(0, 2))
}

function valid(y, m, d) {
  return MAAND.test(m) && DAG.test(d) ? iso(y, m, d) : ''
}

/* ── Bedragen ─────────────────────────────────────────────────────────── */

/**
 * Kiest in auto-modus het decimaalteken van een kaal getal (zonder teken).
 * - punt én komma: de laatste is het decimaalteken ('1.234,56', '1,234.56');
 * - hetzelfde teken vaker dan eens: duizendtallen ('1.000.000');
 * - één teken met precies drie cijfers erachter: duizendtal ('1.000', '1,000'),
 *   behalve als er vóór het teken niets of alleen nul staat ('0,125', '.125');
 * - anders is het het decimaalteken ('12,5', '1000.00').
 * Punt en komma gedragen zich hierin gelijk.
 */
function guessDecimal(s) {
  const lastComma = s.lastIndexOf(',')
  const lastDot = s.lastIndexOf('.')
  if (lastComma >= 0 && lastDot >= 0) return lastComma > lastDot ? ',' : '.'
  const sep = lastComma >= 0 ? ',' : lastDot >= 0 ? '.' : null
  if (!sep) return '.'
  const other = sep === ',' ? '.' : ','
  if (s.indexOf(sep) !== s.lastIndexOf(sep)) return other
  const [voor, na] = s.split(sep)
  return na.length === 3 && !/^0*$/.test(voor) ? other : sep
}

/**
 * Leest een bedrag uit tekst. Bepaalt in auto-modus zelf welk teken het
 * decimaalteken is (zie guessDecimal). `decimal: ','` of `'.'` dwingt de
 * keuze af (ING/Rabobank zijn altijd komma).
 */
export function parseAmount(value, decimal = 'auto') {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  let s = String(value ?? '').trim()
  if (!s) return 0

  // (12,50) = negatief, '12,50-' idem (sommige exports zetten het teken achteraan)
  let negative = false
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1) }
  if (/-\s*$/.test(s)) { negative = true; s = s.replace(/-\s*$/, '') }

  s = s.replace(/[^\d,.\-+]/g, '')
  if (s.startsWith('-')) { negative = true }
  s = s.replace(/[-+]/g, '')

  const dec = decimal === 'auto' ? guessDecimal(s) : decimal
  const thousand = dec === ',' ? '.' : ','
  s = s.split(thousand).join('')
  if (dec === ',') s = s.replace(',', '.')

  const n = Number(s)
  if (!Number.isFinite(n)) return 0
  return negative ? -n : n
}

/**
 * Bedrag dat iemand zelf intypt (transactieformulier): '12,50', '1.250,00',
 * '€ 1.250', '12.5'. Strenger dan parseAmount: alleen cijfers, punt, komma,
 * spaties, € en een voorteken; anders null. Het teken blijft staan, zodat de
 * aanroeper een negatief bedrag kan weigeren.
 */
export function parseAmountInput(value) {
  const s = String(value ?? '').replace(/[\s€]/g, '')
  const m = s.match(/^([-+]?)(.*)$/)
  const kaal = m[2]
  // Toegestaan: '1250', '12,5', '12.50', '1.250', '1.250,00', '1,250.00', ',50'.
  // Niet: '1,2,3', '12.5.3', '12,345', '12.3456' — liever een melding dan stil
  // een bedrag dat duizend keer te groot is.
  // Punt als duizendtal, komma als decimaal (Nederlands):
  const nl = /^(?:\d{1,3}(?:[.]\d{3})+|\d+)?(?:,\d{1,2})?$/
  // Punt als decimaal; komma als duizendtal alleen mét een punt-decimaal erachter
  // ('1,250.00'): een losse '12,345' is hier eerder een typefout dan twaalfduizend.
  const en = /^(?:\d{1,3}(?:,\d{3})+[.]\d{1,2}|\d*[.]\d{1,2})$/
  if (!kaal || !/\d/.test(kaal)) return null
  let n
  if (nl.test(kaal)) n = Number(kaal.replace(/[.]/g, '').replace(',', '.'))
  else if (en.test(kaal)) n = Number(kaal.replace(/,/g, ''))
  else return null
  if (!Number.isFinite(n)) return null
  return m[1] === '-' ? -n : n
}

/* ── Merchant / omschrijving ──────────────────────────────────────────── */

const IBAN = /\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b/g

export const collapse = s => String(s ?? '').replace(/\s+/g, ' ').trim()

/**
 * Ruimt een tegenpartij-/omschrijvingsveld op: dubbele spaties, pas- en
 * terminalnummers, Tikkie-ID's en losse IBAN's.
 */
export function cleanMerchantName(value) {
  let s = collapse(value)
  if (!s) return ''
  s = s.replace(/^Tikkie ID \d+,?\s*/i, '')
  s = s.replace(/,?\s*PAS\d+\b/gi, '')
  s = s.replace(/\bNR:[A-Z0-9]+,?\s*/gi, '')
  s = s.replace(/\b\d{2}[-.]\d{2}[-.]\d{2,4}\/\d{2}[:.]\d{2}\b/g, '')
  s = collapse(s).replace(/^[,;:\-\s]+|[,;:\-\s]+$/g, '')
  return collapse(s)
}

/**
 * Ruimt een mededelingen-/omschrijvingsveld op tot iets leesbaars:
 * Tikkie-ID eraf, losse IBAN aan het eind eraf.
 */
export function cleanRemi(value) {
  let s = collapse(value)
  if (!s) return ''
  s = s.replace(/^Tikkie ID \d+,?\s*/i, '')
  s = s.replace(/,\s*NL\d{2}[A-Z]{4}\d{10}\s*$/i, '')
  return collapse(s)
}

// Haalt losse IBAN's uit tekst (gebruikt om ze uit de omschrijving te knippen).
export const stripIbans = s => collapse(String(s ?? '').replace(IBAN, ''))

/* ── Transactie-vorm ──────────────────────────────────────────────────── */

/**
 * Bouwt één transactie in de gedeelde vorm. Retourneert null als de rij geen
 * bruikbare datum of bedrag heeft (de aanroeper telt die als overgeslagen).
 *
 * Vorm: { date, amount (>0), type: 'debit'|'credit', merchant, remi, raw,
 *         account?, counterparty?, balance? }
 */
export function makeTransaction({ date, amount, type, merchant, remi = '', raw = '', account, counterparty, balance }) {
  if (!date) return null
  const abs = Math.abs(Number(amount) || 0)
  if (!(abs > 0)) return null

  const tx = {
    date,
    amount: abs,
    type: type === 'credit' ? 'credit' : 'debit',
    merchant: collapse(merchant) || 'Onbekend',
    remi: collapse(remi),
    raw: String(raw ?? ''),
  }
  if (account) tx.account = collapse(account)
  if (counterparty) tx.counterparty = collapse(counterparty)
  if (Number.isFinite(balance)) tx.balance = balance
  return tx
}

// 'Af'/'Bij', 'D'/'C', 'Debet'/'Credit' -> 'debit' | 'credit'
// Met `debitValue` (eigen kolomindeling) is alles wat daar niet op lijkt een
// bijschrijving. Is die waarde zelf een gewoon woord voor "af", dan gelden de
// andere gewone woorden ook: de standaard 'Af' leest dus ook 'Debet'.
export function debitCreditFrom(value, debitValue = '') {
  const s = String(value ?? '').trim().toLowerCase()
  if (debitValue) {
    const af = String(debitValue).trim().toLowerCase()
    return s === af || (debitCreditFrom(af) === 'debit' && debitCreditFrom(s) === 'debit') ? 'debit' : 'credit'
  }
  if (!s) return ''
  if (/^(af|a|d|debet|debit|dbit|afschrijving|uit|-)$/.test(s)) return 'debit'
  if (/^(bij|b|c|credit|crdt|bijschrijving|in|\+)$/.test(s)) return 'credit'
  return ''
}
