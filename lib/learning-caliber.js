// ============================================================
// Knownest - 学习口径库（quiz-maker 侧唯一权威实现）
// 管什么：平台化「统计口径单一实现铁律」的 quiz-maker 侧承载——原 kernel
//   storage-service 七个读口径（getQuestions/getQuestionsForReview/studySummary/
//   getDocStats/getDueBreakdown/getStreak/getWeakDocs/getQuestionBankHealth）
//   逐字移植，读面 = 自店表（quiz_maker_*）+ 平台白名单（documents/
//   knowledge_points/taxonomy_semantics），经插件 ctx.query 全量合法。
// 不管什么：写面（insertQuestion/recordAttempt 等走 ctx 方法=D4 跨域写面）；
//   kernel IPC 自身消费（practice:overview 等读 storageService 为内核内部面）。
// 被谁调用：index.js（资产方法与页面/工具）+ tools/learning-tools.js +
//   tools/study-coach-tools.js。kernel 同名方法已随方法族下线批摘除（2026-10-12）。
// 移植纪律：SQL 与输出契约逐字保持（camelCase 别名直出），改口径须双侧同步发版。
// ============================================================

const Q = 'quiz_maker_questions'
const QA = 'quiz_maker_question_attempts'
const QF = 'quiz_maker_question_feedback'
// 学习账本归核（R2 2026-11-21）：作答流水=核表 learning_attempts（平台裸读白名单在册，经 ctx.query 读）
const PA = 'learning_attempts'

/** 题目池查询（kernel getQuestions 移植）：filters 全兼容，行=camelCase 契约键 */
async function getQuestions(query, filter = {}) {
  const where = []
  const params = []
  if (filter.documentId) { where.push('q.document_id = ?'); params.push(filter.documentId) }
  if (filter.documentIds && filter.documentIds.length) { where.push(`q.document_id IN (${filter.documentIds.map(() => '?').join(',')})`); params.push(...filter.documentIds) }
  if (filter.ids && filter.ids.length) { where.push(`q.id IN (${filter.ids.map(() => '?').join(',')})`); params.push(...filter.ids) }
  if (filter.knowledgePointId) { where.push('q.knowledge_point_id = ?'); params.push(filter.knowledgePointId) }
  if (filter.type) { where.push('q.type = ?'); params.push(filter.type) }
  if (filter.status) { where.push('q.status = ?'); params.push(filter.status) }
  if (filter.pluginId) { where.push('q.plugin_id = ?'); params.push(filter.pluginId) }
  if (filter.repoId) { where.push('(q.document_id IN (SELECT id FROM documents WHERE repo_id = ?) OR q.repo_id = ?)'); params.push(filter.repoId, filter.repoId) }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : ''
  const limitSql = filter.limit ? ` LIMIT ${Math.min(500, filter.limit)}` : ''
  const offsetSql = filter.offset ? ` OFFSET ${filter.offset}` : ''
  const rows = await query(
    `SELECT q.id, q.document_id AS documentId, q.knowledge_point_id AS knowledgePointId,
            q.repo_id AS repoId, q.type, q.question, q.options_json AS optionsJson, q.answer,
            q.explanation, q.source_snippet AS sourceSnippet, q.content_hash AS contentHash,
            q.plugin_id AS pluginId, q.status, q.schema_version AS schemaVersion,
            q.created_at AS createdAt, q.updated_at AS updatedAt,
            q.ease_factor AS easeFactor, q.interval_days AS intervalDays,
            q.repetition, q.next_review_at AS nextReviewAt, q.verified,
            q.cognitive_level AS cognitiveLevel, q.generator,
            COUNT(a.id) AS attempts
     FROM ${Q} q
     LEFT JOIN ${QA} a ON a.question_id = q.id
     ${whereSql} GROUP BY q.id ORDER BY q.created_at DESC${limitSql}${offsetSql}`,
    params
  )
  return (rows || []).map((r) => ({ ...r, attempts: Number(r.attempts) || 0 }))
}

/** 复习画像 tiebreak 纯排序（画像信号层 S6，可直测；priority 入参注入=消费方零解释——
 *  priorityScore 内核单源派生，本侧只取数排序，内核外无第二份加权公式）：
 *  第一序到期判定逐字（(next_review_at IS NULL) ASC → next_review_at ASC，与 SQL ORDER BY
 *  同键同向同 BINARY 字符串序——间隔重复学习科学边界），其后同 next_review_at 批次内
 *  priority DESC（域缺列/无分=0 沉底），再 created_at ASC 兜底；全等保持原序（map-index
 *  稳定，引擎无关的确定性）。priority 缺省/空 Map = 原数组原样返回（现状序逐字——基线硬断言）。 */
function sortByDuePriority(rows, priority) {
  if (!(priority instanceof Map) || priority.size === 0 || !Array.isArray(rows)) return rows
  const pr = (domain) => {
    const v = Number(priority.get(String(domain)))
    return Number.isFinite(v) ? v : 0
  }
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  return rows
    .map((r, i) => ({ r, i }))
    .sort((x, y) => {
      const an = x.r.next_review_at == null ? 1 : 0
      const bn = y.r.next_review_at == null ? 1 : 0
      if (an !== bn) return an - bn
      const byDue = cmp(String(x.r.next_review_at ?? ''), String(y.r.next_review_at ?? ''))
      if (byDue !== 0) return byDue
      const byPriority = pr(y.r.domain) - pr(x.r.domain)
      if (byPriority !== 0) return byPriority
      const byCreated = cmp(String(x.r.created_at ?? ''), String(y.r.created_at ?? ''))
      if (byCreated !== 0) return byCreated
      return x.i - y.i
    })
    .map((x) => x.r)
}

/** 内核画像 v2 → domain→priorityScore Map（S6/S7 共用取数节；消费方零解释——只字段直取
 *  +数值卫检，不派生不加权，内核外无第二份公式）。profile 缺形/无有效行 = null
 *  （调用方按「不注入」降级：现状序、无归因行）。 */
function buildDomainPriorityMap(profile) {
  const byDomain = new Map()
  for (const d of (profile && Array.isArray(profile.domains) ? profile.domains : [])) {
    const v = Number(d && d.priorityScore)
    if (d && d.domain && Number.isFinite(v)) byDomain.set(String(d.domain), v)
  }
  return byDomain.size > 0 ? byDomain : null
}

/** 补题域优先纯排序（画像信号层 S7，可直测；priority 入参注入=消费方零解释）：候选按
 *  其所属域 priorityScore 降序稳定排序，同分保持原序（map-index，确定性——同输入同输出）；
 *  域解析口径由 domainOf 回调给出（调用方绑定 taxonomy_semantics 贡献同款口径），域缺分=0
 *  沉底。priority 缺省/空 Map = 原数组原样返回（现状序逐字——基线硬断言）。 */
function sortByDomainPriority(rows, priority, domainOf) {
  if (!(priority instanceof Map) || priority.size === 0 || !Array.isArray(rows) || typeof domainOf !== 'function') return rows
  const pr = (r) => {
    const v = Number(priority.get(String(domainOf(r))))
    return Number.isFinite(v) ? v : 0
  }
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (pr(b.r) - pr(a.r)) || (a.i - b.i))
    .map((x) => x.r)
}

/** 题级到期队列（kernel getQuestionsForReview 移植；画像信号层 S6 起兼复习 tiebreak 排序单源）：
 *  第 4 参 priority（domain→priorityScore Map，内核画像 v2 单源，经 get_due_questions 的
 *  invokeAsset 通道注入）在场且非空时：到期判定逐字不动，仅同 next_review_at 批次内按
 *  priority DESC 稳定重排（sortByDuePriority 纯函数）。此路径取全量到期行（不带 LIMIT）——
 *  LIMIT 前置会把同批高优行截在窗外，批内排序须看全批，排序后 JS 截 limit；域列只在
 *  priority 在场时 join taxonomy_semantics（白名单，口径=getProfileContribution 同款
 *  COALESCE(NULLIF(domain),'未分类')）。priority 缺省/空 Map = SQL 原样（现状序逐字，
 *  含 LIMIT 语义——基线保持硬断言）。 */
