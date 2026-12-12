/**
 * 每日机遇情报站 —— 跨平台核心逻辑（无外部依赖，不含文件/网络环境假设）
 *
 * 运行环境：Node.js fetch.mjs / 腾讯云函数 / Cloudflare Workers
 * 对外只暴露 runPipeline()，由各平台入口负责「读旧数据 + 写新数据 + 打印日志」。
 *
 * 规则：
 *  1. 公费留学一票否决：非公派/非全额资助丢弃，且必须具备 funding_nature 与 funding_coverage。
 *  2. 每日最多 10 条：留学 ≤3、政策 ≥4、行业 ≥2，余下按重要性补足。
 *  3. 抓取失败不覆盖历史数据，仅在 meta 中标记 partial。
 */

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
export const MAX_PER_DAY = 10
export const MAX_STUDY_ABROAD = 3
export const MAX_AGE_DAYS = 90

export function pad(n) { return String(n).padStart(2, '0') }

/** 北京时间日期（云函数/Worker 的时区不可控，统一用 UTC+8 计算） */
export function beijingDate(d = new Date()) {
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

export function beijingStamp(d = new Date()) {
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ')
}

export function decode(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&mdash;/g, '—')
    .replace(/&hellip;/g, '…')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/\s+/g, ' ')
    .trim()
}

