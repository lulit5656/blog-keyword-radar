/* ──────────────────────────────  키워드 레이더  ──────────────────────────────
   docs/data/radar.json (오늘 스냅샷) + docs/data/history.json (날짜별 누적)
   측정되지 않은 값(null)은 화면에서 '-' 로 표시한다. 추정치를 만들지 않는다.
--------------------------------------------------------------------------- */

const LS = {
  theme: 'radar.theme',
  field: 'radar.field',
  blog: 'radar.blog',
  tracked: 'radar.trackedKeywords',
};

const state = {
  radar: null,
  history: null,
  field: '전체',
  blog: '전체',
  tab: 'today',
  series: 'today',
  open: new Set(),
  showAll: false,
  weekQuery: '',
  modal: null,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/* ── 저장소 ─────────────────────────────────────────────── */
function lsGet(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}
function lsSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 저장 실패는 무시 */
  }
}

/* ── 숫자 도우미 ────────────────────────────────────────── */
function fmt(n) {
  if (n === null || n === undefined) return '-';
  return n.toLocaleString('ko-KR');
}
function fmtCount(n, capped) {
  if (n === null || n === undefined) return '-';
  if (capped) return '1,000+';
  return n.toLocaleString('ko-KR');
}
function deltaOf(kw) {
  if (kw.today === null || kw.today === undefined) return null;
  if (kw.yesterday === null || kw.yesterday === undefined) return null;
  // 한쪽이라도 1,000건에서 잘렸으면 정확한 차이를 모른다
  if (kw.today_capped || kw.yesterday_capped) return null;
  return kw.today - kw.yesterday;
}

/* 잘린 값이어도 방향은 알 수 있다: 어제 1,000+ → 오늘 700 이면 하락, 그 반대는 상승 */
function directionOf(kw) {
  if (kw.today === null || kw.today === undefined) return null;
  if (kw.yesterday === null || kw.yesterday === undefined) return null;
  const exact = deltaOf(kw);
  if (exact !== null) return Math.sign(exact);
  if (kw.yesterday_capped && !kw.today_capped) return -1;
  if (!kw.yesterday_capped && kw.today_capped) return 1;
  if (kw.today_capped && kw.yesterday_capped) return null;
  return null;
}
function pctOf(kw) {
  const d = deltaOf(kw);
  if (d === null || !kw.yesterday) return null;
  return Math.round((d / kw.yesterday) * 100);
}
function naverSearchUrl(keyword, todayOnly = false) {
  const q = encodeURIComponent(keyword);
  if (todayOnly) {
    return `https://search.naver.com/search.naver?where=blog&query=${q}&nso=so%3Add%2Cp%3A1d`;
  }
  return `https://search.naver.com/search.naver?where=blog&query=${q}`;
}
function blogById(id) {
  return (state.radar?.blogs || []).find((b) => b.id === id) || null;
}
function fieldOfKeyword(kw) {
  return kw.field;
}

/* ── 테마 ───────────────────────────────────────────────── */
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const btn = $('#themeToggle');
  if (btn) btn.textContent = theme === 'dark' ? '☀️' : '🌙';
  lsSet(LS.theme, theme);
}

/* ── 초기 로딩 ──────────────────────────────────────────── */
async function load() {
  const bust = `?v=${Date.now()}`;
  try {
    const [radarRes, historyRes] = await Promise.all([
      fetch(`data/radar.json${bust}`),
      fetch(`data/history.json${bust}`).catch(() => null),
    ]);
    if (!radarRes.ok) throw new Error(`radar.json ${radarRes.status}`);
    state.radar = await radarRes.json();
    state.history = historyRes && historyRes.ok ? await historyRes.json() : { dates: {} };
  } catch (err) {
    const line = $('#statusLine');
    line.hidden = false;
    line.classList.add('is-error');
    line.textContent =
      '데이터를 불러오지 못했습니다. blog-keyword-radar에서 scripts/fetch_radar.py를 먼저 실행해 주세요.';
    $('#dateLabel').textContent = '데이터 없음';
    console.error(err);
    return;
  }

  const r = state.radar;
  $('#dateLabel').textContent = `${r.date_label} 기준 · ${r.generated_at_label} 갱신`;
  document.title = `📡 키워드 레이더 · ${r.date_label}`;

  const stats = r.stats || {};
  const line = $('#statusLine');
  line.hidden = false;
  const bits = [
    `키워드 ${stats.keywords || 0}개`,
    `정상 ${stats.ok || 0}`,
  ];
  if (stats.partial) bits.push(`부분 ${stats.partial}`);
  if (stats.failed) bits.push(`실패 ${stats.failed}`);
  bits.push(`수집 ${stats.duration_s || 0}초`);
  bits.push('출처 네이버 블로그 검색');
  line.textContent = bits.join(' · ');
  if (stats.failed) line.classList.add('is-error');

  renderFieldFilter();
  renderBlogFilter();
  renderToday();
  renderWeek();
}

/* ── 필터 ───────────────────────────────────────────────── */
function renderFieldFilter() {
  const wrap = $('#fieldFilter');
  const fields = ['전체', ...(state.radar.fields || ['연예', '건강', '경제', '리빙'])];
  wrap.innerHTML = fields
    .map(
      (f) =>
        `<button class="pill${f === state.field ? ' is-on' : ''}" data-field="${f}">${f}</button>`
    )
    .join('');
  $$('.pill', wrap).forEach((btn) => {
    btn.addEventListener('click', () => {
      state.field = btn.dataset.field;
      lsSet(LS.field, state.field);
      state.showAll = false;
      renderFieldFilter();
      renderToday();
      renderWeek();
    });
  });
}

