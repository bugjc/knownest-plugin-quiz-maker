'use strict'

// ============================================================
// quiz-maker - 即时挖空术语模型（2026-11-25 P11 重写；全项目唯一入口，禁止重新实现）
// 管什么：「什么是一个术语」与「一句话该挖哪个词」——
//   ① 术语库构建：平台画像 concepts（归一化匹配，答案取原句片段）∪ 作者强调（加粗 / 行内代码标识符）
//      ∪ 并列标签（列表项、表格首列成组的「标签：释义」）∪ 拉丁缩写与驼峰标识符；
//   ② 可出题句扫描：标题 / 引用块 / 表格行 / 疑问句 / 枚举堆砌行不成题干；
//   ③ 选词：最长匹配、拉丁词边界、答案句内唯一、主题词排除、释义括注摘除、答案词元不泄底；
//   ④ 干扰项：只取本文术语库，按「同并列组 > 同小节 > 同大节 > 同文字形态 > 频次」排序，过质检闸 R6 同式。
// 不管什么：库存复用 / 负样本 / 质检闸 / 大师软门 / 入库（index.js practiceInstant 编排）。
// 被谁调用：index.js practiceInstant（正式出题与 probeDueEligibility 的 dryRun 同一口径）。
// 为什么重写（真数据 2026-11-25）：旧实现把「连续汉字串」当术语——没有词边界，靠 8 字上限贪婪截断，
//   《1. Netty 基本介绍》全量 14 题零合格（答案截断 / 动词短语成答案 / 标题与疑问句成题干 / 干扰项全是标题元数据词）。
// 纪律：纯函数，同输入必同输出，无 I/O；不做中文分词——词边界一律来自外部证据（画像、作者标记、拉丁词形）。
// ============================================================