async function getQuestionsForReview(query, limit = 15, repoId, priority = null, domain = null) {
  const now = new Date().toISOString()
  const repoScope = repoId ? 'AND (q.document_id IN (SELECT id FROM documents WHERE repo_id = ?) OR q.repo_id = ?)' : ''
  const usePriority = priority instanceof Map && priority.size > 0
  // 域过滤（画像行动路由 2026-11-13）与画像序共用 join——口径单源：COALESCE 域轴与
  // S2 贡献/getProfileContribution、内核 compute 同款（禁另立域标签）
  const needDomain = usePriority || (typeof domain === 'string' && domain.trim() !== '')
  const domJoin = needDomain ? '\n     LEFT JOIN taxonomy_semantics ts ON ts.doc_id = q.document_id' : ''
  const domSelect = needDomain ? ", COALESCE(NULLIF(ts.domain, ''), '未分类') AS domain" : ''
  const domFilter = domain && typeof domain === 'string' && domain.trim() !== '' ? "\n         AND COALESCE(NULLIF(ts.domain, ''), '未分类') = ?" : ''
  const groupBy = needDomain ? 'GROUP BY q.id, ts.domain' : 'GROUP BY q.id'
  // 无 priority（含仅域过滤）= SQL LIMIT（现状基线：LIMIT 在 SQL）；priority 在场 = 全量取回 JS 排序后截断
  const tail = usePriority
    ? `     ${groupBy}
     ORDER BY (q.next_review_at IS NULL) ASC, q.next_review_at ASC, q.created_at ASC`
    : `     ${groupBy}
     ORDER BY (q.next_review_at IS NULL) ASC, q.next_review_at ASC, q.created_at ASC
     LIMIT ?`
  const params = [now]
  if (repoId) params.push(repoId, repoId)
  if (domFilter) params.push(domain)
  if (!usePriority) params.push(limit)
  const rows = (await query(
    `SELECT q.*${domSelect}, MAX(a.answered_at) AS lastAttemptAt, COUNT(a.id) AS attemptCount
     FROM ${Q} q
     LEFT JOIN ${QA} a ON a.question_id = q.id${domJoin}
     WHERE q.status = 'confirmed'
       AND (q.next_review_at IS NULL OR (julianday(q.next_review_at) IS NOT NULL AND julianday(q.next_review_at) <= julianday(?)))
       ${repoScope}${domFilter}
     ${tail}`,
    params
  )) || []
  return usePriority ? sortByDuePriority(rows, priority).slice(0, Math.max(Number(limit) || 15, 1)) : rows
}

/** 系统仓名：判定来源=内核唯一常量 SYS_HUB_REPO_NAME（core/constants.ts，2026-11-04
 *  旧名 sys-hub → knownest-sys-hub 改名）——插件 lib 不可 require 内核层，命名与语义同源镜像
 *  （先例：morning-report 仓库名归属判定）；仓名口径变更须内核/本侧双侧同步。 */
const SYS_HUB_REPO_NAME = 'knownest-sys-hub'

/** D2 老化窗（长期学习主义计划 B2，2026-10-26 拍板=14 天）：到期超窗出催办、入「重学清单」。
 *  记忆以年为单位衰减与巩固——逾期超窗的债不再是「今天要还的欠账」，而是「等着重新记住的
 *  重温区」；重学=开新轨迹（新增作答轨迹）而非清欠账，故催办口径按本窗收窄。 */
const RECALL_WINDOW_DAYS = 14

/** 到期四数字（kernel getDueBreakdown 移植 + B2 老化窗拆分）：行缺省 = 从未练习 = 立即到期。
 *  knownest-sys-hub 排除（2026-10-17 产品裁决，与内核侧双侧同步）：知识导航树结构性排除 knownest-sys-hub
 *  仓库（getDocTreeRows 同一仓库归属判定），D1-A「托盘/通知/徽标/树 ⏰ 四方同数」不变式
 *  在收件箱碎片等系统产物带 SM-2 调度时必破（真机实证：树 ⏰=5 徽标=6，差=sys.inbox
 *  碎片）——催办口径随树对齐：系统产物属即时轨，到期由收件箱/文档视图自身承载，不计入
 *  跨仓催办；四数字同查询同步排除（同源互洽不破）。
 *  B2 债→雾（D2）：dueWithHistory 语义收窄为「催办口径」=有作答史且已到期且未超老化窗
 *  （≤14 天）；超窗部分拆入新字段落 relearnDue（重学清单）。同源互洽不变式升级为：
 *  dueAll = dueWithHistory + relearnDue + neverPracticed。内核侧（storage-service.getDueBreakdown）
 *  双侧同步改口径（移植纪律，先例=knownest-sys-hub 排除批）。
 *  到期比较一律 julianday() 双侧化（2026-10-26，与内核侧同批）：裸字符串比较对扩展年份
 *  "+YYYYYYY-…" 等异常形态恒判逾期（'+' < 数字），毒行永挂催办/重温区；julianday 不可解析
 *  =NULL 如实排除，合法 ISO 行为逐字不变。 */
async function getDueBreakdown(query, now = new Date()) {
  const nowIso = now.toISOString()
  const windowStartIso = new Date(now.getTime() - RECALL_WINDOW_DAYS * 86400000).toISOString()
  const rows = (await query(
    `SELECT
       SUM(CASE WHEN dr.doc_id IS NULL OR dr.next_review_at IS NULL OR (julianday(dr.next_review_at) IS NOT NULL AND julianday(dr.next_review_at) <= julianday(?)) THEN 1 ELSE 0 END) AS dueAll,
       SUM(CASE WHEN dr.next_review_at IS NOT NULL AND julianday(dr.next_review_at) IS NOT NULL AND julianday(dr.next_review_at) <= julianday(?) AND julianday(dr.next_review_at) > julianday(?) THEN 1 ELSE 0 END) AS dueWithHistory,
       SUM(CASE WHEN dr.next_review_at IS NOT NULL AND julianday(dr.next_review_at) IS NOT NULL AND julianday(dr.next_review_at) <= julianday(?) THEN 1 ELSE 0 END) AS relearnDue,
       SUM(CASE WHEN dr.doc_id IS NULL OR dr.next_review_at IS NULL THEN 1 ELSE 0 END) AS neverPracticed
     FROM documents d
     JOIN repositories r ON r.id = d.repo_id
     LEFT JOIN quiz_maker_doc_review dr ON dr.doc_id = d.id
     WHERE r.name != '${SYS_HUB_REPO_NAME}'`,
    [nowIso, nowIso, windowStartIso, windowStartIso]
  )) || []
  const r = rows[0] || {}
  return {
    dueAll: Number(r.dueAll) || 0,
    // 催办口径（D2 收窄）：有作答史且到期且逾期 ≤14 天；旧宽口径 = 本值 + relearnDue
    dueWithHistory: Number(r.dueWithHistory) || 0,
    // 重学清单（>14 天未清偿）：出催办入重温区——不是欠账，是等着重新记住（开新轨迹非清债）
    relearnDue: Number(r.relearnDue) || 0,
    neverPracticed: Number(r.neverPracticed) || 0,
  }
}

/** 重学清单队列（B2 债→雾取数节，study-coach「今日」页重温区消费）：逾期超老化窗（>14 天）
 *  的文档，最久未清偿在前。只含有复习态行的文档——从未练习（行缺省）属「从未开始」覆盖面，
 *  不属重温区（冷启动诚实降级为覆盖优先，与债的再入路径分离）。正确率为文档维度实测
 *  （无作答为 null，消费方按最薄弱处理）；knownest-sys-hub 不排除（与 getDueQueue 队列口径同先例：
 *  排除是催办计数侧的裁决，队列如实呈现由文档视图自身承载）。 */
