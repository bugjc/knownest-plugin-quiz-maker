// ============================================================
// quiz-maker - Page payload builders (question-bank & mistake-attribution)
//
// Owns: DeckPayload construction for Practice nav.entry & sub-pages.
// Rules: ZERO raw Chinese strings (enforced by tests/kernel-i18n.test.ts:
//        plugins/*/pages/*.js must have count === 0 and never llm-prompt).
//        Every UI string uses $t{quiz-maker.*} semantic keys + params + i18nCell.
// ============================================================
'use strict'

const TYPE_KEYS = {
  single_choice: '$t{quiz-maker.type.single_choice}',
  multi_choice: '$t{quiz-maker.type.multi_choice}',
  true_false: '$t{quiz-maker.type.true_false}',
  fill_blank: '$t{quiz-maker.type.fill_blank}',
  ordering: '$t{quiz-maker.type.ordering}',
  short_answer: '$t{quiz-maker.type.short_answer}',
  mixed: '$t{quiz-maker.type.mixed}',
  dictation: '$t{quiz-maker.type.dictation}',
}

const MASTERY_KEYS = {
  retired: '$t{quiz-maker.mastery.retired}',
  unattempted: '$t{quiz-maker.mastery.unattempted}',
  masteredPlus: '$t{quiz-maker.mastery.masteredPlus}',
  mastered: '$t{quiz-maker.mastery.mastered}',
  learning: '$t{quiz-maker.mastery.learning}',
}

const STATUS_KEYS = {
  inBank: '$t{quiz-maker.status.inBank}',
  retired: '$t{quiz-maker.status.retired}',
}

const DUE_KEYS = {
  yes: '$t{quiz-maker.due.yes}',
  no: '$t{quiz-maker.due.no}',
}

function masteryLevelKey(q) {
  if (q.status === 'retired') return MASTERY_KEYS.retired
  if (!q.attempts) return MASTERY_KEYS.unattempted
  if ((q.repetition || 0) >= 5) return MASTERY_KEYS.masteredPlus
  if ((q.repetition || 0) >= 2) return MASTERY_KEYS.mastered
  return MASTERY_KEYS.learning
}

function filterRepoNameOf(arg) {
  if (arg && typeof arg === 'object') return String(arg.repo || '').trim()
  return String(arg || '').trim()
}