const BLANK = '______'
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u // \p{} 属性转义必须带 u 标志，否则退化为字面量 p { L } 的集合
const LATN = /[A-Za-z0-9]/
const CJK_CHAR = /[\u4e00-\u9fff]/
/** 释义括注：以拉丁字母开头的括注（Blocking I/O，阻塞式 I/O / Zero-Copy）——留在题干里等于泄底 */
const GLOSS_OPEN = /^[（(]\s*[A-Za-z]/
const PAREN = /[（(][^（）()]*[）)]/g
/** 子句标记：完成体、判断、关联词——任意位置出现即非术语 */
const CLAUSE_ANY = /了|就是|不是|而是|如果|因为|所以|但是|然后|还是|可以|应该|应当|否则|于是|进而|从而|我们|你们|他们|它们|您/
/** 首尾虚词：功能词落在边界 = 短语或从句的残段 */
const FUNC_START = /^[的地得与和或将是把被让其此这那也就都还又才很太为#]/
const FUNC_END = /[的地得了是把其此这那也就都还又才很太以与及或等]$/
/** 非原子字符：断句、并列顿号、引号、书名号——术语内部不会出现 */
const NON_ATOMIC = /[。！？!?；;：:，,、"'“”‘’「」『』《》|>]/
/** 拉丁词元：前后紧邻字母数字或连接符时不独立成词（Non-blocking / io.netty） */
const LATIN_TOKEN = /(?<![A-Za-z0-9_.\/\\-])[A-Za-z][A-Za-z0-9]*(?![A-Za-z0-9_.\/\\-])/g
/** 行内代码只收标识符形态（类名 / 方法名）；命令、路径、表达式不成术语 */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_.\/-]*$/
/** 术语片段里允许出现的非字母数字字符：空白、斜杠、连字符、间隔号、加号（粘包/拆包、线程-Channel） */
const JOINER_ONLY = /[^\s/·+\-]/
/** 标识符邻接：纯拉丁术语键两侧紧邻点号/下划线 = 处在 java.nio.file.Path 这类标识符内部，不命中 */
const IDENT_ADJ = /[A-Za-z0-9_.]/
/** markdown 转义：`\-\*` 类转义反斜杠在清洗时剥除 */
const MD_ESCAPE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g
/** 参考资料节标题/独立行（含加粗形态「**参考资料**」）：节内不出题不收词——书目行「卷II」这类非知识内容曾混入题库 */
const REFS_HEADING = /^(#{1,6})\s*(参考资料|参考链接|参考|引用|链接|延伸阅读|推荐阅读|references?)\s*$/i
const REFS_LINE = /^(参考资料|参考链接|参考|引用|链接|延伸阅读|推荐阅读|references?)\s*[:：]?\s*$/i
/** 罗马数字词元：卷 I / 卷 II 的编号不是术语 */
const ROMAN_TOKEN = /^[IVXLC]+$/
/** 通用行文标签：独立出现时是版式词不是术语（长术语如「线程模型」不受影响——只拦完全相等的键） */
const GENERIC_LABELS = new Set(['关键', '注意', '特点', '说明', '总结', '重点', '核心', '背景', '目的', '结论',
  '示例', '提示', '补充', '优点', '缺点', '优势', '劣势', '误区', '场景', '摘要', '概述', '简介', '流程',
  '步骤', '答案', '问题', '对比', '区别', '联系', '作用', '方法', '原理', '意义', '价值', '分类', '组成',
  '正确', '错误', '验证', '结果', '输出', '输入'])
const HEADING = /^(#{1,6})\s+(.*)$/
const FENCE = /^\s*(```|~~~)/
const QUOTE_LINE = /^\s*>/
const TABLE_ROW = /^\s*\|.*\|\s*$/
const TABLE_SEP = /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/
const LIST_ITEM = /^(\s*)(?:[-*+]|\d+[.、)])\s+(.*)$/
const LABEL = /^\*\*(.+?)\*\*\s*[：:]\s*(.*)$/
const BOLD = /\*\*(.+?)\*\*/g
const CODE_SPAN = /`([^`\n]+)`/g
const INTERROG_START = /^(为什么|为何|如何|怎么|怎样|哪些|哪个|哪种|什么是|什么|何时|谁|请问)/
const CLAUSE_PUNCT = /[，,。；;：]/
const SEGMENT = /([^。！？!?\n]+)([。！？!?])?/g

/** 归一化（与 stdlib question-qc / quiz-grounding 同式）：仅保留字母与数字并小写——匹配键与质检闸同一口径 */
function normalizeTerm(text) {
  const m = String(text || '').toLowerCase().match(/[\p{L}\p{N}]/gu)
  return m ? m.join('') : ''
}

/** 归一化 + 原文下标映射（按码点遍历，与 normalizeTerm 同口径） */
function normalizeWithMap(text) {
  let norm = ''
  const map = []
  let i = 0
  for (const ch of text) {
    if (LETTER_OR_DIGIT.test(ch)) {
      const low = ch.toLowerCase()
      if (low.length === ch.length) { norm += low; map.push(i) }
    }
    i += ch.length
  }
  return { norm, map }
}

/** 术语核心：摘除括注后的片段（BIO（Blocking I/O，阻塞式 I/O） → BIO） */
function termCore(text) {
  return String(text || '').replace(PAREN, ' ').replace(/\s+/g, ' ').trim()
}

/** 术语形态闸：原子性 + 非子句 + 边界非虚词 + 长度 */
function termShapeOk(core) {
  if (!core) return false
  if (NON_ATOMIC.test(core) || CLAUSE_ANY.test(core) || FUNC_START.test(core) || FUNC_END.test(core)) return false
  const n = normalizeTerm(core)
  if (n.length < 2) return false
  const hasCjk = CJK_CHAR.test(core)
  const hasLatin = /[A-Za-z]/.test(core)
  if (!hasCjk && !hasLatin) return false
  return n.length <= (hasCjk && !hasLatin ? 16 : 40)
}

/** 句子清洗：双链取别名、剥 emoji / 强调标记 / 列表符 / 表格竖线，折叠空白（沿用既有规则） */
function cleanSentence(x) {
  return String(x || '')
    .replace(/\[\[([^\]]*)\]\]/g, (_, inner) => {
      // wikilink 取显示别名（[[路径/别名]] 或 [[路径\别名]] 的最后一段）
      const parts = String(inner).split(/[\\/]/)
      return parts[parts.length - 1] || ''
    })
    .replace(/[✅❌⚠️🔥💡📌🎯🚀✨⭐️☑️✔️]/gu, '')
    .replace(MD_ESCAPE, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/^\s*\d+[.、)\]]\s*/, '')
    .replace(/\s*\|\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 判断句子是否适合出题（长度与行首形态；沿用既有规则） */
function usableSentence(s) {
  const t = s.trim()
  if (t.length < 15 || t.length > 120) return false
  if (/^[#\-\|>`!\[]/.test(t)) return false
  if (/^[0-9\s]+$/.test(t)) return false
  return true
}

/** 枚举堆砌行：≥2 个顿号且没有任何断句标点（「A、B、C 等概念」）——无可挖语境 */
function enumerationHeavy(s) {
  return (s.match(/、/g) || []).length >= 2 && !CLAUSE_PUNCT.test(s)
}

function emphasisSpans(text) {
  return emphasisRanges(text).map((r) => r[2])
}

/** 作者标记的术语区间：加粗与行内代码的 [起, 止, 文本]——整体成词，内部词元不再独立成术语 */
function emphasisRanges(text) {
  const ranges = []
  for (const m of text.matchAll(BOLD)) {
    const inner = m[1].replace(/`/g, ' ').replace(/\s+/g, ' ').trim()
    if (inner) ranges.push([m.index, m.index + m[0].length, { text: inner, bold: true }])
  }
  for (const m of text.matchAll(CODE_SPAN)) {
    if (ranges.some(([s, e]) => m.index >= s && m.index < e)) continue
    ranges.push([m.index, m.index + m[0].length, { text: m[1].trim(), bold: false }])
  }
  return ranges
}

/** 括注置空（等长替换，保持下标对齐）：括注内的词不计——释义里的 Blocking / Non 不是术语 */
function blankParens(text) {
  return text.replace(PAREN, (m) => ' '.repeat(m.length))
}

function tableCells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
}

function countOccurrences(hay, needle) {
  if (!needle) return 0
  let n = 0
  let p = hay.indexOf(needle)
  while (p !== -1) { n++; p = hay.indexOf(needle, p + 1) }
  return n
}

function bigrams(s) {
  const set = new Set()
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2))
  return set
}

/** 与 stdlib question-qc 的 R6 同式：a 的 bigram 在 b 中的命中数 / 两者较小集合的大小 */
function bigramOverlap(a, b) {
  const sa = bigrams(a)
  const sb = bigrams(b)
  if (sa.size === 0 || sb.size === 0) return 0
  let found = 0
  for (const g of sa) if (sb.has(g)) found++
  return found / Math.min(sa.size, sb.size)
}

/** 两选项不可共存：相同、归一化互含、bigram 重叠 ≥0.85（双向查，严于质检闸单向查） */
function optionsClash(a, b) {
  return a === b || a.includes(b) || b.includes(a)
    || bigramOverlap(a, b) >= 0.85 || bigramOverlap(b, a) >= 0.85
}

/** 答案的词元：按非字母数字切分后的连续段（ByteBuf 内存池 → ByteBuf / 内存池），≥2 字的参与泄底检查 */
function answerTokens(text) {
  return String(text || '').split(/[^\p{L}\p{N}]+/u).map(normalizeTerm).filter((t) => t.length >= 2)
}

/** 释义括注的结束下标（rest 以括号开头）；找不到闭合返回 0 */
function glossEnd(rest) {
  let depth = 0
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i]
    if (c === '（' || c === '(') depth++
    else if (c === '）' || c === ')') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return 0
}

/**
 * 构建术语库与可出题句（纯函数）。
 * @param {string} content 文档全文（Markdown）
 * @param {{concepts?: string[], tech?: string, title?: string}} opts 画像 concepts / 关键词 tech / 文档标题
 * @returns {{sentences: Array<{text: string, section: number, h2: number}>, vocab: {units: object[], byKey: Map}, excluded: Set}}
 */
function prepareDoc(content, opts = {}) {
  const units = new Map()
  const sentences = []
  const prose = [] // 句子来源行：{ text（已摘括注）, raw, section, h2 }
  const nameCount = new Map()
  let cjkChars = 0
  let latinChars = 0
  let section = -1
  let h2 = -1
  let inFence = false
  let inRefs = false // 参考资料节：不出题不收词
  let listId = null
  let listIndent = -1
  let tableId = null
  let tableRows = 0

  const addUnit = (text, source, group) => {
    const core = termCore(text)
    if (!termShapeOk(core)) return false
    const key = normalizeTerm(core)
    if (GENERIC_LABELS.has(key)) return false // 「关键：」「特点：」这类行文标签不是术语
    let u = units.get(key)
    if (!u) {
      u = { key, text: core, sources: [], group: null, sections: new Set(), h2s: new Set(), freq: 0, kind: 'term', order: units.size }
      units.set(key, u)
    }
    if (!u.sources.includes(source)) u.sources.push(source)
    if (group && !u.group) u.group = group
    return true
  }
  const addEmphasis = (text, group) => {
    for (const span of emphasisSpans(text)) {
      if (!span.bold && !IDENTIFIER.test(span.text)) continue
      addUnit(span.text, 'emphasis', group)
    }
  }
  const pushSegments = (text, ctx, label) => {
    let first = true
    for (const m of text.matchAll(SEGMENT)) {
      const seg = cleanSentence(m[1])
      if (!seg) continue
      const isQuestion = m[2] === '？' || m[2] === '?'
      const s = (label && first ? `${cleanSentence(label)}：` : '') + seg.replace(/[；;]\s*$/, '')
      first = false
      if (!usableSentence(s) || isQuestion || INTERROG_START.test(s)) continue
      if (/[\[\]]|基础技术\/|基础知识\//.test(s) || enumerationHeavy(s)) continue
      sentences.push({ text: s, section: ctx.section, h2: ctx.h2 })
    }
  }

  const body = String(content || '')
    .replace(/^\uFEFF/, '')
    // frontmatter 只认文件头（旧式 `---[\s\S]*?---` 会把无 frontmatter 文档两条分隔线之间的正文一起剥掉）
    .replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '')
    .replace(/\r\n?/g, '\n')
  const lines = body.split('\n')

  // 概念先入库（无位置信息；出现的小节在下方按行回填）
  if (Array.isArray(opts.concepts)) {
    for (const c of opts.concepts) {
      if (typeof c === 'string') addUnit(c, 'concept', null)
    }
  }

  lines.forEach((raw, idx) => {
    if (FENCE.test(raw)) { inFence = !inFence; listId = null; tableId = null; return }
    if (inFence) return
    const line = raw.trimEnd()
    if (!line.trim()) return // 空行不打断列表（宽松列表）
    const heading = line.match(HEADING)
    if (heading) {
      section = idx
      if (heading[1].length === 2) h2 = idx
      inRefs = REFS_HEADING.test(line)
      listId = null
      tableId = null
      return
    }
    if (REFS_LINE.test(line.trim().replace(/\*\*|__|`/g, ''))) { inRefs = true; listId = null; tableId = null; return }
    if (inRefs) { listId = null; tableId = null; return }
    if (QUOTE_LINE.test(line)) { listId = null; tableId = null; return } // 引用块=元数据 / 标注，不是术语也不是题干
    if (TABLE_SEP.test(line)) { listId = null; return }
    if (TABLE_ROW.test(line)) {
      if (tableId === null) { tableId = `t${idx}`; tableRows = 0 }
      const cells = tableCells(line)
      tableRows += 1
      if (tableRows > 1 && cells[0]) addUnit(cells[0].replace(/[`*]/g, ''), 'label', tableId) // 首行为表头
      for (const cell of cells.slice(1)) addEmphasis(cell, null)
      listId = null
      return // 表格行拼不成通顺题干：只取术语，不出题
    }
    tableId = null
    const item = line.match(LIST_ITEM)
    const ctx = { section, h2 }
    if (item) {
      const indent = item[1].length
      if (listId === null || indent !== listIndent) { listId = `l${idx}`; listIndent = indent }
      const rest = item[2]
      const labeled = rest.match(LABEL)
      if (labeled) {
        // 标签本身过术语形态闸才拼进题干（「标签：释义」是定义句）；引号包裹的引述句（常见误区）只是行文，不拼
        const termLabel = addUnit(labeled[1].replace(/`/g, ''), 'label', listId)
        prose.push({ text: labeled[2], raw: labeled[2], ...ctx })
        addEmphasis(labeled[2], null)
        pushSegments(labeled[2], ctx, termLabel ? labeled[1] : null)
      } else {
        prose.push({ text: rest, raw: rest, ...ctx })
        addEmphasis(rest, null)
        pushSegments(rest, ctx, null)
      }
      return
    }
    listId = null
    // 段落行首的「**X**：」是行文标签（关键洞察 / 注意 / 定义），不是术语
    const paraLabeled = line.match(LABEL)
    const text = paraLabeled ? paraLabeled[2] : line
    if (!paraLabeled) addEmphasis(line, null)
    prose.push({ text, raw: text, ...ctx })
    pushSegments(text, ctx, null)
  })

  // 拉丁词元：缩写与驼峰标识符可做答案；首字母大写且复现的专名（Netty / Java）只做干扰项。
  // 专名判定只在中文为主的文档里成立（英文行文里首字母大写的多是普通词）。
  const latin = []
  for (const p of prose) {
    const bare = blankParens(p.text)
    const marked = emphasisRanges(p.text) // 加粗 / 行内代码整体成词，内部的词元不再独立成术语（EPoll Bug 里的 EPoll）
    for (const ch of bare) {
      if (CJK_CHAR.test(ch)) cjkChars += 1
      else if (/[A-Za-z]/.test(ch)) latinChars += 1
    }
    for (const m of bare.matchAll(LATIN_TOKEN)) {
      if (marked.some(([s, e]) => m.index >= s && m.index < e)) continue
      latin.push(m[0])
    }
  }
  const cjkDominant = cjkChars >= latinChars
  for (const token of latin) {
    if (ROMAN_TOKEN.test(token)) continue // 卷 I / 卷 II 的编号
    if (/[A-Z]/.test(token.slice(1))) addUnit(token, 'latin', null)
    else if (/[A-Z]/.test(token[0])) nameCount.set(token, (nameCount.get(token) || 0) + 1)
  }
  if (cjkDominant) {
    for (const [token, n] of nameCount) {
      if (n >= 2) addUnit(token, 'name', null)
    }
  }

  // 并列标签成组才算术语：孤立标签退回行文标签（不成词）
  const groupSize = new Map()
  for (const u of units.values()) {
    if (u.sources.includes('label')) groupSize.set(u.group, (groupSize.get(u.group) || 0) + 1)
  }
  for (const [key, u] of [...units]) {
    if (u.sources.includes('label') && (groupSize.get(u.group) || 0) < 2) {
      u.sources = u.sources.filter((s) => s !== 'label')
      u.group = null
      if (u.sources.length === 0) units.delete(key)
    }
  }

  // 按行回填：频次、出现的小节、原文形态（画像串是小写无空格形态，展示要用原文）
  const proseNorm = prose.map((p) => {
    const bare = blankParens(p.text)
    return { norm: normalizeTerm(bare), bare, section: p.section, h2: p.h2 }
  })
  for (const u of units.values()) {
    u.kind = u.sources.some((s) => s !== 'name') ? 'term' : 'name'
    let surfaced = u.sources.some((s) => s !== 'concept')
    for (const p of proseNorm) {
      if (!p.norm.includes(u.key)) continue
      u.freq += 1
      u.sections.add(p.section)
      u.h2s.add(p.h2)
      if (!surfaced) {
        const hit = normalizeWithMap(p.bare)
        const at = hit.norm.indexOf(u.key)
        if (at !== -1) { u.text = p.bare.slice(hit.map[at], hit.map[at + u.key.length - 1] + 1); surfaced = true }
      }
    }
  }

  // 主题词不当答案：文档讲的就是它，挖它没有回忆价值（可当干扰项）
  const excluded = new Set()
  const tech = normalizeTerm(opts.tech)
  if (tech.length >= 2) excluded.add(tech)
  for (const tok of String(opts.title || '').split(/[^\p{L}\p{N}]+/u)) {
    const n = normalizeTerm(tok)
    if (n.length >= 2) excluded.add(n)
  }

  return { sentences, vocab: { units: [...units.values()], byKey: units }, excluded }
}

/** 在句子里找出全部术语出现位（最长匹配优先、互不重叠；拉丁词有词边界；标识符内部不命中；汉字串不得跨标点拼接） */
function findTermMatches(text, vocab) {
  const { norm, map } = normalizeWithMap(text)
  const found = []
  for (const u of vocab.units) {
    const k = u.key
    if (!k || norm.length < k.length) continue
    const headLatin = LATN.test(k[0])
    const tailLatin = LATN.test(k[k.length - 1])
    // 纯拉丁键按标识符口径查边界（java.nio.file.Path 内部的 nio 不是术语）；混合键仍按字母数字口径
    const pureLatin = !CJK_CHAR.test(k)
    const headBlocked = (c) => (pureLatin ? IDENT_ADJ : LATN).test(c)
    const tailBlocked = (c) => (pureLatin ? IDENT_ADJ : LATN).test(c)
    let p = norm.indexOf(k)
    while (p !== -1) {
      const start = map[p]
      const end = map[p + k.length - 1] + 1
      const span = text.slice(start, end)
      const ok = !(headLatin && start > 0 && headBlocked(text[start - 1]))
        && !(tailLatin && end < text.length && tailBlocked(text[end]))
        && !JOINER_ONLY.test(span.replace(/[\p{L}\p{N}]/gu, ''))
      if (ok) found.push({ key: k, unit: u, start, end, text: span })
      p = norm.indexOf(k, p + 1)
    }
  }
  found.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start))
  const picked = []
  let lastEnd = -1
  for (const m of found) {
    if (m.start >= lastEnd) { picked.push(m); lastEnd = m.end }
  }
  return picked
}

/** 题干：挖掉术语；术语后紧跟释义括注时一并摘除 */
function buildStem(text, m) {
  let end = m.end
  const rest = text.slice(end)
  if (GLOSS_OPEN.test(rest)) end += glossEnd(rest)
  return (text.slice(0, m.start) + BLANK + text.slice(end)).replace(/\s+/g, ' ').trim()
}

/** 干扰项：同并列组 > 同小节 > 同大节 > 同文字形态 > 长度相近 > 频次；与答案及已选项互不冲突 */
function chooseDistractors(answer, sentence, doc, stemNorm) {
  const a = answer.key
  const aLatin = /[a-z0-9]/.test(a)
  const ranked = []
  for (const u of doc.vocab.units) {
    const k = u.key
    if (k === a || k.includes(a) || a.includes(k) || stemNorm.includes(k)) continue
    const score = (answer.group && u.group === answer.group ? 100 : 0)
      + (u.sections.has(sentence.section) ? 40 : 0)
      + (u.h2s.has(sentence.h2) ? 20 : 0)
      + ((/[a-z0-9]/.test(k)) === aLatin ? 12 : 0)
      + (Math.abs(k.length - a.length) <= 2 ? 6 : 0)
      + Math.min(u.freq, 4)
    ranked.push({ u, score })
  }
  ranked.sort((x, y) => y.score - x.score || x.u.order - y.u.order)
  const out = []
  const chosen = [a]
  for (const { u } of ranked) {
    if (chosen.some((k) => optionsClash(k, u.key))) continue
    out.push(u.text)
    chosen.push(u.key)
    if (out.length === 3) break
  }
  return out.length === 3 ? out : null
}

/**
 * 为一句选词挖空：从左到右取第一个过全部守卫的术语。
 * @returns {{sentence: string, answer: string, question: string, distractors: string[], key: string}|null}
 */
function pickCloze(sentence, doc) {
  const matches = findTermMatches(sentence.text, doc.vocab)
  if (matches.length === 0) return null
  const sentenceNorm = normalizeTerm(sentence.text)
  for (const m of matches) {
    const u = m.unit
    if (u.kind !== 'term' || doc.excluded.has(u.key)) continue
    if (countOccurrences(sentenceNorm, u.key) !== 1) continue // 句内再现=歧义或泄底
    const question = buildStem(sentence.text, m)
    const stemNorm = normalizeTerm(question)
    if (answerTokens(m.text).some((t) => stemNorm.includes(t))) continue
    const distractors = chooseDistractors(u, sentence, doc, stemNorm)
    if (!distractors) continue
    return { sentence: sentence.text, answer: m.text, question, distractors, key: u.key }
  }
  return null
}

/** 全句枚举（文档顺序）——黄金用例与人工过目用 */
function enumerateClozes(doc) {
  return doc.sentences.map((s) => pickCloze(s, doc)).filter(Boolean)
}

module.exports = { prepareDoc, findTermMatches, pickCloze, enumerateClozes, normalizeTerm, termShapeOk }
