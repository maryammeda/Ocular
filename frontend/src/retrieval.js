// Chooses what the chat model gets to see: which files, and which parts of them.

const STOP_WORDS = new Set((
  'a an the is are was were be been being have has had do does did will would could should can may might shall ' +
  'about above after again all also am and any at because before between both but by down during each few for from ' +
  'further get got he her here hers herself him himself his how i if in into it its itself just me more most my ' +
  'myself no nor not now of off on once only or other our ours ourselves out over own same she so some such than ' +
  'that their theirs them themselves then there these they this those through to too under until up very we what ' +
  'when where which while who whom why with you your yours tell find show give look know want need think say said ' +
  'make like take come see go ask use try help let keep put call run move play pay hear seem feel leave bring talk ' +
  'turn start open close read write set learn change follow stop hold sit stand lose happen please hi hello hey ' +
  // left over when contractions are split: what's, don't, I've, you're, I'll
  'don doesn didn isn aren wasn weren won ve re ll'
).split(' '))

// Words that describe the collection or the request, not a topic to look up
const GENERIC_WORDS = new Set((
  'file files document documents doc docs folder folders pdf pdfs image images screenshot screenshots png jpg jpeg ' +
  'docx txt everything anything stuff thing things collection library indexed index scanned uploaded ' +
  'main mainly mostly general generally overall overview summary summaries summarize summarise summarized ' +
  'describe explain list mention mentions mentioned contain contains containing content contents cover covers covered ' +
  'include includes included topic topics subject subjects theme themes kind kinds type types sort quick quickly brief ' +
  'briefly short detail details different various across together information info'
).split(' '))

const BROAD_HINT = /\b(files?|documents?|docs?|folders?|pdfs?|images?|screenshots?|everything|stuff|overview|summar\w*|what (do|have) i (have|got))\b/i

const TOTAL_CHARS = 12000        // matches the server's limit; keeps requests inside free-tier token quotas
const MAX_CHARS_PER_FILE = 4000
const MAX_FILES_SPECIFIC = 6
const MAX_FILES_BROAD = 30
const WINDOW = 500
const STEP = WINDOW / 2
const GAP = '\n[...]\n'

export function searchTerms(question) {
  const words = question.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []
  const terms = words.filter(w =>
    (w.length > 1 || /\p{N}/u.test(w)) && !STOP_WORDS.has(w) && !GENERIC_WORDS.has(w))
  return [...new Set(terms)]
}

// "What do my documents talk about?" names no topic, so there is nothing to look up
export function isBroadQuestion(question) {
  return searchTerms(question).length === 0 && BROAD_HINT.test(question)
}

// Matches word beginnings ("hormone" finds "hormones"). Numbers match whole, so 5 doesn't find 50.
function termRegex(term) {
  if (/^\p{N}+$/u.test(term)) return new RegExp(`(?<![\\p{L}\\p{N}])${term}(?![\\p{L}\\p{N}])`, 'giu')
  const stem = term.length > 4 && term.endsWith('s') && !term.endsWith('ss') ? term.slice(0, -1) : term
  return new RegExp(`(?<![\\p{L}\\p{N}])${stem}`, 'giu')
}

function positions(text, regex) {
  const found = []
  for (const m of text.matchAll(regex)) found.push(m.index)
  return found
}

function clip(text, max) {
  if (text.length <= max) return text
  const cut = text.lastIndexOf(' ', max)
  return text.slice(0, cut > max * 0.8 ? cut : max)
}