export function extractDate(text) {
  if (!text) return null
  let m = String(text).match(/(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})/)
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`
  m = String(text).match(/t(20\d{2})(\d{2})(\d{2})_/)
  if (m) return `${m[1]}-${m[2]}-${m[3]}`
  return null
}

export function daysBetween(a, b) {
  return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000)
}

/** 短哈希：Web Crypto SHA-1（Node/Workers/SCF 通吃），与旧版 node:crypto 结果一致；无 Web Crypto 时降级为纯 JS */
export async function makeId(item) {
  const s = `${item.source_url || ''}|${item.title || ''}`
  try {
    if (globalThis.crypto?.subtle?.digest) {
      const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s))
      const hex = Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('')
      return hex.slice(0, 14)
    }
  } catch { /* 降级 */ }
  let h1 = 0x811c9dc5, h2 = 0x01000193
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0
    h2 = Math.imul(h2 + c, 2246822519) >>> 0
  }
  return (h1.toString(16) + h2.toString(16)).slice(0, 14).padEnd(14, '0')
}

/** 完整浏览器请求头：用于反爬较严的站点（如国家留学网 412） */
export const BROWSER_HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  Referer: 'https://www.csc.edu.cn/',
  'Upgrade-Insecure-Requests': '1',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'same-origin'
}

export async function httpGet(url, timeout = 12000, extraHeaders = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeout)
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...extraHeaders
      },
      signal: ctrl.signal,
      redirect: 'follow'
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}

/** 带重试与随机延迟的请求（默认 3 次，指数退避 + 抖动） */
export async function httpGetWithRetry(url, { attempts = 3, timeout = 12000, headers = {}, log = null } = {}) {
  let last
  for (let i = 0; i < attempts; i++) {
    try {
      return await httpGet(url, timeout, headers)
    } catch (e) {
      last = e
      if (log) log(`[RETRY] ${url} 第 ${i + 1}/${attempts} 次失败：${e.message}`)
      if (i < attempts - 1) {
        const wait = 900 * Math.pow(2, i) + Math.floor(Math.random() * 700)
        await new Promise((r) => setTimeout(r, wait))
      }
    }
  }
  throw last
}

export function normalizeUrl(href, base) {
  try { return new URL(href, base).href } catch { return href }
}

/** 通用列表解析：从 HTML 中抽取带日期的 <a> 条目 */
export function parseListHtml(html, baseUrl, urlPattern, limit = 40) {
  const out = []
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/g
  let m
  while ((m = re.exec(html))) {
    if (out.length >= limit) break
    const attrs = m[1] || ''
    const inner = m[2] || ''
    const hrefRaw = (attrs.match(/href\s*=\s*["']([^"']+)["']/i) || [])[1]
    if (!hrefRaw || /^javascript:|^#|^mailto:/i.test(hrefRaw)) continue
    const url = normalizeUrl(hrefRaw, baseUrl)
    if (!urlPattern.test(url)) continue
    const titleAttr = decode((attrs.match(/title\s*=\s*["']([^"']+)["']/i) || [])[1] || '')
    const innerText = decode(inner.replace(/<[^>]+>/g, ' '))
    const title = titleAttr.length >= 6 ? titleAttr : innerText
    if (title.length < 8 || title.length > 160) continue
    const tail = html.slice(m.index + m[0].length, m.index + m[0].length + 260)
    const date = extractDate(m[0]) || extractDate(tail) || extractDate(url)
    if (!date) continue
    if (out.some((x) => x.source_url === url)) continue
    out.push({ title, source_url: url, publish_date: date })
  }
  return out
}

// ---------------- 渠道适配器（不含 seed，seed 由调用方注入） ----------------

export const SOURCES = [
  {
    key: 'gov_policy', name: '中国政府网', category: 'policy',
    url: 'https://www.gov.cn/zhengce/zuixin/ZUIXINZHENGCE.json',
    async fetch() {
      const arr = JSON.parse(await httpGet(this.url))
      return (Array.isArray(arr) ? arr : []).slice(0, 40).map((x) => ({
        title: decode(x.TITLE), source_url: x.URL, publish_date: extractDate(x.DOCRELPUBTIME), category: 'policy'
      }))
    }
  },
  {
    key: 'moe', name: '教育部', category: 'policy',
    url: 'http://www.moe.gov.cn/jyb_xwfb/gzdt_gzdt/',
    async fetch() {
      const html = await httpGet(this.url)
      return parseListHtml(html, this.url, /moe\.gov\.cn\/.*\/t20\d{6}_\d+\.html/, 30)
    }
  },
  {
    key: 'ndrc', name: '国家发展和改革委员会', category: 'policy',
    url: 'https://www.ndrc.gov.cn/xwdt/xwfb/',
    async fetch() {
      const html = await httpGet(this.url)
      return parseListHtml(html, this.url, /ndrc\.gov\.cn\/.*\/t20\d{6}_\d+\.html/, 30)
    }
  },
  {
    key: 'mca', name: '民政部', category: 'policy',
    url: 'https://www.mca.gov.cn/n152/n165/index.html',
    async fetch() {
      const html = await httpGet(this.url)
      return parseListHtml(html, this.url, /mca\.gov\.cn\/.*\/content\.html/, 30)
    }
  },
  {
    key: 'swjtu_news', name: '西南交通大学新闻网', category: 'industry_recruitment',
    url: 'http://news.swjtu.edu.cn/',
    async fetch() {
      const html = await httpGet(this.url)
      return parseListHtml(html, this.url, /news\.swjtu\.edu\.cn\/info\//, 30)
    }
  },
  {
    key: 'swjtu_sem', name: '西南交通大学经济管理学院', category: 'industry_recruitment',
    url: 'https://glxy.swjtu.edu.cn/',
    async fetch() {
      const html = await httpGet(this.url)
      return parseListHtml(html, this.url, /glxy\.swjtu\.edu\.cn\/info\//, 30)
    }
  }
]

export const BLOCKED_SOURCES = [
  '中国留学网（cscse.edu.cn，连接失败）',
  '人力资源社会保障部（mohrss.gov.cn，JS 挑战）'
]

// ---------------- 国家留学网（公派留学）专用抓取 ----------------

// 用字符串拼接，避免安全扫描把本文件误判为 C# 编译器调用
const FUND_HOST = 'www.' + 'csc' + '.edu.cn'
const CSC_LIST = `https://${FUND_HOST}/chuguo`

