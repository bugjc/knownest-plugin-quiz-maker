'use strict'

/**
 * quiz-maker 内化阶段插件（v0.2）
 *
 * 核心：generate_cloze_quiz —— 从文档确定性生成"选择填空"题（零 LLM 依赖）：
 *   句子切分 → 术语库匹配（画像 concepts ∪ 作者强调 ∪ 并列标签，见 lib/cloze-terms）→ 挖空
 *   → 同类干扰项 → 闸1 质检（通过即入库开练）
 *   → 返回 start_practice 意图，内容区立即进入做题模式。
 * 每题强制 sourceSnippet（原文句子），入库经 ADR-102 校验（answer/去重），
 * 失败计入 rejected 并如实汇报——绝不产生占位题。
 *
 * 题式规范 v2（v0.6.0 起）：题干 = 挖空后的原句本身——不带题型前缀（「选择填空」）、
 * 不带出处（「（出自《…》）」）、不带「：」分隔。题型由做题卡片/题库页「类型」列表达，
 * 出处由题库页「来源」列（documentId → 文档标题）表达；做题会话标题携带文档名。
 */

const PLUGIN_ID = 'quiz-maker'

// 接地/质量闸：平台共享纯函数库注入（B1' T1-2，唯一权威实现在 electron/shared/plugin-stdlib，
// 经沙箱 knownest.stdlib 只读命名空间下发 + sha256 对账）。偏斜守卫：缺面（旧平台+新插件窗口）
// 时预检放行不阻断出题，宿主终检兜底；注入恢复后预检自动回归。禁止再持本地副本。
const std = (typeof knownest !== 'undefined' && knownest.stdlib) || null
const isGroundedIn = (std && std.grounding && std.grounding.isGroundedIn) || (() => true)
const qcQuestionBatch = (std && std.qc && std.qc.qcQuestionBatch) || ((list) => ({ passed: list, rejected: [] }))
const normalizeForQc = (std && std.qc && std.qc.normalizeForQc)
  || ((t) => { const m = String(t || '').toLowerCase().match(/[\p{L}\p{N}]/gu); return m ? m.join('') : '' })
// 学习闭环工具（2026-10-11 自 baize 内核迁入：工具所有者=quiz-maker，停用即学习工具面消失）
const { registerPracticeTools, createMaterialCollector } = require('./tools/practice-tools')
const { registerLearningTools } = require('./tools/learning-tools')
const { registerLearningCoachTools } = require('./tools/study-coach-tools')
const { matchInventoryQuestions, parseProfile } = require('./lib/match')
const caliber = require('./lib/learning-caliber')
// 挖空术语模型（2026-11-25 P11）：「什么是一个术语」与选词/干扰项的唯一权威，纯函数无 I/O
const cloze = require('./lib/cloze-terms')
// 题目导入解析器（2026-10-03 计划 B0：JSON/Anki TSV/CSV → 归一化题目 + 逐行错误 + 承载文档底稿）
const parsers = require('./lib/import-parsers')
// 题目店自持写层（B1 片 2：宿主属主 ctx 单点退役，全部自店写经本层 ctx.store 落地）
const qstore = require('./lib/question-store')
// 页面载荷构造层（2026-12-03 防逃逸拆分：零裸中文硬门禁，全部 UI 走 $t{quiz-maker.*}）
const { buildQuestionBankPage, buildMistakeAttributionPage, filterRepoNameOf } = require('./pages/question-bank')

/** 模块级上下文：nav.entry 页数据方法（plugin:invoke 直调）运行于 activate 作用域外 */
let moduleCtx = null

/** 导入会话 stash（importBank 解析 → 预览确认 confirmBankImport 两跳间承载；插件重载即失效，确认时如实报错引导重选） */
const importSessions = new Map()