async function buildQuestionBankPage(deps, filterArg) {
  const { moduleCtx, caliber, qstore, readSprintInfo, pluginId, isInstantCloze } = deps
  if (!moduleCtx) return { error: '$t{quiz-maker.err.activating}' }

  let repos = []
  try { repos = (await moduleCtx.listRepositories()) || [] } catch { repos = [] }
  const wantedRepo = filterRepoNameOf(filterArg)
  const wantedType = (filterArg && typeof filterArg === 'object') ? String(filterArg.type || '').trim() : ''
  const wantedStatus = (filterArg && typeof filterArg === 'object') ? String(filterArg.status || '').trim() : ''
  const scopedRepo = wantedRepo ? repos.find((r) => r.name === wantedRepo) : null

  const missing = await qstore.storeMissingNotice(moduleCtx)
  if (missing) return { error: missing }

  const all = (await caliber.getQuestions(moduleCtx.query, { limit: 500, repoId: scopedRepo ? scopedRepo.id : undefined })) || []
  const filtered = all.filter((q) =>
    (!wantedType || q.type === wantedType) &&
    (!wantedStatus || (wantedStatus === 'retired' ? q.status === 'retired' : q.status !== 'retired')))

  let docs = []
  try { docs = (await moduleCtx.getDocuments()) || [] } catch { docs = [] }
  const repoNameById = new Map(repos.map((r) => [r.id, r.name]))
  const docById = new Map(docs.map((d) => [d.id, d]))
  const now = Date.now()
  const windowDue = all.filter((q) => q.status !== 'retired' && q.nextReviewAt && new Date(q.nextReviewAt).getTime() <= now).length

  let total = all.length
  let dueTotal = windowDue
  try {
    total = Number(await qstore.getBankCount(moduleCtx, scopedRepo ? scopedRepo.id : undefined)) || 0
  } catch { /* fallback to window count */ }
  try {
    const scopeWhere = scopedRepo
      ? 'WHERE (document_id IN (SELECT id FROM documents WHERE repo_id = ?) OR repo_id = ?)'
      : ''
    const scopeParams = scopedRepo ? [scopedRepo.id, scopedRepo.id] : []
    const rows = (await moduleCtx.query(
      `SELECT SUM(CASE WHEN status != 'retired' AND next_review_at IS NOT NULL AND next_review_at != '' AND next_review_at <= ? THEN 1 ELSE 0 END) AS due
       FROM quiz_maker_questions ${scopeWhere}`,
      [new Date().toISOString(), ...scopeParams],
    )) || []
    if (rows[0] && rows[0].due != null) dueTotal = Number(rows[0].due) || 0
  } catch { /* fallback to window count */ }

  const rows = filtered.map((q) => {
    const doc = docById.get(q.documentId)
    const repoName = doc ? repoNameById.get(doc.repoId) : null
    const raw = doc ? (repoName ? `${repoName}·${doc.title || ''}` : String(doc.title || '')) : ''
    const isWarmup = q.pluginId === pluginId && Boolean(isInstantCloze && isInstantCloze(q.generator))
    const typeLabel = (TYPE_KEYS[q.type] || q.type) + (isWarmup ? '·$t{quiz-maker.type.warmup}' : '')
    return {
      id: q.id,
      question: String(q.question || '').slice(0, 42) + (String(q.question || '').length > 42 ? '…' : ''),
      type: typeLabel,
      source: raw.length > 20 ? raw.slice(0, 20) + '…' : raw,
      docTitle: String(doc?.title || ''),
      mastery: masteryLevelKey(q),
      due: q.nextReviewAt && new Date(q.nextReviewAt).getTime() <= now ? DUE_KEYS.yes : DUE_KEYS.no,
      status: q.status === 'retired' ? STATUS_KEYS.retired : STATUS_KEYS.inBank,
    }
  })

  // Health & impact summary (parameterized via $t{quiz-maker.summary.*} + summaryParams)
  const healthSummary = await (async () => {
    try {
      const h = await caliber.getQuestionBankHealth(moduleCtx.query, scopedRepo ? scopedRepo.id : undefined)
      if (!h || !h.total) return null
      const fmtRate = (v) => (v === null || v === undefined ? '—' : `${v}%`)
      const recent = (h.recent || [])
        .map((r) => `$t{quiz-maker.summary.recentPrefix}${r.days}$t{quiz-maker.summary.recentMid} ${fmtRate(r.accuracy)} (${r.questions} $t{quiz-maker.summary.qUnit})`)
        .join(' · ')
      const eff = h.effect || {}
      const dist = h.cognitiveDist || {}
      const repair = eff.weakRepairRate != null
        ? `${eff.weakRepairRate}% ($t{quiz-maker.summary.weakShort} ${eff.weakTotal})`
        : '$t{quiz-maker.summary.noWeakKp}'
      const ret7 = (eff.retention || []).find((r) => r.rate != null && r.pairs > 0)
      const retention = ret7 && ret7.rate != null
        ? ` · $t{quiz-maker.summary.retention} (${ret7.bucket}) ${ret7.rate}%`
        : ''
      const distText = `$t{quiz-maker.level.memory} ${dist.memory || 0}/$t{quiz-maker.level.understanding} ${dist.understanding || 0}/$t{quiz-maker.level.application} ${dist.application || 0}`
        + (dist.untagged ? `/$t{quiz-maker.level.untagged} ${dist.untagged}` : '')
      return {
        summary: '$t{quiz-maker.summary.health}',
        summaryParams: {
          feedbackRate: fmtRate(h.feedbackRate),
          verifiedRate: fmtRate(h.verifiedRate),
          recent,
          repair,
          retention,
          dist: distText,
        },
      }
    } catch {
      return null
    }
  })()

  let retiredTotal = 0
  if (wantedStatus === 'retired') {
    try {
      const countRows = (await moduleCtx.query('SELECT COUNT(*) AS n FROM quiz_maker_questions WHERE status = ?', ['retired'])) || []
      retiredTotal = Number(countRows[0] && countRows[0].n) || 0
    } catch { retiredTotal = 0 }
  }

  const titleExtras = []
  if (total > all.length) titleExtras.push('$t{quiz-maker.title.latest}')
  if (scopedRepo) titleExtras.push(` · ${scopedRepo.name}`)
  if (wantedType || wantedStatus) titleExtras.push('$t{quiz-maker.title.filtered}')

  const sprint = await readSprintInfo()
  const action = sprint.active
    ? { label: '$t{quiz-maker.action.sprint}', params: { days: sprint.daysLeft, total }, method: 'startBankPractice' }
    : (dueTotal > 0
      ? (dueTotal > 20
        ? { label: '$t{quiz-maker.action.reviewDueBatch}', params: { due: dueTotal, batch: 20 }, method: 'startBankPractice' }
        : { label: '$t{quiz-maker.action.reviewDue}', params: { due: dueTotal }, method: 'startBankPractice' })
      : { label: '$t{quiz-maker.action.startPractice}', method: 'startBankPractice' })

  const stats = await (async () => {
    try {
      const scopeWhere = scopedRepo ? 'WHERE (q.document_id IN (SELECT id FROM documents WHERE repo_id = ?) OR q.repo_id = ?)' : ''
      const scopeParams = scopedRepo ? [scopedRepo.id, scopedRepo.id] : []
      const statRows = (await moduleCtx.query(
        `SELECT q.id, q.status, q.next_review_at,
                COUNT(a.id) AS attempts,
                SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) AS correct,
                COUNT(CASE WHEN a.correct IS NOT NULL THEN 1 END) AS graded
         FROM quiz_maker_questions q LEFT JOIN quiz_maker_question_attempts a ON a.question_id = q.id
         ${scopeWhere} GROUP BY q.id`,
        scopeParams,
      )) || []
      const statNow = Date.now()
      const acc = (r) => (Number(r.graded) > 0 ? Math.round((100 * Number(r.correct)) / Number(r.graded)) : null)
      const active = statRows.filter((r) => r.status !== 'retired')
      return [
        { label: '$t{quiz-maker.stat.pool}', value: statRows.length },
        { label: '$t{quiz-maker.stat.dueToday}', value: active.filter((r) => r.next_review_at && new Date(r.next_review_at.replace(' ', 'T')).getTime() <= statNow).length },
        { label: '$t{quiz-maker.stat.weak}', value: statRows.filter((r) => Number(r.attempts) >= 2 && (acc(r) === null || acc(r) < 60)).length },
        { label: '$t{quiz-maker.stat.attempted}', value: statRows.filter((r) => Number(r.attempts) > 0).length },
      ]
    } catch { return undefined }
  })()

  return {
    title: '$t{quiz-maker.title.bank}',
    titleParams: { total, latest: all.length, filtered: rows.length, extra: titleExtras.join('') },
    summary: total === 0 ? '$t{quiz-maker.summary.empty}' : (healthSummary ? healthSummary.summary : ''),
    ...(total > 0 && healthSummary ? { summaryParams: healthSummary.summaryParams } : {}),
    columns: [
      { key: 'question', label: '$t{quiz-maker.col.question}', sortable: 'text' },
      { key: 'type', label: '$t{quiz-maker.col.type}', width: 112, sortable: 'text', i18nCell: true },
      { key: 'source', label: '$t{quiz-maker.col.source}', width: 150, ellipsis: true, sortable: 'text' },
      {
        key: 'mastery',
        label: '$t{quiz-maker.col.mastery}',
        width: 112,
        sortable: 'enum',
        i18nCell: true,
        sortValues: [MASTERY_KEYS.masteredPlus, MASTERY_KEYS.mastered, MASTERY_KEYS.learning, MASTERY_KEYS.unattempted, MASTERY_KEYS.retired],
        tones: {
          [MASTERY_KEYS.masteredPlus]: 'geekblue',
          [MASTERY_KEYS.mastered]: 'green',
          [MASTERY_KEYS.learning]: 'orange',
        },
      },
      {
        key: 'due',
        label: '$t{quiz-maker.col.due}',
        width: 72,
        sortable: 'enum',
        i18nCell: true,
        sortValues: [DUE_KEYS.yes, DUE_KEYS.no],
        tones: { [DUE_KEYS.yes]: 'volcano' },
      },
      {
        key: 'status',
        label: '$t{quiz-maker.col.status}',
        width: 84,
        sortable: 'enum',
        i18nCell: true,
        sortValues: [STATUS_KEYS.inBank, STATUS_KEYS.retired],
        tones: { [STATUS_KEYS.inBank]: 'green', [STATUS_KEYS.retired]: 'red' },
      },
    ],
    rows,
    rowKeyField: 'id',
    filters: [
      { key: 'repo', label: '$t{quiz-maker.filter.repo}', options: [{ value: '', label: '$t{quiz-maker.filter.allRepos}' }, ...repos.filter((r) => r && r.name).map((r) => ({ value: r.name, label: r.name }))] },
      { key: 'type', label: '$t{quiz-maker.filter.type}', options: [{ value: '', label: '$t{quiz-maker.filter.allTypes}' }, ...Object.entries(TYPE_KEYS).map(([value, label]) => ({ value, label }))] },
      { key: 'status', label: '$t{quiz-maker.filter.status}', options: [{ value: '', label: '$t{quiz-maker.filter.allStatuses}' }, { value: 'confirmed', label: STATUS_KEYS.inBank }, { value: 'retired', label: STATUS_KEYS.retired }] },
    ],
    action,
    rowClick: { method: 'practiceQuestion', paramKey: 'id' },
    rowActions: [
      { label: '$t{quiz-maker.row.source}', method: 'locateSourceDoc', paramKey: 'id', when: { key: 'status', value: STATUS_KEYS.inBank } },
      { label: '$t{quiz-maker.row.retire}', method: 'retireBankQuestion', paramKey: 'id', when: { key: 'status', value: STATUS_KEYS.inBank } },
      { label: '$t{quiz-maker.row.restore}', method: 'restoreBankQuestion', paramKey: 'id', when: { key: 'status', value: STATUS_KEYS.retired } },
    ],
    stats,
    secondaryActions: [
      { label: '$t{quiz-maker.action.import}', method: 'importBank', kind: 'file', accept: '.json,.txt,.csv,.tsv,.xlsx,.xls' },
      { label: '$t{quiz-maker.action.export}', method: 'exportBankChoose', intent: 'share.export' },
      { label: '$t{quiz-maker.action.agentSupplement}', method: 'pageAgentSupplement' },
      { label: '$t{quiz-maker.action.mistakes}', method: 'pageMistakeAttribution' },
      ...(wantedStatus === 'retired' ? [{
        label: '$t{quiz-maker.action.purgeRetired}',
        method: 'pagePurgeRetired',
        confirm: '$t{quiz-maker.action.purgeConfirm}',
        confirmParams: { n: retiredTotal },
      }] : []),
    ],
    selection: true,
  }
}