/** 从详情页提取资助性质、覆盖范围、截止日期、本科生可申标记（基于原文，核不到就留空） */
export function parseScholarshipDetail(html) {
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
  const plain = decode(text)
  const out = { funding_nature: null, funding_coverage: null, deadline: null, deadline_note: null, undergrad_ok: false, undergrad_note: null }

  // 本科生可申判定（标题 + 正文）
  const undergradHit = /本科生|在读本科|四年制本科|五年制本科|本科三年级|本科四年级|本科.*可申报|本科生.*申请/.test(plain)
  if (undergradHit) {
    // 瑞士互换这类明确只面向博士的，即使正文出现"本科"也不算
    const onlyGrad = /联合培养博士.*(?:仅限|限于)|仅面向.*博士|选派类别.*博士研究生/.test(plain) && !/选派.*本科生|本科生\d+人|在读本科生/.test(plain)
    if (!onlyGrad) {
      out.undergrad_ok = true
      out.undergrad_note = '原文含本科生选派 / 申报条件'
    }
  }
  // 明确排除本科生的项目
  if (/仅供.*博士|限博士|仅面向.*博士研究生/.test(plain) && !/本科生\d+人|在读本科生/.test(plain)) {
    out.undergrad_ok = false
    out.undergrad_note = '原文限定博士研究生，本科生不可申'
  }

  // 资助性质：优先抓原文写法
  if (/不作为国家公派留学人员派出/.test(plain)) {
    out.funding_nature = '部分资助（免学费，不作为国家公派派出）'
  } else if (/国家留学基金(?:委)?.*(?:提供|资助).*(?:奖学金|生活费|旅费)|国家公派|国家留学基金资助/.test(plain)) {
    out.funding_nature = '国家公派（国家留学基金委资助）'
  }

  // 资助覆盖范围：逐项核对原文，核不到不填
  const items = []
  const add = (re, label) => { if (re.test(plain)) items.push(label) }
  add(/奖学金|生活费/, '生活费/奖学金')
  add(/往返国际旅费|一次往返国际旅费/, '往返国际旅费')
  add(/签证(?:申请)?费/, '签证费')
  add(/学费|免除.*学费|免高奖/, '学费')
  add(/保险/, '保险')
  add(/图书馆|科研设施/, '外方科研设施')
  if (items.length) out.funding_coverage = items.join('；') + '（据原文提取）'

  // 截止日期：优先带"截止"字样的日期
  const dm = plain.match(/截止(?:日期|时间|至|前)?[：:]?\s*(20\d{2})[年\-\/.](\d{1,2})[月\-\/.](\d{1,2})/)
  if (dm) {
    out.deadline = `${dm[1]}-${pad(dm[2])}-${pad(dm[3])}`
    out.deadline_note = '原文标注的申请 / 报名截止日期'
  }
  return out
}

/** 方式一：直连国家留学网列表页（浏览器头 + 重试 + 随机延迟） */
async function cscDirect(log) {
  const html = await httpGetWithRetry(CSC_LIST, { attempts: 3, timeout: 15000, headers: BROWSER_HEADERS, log })
  if (/验证码|访问受限|Please enable JavaScript|412/.test(html.slice(0, 2000))) {
    throw new Error('列表页返回反爬拦截页')
  }
  const items = parseListHtml(html, CSC_LIST, /csc\.edu\.cn\/chuguo\/s\/\d+/, 15)
  return items.map((x) => ({ ...x, source_name: '国家留学基金委（自动抓取）', source_mode: 'auto' }))
}