async function getRelearnQueue(query, limit = 20, now = new Date()) {
  const cap = Math.min(Math.max(Number(limit) || 20, 1), 100)
  const windowStartIso = new Date(now.getTime() - RECALL_WINDOW_DAYS * 86400000).toISOString()
  const rows = (await query(
    `SELECT d.id AS id, d.title AS title, dr.next_review_at AS dueFrom,
            (SELECT CASE WHEN COUNT(*) > 0 THEN ROUND(100.0 * SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) / COUNT(*)) END
               FROM ${PA} a WHERE a.document_id = d.id) AS accuracy
     FROM documents d
     JOIN quiz_maker_doc_review dr ON dr.doc_id = d.id
     WHERE dr.next_review_at IS NOT NULL AND julianday(dr.next_review_at) IS NOT NULL AND julianday(dr.next_review_at) < julianday(?)
     ORDER BY julianday(dr.next_review_at) ASC
     LIMIT ?`,
    [windowStartIso, cap]
  )) || []
  return rows.map((r) => {
    const dueMs = new Date(r.dueFrom).getTime()
    return {
      id: r.id,
      title: r.title,
      dueFrom: r.dueFrom,
      overdueDays: Number.isFinite(dueMs) ? Math.max(0, Math.floor((now.getTime() - dueMs) / 86400000)) : 0,
      accuracy: r.accuracy === null || r.accuracy === undefined ? null : Number(r.accuracy),
    }
  })
}

/** 连击原子口径（kernel getStreak 移植）：两轨 UNION 按日回数，数量恒走文档轨。
 *  B4 触达长期化增列 lastAttemptAt（两轨全史 MAX）——缺席回归邀约判定输入（D3：
 *  连续 ≥7 天无作答一次温和邀约）。增列仅本侧：内核侧未消费该字段，催办/连击数字
 *  与内核逐字同源不破。 */
async function getStreak(query, now = new Date()) {
  const dayStr = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const today = dayStr(now)
  const yesterday = dayStr(new Date(now.getTime() - 86400000))
  const since = new Date(now.getTime() - 120 * 86400000).toISOString()
  const rows = (await query(
    `SELECT DISTINCT DATE(answered_at, 'localtime') AS day FROM ${PA} WHERE answered_at >= ?
     UNION
     SELECT DISTINCT DATE(answered_at, 'localtime') AS day FROM ${QA} WHERE answered_at >= ?`,
    [since, since]
  )) || []
  const days = new Set(rows.map((r) => String(r.day)))
  let streakDays = 0
  const cursor = new Date(now.getTime() - 86400000)
  while (days.has(dayStr(cursor)) && streakDays < 365) {
    streakDays++
    cursor.setDate(cursor.getDate() - 1)
  }
  const countDay = async (day) => {
    const r = ((await query(`SELECT COUNT(*) AS n FROM ${PA} WHERE DATE(answered_at, 'localtime') = ?`, [day])) || [])[0]
    return Number(r?.n) || 0
  }
  const lastRows = (await query(
    `SELECT MAX(answered_at) AS lastAttemptAt FROM (
       SELECT answered_at FROM ${PA}
       UNION ALL
       SELECT answered_at FROM ${QA}
     )`
  )) || []
  const lastAttemptAt = (lastRows[0] && lastRows[0].lastAttemptAt) || null
  return { streakDays, answeredToday: await countDay(today), answeredYesterday: await countDay(yesterday), lastAttemptAt }
}

/** 画像回流验证（2026-11-13 评审缺口 2，机制先行）：practice_source 归因列分组效果口径——
 *  画像域开练（'profile-domain'）vs 非画像驱动（''基线组）的作答正确率对比，供 study_coach
 *  按需检索（样本不足如实报，不设阈值断言）。口径单点：聚合只读本列原始值，禁消费方自算。 */
const PRACTICE_SOURCE_PROFILE = 'profile-domain'

async function getPracticeSourceEffect(query) {
  const rows = (await query(
    `SELECT COALESCE(practice_source, '') AS practiceSource, COUNT(*) AS attempts,
            ROUND(SUM(CASE WHEN correct = 1 THEN 100.0 ELSE 0 END) * 1.0 / COUNT(*)) AS accuracy
     FROM learning_attempts
     GROUP BY practice_source
     ORDER BY attempts DESC`
  )) || []
  return rows.map((r) => ({ practiceSource: String(r.practiceSource || ''), attempts: Number(r.attempts) || 0, accuracy: Number(r.accuracy) || 0 }))
}

/** 薄弱文档原子口径（kernel getWeakDocs 移植）：正确率<60% 按作答数降序。
 *  domain 可选（画像粒度下钻 2026-11-13）：join taxonomy_semantics 域轴过滤，
 *  COALESCE 口径与 S2 贡献/S6 tiebreak/行动路由同源；无 domain=现状逐字（基线）。 */
async function getWeakDocs(query, limit = 5, domain = null) {
  const hasDomain = typeof domain === 'string' && domain.trim() !== ''
  const domJoin = hasDomain ? '\n     LEFT JOIN taxonomy_semantics ts ON ts.doc_id = d.id' : ''
  const domSelect = hasDomain ? ", COALESCE(NULLIF(ts.domain, ''), '未分类') AS domain" : ''
  const domGroup = hasDomain ? ', ts.domain' : ''
  const params = hasDomain ? [domain, limit] : [limit]
  const rows = (await query(
    `SELECT d.id, d.title${domSelect}, COUNT(*) AS attempts,
            (SUM(CASE WHEN a.correct = 1 THEN 100.0 ELSE 0 END) * 1.0 / COUNT(*)) AS accuracy
     FROM documents d
     JOIN ${PA} a ON a.document_id = d.id${domJoin}
     GROUP BY d.id, d.title${domGroup}
     HAVING accuracy < 60${hasDomain ? ' AND COALESCE(NULLIF(ts.domain, \'\'), \'未分类\') = ?' : ''}
     ORDER BY COUNT(*) DESC
     LIMIT ?`,
    params
  )) || []
  return rows.map((r) => ({ id: r.id, title: r.title, attempts: Number(r.attempts) || 0, accuracy: Number(r.accuracy) || 0 }))
}

/** 文档学习统计（kernel getDocStats 移植）：按文档聚合作答/正确率/反馈数 */
async function getDocStats(query, filter = {}) {
  const where = []
  const params = []
  if (filter.repoId) { where.push('d.repo_id = ?'); params.push(filter.repoId) }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : ''
  const rows = (await query(
    `SELECT a.document_id AS documentId, d.title AS title,
            COUNT(*) AS attempts,
            COALESCE(SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END), 0) AS correctCount,
            MAX(a.answered_at) AS lastAttemptAt,
            (SELECT COUNT(*) FROM ${QF} f
              WHERE (f.document_id = a.document_id
                 OR f.question_id IN (SELECT id FROM ${Q} WHERE document_id = a.document_id))
                  AND f.kind != 'good_question') AS feedbackCount
     FROM ${PA} a
     JOIN documents d ON d.id = a.document_id
     ${whereSql}
     GROUP BY a.document_id
     ORDER BY attempts DESC, lastAttemptAt DESC`,
    params
  )) || []
  return rows.map((r) => {
    const attempts = Number(r.attempts) || 0
    const correctCount = Number(r.correctCount) || 0
    return {
      documentId: r.documentId, title: r.title, attempts, correctCount,
      lastAttemptAt: r.lastAttemptAt, feedbackCount: Number(r.feedbackCount) || 0,
      accuracy: attempts > 0 ? Math.round((correctCount / attempts) * 100) : null,
    }
  })
}