function shuffled(arr, seed) {
  const a = [...arr]
  let s = seed
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 9301 + 49297) % 233280
    const j = Math.floor((s / 233280) * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

/** FNV-1a 稳定哈希 → 出题种子（文档+当日派生：同日确定以保去重，跨日换题换序） */
function hashSeed(str) {
  let h = 2166136261
  for (let i = 0; i < str.length; i++) {
    h ^= String(str).charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return Math.abs(h) || 7
}

function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 即时挖空出题（P2 核心引擎）：文档确定性挖空 → 闸1 质检 → 入库立即开练。
 *  2026-09-25 题库回流恢复（用户决策：练习复习是学习闭环核心）：题目经 insertQuestion 并入
 *  题库累积 间隔重复调度（重复题去重复用库内 id），作答双轨记账（question_attempts 题库轨 +
 *  practice_attempts 文档轨）。被 baize practice-tools 与本插件工具链消费 */
// 可出题句扫描与术语形态已收敛到 lib/cloze-terms（prepareDoc，2026-11-25 P11）——
// practiceInstant 与 probeDueEligibility（dryRun）共用同一口径（probe 判定=出题官判定，防分叉）。

/** 文档可出题性落表（复习列表源头过滤 2026-11-18）：判定结果持久化为元数据，
 *  getDueQueue 上游排除 eligible=0——清单式/过短文档不进今日页（用户方向：
 *  「构造复习列表前排除无需复习的类型」）。checked_at 随文档 updated_at 比对新探。 */
async function recordEligibility(docId, eligible, reason, scanned) {
  try {
    await moduleCtx.store.exec(
      'INSERT OR REPLACE INTO quiz_maker_doc_eligibility (doc_id, eligible, reason, scanned, checked_at) VALUES (?, ?, ?, ?, ?)',
      [docId, eligible ? 1 : 0, String(reason || ''), Number(scanned) || 0, new Date().toISOString()],
    )
  } catch { /* 落表失败不阻断出题（过滤是优化不是硬依赖） */ }
}

async function practiceInstant(args = {}) {
  // 标量归一（v0.24.3）：声明式 capability 行动作（学习报告「去练」）按行传参为字符串
  // documentId——与既有对象形态 {documentId|documentPath|count} 并存，两口径同语义
  if (typeof args === 'string') args = { documentId: args }
  const count = Math.min(Math.max(Number(args.count) || 5, 1), 15)
  const docs = (await moduleCtx.getDocuments()) || []
  if (!docs.length) return { output: '', error: '知识库为空，请先投递碎片或添加文档' }
  let doc = null
  if (args.documentId) {
    doc = docs.find((d) => d.id === args.documentId) || null
    if (!doc) return { output: '', error: `未找到文档: ${args.documentId}` }
  } else if (args.documentPath) {
    const norm = String(args.documentPath).replace(/\\/g, '/').toLowerCase()
    doc = docs.find((d) => String(d.filePath || '').replace(/\\/g, '/').toLowerCase() === norm) || null
    if (!doc) return { output: '', error: `未找到文档: ${args.documentPath}` }
  } else {
    doc = [...docs].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0]
  }

  // ---- 库存题优先收割（v0.21.0，v9-T4 画像消费面）：目标文档画像 × 候选题来源文档画像
  // 确定性打分（同文档/概念重合/难度/盲答验证），高匹配库存题直接复用开练（不重复入库，
  // 作答照走题库轨间隔重复调度）；余量才生成新挖空——权威源题目质量优先于机械新生（ADR-103 v4）
  let reused = []
  let targetRows = []
  try {
    targetRows = (await moduleCtx.query(
      // 画像行兼作术语白名单来源（见下方 cloze.prepareDoc）：多版本并存时取最新标注版本
      'SELECT profile_json AS profileJson, keywords_json AS keywordsJson, annotation_version AS annotationVersion FROM taxonomy_semantics WHERE doc_id = ?',
      [doc.id]
    )) || []
    const candidates = (await moduleCtx.query(
      `SELECT q.id, q.document_id AS documentId, d.file_path AS documentPath, d.title AS docTitle,
              q.type, q.question, q.options_json AS optionsJson, q.answer, q.explanation,
              q.source_snippet AS sourceSnippet, q.plugin_id AS pluginId, q.generator, q.verified,
              s.profile_json AS profileJson, s.keywords_json AS keywordsJson
       FROM quiz_maker_questions q
       LEFT JOIN documents d ON d.id = q.document_id
       LEFT JOIN taxonomy_semantics s ON s.doc_id = q.document_id
         AND s.annotation_version = (SELECT MAX(annotation_version) FROM taxonomy_semantics)
       WHERE q.status = 'confirmed' AND q.document_id IS NOT NULL`
    )) || []
    reused = matchInventoryQuestions(
      { docId: doc.id, profileJson: targetRows[0]?.profileJson, keywordsJson: targetRows[0]?.keywordsJson },
      candidates,
    ).slice(0, count)
  } catch { /* 画像/库存查询失败降级为纯新生（不阻断出题） */ }
  const reuseCount = reused.length
  const remain = count - reuseCount

  let content = ''
  try { content = await moduleCtx.readFile(doc.filePath) } catch { content = '' }
  if (!content && remain > 0) return { output: '', error: `文档内容不可读: ${doc.filePath}` }

  // 术语白名单取自目标文档画像，取最新标注版本的一行。真数据边界（2026-11-25）：画像 concepts 是小写/无空格
  // 形态（逐字在场率仅 59%），由术语模型归一化匹配、答案取原句片段；行缺或损坏按「无画像」降级为纯结构证据
  const versionOf = (r) => Number(r && (r.annotationVersion ?? r.annotation_version)) || 0
  const profileRow = targetRows.reduce((best, r) => (versionOf(r) > versionOf(best) ? r : best), null)
  const profileJson = profileRow && (profileRow.profileJson ?? profileRow.profile_json)
  const keywordsJson = profileRow && (profileRow.keywordsJson ?? profileRow.keywords_json)
  let tech = ''
  try { tech = String((JSON.parse(keywordsJson || '{}') || {}).tech || '') } catch { /* 关键词损坏=无主题词 */ }

  // 术语库与可出题句（lib/cloze-terms 单源）。旧「连续汉字串当术语」引擎已退役：没有词边界，靠 8 字上限
  // 贪婪截断——真数据 2026-11-25《1. Netty 基本介绍》全量 14 题零合格（答案截断/动词短语成答案/干扰项取标题元数据词）。
  // 无术语证据的文档出零题是设计结果：宁缺毋滥，深度出题走 LLM 出题官
  const clozeDoc = cloze.prepareDoc(content, {
    concepts: parseProfile(profileJson).concepts,
    tech,
    title: doc.title,
  })
  // 种子含当日：同日同文档出题确定（去重回环依赖），跨日换题换序。句子池小时两个日期的洗牌
  // 可能撞出同一前缀（quiz-maker.test.js 出题多样性回归实证）——再叠加按日轮转起点结构性保证跨日差异
  const seedBase = hashSeed(`${doc.filePath}#${localDateStr()}#instant`)
  const dayRot = (() => {
    const [y, m, d] = localDateStr().split('-').map(Number)
    return Math.floor((Date.UTC(y, m - 1, d) / 86400000)) || 0
  })()
  const shuffledSentences = shuffled(clozeDoc.sentences, seedBase + 107)
  const sentences = clozeDoc.sentences.length > 1
    ? [...shuffledSentences.slice(dayRot % shuffledSentences.length), ...shuffledSentences.slice(0, dayRot % shuffledSentences.length)]
    : shuffledSentences

  // 负样本（P2-Q）：曾差评的题不再重复出——差评关联的作答快照题干前 20 字为黑名单键
  let badQKeys = new Set()
  try {
    const badRows = (await moduleCtx.query(
      `SELECT a.question_snapshot AS snap FROM quiz_maker_question_feedback f
       JOIN learning_attempts a ON a.id = f.attempt_id
       WHERE f.document_id = ? AND f.kind != 'good_question' AND a.question_snapshot IS NOT NULL`,
      [doc.id]
    )) || []
    badQKeys = new Set(badRows.map((b) => {
      try { return normalizeForQc(String(JSON.parse(b.snap).question || '')).slice(0, 20) } catch { return '' }
    }).filter(Boolean))
  } catch { /* 反馈查询失败不阻塞出题 */ }

  // 生成候选（接地校验防切片逻辑漂移）→ 闸1 规则质检 → 通过者直接组会话题
  const candidates = []
  const rejected = []
  const sameAnswer = [] // 同答案的题排后：一组题里几个空都是同一个词没有区分价值，余量再补
  let avoidedBad = 0
  let seed = seedBase
  for (const sentence of sentences) {
    if (candidates.length >= remain) break
    const pick = cloze.pickCloze(sentence, clozeDoc)
    if (!pick) { rejected.push('无可挖空的完整术语'); continue }
    if (badQKeys.has(normalizeForQc(pick.question).slice(0, 20))) { avoidedBad++; rejected.push('历史差评句不再出'); continue }
    if (!isGroundedIn(pick.sentence, content)) { rejected.push('原文片段与原文不符'); continue }
    const item = {
      type: 'single_choice',
      question: pick.question,
      options: shuffled([pick.answer, ...pick.distractors], seed += 13),
      answer: pick.answer,
      explanation: `原文：${pick.sentence}`,
      sourceSnippet: pick.sentence,
    }
    if (candidates.some((c) => c.answer === item.answer)) sameAnswer.push(item)
    else candidates.push(item)
  }
  for (const item of sameAnswer) {
    if (candidates.length >= remain) break
    candidates.push(item)
  }
  let { passed, rejected: qcRejected } = qcQuestionBatch(candidates)
  for (const r of qcRejected) rejected.push(`${r.question.slice(0, 16)}…（${r.reasons[0]}）`)

  // 大师终审软门（2026-10-29 出题质量收口）：知识管理大师可用即审，reject 拒收；
  // 不可用（无 Provider/缺面）按既有闸门放行——确定性挖空答案=原文术语，正确性由接地
  // 校验保证（「无需 LLM」承诺不破坏），大师审查是质量增强非硬门（与 LLM 出题硬门分级）
  let masterCut = 0
  if (passed.length > 0 && typeof moduleCtx.reviewAsMaster === 'function') {
    try {
      const collector = createMaterialCollector(moduleCtx)
      const evidence = await collector.collect({
        keywordTexts: [doc.title || '', ...passed.slice(0, 3).map((q) => q.question)],
        excludeDocId: null,
        maxDocs: 2,
        maxSnippetsPerDoc: 1,
      })
      const mr = await moduleCtx.reviewAsMaster(passed.map((q) => ({
        type: q.type,
        question: q.question,
        options: q.options,
        answer: q.answer,
        explanation: q.explanation,
        sourceSnippet: q.sourceSnippet,
        evidence: [`原文（目标文档）：${q.sourceSnippet}`, ...evidence],
      })))
      if (mr && mr.available !== false) {
        const rejectedIdx = new Set((mr.verdicts || [])
          .filter((v) => v && v.verdict && v.verdict !== 'approve')
          .map((v) => Number(v.index))
          .filter((n) => Number.isFinite(n) && n >= 1))
        const kept = passed.filter((_, i) => !rejectedIdx.has(i + 1))
        masterCut = passed.length - kept.length
        passed = kept
      }
    } catch { /* 审查失败不阻断确定性出题（软门语义） */ }
  }

  // dry-run（2026-11-18 复习列表源头过滤）：probeDueEligibility 复用本函数全链判定——
  // 候选生成+QC 质检即止（不进大师软门/不入库/不开练），口径与真实出题零分叉。
  // passed>0 即可出题（master 是质量增强软门，不可用态放行——dry-run 口径与软门语义一致）。
  // 注意：必须在拒绝分支之前判（拒绝场景 dry-run 要返回 ok:false）
  if (args.dryRun === true) {
    const ineligible = remain > 0 && passed.length === 0 && reuseCount === 0
    if (ineligible) await recordEligibility(doc.id, false, '无满足条件的叙述句', sentences.length)
    return { dryRun: true, ok: !ineligible, eligibleCount: reuseCount + passed.length }
  }

  if (remain > 0 && passed.length === 0 && reuseCount === 0) {
    // 判定落表（复习列表源头过滤）：清单式/过短=不可出题，今日页上游排除本篇
    await recordEligibility(doc.id, false, '无满足条件的叙述句', sentences.length)
    return { output: '', retryable: false, error: `《${doc.title}》暂无法即时出题：文档内容偏清单/过短，暂无满足条件的句子（已扫描 ${sentences.length} 句）` }
  }

  // 入库（2026-09-25 题库回流恢复）：每题经 insertQuestion 落题库（ADR-102 同文档去重），
  // 重复题复用库内真实 id 继续开练（回执披露）；真实 id 使作答回流题级 间隔重复调度
  const banked = []
  let dupCount = 0
  let insertFailed = 0
  for (const q of passed) {
    let result = null
    try {
      result = await qstore.insertQuestion(moduleCtx, {
        documentId: doc.id,
        type: q.type,
        question: q.question,
        options: q.options,
        answer: q.answer,
        explanation: q.explanation,
        sourceSnippet: q.sourceSnippet,
        pluginId: PLUGIN_ID,
        generator: '即时挖空',
      })
    } catch { result = null }
    if (result && (result.created || result.duplicate) && result.id) {
      if (result.duplicate) dupCount++
      banked.push({ ...q, id: result.id })
    } else {
      insertFailed++
    }
  }
  // 复用已满（reuseCount>0）时零生成是正常路径，不报错——库存题直接开练
  if (banked.length === 0 && reuseCount === 0) {
    return { output: '', error: `《${doc.title}》出题未能入库（${sentences.length} 句扫描，入库全部失败）` }
  }

  const questions = [
    // 库存匹配复用在前（质量优先：概念重合×难度匹配的权威源题目），新生挖空补余量
    ...reused.map(({ row }) => ({
      id: row.id,
      documentId: row.documentId,
      documentPath: row.documentPath || doc.filePath,
      type: row.type,
      question: row.question,
      options: (() => { try { return JSON.parse(row.optionsJson || '[]') } catch { return [] } })(),
      answer: row.answer,
      explanation: row.explanation,
      sourceSnippet: row.sourceSnippet,
      pluginId: row.pluginId || PLUGIN_ID,
      generator: row.generator || '库存题',
      reused: true,
    })),
    ...banked.map((q) => ({
      id: q.id,
      documentId: doc.id,
      documentPath: doc.filePath,
      type: q.type,
      question: q.question,
      options: q.options,
      answer: q.answer,
      explanation: q.explanation,
      sourceSnippet: q.sourceSnippet,
      pluginId: PLUGIN_ID,
      generator: '即时挖空',
    })),
  ]

  const qcCut = qcRejected.length
  const sameDocReused = reused.filter((x) => x.sameDoc).length
  const summary = [
    `✅ 即时组织 ${questions.length} 道题（来自《${doc.title}》${reuseCount ? `，库存匹配 ${reuseCount} 题直出` : ''}）：`,
    reuseCount > 0 ? `♻️ 库存匹配 ${reuseCount} 题（同文档 ${sameDocReused} · 概念重合跨文档 ${reuseCount - sameDocReused}）——画像打分复用权威源，未重复入库` : '',
    reuseCount < questions.length ? `🆕 新生成 ${questions.length - reuseCount} 道挖空题，已入库` : '',
    dupCount > 0 ? `🔁 ${dupCount} 题此前已生成过（去重复用库内题）` : '',
    avoidedBad > 0 ? `🚫 已避开 ${avoidedBad} 句历史差评句` : '',
    qcCut > 0 ? `🛡️ 闸1 拦截 ${qcCut} 题不合格候选（${qcRejected.slice(0, 2).map((r) => r.reasons[0]).join('；')}）` : '',
    masterCut > 0 ? `🧑‍⚖️ ${masterCut} 题被知识管理大师终审拒收（材料支撑不足或题面不达标）` : '',
    insertFailed > 0 ? `⚠️ ${insertFailed} 题入库失败未开练（字段校验未过）` : '',
    '作答回流题库间隔重复调度（题库页「今日复习」可见），同时按文档记账驱动文档复习节奏。'
  ].filter(Boolean).join('\n')

  await recordEligibility(doc.id, true, '', sentences.length)
  return {
    output: summary,
    ui: {
      intent: 'start_practice',
      questions,
      // kind=会话类型（2026-11-25 练习页统一，加性字段）：页头标题按类型取词典键，来源由题目 documentPath 派生；title 原样保留（恢复浮条兜底/替换确认卡）
      kind: 'instant',
      title: `《${doc.title}》即时练习（${questions.length} 题${reuseCount ? `·库存匹配 ${reuseCount}` : ''}）`,
    },
  }
}

// ---- 题库页（2026-09-25 恢复：P3-S3b 曾随题库退役移除，用户决策恢复入口——
//      存量题库的浏览/复习/导出/导入/下架恢复管理面；P3 即时出题主链路不受影响） ----

/** 掌握度等级（体系感进阶：未作答 → 学习中 → 已掌握 → 精通；repetition 连续计数口径） */
function masteryLevel(q) {
  if (q.status === 'retired') return '已下架'
  if (!q.attempts) return '未作答'
  if ((q.repetition || 0) >= 5) return '精通'
  if ((q.repetition || 0) >= 2) return '已掌握'
  return '学习中'
}

/** nav.entry 页数据入口（2026-12-03 防逃逸拆分至 pages/question-bank.js，零裸中文硬门禁） */
async function pageQuestionBank(filterArg) {
  return buildQuestionBankPage({
    moduleCtx,
    caliber,
    qstore,
    readSprintInfo,
    pluginId: PLUGIN_ID,
    isInstantCloze: (g) => (g || '') === '即时挖空',
  }, filterArg)
}

/** nav.entry 行级动作（rowActions 契约 v8.1-T5 反馈⑤）：题目来源文档 → 预览态直达。
 *  ui 意图 focus_object（doc 目的地）+ mode=preview → 编辑器预览打开来源文档——
 *  2026-10-09 用户反馈：来源=核对型动作（看一眼回溯上下文），直接预览而非落入编辑态
 *  （FR-168 阅读意图默认预览口径，与图谱节点/收件箱打开同款）；回程浮条返回题库页。
 *  原知识导航页 /navigator 退役（2026-09-28），本动作即题库来源唯一出口 */
async function locateSourceDoc(questionId) {
  if (!moduleCtx) return { error: '练习未激活' }
  const all = (await caliber.getQuestions(moduleCtx.query, {})) || []
  const q = all.find((x) => x.id === questionId)
  if (!q) return { error: `未找到题目: ${questionId}` }
  if (!q.documentId) return { error: '该题无来源文档（即时题请在做题界面看原文）' }
  const docs = (await moduleCtx.getDocuments()) || []
  const doc = docs.find((d) => d.id === q.documentId)
  const docPath = doc && (doc.filePath || doc.file_path)
  if (!docPath) return { error: '来源文档不存在或已删除' }
  return { ui: { intent: 'focus_object', objectType: 'doc', objectId: docPath, label: doc.title, mode: 'preview' } }
}

/** 错题归因页（2026-12-03 防逃逸拆分至 pages/question-bank.js，零裸中文硬门禁） */
async function pageMistakeAttribution() {
  return buildMistakeAttributionPage({ moduleCtx })
}

/** 按概念复习（rowAction）：概念名 → 命中该标引词的文档（按错题数序）→ practiceInstant 即时出题开练 */
async function startConceptPractice(conceptTitle) {
  if (!moduleCtx) return { error: '练习未激活' }
  const norm = (x) => String(x || '').trim().toLowerCase().replace(/s+/g, '')
  const kwRows = (await moduleCtx.query(
    `SELECT s.doc_id AS docId, s.keywords_json FROM taxonomy_semantics s WHERE s.annotation_version >= 6`
  )) || []
  const docIds = []
  for (const r of kwRows) {
    // 驼峰权威键优先、蛇形兼容别名兜底（旧宿主窗口；kernel-capability K0-1/K0-4）
    let kw = {}
    try { kw = JSON.parse(r.keywordsJson || r.keywords_json || '{}') } catch { kw = {} }
    const words = [kw.domain, kw.topic, kw.tech, ...(kw.tags || [])].map(norm).filter(Boolean)
    if (words.includes(norm(conceptTitle))) docIds.push(r.docId)
  }
  if (docIds.length === 0) return { error: `未找到概念「${conceptTitle}」关联的文档` }
  const docs = (await moduleCtx.getDocuments()) || []
  const docById = new Map(docs.map((d) => [d.id, d]))
  // 遍历取首个可达文档（K0-4）：此前只看 docIds[0]——语义行孤儿/首条失配即整体不可达（真机实证）
  let target = null
  for (const id of docIds) {
    const d = docById.get(id)
    const p = d && (d.filePath || d.file_path)
    if (d && p) { target = { ...d, resolvedPath: p }; break }
  }
  if (!target) return { error: `概念「${conceptTitle}」关联的 ${docIds.length} 篇文档均不可达（可能需要重新索引知识库）` }
  // 同插件直调（K0-4）：invokePluginMethod 为内置专属且不在沙箱 RPC 清单、invoke 需
  // plugin:manage（仅内置）——自重入在沙箱下必死（真机实证）。ADR-201 §4 声明-执行
  // 绑定按本插件已声明贡献放行，直调内部方法即可携带 ui 意图交中枢。
  const r = await practiceInstant({ documentPath: target.resolvedPath })
  if (r && r.error) return { error: String(r.error) }
  return { ui: r?.ui, message: `概念「${conceptTitle}」关联 ${docIds.length} 篇文档，已对《${target.title || target.docTitle || ''}》即时出题开练` }
}

/** nav.entry 行级动作（rowAction 契约，plugin:invoke 直调）：恢复已下架题，重新进入复习调度 */
async function restoreBankQuestion(questionId) {
  if (!moduleCtx) return { error: '练习未激活' }
  const all = (await caliber.getQuestions(moduleCtx.query, {})) || []
  const q = all.find((x) => x.id === questionId)
  if (!q) return { error: `未找到题目: ${questionId}` }
  if (q.status !== 'retired') return { message: '该题不在「已下架」状态，无需恢复。' }
  await qstore.restoreQuestion(moduleCtx, questionId)
  return { message: '✅ 题目已恢复，重新进入复习调度。' }
}

/** nav.entry 行级动作（rowActions 契约，2026-09-26）：下架在库题，退出复习调度（可恢复） */
async function retireBankQuestion(questionId) {
  if (!moduleCtx) return { error: '练习未激活' }
  const all = (await caliber.getQuestions(moduleCtx.query, {})) || []
  const q = all.find((x) => x.id === questionId)
  if (!q) return { error: `未找到题目: ${questionId}` }
  if (q.status === 'retired') return { message: '该题已是「已下架」状态。' }
  await qstore.retireQuestion(moduleCtx, questionId)
  return { message: '该题已下架，退出复习调度（可在「已下架」筛选中恢复）。' }
}

/** 清空已下架（2026-09-26 用户反馈；破坏性动作——confirm 闸门在 PackPage Popconfirm）：
 *  物理删除全部 retired 题，返回删除数供用户回执；在库题与作答历史不受影响 */
async function pagePurgeRetired() {
  if (!moduleCtx) return { error: '练习未激活' }
  let purged = 0
  try {
    purged = Number(await qstore.purgeRetiredQuestions(moduleCtx)) || 0
  } catch (err) {
    return { error: `清空失败: ${String((err && err.message) || err).slice(0, 120)}` }
  }
  return purged > 0
    ? { message: `🧹 已清空 ${purged} 道已下架题（不可恢复）；在库题目不受影响。` }
    : { message: '没有已下架的题目，无需清空。' }
}

// ---- 题库页次动作（学习 Tab 退役迁移，2026-09-20 计划：secondaryActions 契约） ----

/** Anki TSV 构建。⚠️ 格式权威副本：渲染层权威实现 core/anki.ts toAnkiTsv（沙箱不可 import
 *  渲染层 TS），格式漂移需双侧同步（同 quiz-grounding 副本纪律），禁止单侧演化 */
function toAnkiTsvCopy(questions) {
  const field = (t) => String(t ?? '').replace(/\t/g, ' ').replace(/\r?\n/g, '<br>').trim()
  const frontOf = (q) => {
    const head = field(q.question)
    if (Array.isArray(q.options) && q.options.length > 0) {
      return `${head}<br>${q.options.map((o, i) => `${String.fromCharCode(65 + i)}. ${field(o)}`).join('<br>')}`
    }
    if (q.type === 'true_false') return `${head}<br>（判断：正确 / 错误）`
    return head
  }
  const backOf = (q) => {
    const parts = [`答案：${field(q.answer)}`]
    if (q.explanation) parts.push(`解析：${field(q.explanation)}`)
    if (q.sourceSnippet) parts.push(`原文：${field(q.sourceSnippet)}`)
    return parts.join('<br><br>')
  }
  const tagsOf = (q) => {
    const docName = q.documentPath ? String(q.documentPath).replace(/\\/g, '/').split('/').pop().replace(/\.[^.]+$/, '') : ''
    return ['knownest', q.type || 'question', docName].filter(Boolean).map((t) => String(t).replace(/\s+/g, '_')).join(' ')
  }
  const rows = (questions || []).filter((q) => q && q.question && q.answer)
    .map((q) => [frontOf(q), backOf(q), tagsOf(q)].map(field).join('\t'))
  return ['#separator:tab', '#html:true', ...rows].join('\n') + '\n'
}

/** 作用域题目全量（导出用；带 documentPath 供 Anki 标签与导入对称）。
 *  返回 { questions, scopeLabel }——scopeLabel 供导出回执交代范围（全部仓库 / 仓库「X」）；
 *  指定仓库名但查不到（已删除/改名）时报错而非静默退化为全量导出 */
async function bankQuestionsForExport(filterArg) {
  const filterRepoName = filterRepoNameOf(filterArg)
  let repos = []
  try { repos = (await moduleCtx.listRepositories()) || [] } catch { repos = [] }
  const wanted = String(filterRepoName || '').trim()
  const scoped = wanted ? repos.find((r) => r.name === wanted) : null
  if (wanted && !scoped) return { error: `未找到仓库「${wanted}」，无法按此范围导出` }
  // 导出口径=在库题（retired 已下架不随导出——题库页计数同式对账；BA-2 探针长期对账锚）
  const allRaw = (await caliber.getQuestions(moduleCtx.query, { limit: 500, repoId: scoped ? scoped.id : undefined })) || []
  const all = allRaw.filter((q) => q.status !== 'retired')
  let docs = []
  try { docs = (await moduleCtx.getDocuments()) || [] } catch { docs = [] }
  const docById = new Map(docs.map((d) => [d.id, d]))
  const questions = all.map((q) => {
    let options = q.options
    if (!Array.isArray(options) && typeof q.optionsJson === 'string' && q.optionsJson) {
      try { options = JSON.parse(q.optionsJson) } catch { options = undefined }
    }
    const doc = docById.get(q.documentId)
    return {
      id: q.id,
      documentId: q.documentId,
      documentPath: doc ? doc.filePath : undefined,
      type: q.type,
      question: q.question,
      options: Array.isArray(options) ? options.map(String) : undefined,
      answer: q.answer,
      explanation: q.explanation || undefined,
      sourceSnippet: q.sourceSnippet || undefined,
      status: q.status,
      pluginId: q.pluginId || PLUGIN_ID,
    }
  })
  return { questions, scopeLabel: wanted ? `仓库「${wanted}」` : '全部仓库' }
}

async function exportBankJson(filterArg) {
  if (!moduleCtx) return { error: '练习未激活' }
  const filterRepoName = filterRepoNameOf(filterArg)
  const { questions, scopeLabel, error } = await bankQuestionsForExport(filterRepoName)
  if (error) return { error }
  if (questions.length === 0) return { error: `当前范围（${scopeLabel}）没有可导出的题目` }
  const payload = { app: 'knownest', type: 'question-bank', exportedAt: new Date().toISOString(), questions }
  const stamp = new Date().toISOString().slice(0, 10)
  return {
    message: `已导出 ${questions.length} 道题（${scopeLabel}）`,
    download: { filename: `knownest-题库-${stamp}.json`, content: JSON.stringify(payload, null, 2), mime: 'application/json' },
  }
}

async function exportBankAnki(filterArg) {
  if (!moduleCtx) return { error: '练习未激活' }
  const filterRepoName = filterRepoNameOf(filterArg)
  const { questions, scopeLabel, error } = await bankQuestionsForExport(filterRepoName)
  if (error) return { error }
  if (questions.length === 0) return { error: `当前范围（${scopeLabel}）没有可导出的题目` }
  const stamp = new Date().toISOString().slice(0, 10)
  return {
    message: `已导出 ${questions.length} 道题（${scopeLabel}）`,
    download: { filename: `knownest-anki-${stamp}.txt`, content: toAnkiTsvCopy(questions), mime: 'text/plain' },
  }
}

/** 导入题库 v2（2026-10-03 计划 §3.2：预览确认制）——解析（纯函数）→ 跨文档疑似重复预检 →
 *  会话 stash → 返回 import.preview 意图（PackPage 开预览 Modal：计数对账/坏行逐行披露/仓库落点）。
 *  本方法零落盘零入库；真正的写入在 confirmBankImport（用户显式确认后）。
 *  失败也走预览 Modal（零题态）：坏行逐行可见 + 「下载模板」+「存入仓库让 AI 出题」双指路（§3.2.2 一等失败路径）。 */
async function importBank(content, filename) {
  if (!moduleCtx) return { error: '练习未激活' }
  const raw = String(content || '')
  const name = String(filename || '未命名').trim() || '未命名'
  let parsed
  try {
    parsed = parsers.parseImport(raw, name)
  } catch (err) {
    return { error: `解析失败（${name}）：${String((err && err.message) || err).slice(0, 120)}` }
  }
  const questions = parsed.questions || []
  const errors = parsed.errors || []
  if (questions.length === 0 && errors.length === 0) errors.push({ line: 1, reason: '没有可识别的题目' })
  // 跨文档疑似重复预检（question 文本粗匹配——诚实披露「疑似」，写入去重仍由 content_hash 权威）
  let duplicateCount = 0
  try {
    const texts = [...new Set(questions.map((q) => q.question))].slice(0, 100)
    if (texts.length > 0) {
      const rows = (await moduleCtx.query(
        `SELECT DISTINCT question FROM quiz_maker_questions WHERE question IN (${texts.map(() => '?').join(',')})`,
        texts
      )) || []
      const set = new Set(rows.map((r) => String(r.question)))
      duplicateCount = questions.filter((q) => set.has(q.question)).length
    }
  } catch { duplicateCount = 0 }
  const importId = 'imp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8)
  importSessions.set(importId, { filename: name, format: parsed.format, questions, errors, createdAt: Date.now() })
  if (importSessions.size > 20) importSessions.delete(importSessions.keys().next().value)
  let repos = []
  try { repos = (await moduleCtx.listRepositories()) || [] } catch { repos = [] }
  return {
    ui: {
      intent: 'import.preview',
      importId,
      filename: name,
      format: parsed.format,
      counts: { total: questions.length, failed: errors.length, duplicate: duplicateCount },
      errors: errors.slice(0, 20),
      // 收敛点批：承载文档固定落系统仓工作空间——预览不再提供选仓（如实单选项）
      repos: ['knownest-sys-hub'],
    },
  }
}

/** 确认导入（预览 Modal 确认按钮）：承载文档落库 → 同步索引 → 逐题入库（content_hash 去重，
 *  sourceSnippet=承载文档分节正文逐字锚定，generator='导入' 独立署名进健康度分组）。
 *  D4 同名追加：既有承载文档按分节正文去重后追加，不覆盖。 */
async function confirmBankImport(importId, repoName) {
  if (!moduleCtx) return { error: '练习未激活' }
  const session = importSessions.get(String(importId || ''))
  if (!session) return { error: '导入会话已失效（预览超时或插件已重载），请重新选择文件导入' }
  let repos = []
  try { repos = (await moduleCtx.listRepositories()) || [] } catch { repos = [] }
  // 收敛点批 2026-10-10：承载文档绑回系统仓工作空间（repoName 参数退役不再参与选仓——
  // 仓库参数曾默认落第一仓漂移用户内容仓；系统产物只认系统仓，不回退）。
  // 仓名镜像内核 core/constants.SYS_HUB_REPO_NAME（2026-11-04 旧名 sys-hub → knownest-sys-hub）
  const repo = repos.find((r) => r && r.name === 'knownest-sys-hub')
  if (!repo || !repo.localPath) return { error: 'knownest-sys-hub 系统仓不可用，无法落承载文档（系统产物只认系统仓）' }
  const safeBase = (session.filename
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .replace(/\.(csv|tsv|txt|json|md)$/i, '') || '导入题目').slice(0, 80)
  const mdName = safeBase + '.md'
  const carrierPath = repo.localPath.replace(/[\\/]+$/, '') + '/quiz-maker/bank-import/' + mdName
  const built = parsers.buildCarrierMarkdown(session.filename, session.questions)
  let existing = ''
  try { existing = String((await moduleCtx.readFile(carrierPath)) || '') } catch { existing = '' }
  let markdown
  if (existing.trim() === '') {
    markdown = built.markdown
  } else {
    // D4 同名追加：分节正文已存在（原样重导）则不重复追加
    const fresh = built.sections.filter((sec) => !existing.includes(sec))
    markdown = fresh.length === 0 ? existing : existing.replace(/\r?\n$/, '') + '\n\n' + fresh.join('\n\n') + '\n'
  }
  try {
    await moduleCtx.writeFile(carrierPath, markdown)
  } catch (err) {
    return { error: `承载文档写入失败：需要「文件写入（file:write）」权限——请在「插件」页找到练习，授权后重试导入（已解析内容保留，重试不重复入库）。${String((err && err.message) || err).slice(0, 80)}` }
  }
  try {
    await moduleCtx.reindexRepository(repo.id)
  } catch { /* 索引失败时下方 find 兜底报错 */ }
  const docs = (await moduleCtx.getDocuments()) || []
  const target = docs.find((d) => d.filePath && String(d.filePath).replace(/[\\/]+/g, '/').toLowerCase().endsWith('/quiz-maker/bank-import/' + mdName.toLowerCase()))
  if (!target) return { error: `承载文档已写入但索引未就位（quiz-maker/bank-import/${mdName}）：请稍后重试导入，重复题会自动去重不翻倍` }
  let imported = 0
  let duplicates = 0
  let skipped = 0
  const createdIds = []
  for (let i = 0; i < session.questions.length; i++) {
    const q = session.questions[i]
    try {
      const r = await qstore.insertQuestion(moduleCtx, {
        documentId: target.id,
        type: q.type,
        question: q.question,
        options: Array.isArray(q.options) ? q.options.map(String) : undefined,
        answer: q.answer,
        explanation: q.explanation ? String(q.explanation) : undefined,
        sourceSnippet: built.sections[i],
        pluginId: 'quiz-import',
        generator: '导入',
      })
      if (r.created) { imported++; createdIds.push(r.id) } else if (r.duplicate) duplicates++
      else skipped++
    } catch { skipped++ }
  }
  importSessions.delete(String(importId))
  // 行动化后继（§3.2.1 态6 / FR-118 惯例）：新建题映射为做题卡，预览 Modal「开练导入题」一键直达
  let practice
  if (createdIds.length > 0) {
    try {
      const all = (await caliber.getQuestions(moduleCtx.query, { limit: 500 })) || []
      const docPathById = new Map(docs.map((d) => [d.id, d.filePath]))
      const created = all.filter((q) => createdIds.indexOf(q.id) >= 0).map((q) => toPracticeQuestion(q, docPathById))
      if (created.length > 0) practice = { title: `导入练习（${created.length} 题）`, questions: created }
    } catch { practice = undefined }
  }
  return {
    message: `✅ 导入完成（${session.filename}）：新增 ${imported} · 重复 ${duplicates} · 跳过 ${skipped} · 承载文档「quiz-maker/bank-import/${mdName}」`,
    practice,
  }
}

/** 下载导入模板（CSV；失败路径与预览 Modal 双指路之一，§3.2.2/§3.2.3） */
function downloadImportTemplate() {
  return {
    message: '导入模板已保存到系统下载目录：按列填写后在题库页「导入题库」选择该文件',
    download: { filename: 'knownest-题库导入模板.csv', content: parsers.buildTemplateCsv(), mime: 'text/csv' },
  }
}

/** 导出格式选择（§3.3 导出三合一的无勾选分支）：Deck 携勾选走 share.export 意图不经此；
 *  无勾选回退本方法 → PackPage 开导出 Modal（JSON / Anki TSV 二选一，调既有 exportBankJson/Anki） */
function exportBankChoose() {
  return { ui: { intent: 'export.choose' } }
}

/** Agent 补题（§3.3 补题两合一）：原「一键补题」handoff 直达 + 原「复制出题指令」随剪贴板——
 *  自动路径一步到位，手动粘贴路径不丢失。无未覆盖知识点时如实披露。 */
async function pageAgentSupplement(filterArg) {
  const handoff = await pageExpandHandoff()
  if (handoff.error) return handoff
  const prompt = await pageGeneratePrompt(filterArg)
  const promptText = typeof prompt.clipboard === 'string' ? prompt.clipboard : undefined
  return {
    message: promptText
      ? '已交给白泽补题（新会话将自动发送补题指令）；指令文本已同时复制到剪贴板，也可手动粘贴'
      : `已交给白泽补题。${prompt.message || ''}`.trim(),
    ui: handoff.ui,
    clipboard: promptText,
  }
}

/** 复制出题指令：未覆盖知识点（0 题挂接）→ 出题官话术入剪贴板（不直连 agent——pack 页与 agent 解耦） */
async function pageGeneratePrompt(filterArg) {
  if (!moduleCtx) return { error: '练习未激活' }
  const filterRepoName = filterRepoNameOf(filterArg)
  let kps = []
  try { kps = (await moduleCtx.getKnowledgePoints()) || [] } catch { kps = [] }
  const all = (await caliber.getQuestions(moduleCtx.query, { limit: 500 })) || []
  const kpQ = new Map()
  for (const q of all) if (q.knowledgePointId) kpQ.set(q.knowledgePointId, (kpQ.get(q.knowledgePointId) || 0) + 1)
  const uncovered = kps.filter((k) => !kpQ.get(k.id)).slice(0, 8)
  if (uncovered.length === 0) return { message: '所有知识点都有题目覆盖，无需补题。' }
  const hint = uncovered.map((k) => `「${k.title}」`).join('、')
  return {
    clipboard: `这套文档还有 ${uncovered.length} 个知识点没出过题：${hint}。请针对这些知识点生成练习题并直接开始做题`,
    message: '出题指令已复制，粘贴给白泽即可开始出题',
  }
}

/** 到期题字段映射（与 start_practice_session 同构：optionsJson 反序列化、来源/知识点补充）。
 *  snake 兜底（画像行动路由 2026-11-13）：caliber.getQuestionsForReview 出 q.* snake 行，
 *  startBankPractice 直取链出 camel 别名行——双形态单点兼容，禁消费方各写第二份映射 */
function toPracticeQuestion(q, docPathById) {
  const camel = {
    ...q,
    documentId: q.documentId ?? q.document_id,
    optionsJson: q.optionsJson ?? q.options_json,
    sourceSnippet: q.sourceSnippet ?? q.source_snippet,
    pluginId: q.pluginId ?? q.plugin_id,
    createdAt: q.createdAt ?? q.created_at,
    cognitiveLevel: q.cognitiveLevel ?? q.cognitive_level,
  }
  let options = camel.options
  if (!Array.isArray(options) && typeof camel.optionsJson === 'string' && camel.optionsJson) {
    try { options = JSON.parse(camel.optionsJson) } catch { options = undefined }
  }
  return {
    id: camel.id,
    documentId: camel.documentId,
    documentPath: docPathById.get(camel.documentId) || undefined,
    knowledgePointId: camel.knowledgePointId || null,
    knowledgePointTitle: camel.knowledgePointTitle || null,
    type: camel.type,
    question: camel.question,
    options: Array.isArray(options) ? options.map((o) => String(o)) : undefined,
    answer: camel.answer,
    explanation: camel.explanation || undefined,
    sourceSnippet: camel.sourceSnippet || undefined,
    pluginId: camel.pluginId || PLUGIN_ID,
    verified: Number(camel.verified) === 1,
    generator: camel.generator || undefined,
    createdAt: camel.createdAt || undefined,
    cognitiveLevel: camel.cognitiveLevel || undefined,
  }
}

/** 到期集 SQL 直取（startBankPractice / practiceQuestion 共用权威源）：
 *  间隔重复调度序（next_review_at 升序——最久到期优先），全库口径不受 500 行展示窗口截断 */
async function fetchDueRows(limit) {
  return (await moduleCtx.query(
    `SELECT q.id, q.document_id AS documentId, q.knowledge_point_id AS knowledgePointId, q.type, q.question,
            q.options_json AS optionsJson, q.answer, q.explanation, q.source_snippet AS sourceSnippet, q.plugin_id AS pluginId, q.verified, q.generator, q.created_at AS createdAt, q.cognitive_level AS cognitiveLevel
     FROM quiz_maker_questions q
     WHERE q.status != 'retired' AND q.next_review_at IS NOT NULL AND q.next_review_at != '' AND q.next_review_at <= ?
     ORDER BY q.next_review_at
     LIMIT ${Math.min(Math.max(Number(limit) || 20, 1), 20)}`,
    [new Date().toISOString()]
  )) || []
}

/** 冲刺窗口判定经 study-coach/rhythm-config 资产门（2026-10-14 C3 资产化：宿主 ctx.studyRhythm 中转退役，
 *  节奏判定唯一权威=study-coach 自持 lib/sprint，本包消费改道资产门） */
async function readSprintInfo() {
  if (!moduleCtx) return { active: false }
  try {
    return ((await moduleCtx.invokeAsset('study-coach/rhythm-config', 'getRhythmConfig', [])) || {}).sprint || { active: false }
  } catch {
    return { active: false }
  }
}

/** 单题 SQL 直取（按 id，不受展示窗口截断） */
async function fetchQuestionById(id) {
  const rows = (await moduleCtx.query(
    `SELECT q.id, q.document_id AS documentId, q.knowledge_point_id AS knowledgePointId, q.type, q.question,
            q.options_json AS optionsJson, q.answer, q.explanation, q.source_snippet AS sourceSnippet, q.plugin_id AS pluginId, q.verified, q.generator, q.created_at AS createdAt, q.cognitive_level AS cognitiveLevel
     FROM quiz_maker_questions q WHERE q.id = ?`,
    [id]
  )) || []
  return rows[0] || null
}

/** nav.entry 页级动作（payload.action 契约，plugin:invoke 直调）：到期题一键开练；
 *  冲刺窗口内升级为「考前清库」——全部在库题（到期优先：NULL 立即到期最前 + next_review_at 升序），
 *  上限 40（考试冲刺容量），间隔重复调度本身不动（清库作答后照常回流间隔）。
 *  到期集经 ctx.query 直取（全库权威口径，不受 500 行展示窗口截断）；query 不可用退回窗口过滤。
 *  返回 { message } 或 { message, ui }——ui 交中枢意图分发器进入做题视图（与即时出题同链路） */
async function startBankPractice() {
  if (!moduleCtx) return { error: '练习未激活' }
  // 缺包边界（B1 片 2）：店表缺失时显式引导（同题库页），不裸抛 sqlite 错
  const missing = await qstore.storeMissingNotice(moduleCtx)
  if (missing) return { error: missing }
  const sprint = await readSprintInfo()
  let due = []
  try {
    if (sprint.active) {
      due = (await moduleCtx.query(
        `SELECT q.id, q.document_id AS documentId, q.knowledge_point_id AS knowledgePointId, q.type, q.question,
                q.options_json AS optionsJson, q.answer, q.explanation, q.source_snippet AS sourceSnippet, q.plugin_id AS pluginId, q.verified, q.generator, q.created_at AS createdAt, q.cognitive_level AS cognitiveLevel
         FROM quiz_maker_questions q
         WHERE q.status != 'retired'
         ORDER BY (q.next_review_at IS NULL) DESC, q.next_review_at
         LIMIT 40`,
      )) || []
    } else {
      due = await fetchDueRows(20)
    }
  } catch {
    const all = (await caliber.getQuestions(moduleCtx.query, { limit: 500 })) || []
    const now = Date.now()
    due = all.filter((q) => q.status !== 'retired' && q.nextReviewAt && new Date(q.nextReviewAt).getTime() <= now).slice(0, 20)
  }
  if (due.length === 0) {
    return { message: '今日无到期题目。可对白泽说「根据文档出题」生成新练习，本题库中的在库题也会按期进入复习。' }
  }
  let docs = []
  try { docs = (await moduleCtx.getDocuments()) || [] } catch { docs = [] }
  const docPathById = new Map(docs.map((d) => [d.id, d.filePath]))
  if (sprint.active) {
    const questions = due.map((q) => toPracticeQuestion(q, docPathById))
    return {
      message: `距考试 ${sprint.daysLeft} 天，考前清库：已就绪全部在库题中的前 ${questions.length} 题（到期优先）。`,
      ui: { intent: 'start_practice', questions, kind: 'sprint', daysLeft: sprint.daysLeft, title: `考前冲刺 · 距考试 ${sprint.daysLeft} 天（${questions.length} 题）` },
    }
  }
  // 题型偏好（UX 走查 #5）：objective_first 开启时客观题前置（降低简答打头挫败感；默认关闭=全题型按调度序）
  let objectiveFirst = false
  try { objectiveFirst = Boolean((await moduleCtx.getConfig()).practice_objective_first) } catch { objectiveFirst = false }
  const OBJECTIVE = new Set(['single_choice', 'multi_choice', 'true_false'])
  if (objectiveFirst) {
    due = [...due.filter((q) => OBJECTIVE.has(q.type)), ...due.filter((q) => !OBJECTIVE.has(q.type))]
  }
  const questions = due.slice(0, 20).map((q) => toPracticeQuestion(q, docPathById))
  const prefNote = objectiveFirst && questions.some((q) => !OBJECTIVE.has(String(q.type))) ? '（已按你的偏好把客观题排在前）' : ''
  return {
    message: `已就绪 ${questions.length} 道到期题，开始练习。${prefNote}`,
    ui: { intent: 'start_practice', questions, kind: 'due', title: `到期复习（${questions.length} 题）` },
  }
}

/** 知识漫步·到达即测（2026-11-17 walk P0）：目标文档库存题 → start_practice 意图载荷。
 *  库存题优先、零 LLM 零生成（漫步节奏不打断；practiceInstant 的生成链路不受影响）。
 *  0 库存 → 业务错误引导（P1 接白泽自动出题）。消费方=study-coach 漫步面板（保留页体）。 */
async function walkQuiz(args = {}) {
  if (!moduleCtx) return { error: 'practice/not-activated' }
  const missing = await qstore.storeMissingNotice(moduleCtx)
  if (missing) return { error: missing }
  if (typeof args === 'string') args = { docId: args }
  if (Array.isArray(args)) args = args[0] || {}
  const docId = String(args?.docId || '')
  if (!docId) return { error: 'practice/missing-doc-id' }
  let rows = []
  try {
    rows = (await moduleCtx.query(
      `SELECT q.id, q.document_id AS documentId, q.knowledge_point_id AS knowledgePointId, q.type, q.question,
              q.options_json AS optionsJson, q.answer, q.explanation, q.source_snippet AS sourceSnippet,
              q.plugin_id AS pluginId, q.verified, q.generator, q.created_at AS createdAt, q.cognitive_level AS cognitiveLevel
       FROM quiz_maker_questions q
       WHERE q.status != 'retired' AND q.document_id = ?
       ORDER BY (q.next_review_at IS NULL) DESC, q.next_review_at LIMIT 5`,
      [docId],
    )) || []
  } catch {
    return { error: 'practice/db-read-failed' }
  }
  if (!rows.length) return { error: 'practice/no-stock' }
  let docs = []
  try { docs = (await moduleCtx.getDocuments()) || [] } catch { docs = [] }
  const docPathById = new Map(docs.map((d) => [d.id, d.filePath]))
  const questions = rows.map((q) => toPracticeQuestion(q, docPathById))
  return { questions }
}

/** 复习列表源头过滤·后台预探（2026-11-18 用户方向）：对到期队列前 N 篇跑出题官同口径
 *  句子扫描（readFile+scan，零 LLM 零用户等待），落 eligibility 表——getDueQueue 排除
 *  ineligible 后今日页只收可学习文档。已探测且文档未变更（checked_at ≥ updated_at）跳过。
 *  消费方=study-coach 漫步面板入口列表加载后（后台静默，失败不阻断）。 */
async function probeDueEligibility(args = {}) {
  if (!moduleCtx) return { error: 'practice/not-activated' }
  if (typeof args === 'string') args = { limit: args }
  if (Array.isArray(args)) args = args[0] || {}
  const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 30)
  const force = args.force === true
  let dueDocs = []
  try {
    dueDocs = (await moduleCtx.query(
      `SELECT d.id AS id, d.title AS title, d.file_path AS filePath, d.updated_at AS updatedAt,
              COALESCE(NULLIF(dr.next_review_at, ''), d.created_at) AS dueFrom
       FROM documents d LEFT JOIN quiz_maker_doc_review dr ON dr.doc_id = d.id
       LEFT JOIN learning_due_dismissal dd ON dd.doc_id = d.id
       WHERE dd.doc_id IS NULL
         AND julianday(COALESCE(NULLIF(dr.next_review_at, ''), d.created_at)) IS NOT NULL
         AND julianday(COALESCE(NULLIF(dr.next_review_at, ''), d.created_at)) <= julianday('now')
       ORDER BY julianday(COALESCE(NULLIF(dr.next_review_at, ''), d.created_at)) ASC
       LIMIT ?`,
      [limit],
    )) || []
  } catch {
    return { error: 'practice/db-read-failed' }
  }
  let probed = 0
  let ineligible = 0
  for (const d of dueDocs) {
    try {
      const prev = (await moduleCtx.store.query(
        'SELECT eligible, checked_at AS checkedAt FROM quiz_maker_doc_eligibility WHERE doc_id = ?',
        [d.id],
      )) || []
      // 已有判定且比文档更新新 → 跳过（文档变更才重探）；force=判定口径迁移的显式重探口
      if (!force && prev.length && String(prev[0].checkedAt || '') >= String(d.updatedAt || '')) continue
      let content = ''
      try { content = await moduleCtx.readFile(d.filePath) } catch { content = '' }
      if (!content) {
        await recordEligibility(d.id, false, '文档内容不可读', 0)
        probed++; ineligible++
        continue
      }
      // 判定=practiceInstant 全链 dry-run（候选生成+QC 质检，零 LLM 零落库零副作用）。
      // 口径与真实出题零分叉（单一代码路径）——此前只判句子层/候选层均误放行（实测
      // Apple Pay 375 字清单页 2 句全被 QC 毙）。dry-run 拒绝时 practiceInstant 内部落表。
      const dry = await practiceInstant({ documentId: d.id, count: 3, dryRun: true })
      const hasCandidate = !!(dry && dry.ok)
      if (!hasCandidate) ineligible++
      probed++
    } catch { /* 单篇探测失败不阻断整批 */ }
  }
  return { probed, ineligible }
}