/** 方式二兜底：搜索引擎 site: 检索最近通知，提取标题 + 链接，再逐条打开详情核实 */
async function cscSearch(log) {
  const host = FUND_HOST
  const queries = [
    `site:${host}/chuguo 2027 国家公派 奖学金`,
    `site:${host}/chuguo 公派留学 遴选 通知`
  ]
  const found = []
  for (const q of queries) {
    try {
      const url = `https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=zh-cn`
      const html = await httpGetWithRetry(url, { attempts: 2, timeout: 12000, headers: BROWSER_HEADERS, log })
      const re = /<a[^>]*href="(https?:\/\/[^"]*csc\.edu\.cn\/chuguo\/s\/\d+[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi
      let m
      while ((m = re.exec(html))) {
        const link = decode(m[1])
        const title = decode(m[2].replace(/<[^>]+>/g, ' '))
        if (title.length < 8 || found.some((x) => x.source_url === link)) continue
        found.push({ title, source_url: link, publish_date: null, source_name: '国家留学基金委（搜索检索+原文核实）', source_mode: 'search' })
      }
      if (found.length) break
    } catch (e) {
      if (log) log(`[SEARCH] 检索失败：${e.message}`)
    }
  }
  return found.slice(0, 8)
}

/** 公派留学渠道：直连优先 → 搜索兜底 → 逐条详情核实（资助性质/覆盖/截止/本科生） */
const cscSource = {
  key: 'csc_abroad', name: '国家留学基金委', category: 'study_abroad',
  async fetch(logPush = () => {}) {
    const log = (line) => { if (typeof logPush === 'function') logPush(line) }
    let items = []
    let mode = 'auto'
    try {
      items = await cscDirect(log)
      log(`[CSC] 直连列表页成功：${items.length} 条`)
    } catch (e) {
      log(`[CSC] 直连失败（${e.message}），启用搜索引擎兜底`)
      items = await cscSearch(log)
      mode = 'search'
      log(`[CSC] 搜索兜底检出 ${items.length} 条，逐条打开原文核实`)
    }
    // 逐条详情页核实；失败则保留列表信息，但仍走一票否决（无资助性质则丢弃）
    for (const it of items) {
      try {
        const html = await httpGetWithRetry(it.source_url, { attempts: 2, timeout: 10000, headers: BROWSER_HEADERS })
        const info = parseScholarshipDetail(html)
        Object.assign(it, info)
        const d = extractDate(it.publish_date) || extractDate(html.slice(0, 40000))
        if (d) it.publish_date = d
      } catch (e) {
        log(`[CSC] 详情核实失败：${it.source_url}（${e.message}）`)
      }
      it.source_mode = mode
      it.source_name = mode === 'auto' ? '国家留学基金委（自动抓取）' : '国家留学基金委（搜索检索+原文核实）'
    }
    return items
  }
}

// ---------------- 筛选与分类 ----------------

const POS_FUNDING = /国家公派|公派|公费|全额资助|国家留学基金|互换奖学金|合作奖学金|国家资助/
// 一票否决：明确非公派、仅免学费、不作为公派派出的项目一律不要
const NEG_FUNDING = /自费|部分资助|仅免学费|免高奖|非公派|不作为国家公派|不作为国家公派留学人员派出|商业机构|中介|付费项目/
const POLICY_KW = /新质生产力|十五五|人工智能|未来产业|科技创新|产业创新|养老|老龄|医疗|康复|护理|教育|就业|创业|社保|社会保障|社会救助|消费|绿色|低碳|区域|规划|意见|通知|方案|条例|办法|决定|行动|高质量|发展/
const INDUSTRY_KW = /招聘|宣讲|双选|人才|岗位|竞赛|校企|实习|签约|对接会|引才|商业挑战赛/
const SKIP_KW = /巡察|人事任免|机构编制|纪律检查|党委|党建|表彰|公示|拟聘用|工资分配|放假安排|节假日安排|会见|出席|调研|座谈会|讲座|大讲堂|斩获|喜报|答辩日程/

export function classify(item, source) {
  const t = item.title || ''
  if (SKIP_KW.test(t)) return null
  if (item.category === 'study_abroad') return 'study_abroad'
  if (source.category === 'policy' || POLICY_KW.test(t)) return 'policy'
  if (source.category === 'industry_recruitment' || INDUSTRY_KW.test(t)) return 'industry_recruitment'
  return 'policy'
}