function renderBlogFilter() {
  const wrap = $('#blogFilter');
  const blogs = state.radar.blogs || [];
  const items = [{ id: '전체', label: '전체' }].concat(
    blogs.map((b) => ({ id: b.id, label: shortBlogName(b) }))
  );
  wrap.innerHTML = items
    .map(
      (b) =>
        `<button class="pill${b.id === state.blog ? ' is-on' : ''}" data-blog="${b.id}" title="${b.id}">${b.label}</button>`
    )
    .join('');
  $$('.pill', wrap).forEach((btn) => {
    btn.addEventListener('click', () => {
      state.blog = btn.dataset.blog;
      lsSet(LS.blog, state.blog);
      renderBlogFilter();
      renderMine();
    });
  });
}

function shortBlogName(blog) {
  const map = { damdam5656: '엔터담', 'dc-lab': '쉐프블', '5656ps': '펄스', '8beong': '팔벙이' };
  return map[blog.id] || blog.nickname || blog.id;
}

/* ── 오늘 탭 ────────────────────────────────────────────── */
function visibleKeywords() {
  const all = state.radar.keywords || [];
  return state.field === '전체' ? all : all.filter((k) => k.field === state.field);
}

function sortByToday(list) {
  return [...list].sort((a, b) => {
    // 1,000건에서 잘린 키워드(경쟁 과다)는 뒤로 보낸다
    const ac = a.today_capped ? 1 : 0;
    const bc = b.today_capped ? 1 : 0;
    if (ac !== bc) return ac - bc;
    const at = a.today ?? -1;
    const bt = b.today ?? -1;
    if (bt !== at) return bt - at;
    return (a.total ?? 1e9) - (b.total ?? 1e9); // 경쟁 낮은 키워드를 위로
  });
}

function renderToday() {
  renderMine();
  renderKeywordList();
  renderChart();
  renderRising();
}

/* ── 왼쪽: 내 글 ────────────────────────────────────────── */
function renderMine() {
  const list = $('#mineList');
  const blogs = state.radar.blogs || [];
  const kws = visibleKeywords();

  const rows = kws.map((kw) => {
    let best = null;
    let rank = null;
    if (state.blog === '전체') {
      best = kw.my_best || null;
      rank = best ? best.rank : null;
    } else {
      const mine = (kw.my || {})[state.blog];
      rank = mine ? mine.rank : null;
      if (mine) best = { blog: state.blog, ...mine };
    }
    return { kw, rank, best };
  });

  const found = rows.filter((r) => r.rank !== null);
  const notFound = rows.filter((r) => r.rank === null);

  found.sort((a, b) => a.rank - b.rank);
  notFound.sort((a, b) => (b.kw.today ?? -1) - (a.kw.today ?? -1));

  const depth = state.radar.stats?.rank_depth || 60;
  $('#mineSummary').textContent = `잡힘 ${found.length} / ${rows.length}`;

  const html = [];
  for (const row of found) {
    const b = blogById(row.best.blog);
    const name = b ? shortBlogName(b) : row.best.blog;
    html.push(`
      <li class="mine-item">
        <span class="mine-rank">${row.rank}위</span>
        <div class="mine-body">
          <a class="mine-link" href="${row.best.url || naverSearchUrl(row.kw.keyword)}" target="_blank" rel="noopener">
            <span class="mine-kw">${esc(row.kw.keyword)}</span>
          </a>
          <div class="mine-meta"><span>${esc(name)}</span><span>·</span><span>오늘 ${fmtCount(row.kw.today, row.kw.today_capped)}건</span></div>
          <div class="mine-title">${esc(row.best.title || '')}</div>
        </div>
      </li>`);
  }
  for (const row of notFound) {
    html.push(`
      <li class="mine-item">
        <span class="mine-rank is-none">미발견</span>
        <div class="mine-body">
          <a class="mine-link" href="${naverSearchUrl(row.kw.keyword)}" target="_blank" rel="noopener">
            <span class="mine-kw">${esc(row.kw.keyword)}</span>
          </a>
          <div class="mine-meta"><span>${depth}위 내 없음</span><span>·</span><span>오늘 ${fmtCount(row.kw.today, row.kw.today_capped)}건</span></div>
        </div>
      </li>`);
  }

  // 내가 직접 추가한 추적 키워드(브라우저 저장)
  const tracked = lsGet(LS.tracked, []);
  if (tracked.length) {
    const known = new Set(kws.map((k) => k.keyword));
    for (const t of tracked) {
      if (known.has(t.keyword)) continue;
      if (state.field !== '전체' && t.field && t.field !== state.field) continue;
      html.push(`
        <li class="mine-item">
          <span class="mine-rank is-none">추가</span>
          <div class="mine-body">
            <a class="mine-link" href="${naverSearchUrl(t.keyword)}" target="_blank" rel="noopener">
              <span class="mine-kw">${esc(t.keyword)}</span>
            </a>
            <div class="mine-meta"><span>수집 전 (다음 실행에 반영)</span></div>
          </div>
        </li>`);
    }
  }

  list.innerHTML = html.join('') || '<li class="empty">키워드가 없습니다.</li>';
}