/** 学习统计摘要（kernel getStudySummary 移植）：文档锚点口径全量读模型 */
async function getStudySummary(query, filter = {}) {
  const docScope = filter?.repoId ? ' AND d.repo_id = ?' : ''
  const docParams = filter?.repoId ? [filter.repoId] : []
  const countRow = async (sql, params = []) => {
    const rows = (await query(sql, params)) || []
    return Number(rows[0]?.n) || 0
  }
  const total = await countRow(`SELECT COUNT(*) AS n FROM documents d WHERE 1 = 1${docScope}`, docParams)
  const nowIso = new Date().toISOString()
  const due = await countRow(
    `SELECT COUNT(*) AS n FROM documents d
     LEFT JOIN quiz_maker_doc_review dr ON dr.doc_id = d.id
     WHERE (dr.doc_id IS NULL OR dr.next_review_at IS NULL OR (julianday(dr.next_review_at) IS NOT NULL AND julianday(dr.next_review_at) <= julianday(?)))${docScope}`,
    [nowIso, ...docParams]
  )
  const mastered = await countRow(
    `SELECT COUNT(*) AS n FROM documents d
     JOIN quiz_maker_doc_review dr ON dr.doc_id = d.id
     WHERE dr.repetition >= 2${docScope}`,
    docParams
  )
  const attScope = filter?.repoId ? ' AND a.document_id IN (SELECT id FROM documents WHERE repo_id = ?)' : ''
  const attParams = filter?.repoId ? [filter.repoId] : []
  const answered = await countRow(`SELECT COUNT(DISTINCT a.document_id) AS n FROM ${PA} a WHERE 1 = 1${attScope}`, attParams)
  const totals = ((await query(
    `SELECT COUNT(*) AS n, SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) AS c FROM ${PA} a WHERE 1 = 1${attScope}`,
    attParams
  )) || [])[0] || {}
  const totalAttempts = Number(totals.n) || 0
  const totalCorrect = Number(totals.c) || 0
  const weakCount = await countRow(
    `SELECT COUNT(*) AS n FROM (
       SELECT a.document_id FROM ${PA} a WHERE 1 = 1${attScope}
       GROUP BY a.document_id
       HAVING COUNT(*) >= 2 AND (SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) * 100.0 / COUNT(*)) < 60
     )`,
    attParams
  )
  const contribution = ((await query(
    `SELECT COALESCE(a.plugin_id, '') AS pluginId, COUNT(DISTINCT a.document_id) AS questions,
            COUNT(*) AS attempts, SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) AS correct
     FROM ${PA} a WHERE 1 = 1${attScope}
     GROUP BY COALESCE(a.plugin_id, '')`,
    attParams
  )) || []).map((g) => ({
    pluginId: g.pluginId || '(未知)',
    questions: Number(g.questions) || 0,
    attempts: Number(g.attempts) || 0,
    correct: Number(g.correct) || 0,
    accuracy: Number(g.attempts) > 0 ? Math.round((Number(g.correct) / Number(g.attempts)) * 100) : null,
  }))
  // 近 30 自然日趋势（本地时区桶）
  const DAY = 24 * 60 * 60 * 1000
  const TREND_DAYS = 30
  const dayKeyLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const since = new Date(Date.now() - (TREND_DAYS - 1) * DAY)
  since.setHours(0, 0, 0, 0)
  const trendRows = (await query(
    `SELECT DATE(a.answered_at, 'localtime') AS day, COUNT(*) AS n,
            SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) AS c
     FROM ${PA} a WHERE a.answered_at >= ? GROUP BY day`,
    [since.toISOString()]
  )) || []
  const trendByDay = new Map(trendRows.map((r) => [String(r.day), r]))
  const attemptTrend = []
  const accuracyTrend = []
  for (let i = 0; i < TREND_DAYS; i++) {
    const key = dayKeyLocal(new Date(Date.now() - (TREND_DAYS - 1 - i) * DAY))
    const r = trendByDay.get(key)
    attemptTrend.push([key, r ? Number(r.n) : 0])
    if (r && Number(r.n) > 0) accuracyTrend.push([key, { correct: Number(r.c) || 0, total: Number(r.n) }])
  }
  const todayLocal = dayKeyLocal(new Date())
  const clearedToday = await countRow(
    `SELECT COUNT(DISTINCT a.document_id) AS n FROM ${PA} a
     WHERE a.was_due = 1 AND DATE(a.answered_at, 'localtime') = ?`,
    [todayLocal]
  )
  const firstTagRows = (await query(`SELECT DATE(MIN(answered_at), 'localtime') AS day FROM ${PA} WHERE was_due IS NOT NULL`)) || []
  const firstTaggedDay = (firstTagRows[0]?.day && String(firstTagRows[0].day)) || null
  return {
    total, due, mastered, answered, totalAttempts, totalCorrect,
    accuracy: totalAttempts > 0 ? Math.round((totalCorrect / totalAttempts) * 100) : null,
    weakCount, clearedToday, todayDueTotal: clearedToday + due, firstTaggedDay, contribution,
    trend: { attemptTrend, accuracyTrend },
  }
}