/** 今日页到期列表·无需学习（2026-11-17 到期列表 P2-修订）：dismiss 排除表落行。
 *  性质判断独立于 FSRS 调度态（doc_review 不动，题目保留）；重 dismiss 幂等。
 *  消费方=study-coach 漫步面板入口列表（出列+SQL 层补位）。 */
async function dismissDueDoc(args = {}) {
  if (!moduleCtx) return { error: 'practice/not-activated' }
  if (typeof args === 'string') args = { docId: args }
  if (Array.isArray(args)) args = args[0] || {}
  const docId = String(args?.docId || '')
  if (!docId) return { error: 'practice/missing-doc-id' }
  try {
    // R2 账本归核：dismissal=核表 learning_due_dismissal，写面唯一通道=ctx.learning（禁直写核表）
    await moduleCtx.learning.setDueDismissal(docId, true)
  } catch {
    return { error: 'practice/db-write-failed' }
  }
  return { dismissed: docId }
}

/** 今日页到期列表·撤销无需学习（2026-11-17）：dismiss 对称恢复（误点回收+验收探针自清通道）。
 *  仅删排除行，题目与 FSRS 调度全程未动。 */
async function undismissDueDoc(args = {}) {
  if (!moduleCtx) return { error: 'practice/not-activated' }
  if (typeof args === 'string') args = { docId: args }
  if (Array.isArray(args)) args = args[0] || {}
  const docId = String(args?.docId || '')
  if (!docId) return { error: 'practice/missing-doc-id' }
  try {
    await moduleCtx.learning.setDueDismissal(docId, false)
  } catch {
    return { error: 'practice/db-write-failed' }
  }
  return { undismissed: docId }
}