/* ── 가운데: 오늘 뭘 쓸까 ───────────────────────────────── */
function renderKeywordList() {
  const list = $('#keywordList');
  const kws = sortByToday(visibleKeywords());
  $('#writeSummary').textContent = `${kws.length}개`;

  if (!kws.length) {
    list.innerHTML = '<li class="empty">해당 분야 키워드가 없습니다.</li>';
    return;
  }

  const LIMIT = 15;
  const shown = state.showAll ? kws : kws.slice(0, LIMIT);

  list.innerHTML = shown
    .map((kw, i) => {
      const delta = deltaOf(kw);
      const pct = pctOf(kw);
      const dir = directionOf(kw);
      const capped = kw.today_capped || kw.yesterday_capped;
      let deltaTxt;
      if (delta !== null && delta !== 0) {
        deltaTxt = `<span class="kw-delta ${delta > 0 ? 'up' : 'down'}">${delta > 0 ? '▲' : '▼'} ${fmt(Math.abs(delta))}${pct === null ? '' : ` (${pct > 0 ? '+' : ''}${pct}%)`}</span>`;
      } else if (delta === 0) {
        deltaTxt = '<span class="kw-delta flat">보합</span>';
      } else if (capped && dir !== null) {
        deltaTxt = `<span class="kw-delta flat">${dir > 0 ? '▲ 오늘 1,000+' : '▼ 어제 1,000+'}</span>`;
      } else if (capped) {
        deltaTxt = '<span class="kw-delta flat">1,000+ 끼리 비교 불가</span>';
      } else {
        deltaTxt = '<span class="kw-delta flat">비교 전</span>';
      }
      const isNew =
        kw.today !== null && kw.today >= 10 && (kw.yesterday === null || kw.yesterday === 0);
      const open = state.open.has(kw.keyword);
      return `
      <li class="kw-item" data-kw="${esc(kw.keyword)}">
        <button class="kw-row" data-toggle="${esc(kw.keyword)}" aria-expanded="${open}">
          <span class="kw-num">${i + 1}</span>
          <span class="kw-main">
            <span class="kw-name">${esc(kw.keyword)}</span>
            <span class="kw-sub">
              <span class="tag-field">${esc(kw.field)}</span>
              ${isNew ? '<span class="tag-new">NEW</span>' : ''}
              <span class="tag-src">${kw.kind === 'notion' ? esc(kw.source || '노션 소재') : '추적 키워드'}</span>
            </span>
          </span>
          <span class="kw-stats">
            <span class="kw-today">${fmtCount(kw.today, kw.today_capped)}<span class="unit">건</span></span>
            ${deltaTxt}
          </span>
        </button>
        ${open ? detailHtml(kw) : ''}
      </li>`;
    })
    .join('');

  $$('[data-toggle]', list).forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.toggle;
      if (state.open.has(key)) state.open.delete(key);
      else state.open.add(key);
      renderKeywordList();
    });
  });

  if (kws.length > LIMIT) {
    const more = document.createElement('li');
    more.className = 'more-row';
    more.innerHTML = `<button class="btn" data-more="1">${state.showAll ? '접기' : `나머지 ${kws.length - LIMIT}개 더 보기`}</button>`;
    list.appendChild(more);
    $('[data-more]', more).addEventListener('click', () => {
      state.showAll = !state.showAll;
      renderKeywordList();
    });
  }

  $$('[data-open-prompt]', list).forEach((btn) => {
    btn.addEventListener('click', () => {
      const kw = (state.radar.keywords || []).find((k) => k.keyword === btn.dataset.openPrompt);
      if (kw) openPrompt(kw);
    });
  });
}