/** 题库健康度（kernel getQuestionBankHealth 移植）：总量/反馈/近期/效果/认知分布全量读模型 */
async function getQuestionBankHealth(query, repoId) {
  const repoScope = repoId ? 'WHERE (document_id IN (SELECT id FROM documents WHERE repo_id = ?) OR repo_id = ?)' : ''
  const scopeParams = repoId ? [repoId, repoId] : []
  const qScope = repoId ? 'WHERE (q.document_id IN (SELECT id FROM documents WHERE repo_id = ?) OR q.repo_id = ?)' : ''
  const totals = ((await query(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END), 0) AS active,
            COALESCE(SUM(CASE WHEN status = 'retired' THEN 1 ELSE 0 END), 0) AS retired,
            COALESCE(SUM(CASE WHEN verified = 1 THEN 1 ELSE 0 END), 0) AS verified
     FROM ${Q} ${repoScope}`,
    scopeParams
  )) || [])[0] || { total: 0, active: 0, retired: 0, verified: 0 }
  const feedback = (await query(
    `SELECT f.kind AS kind, COUNT(*) AS n FROM ${QF} f
     JOIN ${Q} q ON q.id = f.question_id
     ${qScope ? `${qScope} AND ` : 'WHERE '}1=1
     GROUP BY f.kind`,
    repoId ? [...scopeParams] : []
  )) || []
  const fbByKind = new Map(feedback.map((r) => [r.kind, Number(r.n) || 0]))
  const badFeedback = (fbByKind.get('bad_question') || 0) + (fbByKind.get('wrong_answer') || 0)
  const goodFeedback = fbByKind.get('good_question') || 0
  const now = Date.now()
  const recent = [7, 30].map(async (days) => {
    const cutoff = new Date(now - days * 86400000).toISOString()
    const row = ((await query(
      `SELECT COUNT(DISTINCT q.id) AS questions, COUNT(a.id) AS attempts,
              COALESCE(SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END), 0) AS correct
       FROM ${Q} q
       JOIN ${QA} a ON a.question_id = q.id AND a.correct IS NOT NULL
       ${qScope ? `${qScope} AND ` : 'WHERE '}q.created_at >= ?`,
      [...(repoId ? scopeParams : []), cutoff]
    )) || [])[0] || { questions: 0, attempts: 0, correct: 0 }
    const attempts = Number(row.attempts) || 0
    return { days, questions: Number(row.questions) || 0, attempts, accuracy: attempts > 0 ? Math.round((Number(row.correct) / attempts) * 100) : null }
  })
  // E-1 薄弱修复信号
  const weakRepair = ((await query(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN last_correct = 1 THEN 1 ELSE 0 END), 0) AS repaired
     FROM (
       SELECT q.id,
              (SELECT a.correct FROM ${QA} a WHERE a.question_id = q.id AND a.correct IS NOT NULL
               ORDER BY a.answered_at DESC LIMIT 1) AS last_correct
       FROM ${Q} q
       JOIN ${QA} a2 ON a2.question_id = q.id
       ${qScope ? `${qScope} AND ` : 'WHERE '}q.status != 'retired'
       GROUP BY q.id
       HAVING COUNT(a2.id) >= 2 AND SUM(CASE WHEN a2.correct = 1 THEN 1 ELSE 0 END) * 100 < COUNT(a2.id) * 60
     )`,
    repoId ? [...scopeParams] : []
  )) || [])[0] || { total: 0, repaired: 0 }
  const weakTotal = Number(weakRepair.total) || 0
  const weakRepairRate = weakTotal > 0 ? Math.round((Number(weakRepair.repaired) / weakTotal) * 100) : null
  // E-2 间隔保持率（LAG 窗口）
  const pairRows = (await query(
    `SELECT CASE
              WHEN gap < 1 THEN '<1d'
              WHEN gap < 3 THEN '1-3d'
              WHEN gap < 7 THEN '3-7d'
              WHEN gap < 14 THEN '7-14d'
              WHEN gap < 30 THEN '14-30d'
              ELSE '30d+'
            END AS bucket,
            COUNT(*) AS pairs,
            COALESCE(SUM(CASE WHEN cur_correct = 1 THEN 1 ELSE 0 END), 0) AS kept
     FROM (
       SELECT q.id AS qid,
              julianday(a.answered_at) - julianday(LAG(a.answered_at) OVER (PARTITION BY a.question_id ORDER BY a.answered_at)) AS gap,
              a.correct AS cur_correct,
              LAG(a.correct) OVER (PARTITION BY a.question_id ORDER BY a.answered_at) AS prev_correct
       FROM ${QA} a
       JOIN ${Q} q ON q.id = a.question_id
       ${qScope}
     )
     WHERE prev_correct = 1 AND cur_correct IS NOT NULL AND gap IS NOT NULL
     GROUP BY bucket`,
    repoId ? [...scopeParams] : []
  )) || []
  const BUCKETS = ['<1d', '1-3d', '3-7d', '7-14d', '14-30d', '30d+']
  const retention = BUCKETS.map((b) => {
    const row = pairRows.find((r) => r.bucket === b)
    const pairs = row ? Number(row.pairs) : 0
    const kept = row ? Number(row.kept) : 0
    return { bucket: b, pairs, kept, rate: pairs > 0 ? Math.round((kept / pairs) * 100) : null }
  })
  // E-3 认知层级分布
  const cogRows = ((await query(
    `SELECT COALESCE(SUM(CASE WHEN cognitive_level = '记忆' THEN 1 ELSE 0 END), 0) AS memory,
            COALESCE(SUM(CASE WHEN cognitive_level = '理解' THEN 1 ELSE 0 END), 0) AS understanding,
            COALESCE(SUM(CASE WHEN cognitive_level = '应用' THEN 1 ELSE 0 END), 0) AS application,
            COALESCE(SUM(CASE WHEN IFNULL(cognitive_level, '') = '' THEN 1 ELSE 0 END), 0) AS untagged
     FROM ${Q} ${repoScope}`,
    scopeParams
  )) || [])[0] || { memory: 0, understanding: 0, application: 0, untagged: 0 }
  return {
    total: Number(totals.total) || 0,
    active: Number(totals.active) || 0,
    retired: Number(totals.retired) || 0,
    verified: Number(totals.verified) || 0,
    badFeedback,
    goodFeedback,
    feedbackRate: (badFeedback + goodFeedback) > 0 ? Math.round((100 * badFeedback) / (badFeedback + goodFeedback)) : null,
    verifiedRate: Number(totals.total) > 0 ? Math.round((100 * Number(totals.verified)) / Number(totals.total)) : null,
    recent: await Promise.all(recent),
    effect: {
      weakTotal,
      weakRepairRate,
      retention,
    },
    cognitiveDist: {
      memory: Number(cogRows.memory) || 0,
      understanding: Number(cogRows.understanding) || 0,
      application: Number(cogRows.application) || 0,
      untagged: Number(cogRows.untagged) || 0,
    },
  }
}

/** 清偿保险丝口径（rhythm-config 资产化批自宿主 getPracticeDebtStats 移植，2026-10-14）：
 *  近 7 天作答行数与日均（按作答行计，非按文档去重）——study-coach 保险丝的日均容量分母 */
async function getPracticeDebtStats(query) {
  const since7 = new Date(Date.now() - 7 * 86400000).toISOString()
  const rows = await query('SELECT COUNT(*) AS n FROM learning_attempts WHERE answered_at >= ?', [since7])
  const attempts7d = Number(rows?.[0]?.n) || 0
  return { attempts7d, dailyAvg: Math.round((attempts7d / 7) * 10) / 10 }
}

// ============================================================
// 复习分析（pro-narrative-v2 P1，B3-1 口径单源）：Pro 复盘区块四节。
// 取数（query 注入，同上方铁律）与纯函数（可独立单测）分离。诚实口径：
// quality 二值化（对=4/错=2）+ 移动端不落库 → 保持曲线是 SM-2 推算 + 桌面样本；
// concept 层表不在插件读面白名单 → 掌握度落 KP 级（knowledge_points，与 weakKps 同维）。
// ============================================================

/** F1 记忆保持曲线取数：到期作答周桶实测正确率（was_due=1 切片）+ 文档级 SM-2 状态。
 *  docs 按 interval_days 升序（最易遗忘的文档排前），每文档附 SM-2 保持预估曲线。 */
async function getRetentionSeries(query, opts = {}) {
  const weeks = Math.min(Math.max(Number(opts.weeks) || 12, 4), 26)
  const docLimit = Math.min(Math.max(Number(opts.docLimit) || 8, 1), 20)
  const since = new Date(Date.now() - weeks * 7 * 86400000).toISOString()
  const weekly = (await query(
    `SELECT strftime('%Y-%W', answered_at, 'localtime') AS week, COUNT(*) AS n,
            SUM(CASE WHEN correct = 1 THEN 1 ELSE 0 END) AS c
     FROM learning_attempts
     WHERE was_due = 1 AND answered_at >= ? GROUP BY week ORDER BY week`,
    [since]
  )) || []
  const docs = (await query(
    `SELECT dr.doc_id AS docId, d.title AS title, dr.interval_days AS intervalDays,
            dr.ease_factor AS easeFactor, dr.repetition AS repetition,
            dr.next_review_at AS nextReviewAt
     FROM quiz_maker_doc_review dr JOIN documents d ON d.id = dr.doc_id
     ORDER BY dr.interval_days ASC LIMIT ?`,
    [docLimit]
  )) || []
  return {
    weekly: weekly.map((r) => ({ week: String(r.week), attempts: Number(r.n) || 0, accuracy: Number(r.n) > 0 ? Math.round((Number(r.c) / Number(r.n)) * 100) : null })),
    docs: docs.map((r) => {
      const intervalDays = Number(r.intervalDays) || 1
      return {
        docId: String(r.docId), title: String(r.title || r.docId), intervalDays,
        easeFactor: Number(r.easeFactor) || 2.5, repetition: Number(r.repetition) || 0,
        nextReviewAt: r.nextReviewAt, curve: buildRetentionCurve(intervalDays),
      }
    }),
  }
}

/** F1 纯函数：SM-2 半衰期保持预估（0..14 天逐日，半衰期 proxy=interval_days）。
 *  标注口径=「SM-2 推算」——非实测记忆拟合（quality 二值化样本不支持）。 */
function buildRetentionCurve(intervalDays, days = 14) {
  const halfLife = Math.max(Number(intervalDays) || 1, 1)
  const points = []
  for (let d = 0; d <= days; d++) points.push([d, Math.round(100 * Math.pow(2, -d / halfLife))])
  return { halfLifeDays: halfLife, points }
}

/** F2 掌握度纯函数（KP 级，0-100 归一）：SM-2 轨迹（rep/ease）× 30 天正确率 × 近练衰减。
 *  只读聚合——调度仍按题（scheduling stays per-question），消费方绝不回写。 */