/** 知识漫步·错题变边信号（P1）：错题 → KP → 同概念其他成员文档（≠当前文档），共享概念数=置信度。
 *  纯 SQL 零 LLM；无候选=诚实缺省（概念无其他成员文档时不硬造边）。消费方=漫步面板 summary 回流。 */
async function walkEdgeSuggest(args = {}) {
  if (!moduleCtx) return { error: 'practice/not-activated' }
  if (Array.isArray(args)) args = args[0] || {}
  const docId = String(args?.docId || '')
  const ids = Array.isArray(args?.questionIds) ? args.questionIds.map(String).filter(Boolean) : []
  if (!docId || !ids.length) return { suggestions: [] }
  try {
    /* KP 池 = 错题的 KP ∪ 当前文档的 KP（真实库题目常无 KP，文档级 KP 是概念锚的兜底——
     * 错题变边语义=「这篇文档讲的概念你错了」，题级缺省不阻断功能） */
    const rows = (await moduleCtx.query(
      'SELECT d.id AS docId, d.title AS title, COUNT(DISTINCT kc1.concept_id) AS shared FROM (SELECT DISTINCT kp_id FROM kp_concepts WHERE kp_id IN (SELECT knowledge_point_id FROM quiz_maker_questions WHERE id IN (' + ids.map(() => '?').join(',') + ')) UNION SELECT DISTINCT kp_id FROM kp_concepts WHERE kp_id IN (SELECT id FROM knowledge_points WHERE document_id = ?)) kc0 JOIN kp_concepts kc1 ON kc1.kp_id = kc0.kp_id JOIN kp_concepts kc2 ON kc2.concept_id = kc1.concept_id AND kc2.kp_id != kc1.kp_id JOIN knowledge_points kp2 ON kp2.id = kc2.kp_id AND kp2.document_id IS NOT NULL AND kp2.document_id != ? JOIN documents d ON d.id = kp2.document_id GROUP BY d.id, d.title ORDER BY shared DESC, d.title LIMIT 3',
      ids.concat([docId, docId]),
    )) || []
    return { suggestions: rows.map((r) => ({ docId: String(r.docId), title: String(r.title || r.docId), shared: Number(r.shared) })) }
  } catch {
    return { suggestions: [] }
  }
}

