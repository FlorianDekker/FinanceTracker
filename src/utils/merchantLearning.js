import { db } from '../db/db'

// ─── Normalization ───────────────────────────────────────────────

const SEPA_NOISE = new Set([
  'betaling', 'overschrijving', 'overboeking', 'sepa', 'ideal',
  'incasso', 'machtiging', 'automatische', 'periodieke', 'naar',
  'van', 'voor', 'het', 'een', 'met', 'door',
])

/**
 * Normalize a merchant name into stable keys for matching.
 * Returns { merchantKey, baseKey, tokens }.
 */
export function normalizeMerchant(name) {
  let s = String(name ?? '').trim().toLowerCase()
  // Strip diacritics: NFD decompose then remove combining marks
  s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  // Remove non-alphanumeric except spaces
  s = s.replace(/[^a-z0-9 ]/g, '')
  // Collapse whitespace
  s = s.replace(/\s+/g, ' ').trim()

  const tokens = s.split(' ').filter(t => t.length >= 2)
  const merchantKey = tokens.join('')
  // baseKey: drop trailing digit-only tokens (store/terminal IDs)
  const baseTokens = [...tokens]
  while (baseTokens.length > 1 && /^\d+$/.test(baseTokens[baseTokens.length - 1])) {
    baseTokens.pop()
  }
  const baseKey = baseTokens.join('')

  return { merchantKey, baseKey, tokens }
}

/**
 * Tokenize a REMI (remittance) field into meaningful keywords.
 */
export function tokenizeRemi(remi) {
  if (!remi) return []
  let s = String(remi).toLowerCase()
  s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  s = s.replace(/[^a-z0-9 ]/g, '')
  s = s.replace(/\s+/g, ' ').trim()
  return s.split(' ').filter(t => t.length >= 2 && !SEPA_NOISE.has(t))
}

// ─── Recording ───────────────────────────────────────────────────

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/**
 * Velden die elk event krijgt. `tokens` (de woorden van de naam) maken
 * "vergelijkbare winkel" mogelijk; `txDate` is de transactiedatum, zodat
 * terugkerende betalingen op hun eigen maand tellen en niet op het moment
 * van vastleggen (drie maanden historie in één import).
 * Oudere events hebben deze velden niet; de lezers vallen dan terug.
 */
function baseEvent(name, date) {
  const { merchantKey, baseKey, tokens } = normalizeMerchant(name)
  if (!merchantKey) return null
  const txDate = ISO_DATE.test(String(date ?? '')) ? date : null
  const ev = { merchantKey, baseKey, tokens }
  if (txDate) ev.txDate = txDate
  ev.dayOfMonth = txDate ? Number(txDate.slice(8, 10)) : new Date().getDate()
  return ev
}

/**
 * Record a single categorization event.
 * correction: { was: true, from: 'previousCategory' } or null
 * options.date: transactiedatum ('YYYY-MM-DD'), als die bekend is.
 */
export function recordEvent(merchantName, category, subcategory, amount, type, remi, correction, options = {}) {
  const base = baseEvent(merchantName, options?.date)
  if (!base) return

  return db.merchantHistory.add({
    ...base,
    category,
    subcategory: subcategory || '',
    amount: amount ?? 0,
    type: type || 'debit',
    remiTokens: tokenizeRemi(remi),
    wasCorrection: correction?.was ?? false,
    previousCategory: correction?.from ?? '',
    timestamp: Date.now(),
  })
}

/**
 * Bulk-record events from a list of pending import transactions.
 * Each tx should have: { merchant/note, category, subcategory, amount, type, remi?,
 *                        _originalCategory? (for correction tracking) }
 */
export async function bulkRecordEvents(transactions) {
  const events = []
  for (const tx of transactions) {
    const name = tx.merchant || tx.note
    if (!name) continue
    const base = baseEvent(name, tx.date)
    if (!base) continue

    const wasCorrection = !!tx._originalCategory && tx._originalCategory !== tx.category
    events.push({
      ...base,
      category: tx.category,
      subcategory: tx.subcategory || '',
      amount: tx.amount ?? 0,
      type: tx.type || 'debit',
      remiTokens: tokenizeRemi(tx.remi),
      wasCorrection,
      previousCategory: wasCorrection ? tx._originalCategory : '',
      timestamp: Date.now(),
    })
  }
  if (events.length > 0) {
    await db.merchantHistory.bulkAdd(events)
  }
}

