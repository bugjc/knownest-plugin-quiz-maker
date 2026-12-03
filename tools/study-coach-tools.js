// ============================================================
// Baize - 学习教练（M13：认知四力编排）
//
// 管什么：study_coach 聚合五维数据——薄弱缺口图谱（M9）/ 到期复习（M6 骨架）/
//         偏好记忆（M10 核心层）/ 工具健康（M11）/ 采集消化漏斗（S4）/ 画像趋势
//         （画像信号层 S8：经 invokeAsset 消费内核画像 v2，不自算，失败缺省）——输出结构化
//         「学习现状」供 LLM 做个性化规划（"我该学什么/帮我规划"类问题的综合素材）。
// 不管什么：规划推理由 LLM 完成（本工具只供数据与结构）、提醒触达（study-coach 域）、
//          题目调度。
// 被谁调用：tool-registry（LLM 编排）。
// ============================================================

const caliber = require('../lib/learning-caliber')

// 薄弱文档查询（原 knowledge-graph-tools 共享实现随迁：纯 SQL，ctx.query 白名单面）
function getWeakDocuments(ctx, limit = 5) {
  return ctx.query(
    `SELECT DISTINCT d.id, d.title FROM quiz_maker_questions q
     JOIN documents d ON q.document_id = d.id
     WHERE q.status = 'confirmed' AND (
       SELECT AVG(CASE WHEN a.correct = 1 THEN 100.0 ELSE 0 END)
       FROM quiz_maker_question_attempts a WHERE a.question_id = q.id
     ) < 60 LIMIT ${limit}`,
  )
}

/**
 * 注册学习教练工具
 * @param {import('../tool-registry').ToolRegistry} registry
 */