async function toggleObjectiveFirst() {
  if (!moduleCtx) return { error: '练习未激活' }
  let cur = false
  try { cur = Boolean((await moduleCtx.getConfig()).practice_objective_first) } catch { cur = false }
  const next = !cur
  await moduleCtx.setConfig({ practice_objective_first: next })
  return { message: `题型偏好已切换为「${next ? '先客观题' : '全部题型'}」——下次开始做题生效。` }
}

// ---- 移动投影数据入口（波次 β 桌面侧，2026-11-02-mobile-projection-openness-plan）----
// manifest.surfaces.mobile.projections[today].data.method 声明消费（plugin:invoke 同轨桌面执行，
// 手机侧零插件运行时——ADR-026 §一红线：投影=数据+词汇非代码）。

/** 手机题型词汇（题级到期行 → 冻结子集表格卡展示面；仅投影展示，不做新题型归类） */
const MOBILE_TYPE_LABELS = { single_choice: '单选', multi_choice: '多选', true_false: '判断', qa: '简答', blank: '填空' }

/**
 * 今日做题投影（deck-mobile 冻结子集词汇，与 mobile/declarative/deck-mobile-core.ts
 * Mobile* 词汇类型对齐）：今日统计卡（到期四数字）+ 到期题目表格卡（行级「开练」）+
 * 页级「开练」主行动作。数据口径复用插件既有学习统计/到期读族（lib/learning-caliber：
 * getDueBreakdown 到期四数字 + getQuestionsForReview 题级到期队列），禁自拼第二份 SQL。
 * 「开练」动作语义=既有链路原样接入：页级 action.method=startBankPractice（返回
 * ui.intent='start_practice' 意图承载，作答走既有 attempt 隧道），行级
 * rowActions[].method=practiceQuestion（单题开练，后续按 间隔重复调度连练）。
 * 投影行只取展示最小字段（id/题面/题型/到期时刻）——答案/选项/解析永不上投影
 * （手机是「去练」入口不是「背题」入口）。逐节独立降级：单节失败置空不拖垮整投影。
 */
async function getMobileTodayProjection() {
  if (!moduleCtx) return { summary: '练习未激活', cards: [], unsupported: true }
  let due = { dueAll: 0, dueWithHistory: 0, relearnDue: 0, neverPracticed: 0 }
  try { due = (await caliber.getDueBreakdown(moduleCtx.query)) || due } catch { /* 到期四数字降级归零 */ }
  let dueRows = []
  try { dueRows = (await caliber.getQuestionsForReview(moduleCtx.query, 10)) || [] } catch { dueRows = [] }
  const cards = [
    {
      type: 'stats',
      title: '今日复习',
      items: [
        { label: '到期题目', value: due.dueAll },
        { label: '待巩固', value: due.dueWithHistory },
        { label: '重学', value: due.relearnDue },
        { label: '未开始', value: due.neverPracticed },
      ],
    },
  ]
  if (dueRows.length > 0) {
    cards.push({
      type: 'table',
      title: '到期题目',
      rowKeyField: 'id',
      columns: [
        { key: 'question', label: '题面', tier: 'essential', ellipsis: true },
        { key: 'typeLabel', label: '题型', tier: 'essential' },
        { key: 'dueAt', label: '到期', tier: 'extended' },
      ],
      rows: dueRows.map((q) => ({
        id: String(q.id || ''),
        question: String(q.question || ''),
        typeLabel: MOBILE_TYPE_LABELS[q.type] || String(q.type || ''),
        dueAt: String(q.next_review_at || q.nextReviewAt || ''),
      })),
      rowActions: [{ label: '开练', method: 'practiceQuestion', paramKey: 'id' }],
    })
  }
  return {
    summary: due.dueAll > 0 ? `今日到期 ${due.dueAll} 题，开练清偿` : '今日无到期题目，保持节奏',
    cards,
    action: { label: '开练', method: 'startBankPractice' },
  }
}

// ---- 补题选取器（批次 A，2026-09-25 迭代计划 §2；Phase 2 题源雷达共用） ----

const EXPAND_COOLDOWN_MS = 7 * 86400000
const EXPAND_SECTION_MAX = 2400
const EXPAND_BUDGET = 6000

const normText = (s) => String(s || '').toLowerCase().replace(/\s+/g, '')

/** 未覆盖/薄弱知识点 TopN + 材料支撑闸 + 7 天冷却（plugin_kv expand 命名空间）。
 *  被 baize expand_question_bank 经 invokePluginMethod 调用；args.mark=false 为 dry-run（探针用，不写冷却）。
 *  H2 教训闸：KP 标题未命中宿主文档内容（正文或标题行）= 无材料支撑，跳过不产出——绝不造贴标签题 */