// ─── Prediction ──────────────────────────────────────────────────

const HALF_LIFE_DAYS = 90
const MS_PER_DAY = 86400000

// Voorspellingen mogen nooit naar een gearchiveerde of verwijderde categorie
// wijzen. Zonder meegegeven controle is elke sleutel geldig (bestaand gedrag).
const ALWAYS_ACTIVE = () => true

function timeWeight(timestamp) {
  const days = (Date.now() - timestamp) / MS_PER_DAY
  return Math.pow(0.5, days / HALF_LIFE_DAYS)
}

function amountSimilarity(a, b) {
  if (a <= 0 || b <= 0) return 0.5
  return 1 / (1 + Math.abs(Math.log(a) - Math.log(b)))
}

function remiOverlap(currentTokens, eventTokens) {
  if (!currentTokens.length || !eventTokens.length) return 1.0
  const evSet = new Set(eventTokens)
  const overlap = currentTokens.filter(t => evSet.has(t)).length
  return 1.0 + 0.3 * (overlap / Math.max(currentTokens.length, 1))
}

/**
 * Check if events indicate a recurring transaction pattern.
 * Returns the best recurring group or null.
 *
 * Voldoen er meer categorieën, dan wint degene die je het laatst koos: anders
 * blijft een oude, inmiddels verbeterde keuze eeuwig staan. Heb je een
 * categorie daarna nog weggecorrigeerd, dan geldt hij niet meer als zeker en
 * beslist de gewogen stemming.
 */