async function buildMistakeAttributionPage(deps) {
  const { moduleCtx } = deps
  if (!moduleCtx) return { error: '$t{quiz-maker.err.inactive}' }
  const wrong = (await moduleCtx.query(
    `SELECT document_id AS documentId, question_snapshot AS snapshot, COUNT(*) AS n
     FROM learning_attempts WHERE correct = 0
     GROUP BY document_id, question_snapshot ORDER BY n DESC LIMIT 500`,
  )) || []
  if (wrong.length === 0) {
    return {
      title: '$t{quiz-maker.mistake.title}',
      columns: [
        { key: 'concept', label: '$t{quiz-maker.mistake.colConceptShort}' },
        { key: 'n', label: '$t{quiz-maker.mistake.colCount}' },
      ],
      rows: [],
      message: '$t{quiz-maker.mistake.emptyMsg}',
    }
  }
  const docIds = [...new Set(wrong.map((r) => r.documentId).filter(Boolean))]
  const kwRows = docIds.length > 0
    ? ((await moduleCtx.query(
      `SELECT s.doc_id AS docId, s.keywords_json FROM taxonomy_semantics s
       WHERE s.annotation_version >= 6 AND s.doc_id IN (${docIds.map(() => '?').join(',')})`,
      docIds,
    )) || [])
    : []
  const kwByDoc = new Map(kwRows.map((r) => [r.docId, (() => { try { return JSON.parse(r.keywordsJson || r.keywords_json || '{}') } catch { return {} } })()]))
  const norm = (x) => String(x || '').trim().toLowerCase().replace(/\s+/g, '')
  const groups = new Map()
  const unmatched = []
  for (const r of wrong) {
    const kw = kwByDoc.get(r.documentId)
    const words = kw ? [kw.domain, kw.topic, kw.tech, ...(kw.tags || [])].map(norm).filter((w) => w.length >= 2) : []
    const snapshot = (() => { try { return JSON.parse(r.snapshot || '{}').question || '' } catch { return String(r.snapshot || '') } })()
    if (words.length === 0) { unmatched.push({ snapshot, n: Number(r.n), documentId: r.documentId }); continue }
    for (const w of words) {
      const cur = groups.get(w) || { concept: w, n: 0, docs: new Set(), sample: snapshot }
      cur.n += Number(r.n)
      cur.docs.add(r.documentId)
      if (!cur.sample) cur.sample = snapshot
      groups.set(w, cur)
    }
  }
  const rows = [...groups.values()]
    .sort((a, b) => b.n - a.n)
    .map((g) => ({ concept: g.concept, n: g.n, docCount: g.docs.size, sample: String(g.sample || '').slice(0, 30) }))
  const UNMATCHED_KEY = '$t{quiz-maker.mistake.unmatched}'
  if (unmatched.length > 0) {
    rows.push({
      concept: UNMATCHED_KEY,
      n: unmatched.reduce((a, b) => a + b.n, 0),
      docCount: new Set(unmatched.map((u) => u.documentId)).size,
      sample: String(unmatched[0]?.snapshot || '').slice(0, 30),
    })
  }
  return {
    title: '$t{quiz-maker.mistake.titleCount}',
    titleParams: { n: wrong.length },
    columns: [
      { key: 'concept', label: '$t{quiz-maker.mistake.colConcept}', sortable: 'text' },
      { key: 'n', label: '$t{quiz-maker.mistake.colCount}', width: 88, sortable: 'number' },
      { key: 'docCount', label: '$t{quiz-maker.mistake.colDocs}', width: 96, sortable: 'number' },
      { key: 'sample', label: '$t{quiz-maker.mistake.colSample}', sortable: 'text' },
    ],
    rows,
    orderBy: [{ key: 'n', order: 'desc' }],
    rowKeyField: 'concept',
    rowAction: { label: '$t{quiz-maker.mistake.reviewConcept}', method: 'startConceptPractice', paramKey: 'concept', when: { key: 'concept', op: 'neq', value: UNMATCHED_KEY } },
  }
}

module.exports = {
  buildQuestionBankPage,
  buildMistakeAttributionPage,
  filterRepoNameOf,
}