function detailHtml(kw) {
  const tags = (kw.tags || []).slice(0, 6);
  const posts = (kw.posts || []).slice(0, 5);
  const recTags = (kw.recommended_tags || []).slice(0, 10);
  const insights = kw.content_insights || [];
  const tagChips = tags.length
    ? tags.map((t) => `<span class="chip">${esc(t.tag)}<span class="count">${t.count}</span></span>`).join('')
    : '<span class="tag-src">상위 글 제목에서 반복되는 말이 적습니다.</span>';
  const recChips = recTags.length
    ? recTags
        .map((t) => `<span class="chip chip-tag">#${esc(t.tag)}</span>`)
        .join('')
    : '<span class="tag-src">추천 태그는 다음 수집에서 채워집니다.</span>';

  const postItems = posts.length
    ? posts
        .map(
          (p, i) => `
        <li>
          <span class="n">${i + 1}</span>
          <a href="${p.url}" target="_blank" rel="noopener" title="${esc(p.title)}">${esc(p.title)}</a>
          <span class="meta">${p.date ? p.date.slice(5) : ''}</span>
        </li>`
        )
        .join('')
    : '<li class="tag-src">표시할 상위 글이 없습니다.</li>';

  const todayName = state.radar.date_label;
  const note = kw.note ? `<p class="hint">${esc(kw.note)}</p>` : '';

  return `
    <div class="kw-detail">
      <div class="detail-label">🏷️ 추천 태그 <small class="lbl-note">상위 글·클립이 실제로 단 태그</small></div>
      <div class="chip-row">${recChips}</div>

      ${insights.length ? `<ul class="insight-mini">${insights.slice(0, 3).map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : ''}

      <div class="detail-label">상위 글에서 많이 쓰인 초점</div>
      <div class="chip-row">${tagChips}</div>

      <div class="detail-label">대표 상위 글</div>
      <ul class="top-posts">${postItems}</ul>

      <div class="detail-actions">
        <button class="btn btn-accent" data-open-prompt="${esc(kw.keyword)}">🔍 상위 글·클립 분석 · 프롬프트</button>
        <a class="btn" href="${naverSearchUrl(kw.keyword, true)}" target="_blank" rel="noopener">오늘 올라온 글 보기 ↗</a>
      </div>
      <p class="hint">${todayName} 기준 · 전체 ${fmtCount(kw.total, kw.total_capped)}건 · 오늘 새 글 ${fmtCount(kw.today, kw.today_capped)}건${kw.today_capped ? ' (1,000건에서 잘림)' : ''}</p>
      ${note}
    </div>`;
}

/* ── 막대 차트 ──────────────────────────────────────────── */
function renderChart() {
  const wrap = $('#newChart');
  const key = state.series;
  const kws = visibleKeywords()
    .filter((k) => k[key] !== null && k[key] !== undefined && !k[`${key}_capped`])
    .sort((a, b) => b[key] - a[key])
    .slice(0, 10);

  $('#chartSub').textContent = `${key === 'today' ? '오늘' : '어제'} 올라온 글 수 기준 상위 ${kws.length}개 · 1,000+ 잘린 키워드는 뺐습니다`;

  if (!kws.length) {
    wrap.innerHTML = '<p class="empty">아직 비교할 데이터가 없습니다.</p>';
    return;
  }
  const max = Math.max(...kws.map((k) => k[key]), 1);
  wrap.innerHTML = kws
    .map((kw) => {
      const v = kw[key];
      const capped = key === 'today' ? kw.today_capped : kw.yesterday_capped;
      const w = Math.max(3, Math.round((v / max) * 100));
      return `
      <div class="bar-row" title="${esc(kw.keyword)}">
        <span class="bar-name">${esc(kw.keyword)}</span>
        <span class="bar-track"><span class="bar-fill" style="width:${w}%"></span></span>
        <span class="bar-val">${capped ? '1,000+' : fmt(v)}</span>
      </div>`;
    })
    .join('');
}

/* ── 오른쪽: 지금 뭐가 뜨나 ─────────────────────────────── */
function historySeries(keyword, days = 7) {
  const dates = Object.keys(state.history?.dates || {}).sort();
  const last = dates.slice(-days);
  return last.map((d) => {
    const k = state.history.dates[d]?.keywords?.[keyword];
    return k && k.new !== null && k.new !== undefined ? k.new : null;
  });
}

function renderRising() {
  const wrap = $('#risingList');
  const kws = visibleKeywords()
    .map((k) => ({ k, dir: directionOf(k), d: deltaOf(k) }))
    .filter((x) => x.dir === 1)
    .sort((a, b) => {
      const ad = a.d ?? 0;
      const bd = b.d ?? 0;
      return bd - ad;
    })
    .slice(0, 6);

  if (!kws.length) {
    wrap.innerHTML = '<p class="empty">오늘은 어제보다 늘어난 키워드가 없습니다.</p>';
    return;
  }

  wrap.innerHTML = kws
    .map(({ k: kw, d }) => {
      const pct = pctOf(kw);
      const chips = (kw.tags || [])
        .slice(0, 3)
        .map((t) => `<span class="chip">${esc(t.tag)}</span>`)
        .join('');
      const deltaTxt = d === null
        ? '<span class="rise-delta up">1,000+ 급증</span>'
        : `<span class="rise-delta up">+${fmt(d)}${pct === null ? '' : ` <small>(${pct > 0 ? '+' : ''}${pct}%)</small>`}</span>`;
      return `
      <article class="rise-card">
        <div class="rise-top">
          <span class="rise-name">${esc(kw.keyword)}</span>
          ${deltaTxt}
        </div>
        <div class="rise-chips">${chips || `<span class="chip is-off">${esc(kw.field)}</span>`}</div>
        <div class="rise-foot">
          <span class="rise-nums">오늘 ${fmtCount(kw.today, kw.today_capped)} · 어제 ${fmtCount(kw.yesterday, kw.yesterday_capped)}</span>
          ${sparkline(historySeries(kw.keyword))}
        </div>
      </article>`;
    })
    .join('');
}

function sparkline(values, w = 68, h = 22) {
  const pts = values.filter((v) => v !== null);
  if (pts.length < 2) return '<span class="spark-empty">추이 1일</span>';
  const max = Math.max(...pts, 1);
  const min = Math.min(...pts, 0);
  const span = max - min || 1;
  const step = w / (values.length - 1 || 1);
  let d = '';
  let started = false;
  values.forEach((v, i) => {
    if (v === null) return;
    const x = i * step;
    const y = h - 2 - ((v - min) / span) * (h - 4);
    d += `${started ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)} `;
    started = true;
  });
  const lastX = (values.length - 1) * step;
  const lastV = pts[pts.length - 1];
  const lastY = h - 2 - ((lastV - min) / span) * (h - 4);
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
    <path class="spark-line" d="${d.trim()}" />
    <circle class="spark-dot" cx="${lastX.toFixed(1)}" cy="${lastY.toFixed(1)}" r="1.9" />
  </svg>`;
}