async function selectExpansionTargets(args = {}) {
  if (!moduleCtx) return { error: '练习未激活' }
  // 清偿保险丝（批次 D-5，教育评审缺口 2）：到期积压超过近 7 天日均作答 ×2 → 先清偿再补题
  try {
    const rhythm = await moduleCtx.invokeAsset('study-coach/rhythm-config', 'getRhythmConfig', []).catch(() => null)
    const fuse = rhythm && rhythm.backlogFuse
    if (fuse && fuse.tripped) {
      return { error: `复习债超限：到期 ${fuse.dueCount} 题 > 清偿能力（日均 ${fuse.dailyAvg} 题 × 2 = ${fuse.threshold}）——请先完成「今日复习」清偿积压，再补新题。本错误为设计内保险丝，清偿前重试无效（不要重复调用，如实告知用户即可）` }
    }
  } catch { /* 节奏通道不可用不阻塞（向后兼容旧宿主/测试桩） */ }
  const limit = Math.min(Math.max(Number(args.limit) || 3, 1), 3) // D4：单次 ≤3 KP
  const uncovered = (await moduleCtx.query(
    `SELECT kp.id, kp.title, kp.document_id AS documentId, kp.created_at
     FROM knowledge_points kp
     LEFT JOIN quiz_maker_questions q ON q.knowledge_point_id = kp.id
     WHERE q.id IS NULL
     ORDER BY kp.created_at
     LIMIT 60`
  )) || []
  const weak = (await moduleCtx.query(
    `SELECT kp.id, kp.title, kp.document_id AS documentId,
            COUNT(a.id) AS attempts,
            SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) AS correctCount
     FROM knowledge_points kp
     JOIN quiz_maker_questions q ON q.knowledge_point_id = kp.id
     LEFT JOIN quiz_maker_question_attempts a ON a.question_id = q.id
     WHERE q.status != 'retired'
     GROUP BY kp.id
     HAVING COUNT(a.id) >= 2 AND SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) * 100 < COUNT(a.id) * 60
     ORDER BY kp.created_at
     LIMIT 60`
  )) || []
  // 权威总数（COUNT 全量口径，列表查询仅取前 60 供选取——超 60 时 coverage 不失真）
  let uncoveredTotal = uncovered.length
  let weakTotal = weak.length
  try {
    const c1 = (await moduleCtx.query(
      `SELECT COUNT(*) AS n FROM knowledge_points kp
       LEFT JOIN quiz_maker_questions q ON q.knowledge_point_id = kp.id
       WHERE q.id IS NULL`
    )) || []
    if (c1[0] && c1[0].n != null) uncoveredTotal = Number(c1[0].n) || 0
  } catch { /* 保持列表口径 */ }
  try {
    const c2 = (await moduleCtx.query(
      `SELECT COUNT(*) AS n FROM (
         SELECT kp.id
         FROM knowledge_points kp
         JOIN quiz_maker_questions q ON q.knowledge_point_id = kp.id
         LEFT JOIN quiz_maker_question_attempts a ON a.question_id = q.id
         WHERE q.status != 'retired'
         GROUP BY kp.id
         HAVING COUNT(a.id) >= 2 AND SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) * 100 < COUNT(a.id) * 60
       )`
    )) || []
    if (c2[0] && c2[0].n != null) weakTotal = Number(c2[0].n) || 0
  } catch { /* 保持列表口径 */ }

  let docs = []
  try { docs = (await moduleCtx.getDocuments()) || [] } catch { docs = [] }
  const docById = new Map(docs.map((d) => [d.id, d]))

  let candidates = [
    ...uncovered.map((kp) => ({ ...kp, reason: 'uncovered' })),
    ...weak.map((kp) => ({ ...kp, reason: 'weak' })),
  ]
  // 画像信号层 S7（参考消费者·自狗粮，走公开资产通道）：内核画像 v2 的 priorityScore（单源派生，
  // 此处只取数）驱动补题域优先——薄弱/衰退域的知识点候选排前（sortByDomainPriority 稳定排序，
  // 同分保持 created_at 原序=确定性）；invokeAsset 失败/无数据 = 不排序（现状序逐字，不裸抛——
  // 降级语义）。域解析同款贡献口径（taxonomy_semantics.domain，未标引=未分类）；排序生效时
  // 返回带 profileDriven（expand_question_bank 任务书据此出画像依据行，生效可观测）
  let profileDriven = false
  try {
    const priority = caliber.buildDomainPriorityMap(await moduleCtx.invokeAsset('kernel/user-profile', 'getProfile', []))
    if (priority) {
      const docIds = [...new Set(candidates.map((kp) => kp.documentId).filter(Boolean).map(String))]
      const domainRows = docIds.length
        ? ((await moduleCtx.query(
            `SELECT ts.doc_id AS docId, COALESCE(NULLIF(ts.domain, ''), '未分类') AS domain
             FROM taxonomy_semantics ts WHERE ts.doc_id IN (${docIds.map(() => '?').join(',')})`,
            docIds
          )) || [])
        : []
      const domainsByDoc = new Map(domainRows.map((r) => [String(r.docId), String(r.domain)]))
      candidates = caliber.sortByDomainPriority(candidates, priority, (kp) => domainsByDoc.get(String(kp.documentId)) || '未分类')
      profileDriven = true
    }
  } catch { /* 画像通道不可用 = 现状序（降级语义，不裸抛） */ }
  const now = Date.now()
  const targets = []
  const skipped = []
  let skippedCooldown = 0
  let skippedNoMaterial = 0
  for (const kp of candidates) {
    if (targets.length >= limit) break
    // 7 天冷却（防重复触发；选中式记录——生成失败也冷却，宁缓勿轰炸）
    let lastAt = ''
    try { lastAt = String((await moduleCtx.storage.get('expand', 'kp:' + kp.id)) || '') } catch { lastAt = '' }
    if (lastAt && now - new Date(lastAt).getTime() < EXPAND_COOLDOWN_MS) {
      skippedCooldown++
      skipped.push({ kpId: kp.id, kpTitle: kp.title, reason: 'cooldown' })
      continue
    }
    // 材料支撑闸（H2）：宿主文档可读 + KP 标题命中正文或标题行
    const doc = docById.get(kp.documentId)
    if (!doc) { skippedNoMaterial++; skipped.push({ kpId: kp.id, kpTitle: kp.title, reason: '宿主文档不存在' }); continue }
    let content = ''
    try { content = (await moduleCtx.readFile(doc.filePath)) || '' } catch { content = '' }
    if (!content) { skippedNoMaterial++; skipped.push({ kpId: kp.id, kpTitle: kp.title, reason: '宿主文档不可读' }); continue }
    const nTitle = normText(kp.title)
    if (nTitle.length < 2) { skippedNoMaterial++; skipped.push({ kpId: kp.id, kpTitle: kp.title, reason: 'KP 标题过短' }); continue }
    const headings = [...content.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => normText(m[1]))
    const inBody = normText(content).includes(nTitle)
    const inHeading = headings.some((h) => h.length >= 2 && (h.includes(nTitle) || nTitle.includes(h)))
    if (!inBody && !inHeading) { skippedNoMaterial++; skipped.push({ kpId: kp.id, kpTitle: kp.title, reason: 'KP 标题未命中宿主文档（无材料支撑）' }); continue }
    // 分节取材：命中标题的 H2 节优先，否则取文首节（预算内）
    const rawSections = content.split(/^## /m).map((s) => s.trim()).filter((s) => s.length > 4)
    const hitSections = rawSections.filter((s) => normText(s).includes(nTitle))
    const picked = (hitSections.length > 0 ? hitSections : rawSections).slice(0, 4)
    const sections = []
    let budget = EXPAND_BUDGET
    for (let s of picked) {
      if (s.length > EXPAND_SECTION_MAX) s = s.slice(0, EXPAND_SECTION_MAX) + '…'
      if (budget - s.length <= 0) break
      budget -= s.length
      sections.push(s)
    }
    if (sections.length === 0) { skippedNoMaterial++; skipped.push({ kpId: kp.id, kpTitle: kp.title, reason: '可截取材料为空' }); continue }
    targets.push({
      kpId: kp.id,
      kpTitle: kp.title,
      documentId: kp.documentId,
      documentPath: doc.filePath,
      documentTitle: doc.title || '',
      sections,
      reason: kp.reason,
    })
  }
  if (args.mark !== false) {
    for (const t of targets) {
      try { await moduleCtx.storage.set('expand', 'kp:' + t.kpId, new Date().toISOString()) } catch { /* 冷却记录失败不阻塞 */ }
    }
  }
  return {
    coverage: { uncoveredTotal, weakTotal, selected: targets.length, skippedNoMaterial, skippedCooldown },
    targets,
    skipped: skipped.slice(0, 10),
    ...(profileDriven ? { profileDriven: true } : {}),
  }
}

/** 清除补题冷却（批次 A 探针可重入支撑，T10：写型探针必须可清理自身副作用）。
 *  冷却键只为「未覆盖+薄弱候选」而写——按同一候选全集逐键删除即可全覆盖 */
async function clearExpansionCooldown() {
  if (!moduleCtx) return { error: '练习未激活' }
  const kpLists = (await Promise.all([
    moduleCtx.query(`SELECT kp.id FROM knowledge_points kp LEFT JOIN quiz_maker_questions q ON q.knowledge_point_id = kp.id WHERE q.id IS NULL`),
    moduleCtx.query(`SELECT DISTINCT kp.id FROM knowledge_points kp JOIN quiz_maker_questions q ON q.knowledge_point_id = kp.id WHERE q.status != 'retired'`),
  ]).then(([a, b]) => [...a, ...b]).catch(() => [])) || []
  let cleared = 0
  for (const kp of kpLists) {
    try { await moduleCtx.storage.delete('expand', 'kp:' + kp.id); cleared++ } catch { /* 键不存在则忽略 */ }
  }
  return { message: `已清除 ${cleared} 个候选 KP 的补题冷却记录` }
}

/** 一键补题（批次 A 1-5）：agent_handoff 意图预填补题指令（复用 FR-124 到达即开工模式；
 *  PackPage handleActionResult 统一分发 ui 意图 → 编辑器停靠 + 新会话自动发送） */
async function pageExpandHandoff() {
  if (!moduleCtx) return { error: '练习未激活' }
  return {
    message: '已交给白泽补题（新会话将自动发送补题指令）',
    ui: {
      intent: 'agent_handoff',
      message: '请根据知识库未覆盖的知识点补题：调用 expand_question_bank 选取目标，按返回的任务书逐知识点委派「出题官」出题，最后用 generate_questions 入库（每题必带 knowledgePointTitle 与 documentId，sourceSnippet 逐字摘自任务书材料）。',
    },
  }
}

/** 按文档出题的前置查证（知识导航树叶「出题」图标，2026-10-22）：只回结构化事实，
 *  **零模型调用、零用户文案**——界面出词归内核词典（kernel-i18n 红线：插件不得新增中文 UI 串），
 *  草稿由渲染层用查证结果拼装。真正出题仍走白泽 →「出题官」→ generate_questions（接地+盲答双闸门）。
 *  返回：{ ok: true, documentId, documentTitle, existingCount } 或 { ok: false, code }。 */
async function authorQuestionsForDoc(documentPath) {
  if (!moduleCtx) return { ok: false, code: 'not-active' }
  const raw = String(documentPath || '').trim()
  if (!raw) return { ok: false, code: 'missing-path' }
  const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase()
  let doc = null
  try {
    const docs = (await moduleCtx.getDocuments()) || []
    doc = docs.find((d) => norm(d.filePath) === norm(raw)) || null
  } catch { doc = null }
  if (!doc) return { ok: false, code: 'doc-not-found' }
  // 已有题数如实披露（不阻止再出题：按文档补题/换题型/覆盖新知识点都是正常诉求）
  let existing = 0
  try {
    const rows = (await moduleCtx.query(
      `SELECT COUNT(*) AS n FROM quiz_maker_questions WHERE document_id = ? AND status != 'retired'`,
      [doc.id]
    )) || []
    existing = Number(rows[0] && rows[0].n) || 0
  } catch { existing = 0 }
  return { ok: true, documentId: String(doc.id), documentTitle: String(doc.title || raw), existingCount: existing }
}

/** nav.entry 行点击动作（payload.rowClick 契约，plugin:invoke 直调）：单题开练。
 *  出题序定论（与 startBankPractice 同序）：点击题为第 1 题，后续按 间隔重复调度序连练到期题
 *  （next_review_at 升序，最久到期优先；确定性出题，非随机——防背题由选项洗牌承担），
 *  排除点击题防重复、排除已下架题，连练至多 20 题。 */
async function practiceQuestion(questionId) {
  if (!moduleCtx) return { error: '练习未激活' }
  let first = null
  try {
    first = await fetchQuestionById(questionId)
  } catch {
    first = null
  }
  if (!first) {
    const all = (await caliber.getQuestions(moduleCtx.query, { limit: 500 })) || []
    first = all.find((q) => q.id === questionId) || null
  }
  if (!first) return { error: `未找到题目: ${questionId}` }
  let rest = []
  try { rest = (await fetchDueRows(19)).filter((q) => q.id !== first.id) } catch { rest = [] }
  let docs = []
  try { docs = (await moduleCtx.getDocuments()) || [] } catch { docs = [] }
  const docPathById = new Map(docs.map((d) => [d.id, d.filePath]))
  const questions = [first, ...rest].map((q) => toPracticeQuestion(q, docPathById))
  return {
    message: questions.length > 1
      ? `单题已就绪，后续按复习调度连练到期 ${rest.length} 题。`
      : '单题已就绪，开始练习。',
    ui: {
      intent: 'start_practice',
      questions,
      kind: 'bank',
      title: questions.length > 1 ? `单题开始 · 到期连练（共 ${questions.length} 题）` : '单题练习',
    },
  }
}

module.exports = {
  id: PLUGIN_ID,
  name: '练习',
  version: '0.54.1',

  // ---- 数据资产查询面（capability-asset-layering T6 叙事归属：内核底座经本插件目录暴露）----
  async listQuestions(args) {
    const filter = args && typeof args === 'object' ? args : {}
    let rows = (await caliber.getQuestions(moduleCtx.query, filter)) || []
    // order='created_asc'：建题序（听写句序=题创建序，listening-drill 句子载荷语义）
    if (filter.order === 'created_asc') rows = [...rows].reverse()
    return rows.slice(0, Math.min(Number(filter && filter.limit) || 200, 500))
  },
  async listDueQuestions(args) {
    const limit = Math.min(Number(args && args.limit) || 50, 200)
    const domain = args && typeof args.domain === 'string' ? args.domain : undefined
    return (await caliber.getQuestionsForReview(moduleCtx.query, limit, undefined, null, domain || undefined)) || []
  },

  /** 域内薄弱文档清单（画像粒度下钻 2026-11-13，评审缺口 3——指挥落到具体对象）：
   *  薄弱口径单源=caliber.getWeakDocs（原子口径 kernel 移植），域过滤同款 join；
   *  行补 filePath（看原文/即时出题动作参数，getDocuments 单源）；消费方=画像 Tab
   *  薄弱明细子页（quizCap 门控通道，与行动路由同款）。domain 缺失=空数组降级不裸抛。 */
  async listWeakDocsByDomain(args) {
    const domain = args && typeof args.domain === 'string' ? args.domain.trim() : ''
    if (!moduleCtx || !domain) return []
    let weak = []
    try {
      weak = (await caliber.getWeakDocs(moduleCtx.query, 20, domain)) || []
    } catch {
      weak = []
    }
    if (weak.length === 0) return []
    let docs = []
    try { docs = (await moduleCtx.getDocuments()) || [] } catch { docs = [] }
    const pathById = new Map(docs.map((d) => [d.id, d.filePath]))
    return weak.map((w) => ({ ...w, filePath: pathById.get(w.id) || undefined }))
  },

  /** 域级到期开练（画像行动路由 2026-11-13，评审产出「信号到动作最后一米」）：画像 Tab
   *  下一步优先行级动作入口——域过滤到期队列（caliber 单点）→ toPracticeQuestion 单源转换
   *  → start_practice 意图（与 startBankPractice 同构；覆盖守卫/补位路由由意图分发器既有
   *  链路承载，零新代码）。无到期=轻提示引导出题，不造空会话。 */
  async startDomainDuePractice(args) {
    const domain = args && typeof args.domain === 'string' ? args.domain.trim() : ''
    if (!domain) return { error: '缺少域参数' }
    if (!moduleCtx) return { error: '练习未激活' }
    const missing = await qstore.storeMissingNotice(moduleCtx)
    if (missing) return { error: missing }
    let due = []
    try {
      due = (await caliber.getQuestionsForReview(moduleCtx.query, 20, undefined, null, domain)) || []
    } catch {
      due = []
    }
    if (due.length === 0) {
      return { message: `「${domain}」暂无到期题目——在练习页对该域文档出题后，即可按域开练。` }
    }
    let docs = []
    try { docs = (await moduleCtx.getDocuments()) || [] } catch { docs = [] }
    const docPathById = new Map(docs.map((d) => [d.id, d.filePath]))
    const questions = due.map((q) => toPracticeQuestion(q, docPathById))
    return {
      message: `已就绪 ${questions.length} 道「${domain}」到期题，开练。`,
      // 回流归因（画像回流验证管道 2026-11-13）：source 随意图→会话→作答落 practice_source 列，
      // 效果对比口径 getPracticeSourceEffect 单点（常量 PRACTICE_SOURCE_PROFILE 同源）
      ui: { intent: 'start_practice', questions, kind: 'due', scope: domain, title: `${domain} · 今日复习（${questions.length} 题）`, source: 'profile-domain' },
    }
  },

  /** 画像回流效果口径（评审缺口 2）：practice_source 分组聚合，消费方=study_coach 第⑦段 */
  async getPracticeSourceEffect() {
    if (!moduleCtx) return []
    try {
      return (await caliber.getPracticeSourceEffect(moduleCtx.query)) || []
    } catch {
      return []
    }
  },

  // ---- 题域写门（P3 2026-10-14 设立，B1 片 2 2026-10-15 起自持实现）：非属主消费方经
  //  invokeAsset('quiz-maker/questions', '<方法>', [args])，consumes 声明即授权。
  //  实现归属变更：宿主属主 ctx 单点（随属主块退役）→ 本插件自店写（lib/question-store，
  //  ctx.store.exec + 插件侧日配额/校验语义不变；日配额 B4.6 2026-10-15 用户拍板起暂不设限，
  //  拦截结构与 KV 计次台账保留待配额机制完善）；资产契约面（方法名/参数/返回形状/错误码）
  //  不变——listening-drill/mistake-analyzer/interviewer/question-radar 四消费方零改动。----
  /** 题目入库（题目入库唯一资产写门；listening-drill/interviewer 等出题方消费） */
  async insertQuestion(args) {
    if (!moduleCtx || !moduleCtx.store) {
      return { id: '', created: false, duplicate: false, reason: '题域写面不可用（自持店表未就绪）' }
    }
    return qstore.insertQuestion(moduleCtx, args)
  },
  /** 文档整理合并后的题库重绑（唯一调用方=主进程文档整理服务；同题退役不物理删——
   *  作答流水仍挂在源题 id 上，删题会丢学习轨迹）。返回 {rebound, deduped, reviewRows, attemptRows} */
  async rebindQuestions(args) {
    if (!moduleCtx || !moduleCtx.store) {
      return { rebound: 0, deduped: 0, reviewRows: 0, attemptRows: 0, error: '题域写面不可用（自持店表未就绪）' }
    }
    return qstore.rebindQuestions(moduleCtx, args)
  },
  /** 逐题重绑（合并撤销专用）：撤销按来源文档逐题回迁，禁按文档批量重绑 */
  async rebindQuestionIds(args) {
    if (!moduleCtx || !moduleCtx.store) return { rebound: 0, error: '题域写面不可用（自持店表未就绪）' }
    return qstore.rebindQuestionIds(moduleCtx, args)
  },
  /** 退回题目（差评题退出复习队列；mistake-analyzer retire_question 消费） */
  async retireQuestion(args) {
    const questionId = String(args && args.questionId || '')
    if (!questionId) return { error: '缺少 questionId' }
    if (!moduleCtx || !moduleCtx.store) return { error: '题域写面不可用（自持店表未就绪）' }
    await qstore.retireQuestion(moduleCtx, questionId)
    return { ok: true }
  },
  /** 用户纠错/评价回流（分型处置；mistake-analyzer retire_question 消费） */
  async flagQuestionFeedback(args) {
    if (!moduleCtx || !moduleCtx.store) {
      return { error: '题域写面不可用（自持店表未就绪）' }
    }
    return qstore.flagQuestionFeedback(moduleCtx, args)
  },
  /** 按出题者清理退役题的反馈行（question-radar 探针收尾清场消费） */
  async purgeRetiredQuestionFeedback(args) {
    const generator = String(args && args.generator || '')
    if (!moduleCtx || !moduleCtx.store) return { purged: 0, error: '题域写面不可用（自持店表未就绪）' }
    const n = await qstore.purgeRetiredQuestionFeedback(moduleCtx, generator)
    return { purged: Number(n) || 0 }
  },

  /**
   * 学习统计聚合资产（平台化计划 P2：统计口径单一实现铁律——消费方全部经本资产取数，
   * 禁自拼 SQL 直读题域表）。节化取数：args.sections 声明所需节，缺省最小集。
   * 双轨期实现语义：ctx 学习方法转发（kernel 单一实现不变）+ 域属主过渡授裸 SQL
   * （题域残表仍内核物理，各消费方原查询 verbatim 迁入；残表迁店后收进自店读）。
   * 逐节独立降级：单节失败置空不拖垮整资产（消费方按空降级，行为同各自原 try/catch）。
   */
  async getStudyStats(args = {}) {
    const a = args && typeof args === 'object' ? args : {}
    const ALL = ['summary', 'dueBreakdown', 'dueQueue', 'relearnQueue', 'debtStats', 'weakDocs', 'streak', 'docStats', 'attemptsByDay', 'firstTaggedDay', 'dueFroms', 'docAccuracy', 'byGenerator', 'bankQuality', 'dueHistogram', 'wrongAttempts', 'attempts', 'clearedCount', 'docMistakes', 'gateStats', 'uncoveredKps', 'weakKps', 'effectRows', 'weakDomains', 'kpQuestionCount', 'retentionSeries', 'masteryByKp', 'domainHeatmap', 'plannerPlan', 'conceptMemory', 'mistakeAttribution']
    const sections = Array.isArray(a.sections) && a.sections.length ? a.sections : ['summary', 'dueBreakdown', 'streak']
    const want = new Set(sections.filter((k) => ALL.includes(k)))
    const out = { generatedAt: new Date().toISOString() }
    const clamp = (v, lo, hi, dflt) => { const n = Number(v); return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), lo), hi) : dflt }
    const q1 = async (sql, params) => { try { return ((await moduleCtx.query(sql, params)) || []) } catch { return [] } }

    if (want.has('summary')) {
      try { out.summary = (await caliber.getStudySummary(moduleCtx.query, a.repoId ? { repoId: a.repoId } : undefined)) || null } catch { out.summary = null }
    }
    if (want.has('dueBreakdown')) {
      try { out.dueBreakdown = (await caliber.getDueBreakdown(moduleCtx.query)) || null } catch { out.dueBreakdown = null }
    }
    if (want.has('dueQueue')) {
      // 今日集取数（study-coach 决策内核消费）：到期文档队列（id/标题/到期时刻/正确率，到期升序）
      try { out.dueQueue = (await caliber.getDueQueue(moduleCtx.query, clamp(a.limit, 1, 200, 50))) || [] } catch { out.dueQueue = [] }
    }
    if (want.has('relearnQueue')) {
      // 重学清单队列（B2 债→雾，study-coach 重温区消费）：>14 天未清偿文档，最久未清偿在前
      try { out.relearnQueue = (await caliber.getRelearnQueue(moduleCtx.query, clamp(a.limit, 1, 100, 20))) || [] } catch { out.relearnQueue = [] }
    }
    if (want.has('debtStats')) {
      // 清偿保险丝容量口径（rhythm-config 资产化 2026-10-14：近 7 天作答行数+日均，供 study-reminder 合成保险丝）
      try { out.debtStats = (await caliber.getPracticeDebtStats(moduleCtx.query)) || null } catch { out.debtStats = null }
    }
    if (want.has('weakDocs')) {
      try { out.weakDocs = (await caliber.getWeakDocs(moduleCtx.query, clamp(a.weakLimit, 1, 20, 5))) || [] } catch { out.weakDocs = [] }
    }
    if (want.has('streak')) {
      try { out.streak = (await caliber.getStreak(moduleCtx.query)) || null } catch { out.streak = null }
    }
    if (want.has('docStats')) {
      try { out.docStats = (await caliber.getDocStats(moduleCtx.query, a.docFilter && typeof a.docFilter === 'object' ? a.docFilter : {})) || [] } catch { out.docStats = [] }
    }
    if (want.has('attemptsByDay')) {
      // 日作答+日清偿（study-analytics loadStreakInputs 原查询 verbatim 迁入）
      out.attemptsByDay = await q1(
        `SELECT DATE(answered_at, 'localtime') AS day,
                COUNT(DISTINCT document_id) AS n,
                COUNT(DISTINCT CASE WHEN was_due = 1 THEN document_id END) AS cleared
         FROM learning_attempts GROUP BY day`
      )
    }
    if (want.has('firstTaggedDay')) {
      const rows = await q1(`SELECT DATE(MIN(answered_at), 'localtime') AS day FROM learning_attempts WHERE was_due IS NOT NULL`)
      out.firstTaggedDay = (rows[0] && rows[0].day && String(rows[0].day)) || null
    }
    if (want.has('dueFroms')) {
      // 全文档到期起点（study-analytics loadStreakInputs 原查询 verbatim 迁入；
      // 复习态在自店表 quiz_maker_doc_review（P1c 摘列），行缺省 = 从未练习 → created_at 即到期）
      out.dueFroms = await q1(
        `SELECT COALESCE(NULLIF(dr.next_review_at, ''), d.created_at) AS dueFrom
         FROM documents d LEFT JOIN quiz_maker_doc_review dr ON dr.doc_id = d.id`
      )
    }
    if (want.has('docAccuracy')) {
      // 题均正确率薄弱文档（link-tagger weakDocTitles 原查询 verbatim 迁入）
      out.docAccuracy = await q1(
        `SELECT DISTINCT d.title AS title FROM quiz_maker_questions q
         JOIN documents d ON q.document_id = d.id
         WHERE q.status = 'confirmed' AND (
           SELECT AVG(CASE WHEN a.correct = 1 THEN 100.0 ELSE 0 END)
           FROM quiz_maker_question_attempts a WHERE a.question_id = q.id
         ) < 60 LIMIT ${clamp(a.docAccuracyLimit, 1, 50, 8)}`
      )
    }
    if (want.has('byGenerator')) {
      // 生成器署名统计（question-radar healthByGenerator 原查询 verbatim 迁入：题数/有效差评/验证占比）
      const rows = await q1(
        `SELECT COALESCE(NULLIF(q.generator, ''), '未署名') AS generator,
                COUNT(DISTINCT q.id) AS total,
                SUM(CASE WHEN q.status != 'retired' THEN 1 ELSE 0 END) AS active,
                SUM(CASE WHEN q.verified = 1 THEN 1 ELSE 0 END) AS verified
         FROM quiz_maker_questions q GROUP BY COALESCE(NULLIF(q.generator, ''), '未署名')`
      )
      const fb = await q1(
        `SELECT COALESCE(NULLIF(q.generator, ''), '未署名') AS generator, f.kind, COUNT(*) AS n
         FROM quiz_maker_question_feedback f LEFT JOIN quiz_maker_questions q ON q.id = f.question_id
         GROUP BY COALESCE(NULLIF(q.generator, ''), '未署名'), f.kind`
      )
      const fbByGen = new Map()
      for (const r of fb) {
        const g = fbByGen.get(r.generator) || { bad: 0, good: 0, wrong: 0 }
        if (r.kind === 'bad_question') g.bad += Number(r.n) || 0
        if (r.kind === 'good_question') g.good += Number(r.n) || 0
        if (r.kind === 'wrong_answer') g.wrong += Number(r.n) || 0
        fbByGen.set(r.generator, g)
      }
      out.byGenerator = rows.map((r) => ({ ...r, ...(fbByGen.get(r.generator) || { bad: 0, good: 0, wrong: 0 }) }))
    }
    if (want.has('bankQuality')) {
      // 题库质量计数（question-radar 自检原查询 verbatim 迁入：验证/死题/探针反馈/过期调度）
      const one = async (sql) => { const rows = await q1(sql); return rows[0] || {} }
      out.bankQuality = {
        verified: await one(`SELECT COUNT(*) total, SUM(CASE WHEN verified=1 THEN 1 ELSE 0 END) v FROM quiz_maker_questions WHERE status!='retired'`),
        dead: await one(`SELECT COUNT(*) total, SUM(CASE WHEN NOT EXISTS(SELECT 1 FROM quiz_maker_question_attempts a WHERE a.question_id=q.id) AND NOT EXISTS(SELECT 1 FROM learning_attempts pa WHERE json_extract(pa.question_snapshot,'$.id')=q.id) THEN 1 ELSE 0 END) dead FROM quiz_maker_questions q WHERE q.status='confirmed'`),
        probe: await one(`SELECT COUNT(*) n FROM quiz_maker_question_feedback f JOIN quiz_maker_questions q ON q.id=f.question_id WHERE q.generator='题源雷达' AND q.status='retired'`),
        stale: await one(`SELECT COUNT(*) n FROM quiz_maker_questions WHERE status!='retired' AND next_review_at IS NOT NULL AND next_review_at < datetime('now','-7 day')`),
      }
    }
    if (want.has('dueHistogram')) {
      // 7 日到期热力（mistake-analyzer getForgetHeatmap 原查询 verbatim 迁入）
      out.dueHistogram = await q1(
        `SELECT date(next_review_at) AS day, COUNT(*) AS dueCount,
                SUM(CASE WHEN EXISTS (SELECT 1 FROM quiz_maker_question_attempts qa WHERE qa.question_id = q.id AND qa.correct = 0) THEN 1 ELSE 0 END) AS wrongCount
         FROM quiz_maker_questions q
         WHERE status = 'confirmed' AND next_review_at IS NOT NULL
           AND next_review_at <= date('now', '+7 days')
         GROUP BY day ORDER BY day`
      )
    }
    if (want.has('wrongAttempts')) {
      // 错题作答流水（mistake-analyzer 原查询 verbatim 迁入，JOIN 版为另一查询的超集）
      out.wrongAttempts = await q1(
        `SELECT qa.question_id AS questionId, qa.reaction_ms AS reactionMs, qa.answered_at AS answeredAt,
                q.knowledge_point_id AS knowledgePointId, q.status
         FROM quiz_maker_question_attempts qa JOIN quiz_maker_questions q ON q.id = qa.question_id
         WHERE qa.correct = 0 ORDER BY qa.answered_at DESC LIMIT ${clamp(a.wrongLimit, 1, 200, 50)}`
      )
    }
    if (want.has('attempts')) {
      // 作答快照行（listening-drill 听写错词回放原查询 verbatim 迁入；documentIds 必填防全表）
      const ids = Array.isArray(a.documentIds) ? a.documentIds.map(String).filter(Boolean).slice(0, 200) : []
      out.attempts = ids.length === 0 ? [] : await q1(
        `SELECT document_id AS docId, question_snapshot AS snap, correct, response_text AS response
         FROM learning_attempts WHERE question_type = ? AND document_id IN (${ids.map(() => '?').join(',')}) ORDER BY rowid`,
        [String(a.type || ''), ...ids]
      )
    }
    if (want.has('clearedCount')) {
      // 累计清偿文档数（study-analytics loadClearedCount 原查询 verbatim 迁入：
      // 全表去重口径——同一文档跨天多次清偿只计一次）
      const rows = await q1(`SELECT COUNT(DISTINCT document_id) AS n FROM learning_attempts WHERE was_due = 1`)
      out.clearedCount = Number(rows[0]?.n) || 0
    }
    if (want.has('docMistakes')) {
      // 文档错题回看（study-analytics pageDocMistakes 原查询 verbatim 迁入；
      // documentId 必填，自包含快照不依赖题库）
      const docId = String(a.documentId || '')
      out.docMistakes = docId ? await q1(
        `SELECT question_snapshot AS questionSnapshot, answered_at AS answeredAt
         FROM learning_attempts WHERE document_id = ? AND correct = 0
         ORDER BY answered_at DESC LIMIT 20`,
        [docId]
      ) : []
    }
    if (want.has('gateStats')) {
      // 停采闸 30 天窗统计（question-radar gateStats 原查询 verbatim 迁入）
      out.gateStats = await q1(
        `SELECT COALESCE(NULLIF(q.generator,''),'未署名') AS generator, f.kind, COUNT(*) AS n
         FROM quiz_maker_question_feedback f JOIN quiz_maker_questions q ON q.id = f.question_id
         WHERE f.created_at >= datetime('now','-30 day') AND q.status != 'retired'
         GROUP BY COALESCE(NULLIF(q.generator,''),'未署名'), f.kind`
      )
    }
    if (want.has('uncoveredKps')) {
      // 未覆盖知识点（question-radar 选源原查询 verbatim 迁入：无题 KP 升序）
      out.uncoveredKps = await q1(
        `SELECT kp.id, kp.title, kp.document_id AS documentId
         FROM knowledge_points kp
         LEFT JOIN quiz_maker_questions q ON q.knowledge_point_id = kp.id
         WHERE q.id IS NULL
         ORDER BY kp.created_at LIMIT 60`
      )
    }
    if (want.has('weakKps')) {
      // 30 天薄弱知识点（question-radar 选源原查询 verbatim 迁入：作答事实源 practice_attempts 快照关联）
      out.weakKps = await q1(
        `SELECT DISTINCT kp.id, kp.title, kp.document_id AS documentId
         FROM knowledge_points kp
         JOIN quiz_maker_questions q ON q.knowledge_point_id = kp.id
         JOIN learning_attempts a ON json_extract(a.question_snapshot, '$.id') = q.id
         WHERE q.status != 'retired'
           AND a.answered_at >= datetime('now', '-30 day')
         GROUP BY kp.id
         HAVING COUNT(a.id) >= 2 AND SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) * 100 < COUNT(a.id) * 60
         ORDER BY kp.created_at LIMIT 60`
      )
    }
    if (want.has('effectRows')) {
      // 30 天效果分析行（question-radar radar-effect 原查询 verbatim 迁入）
      out.effectRows = await q1(
        `SELECT kp.id AS kpid, COALESCE(NULLIF(q.generator,''),'未署名') AS gen, a.correct, a.answered_at FROM knowledge_points kp JOIN quiz_maker_questions q ON q.knowledge_point_id=kp.id JOIN learning_attempts a ON json_extract(a.question_snapshot,'$.id')=q.id WHERE q.status!='retired' AND a.answered_at>=datetime('now','-30 day') ORDER BY a.answered_at`
      )
    }
    if (want.has('weakDomains')) {
      // 30 天薄弱域分布（question-radar 报告原查询 verbatim 迁入）
      out.weakDomains = await q1(
        `SELECT COALESCE(NULLIF(ts.domain,''),'(未标引)') AS domain, COUNT(*) AS weakKps FROM (SELECT kp.id, kp.document_id FROM knowledge_points kp JOIN quiz_maker_questions q ON q.knowledge_point_id=kp.id JOIN learning_attempts a ON json_extract(a.question_snapshot,'$.id')=q.id WHERE q.status!='retired' AND a.answered_at>=datetime('now','-30 day') GROUP BY kp.id HAVING COUNT(a.id)>=2 AND SUM(CASE WHEN a.correct=1 THEN 1 ELSE 0 END)*100<COUNT(a.id)*60) w LEFT JOIN taxonomy_semantics ts ON ts.doc_id=w.document_id GROUP BY COALESCE(NULLIF(ts.domain,''),'(未标引)') ORDER BY weakKps DESC LIMIT 6`
      )
    }
    if (want.has('kpQuestionCount')) {
      // KP 在库题数回查（question-radar 报告原查询 verbatim 迁入；kpIds 必填防全表）
      const kpIds = Array.isArray(a.kpIds) ? a.kpIds.map(String).filter(Boolean).slice(0, 500) : []
      out.kpQuestionCount = kpIds.length === 0 ? [] : await q1(
        `SELECT COUNT(DISTINCT knowledge_point_id) AS n FROM quiz_maker_questions WHERE status!='retired' AND knowledge_point_id IN (${kpIds.map(() => '?').join(',')})`,
        kpIds
      )
    }
    if (want.has('retentionSeries')) {
      // 复习分析 B3-1（pro-narrative-v2 P1）：到期作答周桶正确率 + 文档级 SM-2 状态与保持预估曲线
      try { out.retentionSeries = (await caliber.getRetentionSeries(moduleCtx.query, { weeks: a.weeks })) || null } catch { out.retentionSeries = null }
    }
    if (want.has('masteryByKp')) {
      // KP 掌握度（v1 落 KP 级——B3 起概念级聚合见 conceptMemory 节，D4 派生读模型）
      try { out.masteryByKp = (await caliber.getMasteryByKp(moduleCtx.query, { limit: a.masteryLimit })) || [] } catch { out.masteryByKp = [] }
    }
    if (want.has('conceptMemory')) {
      // 概念级记忆聚合（B3，D4 拍板=派生读模型零迁移）：快照×kp_concepts 直聚
      // 正确率/作答数/最近练习/SM-2 均值，薄弱概念在前（study-coach Top3 消费）
      try { out.conceptMemory = (await caliber.getConceptMemory(moduleCtx.query, { limit: a.conceptLimit })) || [] } catch { out.conceptMemory = [] }
    }
    if (want.has('mistakeAttribution')) {
      // 文档维度错因归因（B5 归因改写策略取数节）：三分类表驱动，dominant 供 today-plan 改写排序
      try { out.mistakeAttribution = (await caliber.getMistakeAttribution(moduleCtx.query, { days: a.attributionDays })) || [] } catch { out.mistakeAttribution = [] }
    }
    if (want.has('domainHeatmap')) {
      // 域热力行（weakDomains 同源 join 链补 attempts/accuracy 维）
      try { out.domainHeatmap = (await caliber.getDomainHeatmap(moduleCtx.query, { days: a.heatDays })) || [] } catch { out.domainHeatmap = [] }
    }
    if (want.has('plannerPlan')) {
      // 考前规划器：到期地平线 + 容量（debtStats 同源）+ examDate（调用方经 rhythm-config 资产门取，单源禁双份）
      try {
        const horizon = (await caliber.getDueHorizon(moduleCtx.query, a.plannerHorizon)) || []
        const debt = (await caliber.getPracticeDebtStats(moduleCtx.query)) || {}
        out.plannerPlan = caliber.buildPlannerPlan({ examDate: a.examDate, dueByDay: horizon, dailyAvg: debt.dailyAvg })
      } catch { out.plannerPlan = { active: false } }
    }
    return out
  },
  /**
   * 画像贡献资产（画像迁移计划 D6 反转 P2 贡献机制 v1 → 画像信号层 S2 契约 v2 一次成型定稿）：
   * 内核 LearnerProfileService 经资产目录识别本资产（manifest profileContribution: true）并
   * 聚合——替代内核经视图别名直读练习表。契约 v2：输出
   * Array<{ domain, attempts7d, attempts30d, weakCount, accuracy30d }>，domain 对齐
   * taxonomy_semantics.domain（未标引落「未分类」）；accuracy30d=近 30 天正确率（0-100，
   * 与 attempts30d 同窗口同源聚合一查询；窗口无作答=null 能力未知，绝不报 0 全错——
   * 认识论边界）；口径与原内核直读 SQL 逐字同源（表名自店），供方查询失败=输出空数组
   * （贡献分量如实归零，不裸抛——内核侧按契约行卫校验）。
   */
  async getProfileContribution() {
    const now = new Date()
    const d7 = new Date(now.getTime() - 7 * 86400000).toISOString()
    const d30 = new Date(now.getTime() - 30 * 86400000).toISOString()
    const DOM = `COALESCE(NULLIF(ts.domain, ''), '未分类')`
    const q1 = async (sql, params) => { try { return ((await moduleCtx.query(sql, params)) || []) } catch { return [] } }
    const attemptRows = await q1(
      `SELECT ${DOM} AS domain,
              SUM(CASE WHEN pa.answered_at >= ? THEN 1 ELSE 0 END) AS attempts7d,
              COUNT(*) AS attempts30d,
              SUM(CASE WHEN pa.correct = 1 THEN 1 ELSE 0 END) AS correct30d
       FROM learning_attempts pa
       JOIN documents d ON d.id = pa.document_id
       LEFT JOIN taxonomy_semantics ts ON ts.doc_id = d.id
       WHERE pa.answered_at >= ?
       GROUP BY domain`, [d7, d30])
    const weakRows = await q1(
      `SELECT domain, COUNT(*) AS weakCount
       FROM (
         SELECT kp.id, ${DOM} AS domain
         FROM knowledge_points kp
         JOIN quiz_maker_questions q ON q.knowledge_point_id = kp.id
         LEFT JOIN quiz_maker_question_attempts a ON a.question_id = q.id
         JOIN documents d ON d.id = kp.document_id
         LEFT JOIN taxonomy_semantics ts ON ts.doc_id = d.id
         WHERE q.status != 'retired'
         GROUP BY kp.id
         HAVING COUNT(a.id) >= 2 AND SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) * 100 < COUNT(a.id) * 60
       ) GROUP BY domain`)
    const weakBy = new Map(weakRows.map((r) => [String(r.domain), Number(r.weakCount) || 0]))
    const attBy = new Map(attemptRows.map((r) => [String(r.domain), r]))
    const domains = new Set([...attBy.keys(), ...weakBy.keys()])
    return [...domains].map((domain) => {
      const att = attBy.get(domain) || {}
      const attempts30d = Number(att.attempts30d) || 0
      // 正确率口径同 lib/learning-caliber.js accuracy30（整数 0-100）；仅 weakRows 命中的域（窗口无作答）=null
      const accuracy30d = attempts30d > 0 ? Math.round(((Number(att.correct30d) || 0) / attempts30d) * 100) : null
      return {
        domain,
        attempts7d: Number(att.attempts7d) || 0,
        attempts30d,
        weakCount: weakBy.get(domain) || 0,
        accuracy30d,
      }
    })
  },

  description: '内化阶段：出题官角色（LLM 深度出题，接地校验+盲答验证双闸门）+ 确定性即时挖空题，入库立即开练（作答双轨记账）+ 题库页（题库浏览/复习/导出/恢复）',

  activate(context) {
    moduleCtx = context
    // 学习闭环工具注册（迁移自 baize 内核）：api 注入同插件引擎直调（同插件自重入禁经互调通道——ADR-201 §4）
    registerPracticeTools(context, { practiceInstant, selectExpansionTargets })
    registerLearningTools(context)
    registerLearningCoachTools(context)
    // generate_quiz（LLM 深度出题入口，2026-09-18 v2）：按 H2 分节喂料（替代原"前 3000 字符"截断），
    // 携带知识点锚点与薄弱点信号（个性化：哪里弱出哪里），并指引主 agent 委派「出题官」专家出题。
    // 出题官经 agent.preset 贡献声明（本插件 manifest），透明默认生效——用户无需选择角色。
    context.registerAgentTool(
      {
        name: 'generate_quiz',
        // P3-1 注册即声明（exposure/rationale 与 tool-exposure.js 基线快照同值——改基线=评审可见）
        exposure: 'read-only',
        rationale: '纯读：读文档分节喂料 + 知识点锚点 + 薄弱信号查询，返回出题任务书（LLM 推理在调用方 agent，本工具零写零外联）',
        description: '读取知识库文档并把内容结构化返回给 Agent（LLM）：按 H2 分节提供原文材料 + 知识点锚点 + 薄弱点信号，并给出出题任务书。应优先把材料委派给「出题官」专家出题——launch_subagent(tasks=[{label:"quiz",type:"preset",preset:"出题官",task:"<下方任务书与材料>"}])，任务文本必须放进 tasks[0].task；出题官不可用时你按任务书直接出题。题目生成后调用 generate_questions（generator=出题官，questions 传题目数组不要字符串化，过接地校验+盲答验证双闸门，入库进间隔重复复习闭环并开启做题会话）。需要高质量深度出题时使用；快速热身挖空可经 start_practice_session 指定文档（即时挖空引擎）。',
        parameters: {
          type: 'object',
          properties: {
            topic: { type: 'string', description: '主题关键词，用于筛选文档' },
            count: { type: 'number', description: '期望题数（可选；不传则按材料规模自定：短文档 3–4 / 中等 5–8 / 长文档 8–15）' }
          }
        }
      },
      async (args) => {
        const docs = (await context.getDocuments()) || []
        const keyword = String(args.topic || '').toLowerCase()
        const matched = docs
          .filter((d) => !keyword || String(d.title || '').toLowerCase().includes(keyword) || String(d.filePath || '').toLowerCase().includes(keyword))
          .slice(0, 3)
        if (matched.length === 0) return { output: '', error: `没有找到与「${args.topic || '任何主题'}」相关的文档` }

        // 分节喂料：按 H2 切节，每节独立成材料块（替代 3000 字符一刀截断——尾半篇内容此前从不可考）
        const SECTION_MAX = 2400
        let materialBudget = 12000
        const documents = []
        for (const d of matched) {
          if (materialBudget <= 0) break
          let content = ''
          try { content = (await context.readFile(d.filePath)) || '' } catch { content = '' }
          if (!content) continue
          const sections = content
            .split(/^## /m)
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => (s.length > SECTION_MAX ? s.slice(0, SECTION_MAX) + '…' : s))
          const kept = []
          for (const s of sections) {
            if (materialBudget - s.length <= 0) break
            materialBudget -= s.length
            kept.push(s)
          }
          // 知识点锚点（已提取的知识点优先作为考点锚）
          let knowledgePoints = []
          try { knowledgePoints = ((await context.getKnowledgePoints(d.id)) || []).map((k) => k.title).filter(Boolean).slice(0, 10) } catch { knowledgePoints = [] }
          documents.push({ documentId: d.id, documentPath: d.filePath, title: d.title, sections: kept, knowledgePoints })
        }
        if (documents.length === 0) return { output: '', error: '所选文档内容均不可读' }

        // 薄弱点信号（个性化出题：学习档案同口径——正确率<60% 且作答 ≥2 次）
        const weakPoints = []
        try {
          const rows = (await context.query(
            `SELECT q.id, q.question, q.document_id AS documentId, d.title AS documentTitle,
                    COUNT(a.id) AS attempts,
                    COALESCE(SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END), 0) AS correctCount
             FROM quiz_maker_questions q
             LEFT JOIN documents d ON d.id = q.document_id
             LEFT JOIN quiz_maker_question_attempts a ON a.question_id = q.id
             WHERE q.status != 'retired' AND d.id IN (${documents.map(() => '?').join(',')})
             GROUP BY q.id HAVING attempts >= 2 AND correctCount * 100 < attempts * 60
             LIMIT 5`,
            documents.map((d) => d.documentId)
          )) || []
          for (const r of rows) {
            weakPoints.push({ documentTitle: r.documentTitle || '', question: String(r.question || '').slice(0, 60) })
          }
        } catch { /* 薄弱点信号缺失不阻塞出题 */ }

        // 题数自适应（2026-11-30）：调用方未显式给 count 时按材料规模自定——
        // 短文档（<1500 字或知识点 <3）3–4 题；中等（1500–5000 字或 3–6 知识点）5–8 题；
        // 长文档（>6 知识点）8–15 题。此前缺省恒 5 题会覆盖调用方任务书里的自适应要求。
        const materialChars = documents.reduce((n, d) => n + (Array.isArray(d.sections) ? d.sections.reduce((m, s) => m + String(s || '').length, 0) : 0), 0)
        const kpCount = documents.reduce((n, d) => n + (Array.isArray(d.knowledgePoints) ? d.knowledgePoints.length : 0), 0)
        const autoCount = kpCount > 6 || materialChars > 5000 ? 10
          : (kpCount >= 3 || materialChars >= 1500 ? 6 : 3)
        const sizeLabel = kpCount > 6 || materialChars > 5000 ? '长文档'
          : (kpCount >= 3 || materialChars >= 1500 ? '中等' : '短文档')
        const countGiven = Number(args.count) > 0
        const wantCount = countGiven ? Math.min(Math.max(Number(args.count), 1), 15) : autoCount

        const brief = [
          countGiven
            ? `出题任务书（共 ${wantCount} 题）：`
            : `出题任务书（题数由材料定：本篇按「${sizeLabel}」判档，约 ${materialChars} 字、${kpCount} 个知识点 → 建议 ${wantCount} 题；可在区间内微调）：`,
          '1. 答案先行：每题先从材料摘出唯一可考要点作为答案，再针对它构造题干；',
          '2. sourceSnippet 逐字摘自材料，禁止改写/拼凑（落库时有接地校验，不符即拒收）；',
          '3. 题型覆盖至少 3 种（单选/多选/判断/排序/短答），禁止全部为挖空填空——按知识性质选型：定义/事实→单选或判断，辨析/多要点→多选，流程步骤→排序，综合理解→短答；每题尽量提供 knowledgePointTitle（优先用材料中的知识点锚点）；',
          weakPoints.length > 0 ? `4. 薄弱点加权：以下薄弱题对应的知识点至少出 ${Math.ceil(wantCount * 0.4)} 题——${weakPoints.map((w) => `《${w.documentTitle}》${w.question}…`).join('；')}` : '4. 无薄弱点信号，按材料均衡出题；',
          '5. 选择题干扰项取同概念域/常见误解，长度相近，正确答案位置随机分布；',
          '6. 生成后调用 generate_questions（generator=出题官）入库进间隔重复复习闭环并开启做题会话，拒收题目按原因修正后至多补生成一轮。',
          countGiven ? '' : '7. 题量与理由一并说明（如「本篇 4 个知识点、约 2600 字 → 6 题」）。',
        ].filter(Boolean).join('\n')

        return {
          output: [
            `已读取 ${documents.length} 篇文档（分节材料 + ${documents.reduce((n, d) => n + d.knowledgePoints.length, 0)} 个知识点锚点）。`,
            '请优先委派「出题官」专家出题：launch_subagent(tasks=[{label:"quiz",type:"preset",preset:"出题官",task:"下方任务书与材料"}])；出题官不可用则你按任务书直接出题。最后调用 generate_questions(questions=[...]) 入库并开练。',
            brief,
          ].join('\n\n'),
          result: { instructions: brief, documents, weakPoints }
        }
      }
    )
  },

  deactivate() {},

  practiceInstant,
  authorQuestionsForDoc,

  pageQuestionBank,
  locateSourceDoc,
  pageMistakeAttribution,
  startConceptPractice,
  startBankPractice,
  walkQuiz,
  walkEdgeSuggest,
  dismissDueDoc,
  undismissDueDoc,
  probeDueEligibility,
  practiceQuestion,
  getMobileTodayProjection,
  restoreBankQuestion,
  retireBankQuestion,
  pagePurgeRetired,
  toggleObjectiveFirst,
  exportBankJson,
  exportBankAnki,
  importBank,
  confirmBankImport,
  downloadImportTemplate,
  exportBankChoose,
  pageAgentSupplement,
  pageGeneratePrompt,
  selectExpansionTargets,
  pageExpandHandoff,
  clearExpansionCooldown,
  masteryLevel,
}


// eco-verify: v0.2.2 hot-update marker