function buildMasteryScore({ accuracy30, avgRep, avgEase, daysSinceLast }) {
  const acc = Number.isFinite(Number(accuracy30)) ? Math.max(0, Math.min(100, Number(accuracy30))) : 50
  const rep = Math.max(0, Math.min(3, Number(avgRep) || 0)) / 3
  const ease = Math.max(0, Math.min(1, ((Number(avgEase) || 2.5) - 1.3) / 1.5))
  const gap = Number(daysSinceLast)
  const decay = !Number.isFinite(gap) ? 0.7 : gap <= 7 ? 1 : gap <= 21 ? 0.85 : 0.7
  return Math.round((acc * 0.5 + rep * 30 + ease * 20) * decay)
}

/** 认知层级难度权重（B11/S3 表驱动）：理解/应用层的错误对薄弱的证明力高于记忆层——
 *  加权正确率 = Σ(w×对)/Σ(w×作答)，权重只进派生读模型（零新表、零回写）。
 *  未标注/未知层级=1.0（与未加权口径同值，存量行为零变化）。 */
const COGNITIVE_WEIGHTS = { 记忆: 1.0, 理解: 1.5, 应用: 2.0 }
/** SQL 权重表达式（列名受控注入，仅限内部常量调用点） */
function cognitiveWeightSql(column) {
  return `CASE COALESCE(${column}, '') WHEN '理解' THEN 1.5 WHEN '应用' THEN 2.0 ELSE 1.0 END`
}

/** F2 KP 掌握度取数：题级 SM-2 四列 + 30 天题库轨正确率（attempt 聚合下推子查询，
 *  防 join 放大 rep/ease 均值）。按掌握分升序（最薄弱在前）截 limit。
 *  S3 加权：掌握分吃加权正确率（理解×1.5/应用×2.0），原始正确率照出供对照——
 *  薄弱排序对认知层级敏感（应用层错得多≠记忆层差），加权只改排序不改判据。
 *  口径注（B3 概念聚合）：本函数落 KP 级；概念级记忆聚合见 getConceptMemory
 *  （B3 显式授权 kp_concepts 映射读，D4 派生读模型零迁移）。 */
async function getMasteryByKp(query, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 12, 1), 50)
  const rows = (await query(
    `SELECT kp.id, kp.title,
            COUNT(DISTINCT q.id) AS questions,
            AVG(q.repetition) AS avgRep, AVG(q.ease_factor) AS avgEase,
            SUM(CASE WHEN q.repetition >= 2 THEN 1 ELSE 0 END) AS masteredQ,
            MAX(qa.lastAt) AS lastAttemptAt, SUM(qa.att30) AS att30, SUM(qa.ok30) AS ok30,
            SUM(COALESCE(qa.att30, 0) * ${cognitiveWeightSql('q.cognitive_level')}) AS att30W,
            SUM(COALESCE(qa.ok30, 0) * ${cognitiveWeightSql('q.cognitive_level')}) AS ok30W
     FROM knowledge_points kp
     JOIN quiz_maker_questions q ON q.knowledge_point_id = kp.id AND q.status != 'retired'
     LEFT JOIN (
       SELECT question_id, MAX(answered_at) AS lastAt,
              SUM(CASE WHEN correct IS NOT NULL AND answered_at >= datetime('now','-30 day') THEN 1 ELSE 0 END) AS att30,
              SUM(CASE WHEN correct = 1 AND answered_at >= datetime('now','-30 day') THEN 1 ELSE 0 END) AS ok30
       FROM quiz_maker_question_attempts GROUP BY question_id
     ) qa ON qa.question_id = q.id
     GROUP BY kp.id, kp.title
     ORDER BY kp.created_at LIMIT 300`
  )) || []
  const daysSince = (iso) => {
    if (!iso) return NaN
    const s = String(iso)
    const ts = Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z')
    return Number.isFinite(ts) ? Math.floor((Date.now() - ts) / 86400000) : NaN
  }
  return rows
    .map((r) => {
      const att30 = Number(r.att30) || 0
      const accuracy30 = att30 > 0 ? Math.round(((Number(r.ok30) || 0) / att30) * 100) : null
      const att30W = Number(r.att30W) || 0
      const accuracy30Weighted = att30W > 0 ? Math.round(((Number(r.ok30W) || 0) / att30W) * 100) : null
      return {
        id: String(r.id), title: String(r.title || r.id), questions: Number(r.questions) || 0,
        masteredQ: Number(r.masteredQ) || 0, att30, accuracy30,
        att30W, accuracy30Weighted,
        lastAttemptAt: r.lastAttemptAt || null,
        mastery: buildMasteryScore({ accuracy30: accuracy30Weighted ?? accuracy30, avgRep: Number(r.avgRep) || 0, avgEase: Number(r.avgEase) || 2.5, daysSinceLast: daysSince(r.lastAttemptAt) }),
      }
    })
    .sort((a, b) => a.mastery - b.mastery)
    .slice(0, limit)
}

/** 概念级记忆聚合（B3 概念级记忆聚合，D4 拍板=派生读模型：零 schema 迁移、无双记、零回写）。
 *  取数链=practice_attempts 题目快照($.id) × 题库 KP 挂接 × kp_concepts 映射 × concepts 身份：
 *  每概念聚合 正确率/作答数/最近练习/SM-2 均值（rep+ease），掌握分复用 buildMasteryScore
 *  （长期记忆以年为单位——正确率取全量而非 30 天窗，衰减项 daysSinceLast 承担近因权重）。
 *  授权注：早期 v1 注释「concept 层表不在插件读面白名单」由本批计划显式取代——kp_concepts/
 *  concepts 经 ctx.query 只读通道合法（派生读模型不落任何新表，消费方绝不回写调度）。
 *  与白泽 query_weak_concepts 口径一致性（本批校对，不改 baize）：薄弱判据同族（作答 ≥2 且
 *  正确率 <60%）；差异仅在聚合粒度——baize 按「KP 所在文档薄弱」计数（文档粒度上卷），
 *  本口径按快照作答行直聚（概念粒度实测），阈值语义同源不冲突。
 *  排序：薄弱概念在前（正确率升序→作答数降序），非薄弱按作答数降序——消费方（coach Top3）
 *  取薄弱前缀即可，稀疏如实（无作答的概念不出现：JOIN 掉零作答概念）。 */
async function getConceptMemory(query, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 50)
  const rows = (await query(
    `SELECT c.id AS conceptId, c.title AS title,
            COUNT(a.id) AS attempts,
            SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) AS ok,
            SUM(${cognitiveWeightSql('q.cognitive_level')}) AS attW,
            SUM(CASE WHEN a.correct = 1 THEN ${cognitiveWeightSql('q.cognitive_level')} ELSE 0 END) AS okW,
            MAX(a.answered_at) AS lastPracticeAt,
            AVG(q.repetition) AS avgRepetition,
            AVG(q.ease_factor) AS avgEaseFactor
     FROM concepts c
     JOIN kp_concepts kc ON kc.concept_id = c.id
     JOIN quiz_maker_questions q ON q.knowledge_point_id = kc.kp_id AND q.status != 'retired'
     JOIN learning_attempts a ON json_extract(a.question_snapshot, '$.id') = q.id
     WHERE c.status != 'retired'
     GROUP BY c.id, c.title`
  )) || []
  const daysSince = (iso) => {
    if (!iso) return NaN
    const s = String(iso)
    const ts = Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z')
    return Number.isFinite(ts) ? Math.floor((Date.now() - ts) / 86400000) : NaN
  }
  const mapped = rows.map((r) => {
    const attempts = Number(r.attempts) || 0
    const correct = Number(r.ok) || 0
    const accuracy = attempts > 0 ? Math.round((correct / attempts) * 100) : null
    const attW = Number(r.attW) || 0
    const accuracyWeighted = attW > 0 ? Math.round(((Number(r.okW) || 0) / attW) * 100) : null
    const avgRep = Number(r.avgRepetition) || 0
    const avgEase = Number(r.avgEaseFactor) || 2.5
    return {
      conceptId: String(r.conceptId),
      title: String(r.title || r.conceptId),
      attempts,
      accuracy,
      accuracyWeighted,
      lastPracticeAt: r.lastPracticeAt || null,
      avgRepetition: Math.round(avgRep * 100) / 100,
      avgEaseFactor: Math.round(avgEase * 100) / 100,
      // 掌握分（0-100 归一，复用 F2 纯函数）：S3 起吃加权正确率（理解/应用错误证明力更高）；
      // weak 薄弱判据保持原始正确率——与白泽 query_weak_concepts 同族口径（作答 ≥2 且 <60）不漂移
      mastery: buildMasteryScore({ accuracy30: accuracyWeighted ?? accuracy, avgRep, avgEase, daysSinceLast: daysSince(r.lastPracticeAt) }),
      weak: attempts >= 2 && accuracy !== null && accuracy < 60,
    }
  })
  return mapped.sort((a, b) => {
    if (a.weak !== b.weak) return a.weak ? -1 : 1
    if (a.weak && b.weak && a.accuracy !== b.accuracy) return (a.accuracy || 0) - (b.accuracy || 0)
    return b.attempts - a.attempts
  }).slice(0, limit)
}

