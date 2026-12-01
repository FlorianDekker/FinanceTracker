/**
 * Ketencontrole: sluiten de banksaldi op elkaar aan?
 *
 * Elke regel uit een bankimport draagt het saldo ná die boeking
 * (`tx.balance`) en de rekening (`tx.account`). Het saldo vóór een regel is
 * dus `balance − bedrag`, en dat hoort gelijk te zijn aan het saldo ná de
 * vorige regel. Waar dat niet zo is zit een *gat*: tussen die twee regels
 * ging er bij de bank geld af of bij dat niet (met saldo) in de app staat —
 * een regel die ontbreekt, of er juist te veel staat.
 *
 * Verschil met de saldocontrole in `balance.js`: die vergelijkt één getal
 * (het verwachte saldo nu) met wat je zelf invult. Deze controle heeft geen
 * invoer nodig en wijst de periode aan waarin het misgaat.
 *
 * Regels zonder saldo (handmatig ingevoerd, of geïmporteerd voordat de app
 * het saldo bewaarde) hebben geen plek in de keten. Ze kunnen een gat wel
 * verklaren: vallen ze in de periode van het gat en tellen ze op tot precies
 * het verschil, dan is het gat "verklaard" en ontbreekt er niets. Een
 * synthetische deeldeclaratie is geen bankgeld en telt nergens mee.
 *
 * Volgorde binnen een dag: bankbestanden zijn niet altijd oud → nieuw. We
 * vertrouwen daarom niet op de importvolgorde maar zoeken per dag de volgorde
 * waarin de saldi aansluiten.
 *
 * Bewust zonder Dexie/React, zodat het testbaar is.
 */
import { round2, signed } from './balance'
import { isSyntheticPartialClaim } from './claims'

const cent = n => Math.round((Number(n) || 0) * 100)
const euro = c => round2(c / 100)
const heeftSaldo = tx => tx?.balance != null && Number.isFinite(Number(tx.balance))
const na = tx => cent(tx.balance)                 // saldo ná de regel
const voor = tx => cent(tx.balance) - cent(signed(tx))  // saldo vóór de regel

/** Regels zonder saldo die wél bankgeld kunnen zijn (dus geen synthetische deeldeclaratie). */
export function looseRows(txs) {
  return (txs ?? []).filter(tx => !heeftSaldo(tx) && !isSyntheticPartialClaim(tx))
}

// Kleinste restverschil als je uit `rand` een willekeurige deelverzameling
// mag meetellen bovenop `basis`. Bij veel randregels geen zoektocht.
function besteRest(doel, basis, rand) {
  if (rand.length > 14) return doel - basis
  let beste = doel - basis
  for (let m = 1; m < (1 << rand.length); m++) {
    let s = basis
    for (let k = 0; k < rand.length; k++) if (m >> k & 1) s += rand[k]
    if (Math.abs(doel - s) < Math.abs(beste)) beste = doel - s
    if (beste === 0) break
  }
  return beste
}

/**
 * De keten van één rekening.
 * @param rows  bankregels (met saldo) van deze rekening
 * @param los   regels zonder saldo die een gat kunnen verklaren
 * @returns {{
 *   account, count, firstDate, lastDate, startBalance, endBalance,
 *   breaks: Array<{ from, to, expected, actual, diff, looseCount, looseNet, unexplained, explained }>,
 *   closedSince: string|null,   // vanaf deze datum sluit de keten zonder open gat
 *   ok: boolean                 // geen enkel onverklaard gat
 * }}
 * `diff` > 0: de bank kreeg er in die periode méér bij (of er ging minder af)
 * dan de bankregels in de app laten zien. `unexplained` is wat overblijft na
 * de regels zonder saldo in die periode.
 */