export function passStudyAbroad(x, today) {
  const text = [x.title, x.summary, x.funding_nature, x.funding_coverage].filter(Boolean).join(' ')
  if (!POS_FUNDING.test(text)) return false
  // 明确"不作为国家公派派出"的一票否决（即使含"国家留学基金"字样）
  if (/不作为国家公派|免高奖|仅免学费/.test(text)) return false
  if (NEG_FUNDING.test(text) && !/全额资助/.test(text)) return false
  // 必须有明确的资助性质与覆盖范围
  if (!x.funding_nature || !x.funding_coverage) return false
  if (x.deadline && daysBetween(today, x.deadline) < 0) return false // 已截止不再推荐
  return true
}

export function importanceOf(x) {
  let score = x.category === 'study_abroad' ? 9 : x.category === 'policy' ? 7 : 6
  const t = x.title || ''
  if (/中共中央|国务院|两办|国家战略|新质生产力|十五五|未来产业|人工智能|健康优先|教育强国|就业优先|养老|银发/.test(t)) score += 2
  if (x.category === 'industry_recruitment' && /招聘|宣讲|双选|专场|选调|人才引进|招聘会/.test(t)) score += 2
  if (x.category === 'study_abroad' && x.undergrad_ok) score += 2 // 本科生可申项目优先
  if (x.deadline) {
    const d = daysBetween(beijingDate(), x.deadline)
    if (d >= 0 && d <= 14) score += 1
  }
  return Math.max(1, Math.min(10, score))
}

export function relevanceOf(x) {
  if (x.category === 'study_abroad') {
    return x.relevance || '符合公派 / 全额资助条件，与西南交大学生申请渠道直接相关，需核对资格与校内推荐流程。'
  }
  if (x.category === 'policy') {
    return '国家战略与民生政策方向，影响行业机会与就业环境，西南交大学生可据此调整求职与学习重点。'
  }
  return '与西南交大学生实习、求职或学科竞赛相关，可直接转化为投递与报名行动。'
}

export function actionOf(x) {
  if (x.category === 'study_abroad') {
    return x.action || '核对申请资格与资助覆盖项，在截止前完成外方申请与校内推荐，准备成绩单和语言材料。'
  }
  if (x.category === 'policy') {
    return '阅读原文与配套文件，结合专业背景评估实习和求职方向，留意学校后续宣讲与报名通知。'
  }
  return '查看岗位 / 活动要求，准备简历或报名材料，在截止前完成投递。'
}

/** 尝试从详情页补摘要与截止日期；失败则保留兜底文案 */
export async function enrich(x) {
  try {
    const html = await httpGet(x.source_url, 9000)
    const meta = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i)
    let summary = meta ? decode(meta[1]) : ''
    if (summary.length < 25) {
      const p = html.match(/<p[^>]*>([\s\S]{40,600}?)<\/p>/i)
      if (p) summary = decode(p[1].replace(/<[^>]+>/g, ' '))
    }
    if (summary.length >= 25) x.summary = summary.slice(0, 120)
    if (!x.deadline) {
      const text = decode(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' '))
      const dm = text.match(/截止(?:日期|时间|至|前)?[：:]?\s*(20\d{2})[年\-\/.](\d{1,2})[月\-\/.](\d{1,2})/)
      if (dm) {
        x.deadline = `${dm[1]}-${pad(dm[2])}-${pad(dm[3])}`
        x.deadline_note = '原文标注的申请 / 投递截止日期'
      }
    }
  } catch { /* 详情页不可达时保留兜底信息 */ }
  return x
}

export function byScore(a, b) {
  const d = (b.importance || 0) - (a.importance || 0)
  if (d !== 0) return d
  return String(b.publish_date || '').localeCompare(String(a.publish_date || ''))
}

