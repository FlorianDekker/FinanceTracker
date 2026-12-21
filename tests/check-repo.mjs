// Zoekt in alle bestanden die git volgt naar dingen die nooit in deze openbare repo horen:
// sleutels en tokens, bestanden met geheimen of echte bankdata, en echte rekeningnummers.
// Geen vervanging voor opletten, wel een vangnet voor de bekende vormen.
// Exitcode 0 = niets gevonden. De gevonden waarde zelf wordt nooit getoond.
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Bestandsnamen die nooit gevolgd mogen worden.
export const VERBODEN_NAAM = /(^|\/)(\.env(\..*)?|.*\.(pfx|pem|p12|key)|id_rsa|id_ed25519|[^/]*tokens?[^/]*\.json|\.dev\.vars|financetracker-backup.*\.json|Transactions.*\.csv|Dictionary.*\.json)$/i

// Patronen in de inhoud.
const PATRONEN = {
  'Claude- of Anthropic-sleutel': /sk-ant-[A-Za-z0-9_-]{20,}/,
  'GitHub-token': /(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}/,
  'privésleutel (PEM)': /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  'JWT-token': /eyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/,
  'AWS-sleutel': /AKIA[0-9A-Z]{16}/,
  'OpenAI-sleutel': /\bsk-(?!ant-)(proj-|svcacct-)?[A-Za-z0-9_-]{40,}/,
  'together.ai-sleutel': /tgp_v1_[A-Za-z0-9_-]{20,}/,
}

const BINAIR = /\.(png|jpe?g|gif|ico|webp|pdf|xlsx?|zip|woff2?|ttf)$/i

// Een IBAN dat de controle (mod 97) doorstaat is waarschijnlijk echt. De testdata gebruikt
// bewust nummers die er niet doorheen komen (NL01TEST…), dus elk geldig nummer is een bevinding.
const IBAN = /\b[A-Z]{2}\d{2}[A-Z]{4}\d{10}\b/g
export function ibanGeldig(iban) {
  const cijfers = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, c => String(c.charCodeAt(0) - 55))
  let rest = 0
  for (const c of cijfers) rest = (rest * 10 + Number(c)) % 97
  return rest === 1
}

const regelVan = (tekst, index) => tekst.slice(0, index).split('\n').length

/** Bevindingen in de inhoud van één bestand; de gevonden waarde zelf komt er niet in. */
export function scanTekst(rel, tekst) {
  const uit = []
  for (const [naam, patroon] of Object.entries(PATRONEN)) {
    const m = patroon.exec(tekst)
    if (m) uit.push(`${rel}:${regelVan(tekst, m.index)} lijkt een geheim te bevatten (${naam})`)
  }
  for (const m of tekst.matchAll(IBAN)) {
    if (ibanGeldig(m[0])) uit.push(`${rel}:${regelVan(tekst, m.index)} bevat een geldig rekeningnummer; gebruik in testdata een nummer als NL01TEST0123456789`)
  }
  return uit
}

function scanRepo() {
  const bestanden = execFileSync('git', ['-C', REPO, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean)
  const fouten = []
  for (const rel of bestanden) {
    if (VERBODEN_NAAM.test(rel)) {
      fouten.push(`${rel} hoort niet in de repo (geheimen of echte bankdata)`)
      continue
    }
    if (BINAIR.test(rel)) continue
    const pad = path.join(REPO, rel)
    let tekst
    try {
      if (statSync(pad).size > 5 * 1024 * 1024) continue
      tekst = readFileSync(pad, 'utf8')
    } catch {
      continue // wel gevolgd, niet (meer) in de werkmap
    }
    if (tekst.includes('\0')) continue // binair zonder bekende extensie
    fouten.push(...scanTekst(rel, tekst))
  }
  return { bestanden, fouten }
}

// Alleen bij rechtstreeks aanroepen; de unit-test importeert de losse functies.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { bestanden, fouten } = scanRepo()
  if (fouten.length) {
    for (const f of fouten) console.error(`FOUT: ${f}`)
    process.exit(1)
  }
  console.log(`Geen geheimen of echte rekeningnummers gevonden (${bestanden.length} bestanden).`)
}