// Pick the windows of a file that best match the question, in reading order.
function bestPassages(content, hits, idf, budget, includeStart) {
  if (content.length <= budget) return content

  const windows = new Map() // window number -> matches per term
  hits.forEach((termHits, t) => {
    for (const pos of termHits) {
      const last = Math.floor(pos / STEP)
      for (const w of [last - 1, last]) {
        if (w < 0) continue
        if (!windows.has(w)) windows.set(w, new Array(hits.length).fill(0))
        windows.get(w)[t]++
      }
    }
  })
  const ranked = [...windows]
    .map(([w, counts]) => [w, counts.reduce((sum, n, t) => sum + Math.log(1 + n) * idf[t], 0)])
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .map(([w]) => w)
  if (includeStart || !ranked.length) ranked.unshift(0)

  const picked = new Set()
  const room = Math.max(1, Math.floor(budget / (WINDOW + GAP.length)))
  for (const w of ranked) {
    if (picked.size >= room) break
    // Neighbouring windows overlap by half and mostly repeat the same matches
    if (!picked.has(w) && !picked.has(w - 1) && !picked.has(w + 1)) picked.add(w)
  }

  return [...picked].sort((a, b) => a - b).map(w => {
    let start = w * STEP
    let end = Math.min(content.length, start + WINDOW)
    // Don't begin or end mid-word
    if (start > 0) { const s = content.indexOf(' ', start); if (s !== -1 && s - start < 40) start = s + 1 }
    if (end < content.length) { const e = content.lastIndexOf(' ', end); if (end - e < 40) end = e }
    return content.slice(start, end).trim()
  }).join(GAP)
}

// Take files from each folder in turn, so one big folder can't hide the others.
function spreadAcrossFolders(docs, limit) {
  if (docs.length <= limit) return docs
  const folders = new Map()
  for (const doc of docs) {
    const folder = doc.filepath.slice(0, doc.filepath.lastIndexOf('/') + 1)
    if (!folders.has(folder)) folders.set(folder, [])
    folders.get(folder).push(doc)
  }
  const picked = []
  for (let i = 0; picked.length < limit; i++) {
    for (const group of folders.values()) {
      if (i < group.length && picked.length < limit) picked.push(group[i])
    }
  }
  return picked
}

function overview(docs) {
  const picked = spreadAcrossFolders(docs, MAX_FILES_BROAD)
  const budget = Math.min(2000, Math.floor(TOTAL_CHARS / picked.length))
  return picked.map(d => ({ filename: d.filename, filepath: d.filepath, content: clip(d.content.trim(), budget) }))
}

/**
 * @returns {{ sources: {filename, filepath, content}[], broad: boolean, totalFiles: number }}
 */
export function selectSources(documents, question, previousQuestion = '') {
  const docs = documents.filter(d => d.content?.trim())
  const totalFiles = docs.length
  if (!totalFiles) return { sources: [], broad: false, totalFiles }
  if (isBroadQuestion(question)) return { sources: overview(docs), broad: true, totalFiles }

  // A follow-up like "and where is that?" has no terms of its own, so reuse the last question's
  let terms = searchTerms(question)
  if (!terms.length) terms = searchTerms(previousQuestion)

  const regexes = terms.map(termRegex)
  const matched = []
  for (const doc of docs) {
    const hits = regexes.map(re => positions(doc.content, re))
    const nameHits = regexes.map(re => positions(doc.filename || '', re).length)
    if (hits.some(h => h.length) || nameHits.some(n => n)) matched.push({ doc, hits, nameHits })
  }
  // Nothing matches: show the model what exists so it can say what it did and didn't find
  if (!matched.length) return { sources: overview(docs), broad: false, totalFiles }

  // Rare words count for more than common ones (TF-IDF); filename matches count 3x
  const idf = terms.map((_, t) => {
    const df = matched.filter(m => m.hits[t].length || m.nameHits[t]).length
    return Math.log((totalFiles + 1) / (df + 1)) + 1
  })
  for (const m of matched) {
    m.score = terms.reduce((sum, _, t) =>
      sum + (Math.log(1 + m.hits[t].length) + 3 * Math.log(1 + m.nameHits[t])) * idf[t], 0)
  }
  const top = matched.sort((a, b) => b.score - a.score).slice(0, MAX_FILES_SPECIFIC)
  const budget = Math.min(MAX_CHARS_PER_FILE, Math.floor(TOTAL_CHARS / top.length))
  const sources = top.map(({ doc, hits, nameHits }) => ({
    filename: doc.filename,
    filepath: doc.filepath,
    content: bestPassages(doc.content, hits, idf, budget, nameHits.some(n => n)),
  }))
  return { sources, broad: false, totalFiles }
}