/* ── 주간 추이 ──────────────────────────────────────────── */
function lastDates(n = 7) {
  const base = new Date(`${state.radar.date}T00:00:00+09:00`);
  const out = [];
  for (let i = n - 1; i >= 0; i -= 1) {
    const d = new Date(base.getTime() - i * 86400000);
    out.push(`${d.getMonth() + 1}/${d.getDate()}`);
  }
  return out;
}
function isoDates(n = 7) {
  const base = new Date(`${state.radar.date}T00:00:00+09:00`);
  const out = [];
  for (let i = n - 1; i >= 0; i -= 1) {
    const d = new Date(base.getTime() - i * 86400000);
    out.push(
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    );
  }
  return out;
}

function renderWeek() {
  const kws = sortByToday(visibleKeywords());
  const dates = isoDates(7);
  const labels = lastDates(7);

  // 요약
  const withToday = kws.filter((k) => k.today !== null && k.today !== undefined);
  const sumToday = withToday.reduce((a, k) => a + k.today, 0);
  const withYest = kws.filter((k) => k.yesterday !== null && k.yesterday !== undefined);
  const sumYest = withYest.reduce((a, k) => a + k.yesterday, 0);

  const deltas = kws
    .filter((k) => deltaOf(k) !== null)
    .map((k) => ({ kw: k, d: deltaOf(k) }));
  const ups = [...deltas].sort((a, b) => b.d - a.d).filter((x) => x.d > 0).slice(0, 3);
  const downs = [...deltas].sort((a, b) => a.d - b.d).filter((x) => x.d < 0).slice(0, 3);

  const myHits = kws.filter((k) => k.my_best).length;

  const cappedCount = withToday.filter((k) => k.today_capped).length;
  const summaries = [
    {
      title: '오늘 새 글 합계',
      big: fmt(sumToday),
      list: `<li><span class="k">측정 키워드</span><span class="v">${withToday.length} / ${kws.length}</span></li>
             <li><span class="k">1,000+ (잘림)</span><span class="v">${cappedCount}개</span></li>
             <li><span class="k">내 글이 잡힌 키워드</span><span class="v">${myHits}</span></li>`,
    },
    {
      title: '어제 새 글 합계',
      big: fmt(sumYest),
      list: `<li><span class="k">차이</span><span class="v ${sumToday >= sumYest ? 'up' : 'down'}">${sumToday >= sumYest ? '+' : ''}${fmt(sumToday - sumYest)}</span></li>
             <li><span class="k">비교 가능(잘림 제외)</span><span class="v">${deltas.length}개</span></li>`,
    },
    {
      title: '상승 TOP 3',
      big: ups.length ? `+${fmt(ups[0].d)}` : '-',
      list: ups.length
        ? ups
            .map(
              (x) =>
                `<li><span class="k">${esc(x.kw.keyword)}</span><span class="v up">+${fmt(x.d)}</span></li>`
            )
            .join('')
        : '<li><span class="k">상승 키워드 없음</span><span class="v">-</span></li>',
    },
    {
      title: '하락 TOP 3',
      big: downs.length ? fmt(downs[0].d) : '-',
      list: downs.length
        ? downs
            .map(
              (x) =>
                `<li><span class="k">${esc(x.kw.keyword)}</span><span class="v down">${fmt(x.d)}</span></li>`
            )
            .join('')
        : '<li><span class="k">하락 키워드 없음</span><span class="v">-</span></li>',
    },
  ];

  $('#weekSummary').innerHTML = summaries
    .map(
      (s) => `
    <div class="summary-card">
      <h3>${s.title}</h3>
      <div class="summary-big">${s.big}</div>
      <ul class="summary-list">${s.list}</ul>
    </div>`
    )
    .join('');

  // 표
  const table = $('#weekTable');
  const thead = `<tr><th>키워드</th>${labels.map((l) => `<th>${l}</th>`).join('')}<th>7일 합계</th></tr>`;
  $('thead', table).innerHTML = thead;

  const rows = kws
    .filter((k) => !state.weekQuery || k.keyword.includes(state.weekQuery))
    .map((k) => {
      let sum = 0;
      let has = false;
      const cells = dates
        .map((d) => {
          const rec = state.history?.dates?.[d]?.keywords?.[k.keyword];
          const v = rec && rec.new !== null && rec.new !== undefined ? rec.new : null;
          if (v === null) return '<td class="na">-</td>';
          has = true;
          sum += v;
          return `<td>${rec.new_capped ? '1,000+' : fmt(v)}</td>`;
        })
        .join('');
      return `<tr>
        <td class="kw">${esc(k.keyword)}<span class="field-tag">${esc(k.field)}</span></td>
        ${cells}
        <td class="sum">${has ? fmt(sum) : '-'}</td>
      </tr>`;
    })
    .join('');

  $('tbody', table).innerHTML = rows || '<tr><td class="na" colspan="9">표시할 키워드가 없습니다.</td></tr>';
}