/** F3 域热力取数：KP 薄弱聚合并按文档标引域上卷（与 weakDomains 同源 join 链：
 *  KP→题→快照作答→文档→taxonomy_semantics.domain），补 attempts/accuracy 供热度着色 */
async function getDomainHeatmap(query, opts = {}) {
  const days = Math.min(Math.max(Number(opts.days) || 30, 7), 90)
  const rows = (await query(
    `SELECT COALESCE(NULLIF(ts.domain,''),'(未标引)') AS domain,
            COUNT(*) AS kps,
            SUM(CASE WHEN w.acc < 60 AND w.att >= 2 THEN 1 ELSE 0 END) AS weakKps,
            SUM(w.att) AS att30, SUM(w.ok) AS ok30
     FROM (
       SELECT kp.id AS kpId, kp.document_id AS docId, COUNT(a.id) AS att,
              SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) AS ok,
              SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) * 100.0 / COUNT(a.id) AS acc
       FROM knowledge_points kp
       JOIN quiz_maker_questions q ON q.knowledge_point_id = kp.id AND q.status != 'retired'
       JOIN learning_attempts a ON json_extract(a.question_snapshot, '$.id') = q.id
       WHERE a.answered_at >= datetime('now', ?)
       GROUP BY kp.id
     ) w
     LEFT JOIN taxonomy_semantics ts ON ts.doc_id = w.docId
     GROUP BY domain ORDER BY weakKps DESC, att30 DESC LIMIT 12`,
    [`-${days} day`]
  )) || []
  return rows.map((r) => {
    const att30 = Number(r.att30) || 0
    return { domain: String(r.domain), kps: Number(r.kps) || 0, weakKps: Number(r.weakKps) || 0, attempts30: att30, accuracy30: att30 > 0 ? Math.round(((Number(r.ok30) || 0) / att30) * 100) : null }
  })
}

/** F4 到期地平线取数：文档轨未来 N 天逐日到期量（规划器输入；只读，不生成任何调度） */
async function getDueHorizon(query, horizonDays = 60) {
  const h = Math.min(Math.max(Number(horizonDays) || 60, 7), 120)
  const rows = (await query(
    `SELECT date(next_review_at) AS day, COUNT(*) AS n
     FROM quiz_maker_doc_review
     WHERE next_review_at IS NOT NULL AND next_review_at > date('now') AND next_review_at <= date('now', ?)
     GROUP BY day ORDER BY day`,
    [`+${h} days`]
  )) || []
  return rows.map((r) => ({ day: String(r.day), due: Number(r.n) || 0 }))
}

/** F4 规划器纯函数：到期需求 ÷ 日容量 → 逐日计划与可行性判定（建议视图，不写调度）。
 *  backlog（neverPracticed）不在到期序列内——v1 只排已调度到期，消费方文案如实标注。 */