function detectRecurring(allEvents, amount, type, isActiveKey = ALWAYS_ACTIVE) {
  // Een terugbetaling van hetzelfde bedrag is geen vaste betaling (en andersom).
  const events = type ? allEvents.filter(ev => (ev.type || 'debit') === type) : allEvents
  const later = (a, b) => ((a.timestamp ?? 0) - (b.timestamp ?? 0)) || ((a.id ?? 0) - (b.id ?? 0))
  let beste = null
  // Group by category+subcategory
  const groups = new Map()
  for (const ev of events) {
    const key = `${ev.category}|${ev.subcategory}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(ev)
  }

  for (const [key, group] of groups) {
    if (group.length < 2) continue
    if (!isActiveKey(key.slice(0, key.indexOf('|')))) continue

    // Check amount similarity (within 10% or €2)
    const amountMatch = group.filter(ev => {
      const diff = Math.abs(ev.amount - amount)
      return diff <= 2 || diff <= amount * 0.1
    })
    if (amountMatch.length < 2) continue

    // Check if events span multiple months. De transactiedatum telt; alleen
    // oude events zonder txDate vallen terug op het moment van vastleggen.
    const months = new Set(amountMatch.map(ev => {
      if (ev.txDate) return ev.txDate.slice(0, 7)
      const d = new Date(ev.timestamp)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    }))
    if (months.size < 2) continue

    const [cat, sub] = key.split('|')
    const laatste = amountMatch.reduce((a, b) => (later(a, b) >= 0 ? a : b))
    const weggecorrigeerd = events.some(ev =>
      ev.wasCorrection && ev.previousCategory === cat && ev.category !== cat && later(ev, laatste) > 0)
    if (weggecorrigeerd) continue
    if (!beste || later(laatste, beste.laatste) > 0) beste = { cat, sub, eventCount: amountMatch.length, laatste }
  }
  return beste
}

/**
 * Predict the best category for a merchant using learned history.
 */
export async function predictCategory(merchantName, amount, type, remi, isActiveKey = ALWAYS_ACTIVE) {
  const { baseKey, tokens } = normalizeMerchant(merchantName)
  if (!baseKey) return null

  // Query events by baseKey
  let events = await db.merchantHistory.where('baseKey').equals(baseKey).toArray()

  if (events.length > 0) {
    // Step 1: Recurring check
    const recurring = detectRecurring(events, amount, type, isActiveKey)
    if (recurring) {
      return {
        cat: recurring.cat,
        sub: recurring.sub,
        confidence: 0.98,
        source: 'recurring',
        eventCount: recurring.eventCount,
        isRecurring: true,
      }
    }

    // Step 2: Multi-signal weighted voting
    return scoredPrediction(events, amount, type, remi, 'learned', isActiveKey)
  }

  // Step 3: Similar merchant fallback
  return similarMerchantFallback(tokens, amount, type, remi, isActiveKey)
}

/**
 * Score events and produce a prediction.
 */
function scoredPrediction(events, amount, type, remi, source, isActiveKey = ALWAYS_ACTIVE) {
  const currentRemiTokens = tokenizeRemi(remi)
  const catScores = new Map()    // category → total positive score
  const catPenalties = new Map() // category → total penalty from negative evidence
  const subScores = new Map()    // "cat|sub" → total score (for subcategory selection)

  for (const ev of events) {
    const tw = timeWeight(ev.timestamp)
    const aw = amountSimilarity(amount, ev.amount)
    const tb = (type === ev.type) ? 1.2 : 0.8
    const rb = remiOverlap(currentRemiTokens, ev.remiTokens)

    const score = tw * aw * tb * rb

    // Positive vote for the event's category
    catScores.set(ev.category, (catScores.get(ev.category) ?? 0) + score)

    // Subcategory scoring within category
    const subKey = `${ev.category}|${ev.subcategory}`
    subScores.set(subKey, (subScores.get(subKey) ?? 0) + score * amountSimilarity(amount, ev.amount))

    // Negative evidence: if this was a correction, penalize the previous category
    if (ev.wasCorrection && ev.previousCategory) {
      catPenalties.set(ev.previousCategory, (catPenalties.get(ev.previousCategory) ?? 0) + score * 0.5)
    }
  }

  // Apply penalties
  for (const [cat, penalty] of catPenalties) {
    if (catScores.has(cat)) {
      catScores.set(cat, Math.max(0, catScores.get(cat) - penalty))
    }
  }

  // Find winner
  let totalScore = 0
  let bestCat = null
  let bestScore = 0
  for (const [cat, score] of catScores) {
    // Het totaal blijft over alle stemmen lopen, zodat de confidence vanzelf
    // daalt als de sterkste kandidaat gearchiveerd is.
    totalScore += score
    if (!isActiveKey(cat)) continue
    if (score > bestScore) { bestScore = score; bestCat = cat }
  }

  if (!bestCat || totalScore === 0) return null

  // Pick best subcategory within winning category
  let bestSub = ''
  let bestSubScore = -1
  for (const [key, score] of subScores) {
    if (key.startsWith(bestCat + '|') && score > bestSubScore) {
      bestSubScore = score
      bestSub = key.split('|')[1]
    }
  }

  const confidence = bestScore / totalScore
  return {
    cat: bestCat,
    sub: bestSub,
    confidence,
    source,
    eventCount: events.length,
    isRecurring: false,
  }
}

// ─── Similar Merchant Fallback ───────────────────────────────────

function jaccard(a, b) {
  const setA = new Set(a)
  const setB = new Set(b)
  let intersection = 0
  for (const t of setA) if (setB.has(t)) intersection++
  const union = setA.size + setB.size - intersection
  return union === 0 ? 0 : intersection / union
}

const HISTORY_SAMPLE = 2000

/** De meest recente events (nieuwste eerst), voor de vergelijkbare-winkel-stap. */
export function loadRecentHistory(limit = HISTORY_SAMPLE) {
  return db.merchantHistory.orderBy('timestamp').reverse().limit(limit).toArray()
}

// Tijdens een import categoriseren we honderden rijen; zonder deze snapshot
// zou elke onbekende rij opnieuw 2.000 history-rijen laden.
let historySnapshot = null

/**
 * Laadt de recente historie één keer en laat alle voorspellingen binnen `fn`
 * die ene lijst gebruiken. Na afloop (ook bij een fout) weer los.
 */
export async function withRecentHistory(fn) {
  const vorige = historySnapshot
  historySnapshot = await loadRecentHistory()
  try {
    return await fn()
  } finally {
    historySnapshot = vorige
  }
}

const nonNumeric = tokens => tokens.filter(t => !/^\d+$/.test(t))

/**
 * Woorden van een bekende winkel. Nieuwe events bewaren `tokens`; oude events
 * hebben alleen de aaneengeschreven `baseKey` ('albertheijn'). Daarvoor een
 * benadering: woorden uit de zoekvraag (minstens 3 tekens) die letterlijk in
 * de sleutel staan tellen als gedeeld woord, wat overblijft (zonder cijfers)
 * als eigen woorden. 'Albert Heijn Utrecht' tegen 'albertheijn' geeft zo
 * [albert, heijn].
 */
export function knownTokens(ev, queryTokens) {
  if (Array.isArray(ev.tokens) && ev.tokens.length) return nonNumeric(ev.tokens)
  let rest = String(ev.baseKey || ev.merchantKey || '')
  const gedeeld = []
  for (const tok of [...queryTokens].sort((a, b) => b.length - a.length)) {
    if (tok.length < 3 || !rest.includes(tok)) continue
    gedeeld.push(tok)
    rest = rest.replace(tok, ' ')
  }
  const over = rest.split(' ').map(x => x.replace(/\d+/g, '')).filter(x => x.length >= 2)
  return [...gedeeld, ...over]
}

async function similarMerchantFallback(tokens, amount, type, remi, isActiveKey = ALWAYS_ACTIVE) {
  // Filter tokens to non-numeric for comparison
  const queryTokens = nonNumeric(tokens)
  if (queryTokens.length === 0) return null

  // For performance: sample recent events only (nieuwste eerst)
  const recentEvents = historySnapshot ?? await loadRecentHistory()
  if (recentEvents.length === 0) return null

  // Group by baseKey; de woorden komen van het nieuwste event dat ze heeft.
  const baseKeyMap = new Map() // baseKey -> { events, tokenEvent }
  for (const ev of recentEvents) {
    if (!baseKeyMap.has(ev.baseKey)) baseKeyMap.set(ev.baseKey, { events: [], tokenEvent: null })
    const data = baseKeyMap.get(ev.baseKey)
    data.events.push(ev)
    if (!data.tokenEvent && Array.isArray(ev.tokens) && ev.tokens.length) data.tokenEvent = ev
  }

  let bestMatch = null
  let bestSim = 0
  for (const data of baseKeyMap.values()) {
    const known = knownTokens(data.tokenEvent ?? data.events[0], queryTokens)
    const sim = jaccard(queryTokens, known)
    if (sim > bestSim && sim >= 0.5) {
      bestSim = sim
      bestMatch = data
    }
  }

  if (!bestMatch) return null

  // Use the similar merchant's events to predict, but cap confidence
  const prediction = scoredPrediction(bestMatch.events, amount, type, remi, 'similar', isActiveKey)
  if (prediction) {
    prediction.confidence = Math.min(prediction.confidence, 0.6)
  }
  return prediction
}

// ─── Bootstrap Migration ─────────────────────────────────────────

export async function bootstrapFromHistory() {
  try {
    const done = await db.settings.get('learning_bootstrapped')
    if (done) return
  } catch {
    // settings table might be empty, continue
  }

  const allTx = await db.transactions.toArray()
  const events = []

  for (const tx of allTx) {
    const name = tx.note
    if (!name || !tx.category) continue

    const base = baseEvent(name, tx.date)
    if (!base) continue

    events.push({
      ...base,
      dayOfMonth: base.txDate ? base.dayOfMonth : 1,
      category: tx.category,
      subcategory: tx.subcategory || '',
      amount: tx.amount ?? 0,
      type: tx.type || 'debit',
      remiTokens: [],
      wasCorrection: false,
      previousCategory: '',
      timestamp: tx.importedAt || Date.now(),
    })
  }

  if (events.length > 0) {
    await db.merchantHistory.bulkAdd(events)
  }
  await db.settings.put({ key: 'learning_bootstrapped', value: true })
}