/* ── 챗GPT 프롬프트 모달 ────────────────────────────────── */
const BLOG_PROMPT = {
  damdam5656: {
    role: '연예 뉴스를 가장 빠르게 정리하는 담당 에디터',
    extra: [
      '속도전: 사건이 터진 당일 12~24시 안에 발행할 수 있게 써 줘.',
      '제목에 인물 이름과 핵심 사건을 앞쪽에 배치해 검색에서 바로 읽히게.',
      '이미지: 공식 유튜브·방송 클립 캡처 1장 또는 AI 요약 카드 1장만 쓰고, 언론사 보도사진은 쓰지 않는다.',
      '연예 사진 글에는 쇼핑·홍보 링크를 절대 넣지 않는다.',
    ],
  },
  '5656ps': {
    role: '건강 정보를 숫자와 기준으로 풀어 주는 담당 에디터',
    extra: [
      '첫 문장에 핵심 수치(환자 수·비율·기준값)를 넣고, 표 1개로 비교한다.',
      '질병·약·접종 정보는 출처(질병관리청·식약처·학회)를 본문에 남긴다.',
      '"완치·특효·100%" 같은 유도 표현 대신 "신호·원인·조건·수치 비교"로 쓴다.',
      '마지막 Q&A는 독자가 자기 상태를 점검하는 질문으로 만든다.',
    ],
  },
  '8beong': {
    role: '생활경제와 돈 이야기를 쉽게 풀어 주는 담당 에디터',
    extra: [
      '뻔한 증시 시황(삼전·닉스 등락)은 쓰지 말고 제도·생활경제·인물/기업 스토리로 간다.',
      '제도는 "조건 → 대상 → 금액 → 신청 시기" 순서로 정리한다.',
      '금액은 원 단위로 쓰고 "얼마 달라지는지"를 표로 비교한다.',
      '"수익 보장·폭등 확정" 같은 표현은 쓰지 않는다.',
    ],
  },
  'dc-lab': {
    role: '퇴근 후 살림과 요리를 다루는 담당 에디터',
    extra: [
      '레시피는 2인분 기준 계량(물 mL·큰술)으로 쓰고 표 1개에 정리한다.',
      '제품은 가격·용량 비교표를 넣고, 직접 써 본 후기 1문단과 아쉬운 점 1개를 넣는다.',
      '과장 광고 문구는 쓰지 않는다.',
    ],
  },
};

function defaultBlogFor(kw) {
  const blogs = state.radar.blogs || [];
  return blogs.find((b) => b.field === kw.field) || blogs[0];
}

function buildPrompt(kw, blog, tags) {
  const profile = BLOG_PROMPT[blog.id] || { role: `${kw.field} 담당 에디터`, extra: [] };
  const tagLine = tags.length ? tags.join(', ') : '(초점 태그를 직접 골라 주세요)';
  const refs = (kw.posts || [])
    .slice(0, 5)
    .map((p, i) => `${i + 1}. ${p.title}${p.blog ? ` (${p.blog})` : ''}`)
    .join('\n');
  const rules = (blog.rules || []).map((r) => `- ${r}`).join('\n');
  const extra = profile.extra.map((r) => `- ${r}`).join('\n');

  const insights = (kw.content_insights || []).map((s) => `- ${s}`).join('\n');
  const recTags = (kw.recommended_tags || [])
    .slice(0, 10)
    .map((t) => `#${t.tag}`)
    .join(' ');
  const shapes = (kw.post_details || [])
    .filter((p) => p.status === 'ok')
    .slice(0, 3)
    .map((p) => {
      const bits = [`사진 ${p.photos ?? 0}장`, `표 ${p.tables ?? 0}`, `소제목 ${(p.sections || []).length}`];
      const head = (p.sections || []).slice(0, 4).join(' / ');
      return `- ${p.rank}위: ${bits.join(' · ')}${head ? ` — ${head}` : ''}`;
    })
    .join('\n');
  const clipLine = (kw.clips || [])
    .slice(0, 3)
    .map((c) => `- ${c.title}${c.tags && c.tags.length ? ` (#${c.tags.slice(0, 4).join(' #')})` : ''}`)
    .join('\n');

  return `너는 네이버 블로그 '${blog.name}'(${blog.id})의 ${profile.role}야.
아래 조건대로 ${state.radar.date_label} 기준 새 글을 써 줘. 설명 없이 결과만 출력해.

[키워드] ${kw.keyword}
[이 키워드 오늘 올라온 글] 네이버 블로그 검색 ${fmtCount(kw.today, kw.today_capped)}건

[추천 태그 — 상위 블로그·클립이 실제로 단 태그]
${recTags || '(없음)'}

[상위 글들이 다룬 포인트]
${insights || '(없음)'}

[상위 글 구성]
${shapes || '(없음)'}
${clipLine ? `\n[뜨는 클립 제목 — 영상이 잡은 소재만 참고]\n${clipLine}\n` : ''}
[상위 글에서 많이 쓰인 초점] ${tagLine}
[상위 글 제목 참고 — 그대로 베끼지 말고 빠진 각도만 참고]
${refs || '(없음)'}

[제목]
- 35~42자, 인물·핵심 키워드를 앞 15~20자에 배치
- 2개를 쓴다: ① 숫자+질문형 ② 인물+"따옴표" 인용형
- 제목에 없는 내용을 본문에서 약속하지 않는다

[본문]
- 1,500~2,200자
- 모바일 기준 한 줄 12~18자로 짧게 끊고, 2~4줄마다 빈 줄
- 인용구 소제목 3개
- 표 1개 (핵심 수치·조건 비교)
- 마지막에 ❓ Q&A 3문항 + 댓글 유도 질문 1개
- 해시태그 ⭐ 5개 (위 추천 태그에서 고르되 키워드와 무관한 말은 버린다)

[이 블로그 규칙]
${rules}

[${blog.field} 톤]
${extra}
- 발행 간격: ${blog.cadence}

[금지]
- 확인되지 않은 수치·관계·발언을 만들지 않는다
- 언론사 보도사진·워터마크 이미지, 개인 SNS 캡처를 쓰지 않는다
- '완치·특효·100%·무조건·폭등 확정' 같은 유도 표현 금지
- 상위 글 제목을 그대로 복사하지 않는다

[출력 순서]
제목 2개 → 본문 → 표 → Q&A → 해시태그`;
}

function openPrompt(kw) {
  const blog = defaultBlogFor(kw);
  state.modal = { kw, blogId: blog.id, tags: new Set((kw.tags || []).slice(0, 3).map((t) => t.tag)) };
  renderModal();
  const modal = $('#promptModal');
  modal.hidden = false;
  document.body.style.overflow = 'hidden';
  const body = $('.modal-body');
  if (body) body.scrollTop = 0;
}

function closePrompt() {
  $('#promptModal').hidden = true;
  document.body.style.overflow = '';
  state.modal = null;
}

function renderModal() {
  const { kw, blogId, tags } = state.modal;
  const blog = blogById(blogId) || defaultBlogFor(kw);
  $('#modalKeyword').textContent = `${kw.keyword} · ${kw.field}`;

  renderModalAnalysis(kw);

  $('#modalBlogs').innerHTML = (state.radar.blogs || [])
    .map(
      (b) =>
        `<button class="chip${b.id === blogId ? '' : ' is-off'}" data-modal-blog="${b.id}">${esc(shortBlogName(b))} <small>${esc(b.id)}</small></button>`
    )
    .join('');

  $('#modalTags').innerHTML = (kw.tags || [])
    .slice(0, 8)
    .map(
      (t) =>
        `<button class="chip${tags.has(t.tag) ? '' : ' is-off'}" data-modal-tag="${esc(t.tag)}">${esc(t.tag)}<span class="count">${t.count}</span></button>`
    )
    .join('') || '<span class="tag-src">초점 태그가 없습니다. 프롬프트에 직접 적어 주세요.</span>';

  $('.prompt-box').value = buildPrompt(kw, blog, Array.from(tags));

  $$('[data-modal-blog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.modal.blogId = btn.dataset.modalBlog;
      renderModal();
    });
  });
  $$('[data-modal-tag]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const t = btn.dataset.modalTag;
      if (state.modal.tags.has(t)) state.modal.tags.delete(t);
      else state.modal.tags.add(t);
      renderModal();
    });
  });
}