function registerLearningCoachTools(context) {
  context.registerAgentTool(
    {
      name: 'study_coach',
      // P3-1 注册即声明（exposure/rationale 与 tool-exposure.js 基线快照同值——改基线=评审可见）
      exposure: 'read-only',
      rationale: '纯读：四维现状聚合（薄弱 SQL/到期 breakdown/偏好记忆读/工具状态提示），零写零外联',
      description: '聚合学习现状五维数据（薄弱缺口图谱/到期复习/用户偏好记忆/工具状态/采集消化漏斗；内核画像可用时附第六维「画像趋势」：深度域/学习优先级前2域及方向/贡献方，来源=内核画像 v2）生成结构化现状报告，作为个性化学习规划的素材。用户问「我该学什么/帮我规划学习/我现在什么水平/下一步学哪块」时必须先用本工具取数再做规划——禁止凭感觉规划。漏斗节若显示采集多而出题覆盖低，规划里应主动建议「挑一篇最近采集的文档出题消化」（触发式建议，用户批准后再调 generate_questions）——禁止未经批准自动出题。',
      parameters: {
        type: 'object',
        properties: {
          focus: { type: 'string', description: '可选：用户当前关注的主题/关键词（会尝试匹配薄弱文档的关联知识）' }
        }
      }
    },
    async (args) => {
      const ctx = context
      if (!ctx) return { output: '', error: '插件上下文不可用' }
      const sections = []
      try {
        // 维度1 薄弱缺口（M9 图谱传播）
        try {
          const weakDocs = await getWeakDocuments(ctx) || []
          const weakParts = []
          for (const wd of weakDocs.slice(0, 3)) {
            const neighbors = await ctx.query(
              `SELECT d.title FROM document_relations dr
               JOIN documents d ON dr.target_id = d.id WHERE dr.source_id = ?
               UNION ALL
               SELECT d.title FROM document_relations dr
               JOIN documents d ON dr.source_id = d.id WHERE dr.target_id = ? LIMIT 5`,
              [wd.id, wd.id],
            )
            weakParts.push({ title: wd.title, related: (neighbors || []).map((n) => n.title) })
          }
          sections.push({
            title: '① 薄弱缺口（正确率<60% 的文档及其关联前置）',
            body: weakParts.length
              ? weakParts.map((p) => `- 「${p.title}」关联：${p.related.length ? p.related.join('、') : '（无关联文档）'}`).join('\n')
              : '当前无薄弱文档',
          })
        } catch (e) { sections.push({ title: '① 薄弱缺口', body: `(查询失败: ${e.message})` }) }

        // 维度2 待复习（口径统一批 D2：getDueBreakdown 单源清偿面总账,禁 LIMIT 截断）
        let due = 0
        let neverPracticed = 0
        try {
          const b = (await caliber.getDueBreakdown(ctx.query)) || {}
          due = Number(b.dueAll) || 0
          neverPracticed = Number(b.neverPracticed) || 0
        } catch { /* 降级 */ }
        sections.push({ title: '② 待复习', body: `${due} 篇待复习${neverPracticed > 0 ? `（含 ${neverPracticed} 篇未开始）` : ''}${due > 0 ? '——建议规划里优先安排' : ''}` })

        // 维度3 用户偏好与目标（M10 核心层记忆——规划必须尊重的约束）
        try {
          const mems = (context._memoryStore ? context._memoryStore.getRecent(50) : [])
            .filter((m) => m.category === 'user_preference' || m.category === 'user_profile')
            .slice(0, 5)
          sections.push({
            title: '③ 用户偏好与目标（规划必须遵守的约束）',
            body: mems.length ? mems.map((m) => `- [${m.category}] ${m.title}: ${String(m.content || '').slice(0, 60)}`).join('\n') : '（暂无核心记忆）',
          })
        } catch (e) { sections.push({ title: '③ 用户偏好与目标', body: `(查询失败: ${e.message})` }) }

        // 维度4 白泽自身状态（M11 自省——工具故障会影响执行规划的能力）
        // 沙箱 ctx 无 toolHealth 面（自省力是内核工具面）：该维降级为平台提示（原容错语义）
        sections.push({ title: '④ 工具状态', body: '（工具健康遥测在内核工具面，此处不可用）' })

        // 维度5 采集→消化漏斗（信号链 S4）：采集多而出题覆盖低=消化断层——白泽据此触发
        // 「建议消化」对话（用户批准后走 generate_questions，来源已是用户学习材料）
        try {
          const f = await caliber.getDigestFunnel(ctx.query)
          const digestNudge = f.docsTotal > 0 && f.questionCoveragePct !== null && f.questionCoveragePct < 10
            ? '——采集量远大于出题覆盖：建议在规划里放一步「挑一篇最近采集的文档出题消化」（先征求用户同意）'
            : ''
          sections.push({
            title: '⑤ 采集→消化漏斗',
            body: `到达 ${f.fragmentsReceived} 篇采集 · 出题覆盖 ${f.docsWithQuestions}/${f.docsTotal}（${f.questionCoveragePct ?? '—'}%） · 练过 ${f.docsPracticed} 篇${digestNudge}`,
          })
        } catch (e) { sections.push({ title: '⑤ 采集→消化漏斗', body: `(查询失败: ${e.message})` }) }

        // 维度6 画像趋势（画像信号层 S8，消费内核不自算）：经 invokeAsset 取内核画像 v2，
        // 输出深度域 / 学习优先级前 2 域及方向词 / 贡献方——priorityScore 内核单源派生，
        // 本侧只取数呈现（内核外无第二份公式）；invokeAsset 失败/无数据 = 该段缺省
        // （其余五维照旧，不裸抛——降级语义）。direction 词映射 zh（工具输出是模型读者面）。
        try {
          const p = await ctx.invokeAsset('kernel/user-profile', 'getProfile', [])
          if (p && Array.isArray(p.domains) && p.domains.length > 0) {
            const DIR = { rising: '上升', declining: '下降', stable: '平稳', unknown: '基线不足' }
            const trendBy = new Map((Array.isArray(p.trend) ? p.trend : []).map((t) => [String(t && t.domain), String((t && t.direction) || 'unknown')]))
            const top2 = p.domains.slice()
              .sort((a, b) => (Number(b && b.priorityScore) || 0) - (Number(a && a.priorityScore) || 0))
              .slice(0, 2)
              .map((d) => `${d.domain}（优先级 ${Number(d.priorityScore) || 0}，${DIR[trendBy.get(String(d.domain))] || '基线不足'}）`)
            const contributors = Array.isArray(p.contributors) && p.contributors.length ? p.contributors.join('、') : '（无）'
            sections.push({
              title: '⑥ 画像趋势（来源：内核画像 v2）',
              body: `深度域：${p.depthDomain || '（尚无活跃域）'} · 学习优先级前 2：${top2.join('、')} · 贡献方：${contributors}`,
            })
          }
        } catch { /* 画像通道不可用 = 该段缺省（降级语义，不裸抛） */ }

        // ⑦ 回流效果（画像回流验证管道 2026-11-13，评审缺口 2）：practice_source 分组对比——
        // 画像域开练 vs 非画像驱动基线的作答正确率。样本 <5 如实「样本不足」（不设阈值断言、
        // 不造数）；口径单源=caliber.getPracticeSourceEffect（插件内直调，非资产门——同插件域）
        try {
          const eff = await ctx.invoke('getPracticeSourceEffect', [])
          const profiled = (eff || []).find((x) => x.practiceSource === 'profile-domain')
          const plain = (eff || []).find((x) => !x.practiceSource)
          if (profiled && profiled.attempts >= 5) {
            const base = plain ? `${plain.attempts} 题 · 正确率 ${plain.accuracy}%` : '暂无非画像驱动作答'
            sections.push({
              title: '⑦ 回流效果（来源：practice_source 归因列）',
              body: `画像域开练：${profiled.attempts} 题 · 正确率 ${profiled.accuracy}% ｜ 非画像驱动基线：${base}——对比样本持续积累中，规划可参考但勿过度解读小样本差异。`,
            })
          } else {
            sections.push({
              title: '⑦ 回流效果（来源：practice_source 归因列）',
              body: '画像域开练样本不足（<5 题）——从画像 Tab「复习该域」开练即积累对比样本。',
            })
          }
        } catch { /* 效果口径不可用 = 该段缺省（降级语义，不裸抛） */ }
      } catch (err) {
        return { output: '', error: `学习现状聚合失败: ${(err && err.message) || err}` }
      }

      const focus = String(args?.focus || '').trim()
      const output = [
        `=== 学习现状报告（${new Date().toISOString().slice(0, 10)}）${focus ? `｜关注: ${focus}` : ''} ===`,
        ...sections.map((s) => `\n${s.title}\n${s.body}`),
        `\n=== 请基于以上${sections.length}维数据生成学习规划：优先级（薄弱×到期${sections.length > 5 ? '×画像趋势' : ''}）、每天节奏（尊重偏好）、先用哪些关联文档补前置；采集消化断层明显时先建议消化再上新。规划要具体到文档名与题目数，不要泛泛而谈。 ===`,
      ].join('\n')
      return { output }
    }
  )
}

module.exports = { registerLearningCoachTools }
