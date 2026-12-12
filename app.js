(function () {
  'use strict'

  var CATEGORY_LABEL = {
    policy: '国家战略 / 民生政策',
    study_abroad: '公费留学',
    industry_recruitment: '行业 / 招聘'
  }

  var state = {
    items: [],
    meta: {},
    category: 'all',
    date: 'all',
    keyword: '',
    deadlineOnly: false,
    undergradOnly: false
  }

  function $(id) { return document.getElementById(id) }

  function esc(value) {
    if (value === null || value === undefined) return ''
    return String(value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }

  function shortDate(value) {
    if (!value) return ''
    var parts = String(value).slice(0, 10).split('-')
    return parts.length === 3 ? parts[1] + '-' + parts[2] : String(value)
  }

  function weekday(value) {
    var d = new Date(String(value).slice(0, 10) + 'T00:00:00Z')
    if (isNaN(d.getTime())) return ''
    return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getUTCDay()]
  }

  function daysUntil(value) {
    if (!value) return null
    var now = new Date()
    var today = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0')
    var a = new Date(String(value).slice(0, 10) + 'T00:00:00Z')
    var b = new Date(today + 'T00:00:00Z')
    return Math.round((a - b) / 86400000)
  }

  function deadlineText(value, note) {
    var days = daysUntil(value)
    if (days === null) return ''
    if (days < 0) return { text: '已截止 · ' + shortDate(value), note: note || '', urgent: false }
    if (days === 0) return { text: '今日截止 · ' + shortDate(value), note: note || '', urgent: true }
    if (days <= 3) return { text: '还剩 ' + days + ' 天 · 截止 ' + shortDate(value), note: note || '', urgent: true }
    return { text: '截止 ' + shortDate(value) + ' · 还剩 ' + days + ' 天', note: note || '', urgent: false }
  }

  function importanceStars(importance) {
    var n = Math.max(1, Math.min(5, Math.round((Number(importance) || 5) / 2)))
    return '重要度 ' + '★'.repeat(n) + '☆'.repeat(5 - n)
  }

  function setLoading() {
    $('list').innerHTML = '<div class="state-card"><div class="spinner"></div><p>正在加载情报…</p></div>'
  }

  function setError(message) {
    $('list').innerHTML = '<div class="state-card"><p>情报加载失败</p><p>' + esc(message) + '</p><p>请确认 data.json 已由抓取脚本生成并随网站一起发布。</p></div>'
    $('syncText').textContent = '数据读取失败'
    $('syncPill').className = 'sync-pill error'
  }

  // 数据源：config.js 的 window.DATA_URL（默认同目录 data.json），云函数方案可指向远程地址
  async function loadData() {
    var base = (window.DATA_URL || 'data.json').replace(/[?&]t=\d+.*$/, '')
    var sep = base.indexOf('?') >= 0 ? '&' : '?'
    var res = await fetch(base + sep + 't=' + Date.now(), { cache: 'no-store' })
    if (!res.ok) throw new Error('无法读取 data.json（HTTP ' + res.status + '）')
    var data = await res.json()
    if (!data || !Array.isArray(data.items)) throw new Error('data.json 格式不正确')
    state.items = data.items
    state.meta = data.meta || {}
    renderSync()
    buildDateOptions()
    renderStats()
    render()
  }

  function renderSync() {
    var t = state.meta.last_sync || ''
    var status = state.meta.last_status || ''
    $('syncText').textContent = t ? '更新 ' + shortDate(t) + ' ' + String(t).slice(11, 16) : '暂无更新时间'
    var pill = $('syncPill')
    var notice = $('syncNotice')
    if (status === 'partial' || status === 'failed') {
      pill.className = 'sync-pill partial'
      notice.hidden = false
      notice.textContent = '部分官方渠道本次抓取失败，已保留历史情报数据。当前展示的是截至 ' + t + ' 的最新可用数据。'
    } else {
      pill.className = 'sync-pill'
      notice.hidden = true
    }
    var note = $('sourceNote')
    if (note) {
      var blocked = state.meta.blocked_sources || []
      note.textContent = blocked.length
        ? '自动抓取受限渠道：' + blocked.join('；') + '。相关公派信息由人工复核源补充，同样执行公费留学一票否决。'
        : ''
    }
  }

  function buildDateOptions() {
    var dates = {}
    state.items.forEach(function (item) { if (item.pick_date) dates[item.pick_date] = true })
    var sorted = Object.keys(dates).sort().reverse()
    var select = $('dateSelect')
    select.innerHTML = '<option value="all">全部归档</option>' + sorted.map(function (d) {
      return '<option value="' + esc(d) + '">' + esc(d) + ' ' + weekday(d) + '</option>'
    }).join('')
  }

  function renderStats() {
    if (!state.items.length) {
      $('statToday').textContent = '0'
      $('statTotal').textContent = '0'
      $('statDeadline').textContent = '0'
      return
    }
    var dates = state.items.map(function (i) { return i.pick_date }).filter(Boolean).sort().reverse()
    var latest = state.meta.today || dates[0]
    $('statToday').textContent = state.items.filter(function (i) { return i.pick_date === latest }).length
    $('statTotal').textContent = state.items.length
    $('statDeadline').textContent = state.items.filter(function (i) {
      var d = daysUntil(i.deadline)
      return d !== null && d >= 0 && d <= 7
    }).length
  }

  function matches(item) {
    if (state.category !== 'all' && item.category !== state.category) return false
    if (state.date !== 'all' && item.pick_date !== state.date) return false
    if (state.deadlineOnly && !item.deadline) return false
    if (state.undergradOnly && !item.undergrad_ok) return false
    if (state.keyword) {
      var haystack = [item.title, item.source_name, item.summary, item.relevance,
        item.action, item.funding_nature, item.funding_coverage, item.deadline_note, item.undergrad_note]
        .filter(Boolean).join(' ').toLowerCase()
      if (haystack.indexOf(state.keyword.toLowerCase()) === -1) return false
    }
    return true
  }

  var SOURCE_MODE_LABEL = {
    auto: '自动抓取',
    search: '搜索核实',
    manual: '人工复核'
  }

  function cardHtml(item) {
    var dl = deadlineText(item.deadline, item.deadline_note)
    var isStudy = item.category === 'study_abroad'
    var isToday = item.pick_date === state.meta.today
    var modeLabel = SOURCE_MODE_LABEL[item.source_mode] || '自动抓取'

    var detail = ''
    if (isStudy) {
      detail += '<div class="detail">' +
        '<div class="detail-row funding"><span class="label">资助性质</span><span class="value">' + esc(item.funding_nature || '未标注') + '</span></div>' +
        '<div class="detail-row"><span class="label">覆盖范围</span><span class="value">' + esc(item.funding_coverage || '未标注') + '</span></div>' +
        (item.undergrad_note ? '<div class="detail-row"><span class="label">本科生资格</span><span class="value">' + esc(item.undergrad_note) + '</span></div>' : '') +
        '</div>'
    }

    detail += '<div class="detail">' +
      '<div class="detail-row"><span class="label">关联理由</span><span class="value">' + esc(item.relevance) + '</span></div>' +
      '<div class="detail-row"><span class="label">建议行动</span><span class="value">' + esc(item.action) + '</span></div>' +
      '</div>'

    var deadlineHtml = dl.text
      ? '<div class="deadline-box' + (dl.urgent ? ' urgent' : '') + '"><span class="clock">◷</span><span>' + esc(dl.text) +
        (dl.note ? '<span class="deadline-note">' + esc(dl.note) + '</span>' : '') + '</span></div>'
      : ''

    return '<article class="card">' +
      '<div class="card-top">' +
        '<span class="badge ' + esc(item.category) + '">' + esc(CATEGORY_LABEL[item.category] || item.category) + '</span>' +
        (isStudy && item.undergrad_ok ? '<span class="undergrad-tag">本科生可申</span>' : '') +
        (isToday ? '<span class="today-tag">今日精选</span>' : '') +
        '<span class="importance">' + importanceStars(item.importance) + '</span>' +
      '</div>' +
      '<h3>' + esc(item.title) + '</h3>' +
      '<div class="card-meta">' + esc(item.source_name) + ' · 发布于 ' + esc(shortDate(item.archive_date)) + '</div>' +
      '<p class="summary">' + esc(item.summary) + '</p>' +
      detail + deadlineHtml +
      '<div class="card-footer">' +
        '<span class="source-tag" title="数据获取方式">来源：' + esc(item.source_name) + ' · ' + esc(modeLabel) + '</span>' +
        '<a class="orig-link" href="' + esc(item.source_url) + '" target="_blank" rel="noopener noreferrer">查看原文 ↗</a>' +
      '</div>' +
      '</article>'
  }

  function render() {
    var list = state.items.filter(matches)
    $('resultMeta').textContent = '共 ' + list.length + ' 条情报' +
      (state.keyword ? ' · 关键词「' + state.keyword + '」' : '') +
      (state.date !== 'all' ? ' · ' + state.date : '')

    if (!list.length) {
      $('list').innerHTML = '<div class="state-card"><p>没有符合条件的情报</p><p>试试更换分类、日期或关键词</p></div>'
      return
    }

    var groups = {}
    list.forEach(function (item) {
      var key = item.pick_date || '未标注日期'
      if (!groups[key]) groups[key] = []
      groups[key].push(item)
    })

    var keys = Object.keys(groups).sort().reverse()
    $('list').innerHTML = keys.map(function (key) {
      return '<div class="date-group"><div class="date-heading"><strong>' + esc(key) +
        (key === state.meta.today ? ' · 今日' : '') +
        '</strong><span>' + (weekday(key) || '') + ' · ' + groups[key].length + ' 条</span></div>' +
        groups[key].map(cardHtml).join('') + '</div>'
    }).join('')
  }

  function bindEvents() {
    $('categoryTabs').addEventListener('click', function (e) {
      var btn = e.target.closest('.tab')
      if (!btn) return
      state.category = btn.dataset.cat
      Array.prototype.forEach.call(this.querySelectorAll('.tab'), function (t) {
        t.classList.toggle('active', t === btn)
      })
      render()
    })

    $('dateSelect').addEventListener('change', function () {
      state.date = this.value
      render()
    })

    $('searchInput').addEventListener('input', function () {
      state.keyword = this.value.trim()
      render()
    })

    $('deadlineOnly').addEventListener('change', function () {
      state.deadlineOnly = this.checked
      render()
    })

    var ug = $('undergradOnly')
    if (ug) ug.addEventListener('change', function () {
      state.undergradOnly = this.checked
      render()
    })
  }

  bindEvents()
  setLoading()
  loadData().catch(function (err) {
    setError(err && err.message ? err.message : '未知错误')
  })
})()