/* ── 모달: 추천 태그 · 상위 글/클립 분석 ─────────────────── */
function postCardHtml(p) {
  const secs = (p.sections || []).slice(0, 5);
  const tags = uniqTags((p.tags || []).slice(0, 8)).slice(0, 6);
  const numbered = secs.some((s) => /^\d{1,2}[\.\)]\s/.test(s));
  const stats = [
    p.photos !== undefined ? `사진 ${p.photos}장` : null,
    p.tables ? `표 ${p.tables}` : null,
    p.quotes ? `인용 ${p.quotes}` : null,
    secs.length ? `소제목 ${secs.length}` : null,
    p.chars ? `${fmt(p.chars)}자` : null,
  ].filter(Boolean);
  return `
    <article class="post-card">
      <div class="post-top">
        <span class="post-rank">${p.rank ?? '-'}</span>
        <a class="post-title" href="${p.url}" target="_blank" rel="noopener">${esc(p.title || '(제목 없음)')}</a>
      </div>
      <div class="post-meta">
        ${p.blog ? `<span class="post-blog">${esc(p.blog_name || p.blog)}</span>` : ''}
        ${stats.map((s) => `<span>${esc(s)}</span>`).join('')}
        ${p.faq ? '<span class="tag-flag">FAQ</span>' : ''}
        ${p.source ? '<span class="tag-flag">출처</span>' : ''}
      </div>
      ${p.desc ? `<p class="post-desc">${esc(p.desc)}</p>` : ''}
      ${secs.length ? `<ol class="post-sections${numbered ? ' no-num' : ''}">${secs.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}
      ${tags.length ? `<div class="chip-row chip-row-sm">${tags.map((t) => `<span class="chip chip-tag">#${esc(t)}</span>`).join('')}</div>` : ''}
    </article>`;
}

function uniqTags(list) {
  const seen = new Set();
  const out = [];
  for (const t of list) {
    const key = String(t).replace(/\s+/g, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

function clipCardHtml(c) {
  const meta = [c.creator, c.views ? `조회 ${c.views}` : '', c.age].filter(Boolean).join(' · ');
  const tags = uniqTags((c.tags || []).slice(0, 8)).slice(0, 5);
  const inner = `
      <span class="clip-play" aria-hidden="true">▶</span>
      <span class="clip-body">
        <span class="clip-title">${esc(c.title)}</span>
        <span class="clip-meta">${esc(meta)}</span>
        ${tags.length ? `<span class="chip-row chip-row-sm">${tags.map((t) => `<span class="chip chip-tag">#${esc(t)}</span>`).join('')}</span>` : ''}
      </span>`;
  return c.url
    ? `<a class="clip-card" href="${esc(c.url)}" target="_blank" rel="noopener">${inner}</a>`
    : `<div class="clip-card is-static" title="네이버 클립검색에서 이 클립의 링크를 주지 않았습니다">${inner}</div>`;
}

function renderModalAnalysis(kw) {
  const posts = (kw.post_details || []).filter((p) => p.status === 'ok');
  const clips = kw.clips || [];
  const recTags = (kw.recommended_tags || []).slice(0, 10);

  $('#modalRecTags').innerHTML = recTags.length
    ? recTags.map((t) => `<span class="chip chip-tag">#${esc(t.tag)}</span>`).join('')
    : '<span class="tag-src">추천 태그는 다음 수집에서 채워집니다.</span>';
  $('#tagHint').textContent = recTags.length
    ? '상위 블로그·클립이 실제로 단 태그를 빈도순으로 묶었습니다. 키워드와 상관없는 말은 빼고 쓰세요.'
    : '';

  const status = kw.clip_status || {};
  $('#modalAnaNote').textContent = `${posts.length ? `블로그 ${posts.length}편` : '블로그 분석 없음'} · ${clips.length ? `클립 ${clips.length}개` : '클립 없음'}`;

  const blogHtml = posts.length
    ? posts.map(postCardHtml).join('')
    : '<p class="empty-sm">이 키워드의 상위 글 분석이 아직 없습니다. 다음 수집 때 채워집니다.</p>';
  const clipEmpty =
    status.status === 'blocked'
      ? '클립검색이 자동 수집 차단으로 비어 있습니다.'
      : status.status === 'skip'
        ? '이번 수집에서 클립은 건너뛰었습니다.'
        : '이 키워드의 클립 결과가 없습니다.';
  const clipHtml = clips.length
    ? clips.map(clipCardHtml).join('')
    : `<p class="empty-sm">${clipEmpty}</p>`;
  $('#modalBlogPosts').innerHTML = `<div class="ana-sub">상위 블로그 ${posts.length}편</div>${blogHtml}`;
  $('#modalClips').innerHTML = `<div class="ana-sub">뜨는 클립 ${clips.length}개</div>${clipHtml}`;

  const insights = kw.content_insights || [];
  $('#modalInsights').innerHTML = insights.length
    ? insights.map((s) => `<li>${esc(s)}</li>`).join('')
    : '<li class="tag-src">요약할 만큼 수집된 값이 없습니다.</li>';
}

async function copyTags() {
  if (!state.modal) return;
  const tags = (state.modal.kw.recommended_tags || []).slice(0, 10).map((t) => `#${t.tag}`);
  if (!tags.length) {
    toast('복사할 추천 태그가 없습니다.');
    return;
  }
  await copyText(tags.join(' '));
  toast(`태그 ${tags.length}개를 복사했습니다.`);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
}

async function copyPrompt() {
  const box = $('#promptBox');
  const text = box.value;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    box.select();
    document.execCommand('copy');
    box.setSelectionRange(0, 0);
  }
  toast('프롬프트를 복사했습니다.');
}

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 1800);
}