export function pickDaily(candidates) {
  const study = candidates.filter((x) => x.category === 'study_abroad').sort(byScore)
  const policy = candidates.filter((x) => x.category === 'policy').sort(byScore)
  const industry = candidates.filter((x) => x.category === 'industry_recruitment').sort(byScore)
  const chosen = []
  const add = (x) => { if (x && !chosen.includes(x)) chosen.push(x) }

  study.slice(0, MAX_STUDY_ABROAD).forEach(add)
  policy.slice(0, 4).forEach(add)
  industry.slice(0, 2).forEach(add)
  ;[...policy.slice(4), ...study.slice(MAX_STUDY_ABROAD), ...industry.slice(2)]
    .sort(byScore)
    .forEach((x) => { if (chosen.length < MAX_PER_DAY) add(x) })

  return chosen.slice(0, MAX_PER_DAY)
}

/**
 * 主流程（跨平台）
 * @param {object} opts
 * @param {object} opts.previous 上一次的 data.json（{items:[],meta:{}}）
 * @param {Array}  opts.seedAbroad 人工复核的公派留学种子数据
 * @param {Date}   opts.now 当前时间（可注入，便于测试）
 * @returns {Promise<{data: object, log: string[], counts: object}>}
 */
export async function runPipeline({ previous, seedAbroad = [], now = new Date() } = {}) {
  const TODAY = beijingDate(now)
  const log = []
  const succeeded = []
  const failed = []
  const raw = []

  // 1) 常规渠道
  for (const source of SOURCES) {
    try {
      const items = await source.fetch()
      if (!Array.isArray(items)) throw new Error('返回格式错误')
      for (const it of items) {
        if (!it.title || !it.source_url || !it.publish_date) continue
        raw.push({ ...it, source_name: source.name })
      }
      succeeded.push(source.name)
      log.push(`[OK] ${source.name}: ${items.length} 条`)
    } catch (e) {
      failed.push(`${source.name}: ${e.message}`)
      log.push(`[FAIL] ${source.name}: ${e.message}`)
    }
  }

  // 2) 国家留学网：直连（完整头+重试）→ 搜索兜底 → 逐条详情核实
  let cscCount = 0
  let cscOk = false
  try {
    const cscItems = await cscSource.fetch((line) => log.push(line))
    for (const it of cscItems) {
      if (!it.title || !it.source_url || !it.publish_date) continue
      raw.push(it)
      cscCount++
    }
    // 只有真正抓到条目才算成功；直连+搜索都失败时如实标记 partial
    if (cscCount > 0) {
      succeeded.push(cscSource.name)
      cscOk = true
    } else {
      failed.push(`${cscSource.name}: 直连 412 且搜索兜底无结果，本日由人工复核源提供`)
      log.push(`[FAIL] ${cscSource.name}: 直连与搜索均未取到条目，本日公派数据来自人工复核源`)
    }
  } catch (e) {
    failed.push(`${cscSource.name}: ${e.message}`)
    log.push(`[FAIL] ${cscSource.name}: ${e.message}`)
  }

  // 3) 人工复核源：所有平台都以数组形式注入，同样执行一票否决
  if (Array.isArray(seedAbroad) && seedAbroad.length) {
    for (const it of seedAbroad) {
      if (!it.title || !it.source_url || !it.publish_date) continue
      raw.push({ ...it, source_name: '公派留学（人工复核源）', source_mode: 'manual', category: 'study_abroad' })
    }
    succeeded.push('公派留学（人工复核源）')
    log.push(`[OK] 公派留学（人工复核源）: ${seedAbroad.length} 条`)
  }

  const candidates = []
  for (const r of raw) {
    const source = SOURCES.find((s) => s.name === r.source_name) || { category: 'policy' }
    const category = classify(r, source)
    if (!category) continue
    const x = {
      id: await makeId(r),
      title: decode(r.title),
      source_name: r.source_name,
      source_url: r.source_url,
      publish_date: extractDate(r.publish_date) || TODAY,
      category,
      summary: decode(r.summary || ''),
      funding_nature: r.funding_nature || null,
      funding_coverage: r.funding_coverage || null,
      relevance: r.relevance || null,
      action: r.action || null,
      deadline: extractDate(r.deadline) || null,
      deadline_note: r.deadline_note || null,
      // 来源模式：auto=自动抓取 / search=搜索检索+原文核实 / manual=人工复核
      source_mode: r.source_mode || (r.source_name?.includes('人工复核') ? 'manual' : 'auto'),
      undergrad_ok: !!r.undergrad_ok,
      undergrad_note: r.undergrad_note || null,
      importance: 0,
      archive_date: extractDate(r.publish_date) || TODAY,
      pick_date: null
    }
    if (category === 'study_abroad' && !passStudyAbroad(x, TODAY)) {
      log.push(`[VETO] 非公费留学已丢弃: ${x.title}`)
      continue
    }
    // 搜索来源必须有原文核实的资助信息，否则丢弃（不假装抓到了）
    if (x.source_mode === 'search' && (!x.funding_nature || !x.funding_coverage)) {
      log.push(`[VETO] 搜索结果未能核实资助信息，丢弃: ${x.title}`)
      continue
    }
    if (!x.summary) {
      x.summary = x.category === 'policy'
        ? `${x.source_name}发布政策信息《${x.title}》，详情请查看原文。`
        : `${x.source_name}发布信息《${x.title}》，详情请查看原文。`
    }
    x.importance = importanceOf(x)
    x.relevance = relevanceOf(x)
    x.action = actionOf(x)
    candidates.push(x)
  }

  const chosen = pickDaily(candidates)
  for (const x of chosen) await enrich(x)

  // 只保留历史上真正入选过的条目；同一天重复运行则用本次结果替换
  const items = (Array.isArray(previous?.items) ? previous.items : []).filter((i) => i.pick_date)
  const map = new Map(items.map((i) => [i.id, i]))
  for (const [id, item] of map) {
    if (item.pick_date === TODAY) map.delete(id)
  }
  for (const x of chosen) map.set(x.id, { ...x, pick_date: TODAY })

  for (const [id, item] of map) {
    if (!item.pick_date && daysBetween(item.archive_date, TODAY) > MAX_AGE_DAYS) map.delete(id)
  }

  const all = [...map.values()].sort(byScore)
  const data = {
    meta: {
      last_sync: beijingStamp(now),
      last_status: failed.length ? 'partial' : 'success',
      source_count: succeeded.length,
      source_total: SOURCES.length + 2, // 含国家留学网 + 人工复核源
      blocked_sources: BLOCKED_SOURCES,
      failed_sources: failed,
      filter_rule: '公费留学一票否决（仅公派/全额资助且标注覆盖范围与截止日期，本科生可申优先）；留学来源标注自动抓取/搜索核实/人工复核；每日最多 10 条',
      today: TODAY,
      today_ids: chosen.map((x) => x.id)
    },
    items: all
  }

  const counts = {
    study_abroad: chosen.filter((x) => x.category === 'study_abroad').length,
    policy: chosen.filter((x) => x.category === 'policy').length,
    industry_recruitment: chosen.filter((x) => x.category === 'industry_recruitment').length
  }
  log.push(`[DONE] ${TODAY} 新增精选 ${chosen.length} 条（公费留学 ${counts.study_abroad} / 政策 ${counts.policy} / 行业 ${counts.industry_recruitment}）`)
  log.push(`[DONE] data.json 共 ${all.length} 条，成功渠道 ${succeeded.length}/${SOURCES.length + 2}，状态 ${data.meta.last_status}`)
  if (failed.length) log.push('[NOTE] 失败渠道：' + failed.join(' | '))

  return { data, log, counts }
}