export function chainForAccount(account, rows, los = []) {
  const perDag = new Map()
  for (const tx of rows ?? []) {
    if (!heeftSaldo(tx) || !tx.date) continue
    if (!perDag.has(tx.date)) perDag.set(tx.date, [])
    perDag.get(tx.date).push(tx)
  }
  const dagen = [...perDag.keys()].sort()
  const leeg = { account, count: 0, firstDate: null, lastDate: null, startBalance: null, endBalance: null, breaks: [], closedSince: null, ok: true }
  if (!dagen.length) return leeg

  // Het begin van een (deel)keten binnen een dag: een regel waarvan het
  // saldo-vóór door geen andere regel van die dag wordt opgeleverd.
  const kop = rest => {
    const nas = new Map()
    for (const tx of rest) nas.set(na(tx), (nas.get(na(tx)) ?? 0) + 1)
    const koppen = rest.filter(tx => !nas.has(voor(tx)))
    const lijst = koppen.length ? koppen : rest
    return lijst.reduce((a, b) => ((a.id ?? 0) <= (b.id ?? 0) ? a : b))
  }

  const breuken = []
  let stand = null
  let laatsteDatum = null
  let begin = null
  for (const dag of dagen) {
    const rest = [...perDag.get(dag)].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
    if (stand == null) {
      stand = voor(kop(rest))
      begin = stand
    }
    while (rest.length) {
      let i = rest.findIndex(tx => voor(tx) === stand)
      if (i < 0) {
        const start = kop(rest)
        breuken.push({ from: laatsteDatum ?? dag, to: dag, expected: stand, actual: voor(start) })
        stand = voor(start)
        i = rest.indexOf(start)
      }
      stand = na(rest[i])
      rest.splice(i, 1)
      laatsteDatum = dag
    }
  }

  const breaks = breuken.map(b => {
    const diff = b.actual - b.expected
    const tussen = los.filter(tx => tx.date > b.from && tx.date < b.to)
    const rand = los.filter(tx => tx.date === b.from || tx.date === b.to)
    const basis = tussen.reduce((s, tx) => s + cent(signed(tx)), 0)
    const rest = besteRest(diff, basis, rand.map(tx => cent(signed(tx))))
    return {
      from: b.from,
      to: b.to,
      expected: euro(b.expected),
      actual: euro(b.actual),
      diff: euro(diff),
      looseCount: tussen.length + rand.length,
      looseNet: euro(basis),
      unexplained: euro(rest),
      explained: rest === 0,
    }
  })
  const open = breaks.filter(b => !b.explained)
  return {
    account,
    count: rows.filter(heeftSaldo).length,
    firstDate: dagen[0],
    lastDate: dagen[dagen.length - 1],
    startBalance: euro(begin),
    endBalance: euro(stand),
    breaks,
    closedSince: open.length ? open[open.length - 1].to : dagen[0],
    ok: open.length === 0,
  }
}

/**
 * Ketencontrole voor alle rekeningen in de app.
 * @returns {{ accounts: Array<ReturnType<typeof chainForAccount>>, ok: boolean,
 *             openBreaks: number, unexplained: number, checkedRows: number, looseRows: number }}
 */
export function balanceChains(txs) {
  const perRekening = new Map()
  for (const tx of txs ?? []) {
    if (!heeftSaldo(tx)) continue
    const account = String(tx.account ?? '')
    if (!perRekening.has(account)) perRekening.set(account, [])
    perRekening.get(account).push(tx)
  }
  const los = looseRows(txs)
  const accounts = [...perRekening.entries()]
    .map(([account, rows]) => chainForAccount(account, rows, los))
    .sort((a, b) => (a.lastDate < b.lastDate ? 1 : a.lastDate > b.lastDate ? -1 : 0))
  const open = accounts.flatMap(a => a.breaks.filter(b => !b.explained))
  return {
    accounts,
    ok: open.length === 0,
    openBreaks: open.length,
    unexplained: round2(open.reduce((s, b) => s + Math.abs(b.unexplained), 0)),
    checkedRows: accounts.reduce((s, a) => s + a.count, 0),
    looseRows: los.length,
  }
}