/* ── 이벤트 연결 ────────────────────────────────────────── */
function wire() {
  // 탭
  $$('.seg-btn[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tab = btn.dataset.tab;
      $$('.seg-btn[data-tab]').forEach((b) => {
        b.classList.toggle('is-on', b.dataset.tab === state.tab);
        b.setAttribute('aria-selected', String(b.dataset.tab === state.tab));
      });
      $('#viewToday').hidden = state.tab !== 'today';
      $('#viewWeek').hidden = state.tab !== 'week';
      if (state.tab === 'week') renderWeek();
    });
  });

  // 차트 시리즈
  $$('#chartToggle .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.series = btn.dataset.series;
      $$('#chartToggle .seg-btn').forEach((b) => b.classList.toggle('is-on', b === btn));
      renderChart();
    });
  });

  // 테마
  $('#themeToggle').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
  });

  // 주간 검색
  $('#weekSearch').addEventListener('input', (e) => {
    state.weekQuery = e.target.value.trim();
    renderWeek();
  });

  // 키워드 추가
  $('#addKeywordForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#addKeywordInput');
    const kw = input.value.trim();
    if (!kw) return;
    const tracked = lsGet(LS.tracked, []);
    if (!tracked.some((t) => t.keyword === kw)) {
      tracked.push({ keyword: kw, field: state.field === '전체' ? null : state.field, added: Date.now() });
      lsSet(LS.tracked, tracked);
      toast(`'${kw}' 추적 목록에 추가했습니다.`);
    } else {
      toast('이미 추가된 키워드입니다.');
    }
    input.value = '';
    renderMine();
  });

  // 모달
  $('#promptModal').addEventListener('click', (e) => {
    if (e.target.dataset.close) closePrompt();
  });
  $('#copyPrompt').addEventListener('click', copyPrompt);
  $('#copyTags').addEventListener('click', copyTags);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#promptModal').hidden) closePrompt();
  });
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ── 시작 ───────────────────────────────────────────────── */
(function init() {
  const theme = lsGet(LS.theme, window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  applyTheme(theme);
  state.field = lsGet(LS.field, '전체');
  state.blog = lsGet(LS.blog, '전체');
  wire();
  load();
})();