function buildPlannerPlan({ examDate, dueByDay, dailyAvg, today }) {
  const capacity = Math.max(Number(dailyAvg) || 0, 0)
  const base = typeof today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : new Date().toISOString().slice(0, 10)
  const exam = typeof examDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(examDate) ? examDate : null
  if (!exam || exam <= base) return { active: false }
  const dueMap = new Map((Array.isArray(dueByDay) ? dueByDay : []).map((r) => [String(r.day), Number(r.due) || 0]))
  const cursor = new Date(base + 'T00:00:00Z')
  const spanDays = Math.max(1, Math.round((new Date(exam + 'T00:00:00Z') - cursor) / 86400000))
  const days = []
  let totalDemand = 0
  for (let i = 0; i < spanDays; i++) {
    const key = cursor.toISOString().slice(0, 10)
    const due = dueMap.get(key) || 0
    totalDemand += due
    days.push({ date: key, due })
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  const capacityTotal = Math.round(capacity * spanDays * 10) / 10
  const feasible = capacity > 0 && totalDemand <= capacityTotal
  const advice = capacity <= 0
    ? '近 7 天没有作答记录，先练几天建立容量基线再来规划。'
    : feasible
      ? `按近 7 天日均 ${capacity} 篇的节奏，考前可以清完 ${totalDemand} 篇到期——保持即可。`
      : `到期总量 ${totalDemand} 篇 > 容量 ${capacityTotal} 篇：把日均提到 ${Math.ceil(totalDemand / spanDays)} 篇，或优先清薄弱文档。`
  return { active: true, examDate: exam, days, totalDemand, capacityTotal, dailyCapacity: capacity, feasible, advice }
}

/** 错因三分类·快速作答阈值（B5 表驱动策略的信号表值）：毫秒级冲动作答即错=粗心信号。
 *  S0 基线发现（2026-10-28，n=1465 错答）：8s 一刀切对点选题天然误判——客观题点选本就 <8s，
 *  99% 错答被灌进粗心桶。按题型分化（表驱动）：
 *  点选类（单选/判断/多选）冲动点击 <2.5s（没读题就选）；输入类保留 8s 口径（键入需要时间）。
 *  classifyMistake 未传 questionType 时回落 8s——存量调用与黄金锚行为零变化。 */
const MISTAKE_FAST_MS = 8000
const MISTAKE_FAST_MS_CHOICE = 2500
const MISTAKE_CHOICE_TYPES = ['single_choice', 'true_false', 'multi_choice']
function mistakeFastMs(questionType) {
  return MISTAKE_CHOICE_TYPES.includes(String(questionType || '')) ? MISTAKE_FAST_MS_CHOICE : MISTAKE_FAST_MS
}

/** 错因三分类规则表（B5，全部表驱动确定性——禁 LLM 做学习决策）：按数组序命中即停。
 *  信号只来自作答行本身（reaction_ms/was_due/question_type），规则可评审可回放：
 *  ① 粗心 careless：快速作答即错（按题型分化阈值冲动作答，知识多半在——忽略不提序）；
 *  ② 生疏 rusty：按期到期才错且非秒答（间隔走到头记忆仍衰减——缩短排入，提序）；
 *  ③ 知识断层 gap：其余（未到期就错/无反应时信号=根本没学会——置顶并建议回源文档）。 */
const MISTAKE_RULES = [
  { category: 'careless', match: (a) => Number.isFinite(a.reactionMs) && a.reactionMs < mistakeFastMs(a.questionType) },
  { category: 'rusty', match: (a) => a.wasDue === 1 },
  { category: 'gap', match: () => true },
]

/** 错因三分类纯函数（B5）：单条错误作答 → 'careless' | 'rusty' | 'gap'（确定性黄金锚） */
function classifyMistake({ reactionMs, wasDue, questionType } = {}) {
  const a = { reactionMs: reactionMs === null || reactionMs === undefined ? NaN : Number(reactionMs), wasDue: Number(wasDue), questionType }
  for (const rule of MISTAKE_RULES) {
    if (rule.match(a)) return rule.category
  }
  return 'gap'
}

/** 文档维度错因归因读模型（B5 归因改写策略的取数节）：近 N 天错误作答逐条三分类后按
 *  文档聚合，dominant=主导错因（计数最大；平票按 gap>rusty>careless 保守优先——往更需
 *  干预的方向处置）。消费方=study-coach today-plan 归因输入（排序策略表驱动改写）。
 *  只读聚合零回写：错因是策略输入，绝不写回作答轨迹（复利来自轨迹，存量零覆写）。 */
async function getMistakeAttribution(query, opts = {}) {
  const days = Math.min(Math.max(Number(opts.days) || 30, 7), 90)
  const rows = (await query(
    `SELECT document_id AS documentId, reaction_ms AS reactionMs, was_due AS wasDue, question_type AS questionType
     FROM ${PA}
     WHERE correct = 0 AND document_id IS NOT NULL AND answered_at >= datetime('now', ?)`,
    [`-${days} day`]
  )) || []
  const byDoc = new Map()
  for (const r of rows) {
    const key = String(r.documentId)
    const agg = byDoc.get(key) || { documentId: key, wrongCount: 0, gap: 0, rusty: 0, careless: 0 }
    agg[classifyMistake(r)] += 1
    agg.wrongCount += 1
    byDoc.set(key, agg)
  }
  const PRIORITY = ['gap', 'rusty', 'careless']
  return [...byDoc.values()]
    .map((agg) => ({
      ...agg,
      dominant: PRIORITY.slice().sort((x, y) => (agg[y] - agg[x]) || (PRIORITY.indexOf(x) - PRIORITY.indexOf(y)))[0],
    }))
    .sort((a, b) => b.wrongCount - a.wrongCount)
}

/** 到期文档队列（study-coach 今日集决策内核消费节）：到期时刻升序的 id/标题/到期时刻/正确率。
 *  复习态在自店表 quiz_maker_doc_review，行缺省=从未练习 → created_at 即到期（与 dueFroms 同口径）；
 *  正确率为文档维度实测（无作答为 null，消费方按最薄弱处理）。
 *  dismiss 排除（2026-11-17 今日页到期列表；R2 迁核=learning_due_dismissal）：核表行在即不进队列
 *  （用户性质判断=「无需学习」，题目与调度保留，重排后自然补位）。
 *  eligibility 排除（2026-11-18 复习列表源头过滤，用户方向）：出题官句子扫描判定不可出题
 *  （quiz_maker_doc_eligibility.eligible=0：清单式/过短/不可读）不进复习列表——上游治理，
 *  知识树「无需复习类型」的权威信号；未探测文档照常进列表（probeDueEligibility 后台预探）。
 *  filePath 透出（2026-11-19 行内打开文档，用户方向）：doc 目的地 openFile 需文件路径——
 *  只加不改，既有消费方（study-coach 今日集决策内核等）不受影响。 */
async function getDueQueue(query, limit = 50, now = new Date()) {
  const cap = Math.min(Math.max(Number(limit) || 50, 1), 200)
  const rows = (await query(
    `SELECT d.id AS id, d.title AS title, d.file_path AS filePath,
            COALESCE(NULLIF(dr.next_review_at, ''), d.created_at) AS dueFrom,
            (SELECT CASE WHEN COUNT(*) > 0 THEN ROUND(100.0 * SUM(CASE WHEN a.correct = 1 THEN 1 ELSE 0 END) / COUNT(*)) END
               FROM ${PA} a WHERE a.document_id = d.id) AS accuracy
     FROM documents d LEFT JOIN quiz_maker_doc_review dr ON dr.doc_id = d.id
     LEFT JOIN learning_due_dismissal dd ON dd.doc_id = d.id
     LEFT JOIN quiz_maker_doc_eligibility eg ON eg.doc_id = d.id
     WHERE dd.doc_id IS NULL
       AND (eg.doc_id IS NULL OR eg.eligible = 1)
       AND julianday(COALESCE(NULLIF(dr.next_review_at, ''), d.created_at)) IS NOT NULL
       AND julianday(COALESCE(NULLIF(dr.next_review_at, ''), d.created_at)) <= julianday(?)
     ORDER BY julianday(COALESCE(NULLIF(dr.next_review_at, ''), d.created_at)) ASC
     LIMIT ?`,
    [now.toISOString(), cap]
  )) || []
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    filePath: r.filePath,
    dueFrom: r.dueFrom,
    accuracy: r.accuracy === null || r.accuracy === undefined ? null : Number(r.accuracy),
  }))
}

/** 采集→消化漏斗（信号链 S4，2026-10-28）：四段全 SQL 可数口径——
 *  ① 到达：knownest-sys-hub 收件箱碎片入库文档数（路径归一反斜杠后匹配 sys.inbox/fragments，
 *  win32 file_path 为反斜杠形态，删除即出账）；
 *  ② 出题覆盖：挂题文档数/库总量；③ 练习覆盖：练过文档数；④ 库总量。
 *  诚实注：消化完成态（碎片 frontmatter product-doc 指针）是文件级状态，SQL 不可数——
 *  ①→② 之间如实留白（精确消化率待文件级状态入 SQL 的后续批，S0 基线同口径）。
 *  消费方=study_coach 现状聚合第五维：白泽据此主动建议「挑一篇最近采集的文档出题消化」
 *  ——触发式建议+用户批准后走 generate_questions，即 S4 尾钩（零管线侵入形态）。 */
async function getDigestFunnel(query) {
  const frag = ((await query(`SELECT COUNT(*) AS n FROM documents WHERE REPLACE(file_path, CHAR(92), '/') LIKE '%sys.inbox/fragments%'`)) || [])[0]
  const docs = ((await query('SELECT COUNT(*) AS n FROM documents')) || [])[0]
  const withQ = ((await query('SELECT COUNT(DISTINCT document_id) AS n FROM quiz_maker_questions WHERE document_id IS NOT NULL')) || [])[0]
  const practiced = ((await query('SELECT COUNT(DISTINCT document_id) AS n FROM learning_attempts WHERE document_id IS NOT NULL')) || [])[0]
  const fragmentsReceived = Number(frag?.n) || 0
  const docsTotal = Number(docs?.n) || 0
  const docsWithQuestions = Number(withQ?.n) || 0
  const docsPracticed = Number(practiced?.n) || 0
  return {
    fragmentsReceived,
    docsTotal,
    docsWithQuestions,
    docsPracticed,
    questionCoveragePct: docsTotal > 0 ? Math.round((docsWithQuestions / docsTotal) * 100) : null,
    practiceCoveragePct: docsTotal > 0 ? Math.round((docsPracticed / docsTotal) * 100) : null,
  }
}

module.exports = {
  getQuestions,
  getQuestionsForReview,
  sortByDuePriority,
  buildDomainPriorityMap,
  sortByDomainPriority,
  getDueBreakdown,
  /** 画像回流验证（评审缺口 2）：practice_source 归因列分组效果口径（单点，见函数头注释） */
  getPracticeSourceEffect,
  /** 画像域开练回流标记常量（插件内单源：意图载荷与效果口径分组同值） */
  PRACTICE_SOURCE_PROFILE,
  getRelearnQueue,
  getConceptMemory,
  getMistakeAttribution,
  classifyMistake,
  MISTAKE_RULES,
  MISTAKE_FAST_MS,
  MISTAKE_FAST_MS_CHOICE,
  mistakeFastMs,
  COGNITIVE_WEIGHTS,
  RECALL_WINDOW_DAYS,
  getDueQueue,
  getStreak,
  getWeakDocs,
  getDocStats,
  getStudySummary,
  getQuestionBankHealth,
  getPracticeDebtStats,
  getRetentionSeries,
  buildRetentionCurve,
  getMasteryByKp,
  buildMasteryScore,
  getDomainHeatmap,
  getDueHorizon,
  buildPlannerPlan,
  getDigestFunnel,
}
