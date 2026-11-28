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
  trends: null,
  trendsError: '',
  field: '전체',
  blog: '전체',
  tab: 'today',
  series: 'today',
  open: new Set(),
  showAll: false,
  weekQuery: '',
  modal: null,
  honeyOnly: false,
  shortentsOnly: false,
  nateTab: 'interest',
  nateCat: 'all',
  shortentsCat: '전체',
  shortentsMore: false,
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

/* ── 데이터 불러오기 ─────────────────────────────────────── */
/* GitHub Pages 는 CDN 캐시가 있어 그냥 fetch 하면 지난 JSON 이 올 수 있다.
   항상 ?t=시각 을 붙이고 cache:'no-store' 로 요청한다. */
async function fetchJsonNoStore(path) {
  const res = await fetch(`${path}?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${path} ${res.status}`);
  return res.json();
}

/* ── 초기 로딩 ──────────────────────────────────────────── */
async function load() {
  try {
    const [radar, history] = await Promise.all([
      fetchJsonNoStore('data/radar.json'),
      fetchJsonNoStore('data/history.json').catch(() => ({ dates: {} })),
    ]);
    state.radar = radar;
    state.history = history || { dates: {} };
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

  applyRadar();
}

/* 받아 둔 radar·history 로 머리말·상태줄·오늘·주간 화면을 다시 그린다 */
function applyRadar() {
  const r = state.radar;
  if (!r) return;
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

/* ── 🔄 새로고침 ────────────────────────────────────────── */
/* 정적 페이지라 브라우저에서 크롤링하는 게 아니라, GitHub Pages 에 올라간
   최신 JSON 세 개를 캐시 없이 다시 받아 화면을 통째로 다시 그린다. */
let refreshing = false;
async function reloadAll() {
  const btn = $('#refreshBtn');
  if (refreshing || !btn) return;
  refreshing = true;
  btn.disabled = true;
  btn.classList.add('is-loading');

  const before = {
    radar: state.radar?.generated_at_label || '',
    trends: state.trends?.generated_at_label || '',
  };

  try {
    const [radar, history, trends] = await Promise.all([
      fetchJsonNoStore('data/radar.json'),
      fetchJsonNoStore('data/history.json').catch(() => null),
      fetchJsonNoStore('data/trends.json').catch(() => null),
    ]);
    state.radar = radar;
    state.history = history || { dates: {} };
    if (trends) {
      state.trends = trends;
      state.trendsError = '';
    }

    applyRadar();
    renderTrends();

    const stampBits = [];
    if (state.radar?.generated_at_label) stampBits.push(`키워드 ${state.radar.generated_at_label}`);
    if (state.trends?.generated_at_label) stampBits.push(`이슈 ${state.trends.generated_at_label}`);
    const stamp = stampBits.join(' · ');
    const same = before.radar === (state.radar?.generated_at_label || '') &&
      before.trends === (state.trends?.generated_at_label || '');
    toast(same
      ? `이미 최신 데이터예요 (${stamp})`
      : `방금 최신 데이터로 불러왔어요 (${stamp})`);
  } catch (err) {
    console.error(err);
    toast('새로고침에 실패했어요. 잠시 뒤 다시 눌러 주세요.');
  } finally {
    refreshing = false;
    btn.disabled = false;
    btn.classList.remove('is-loading');
  }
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

/* ── 🍯 빈집·꿀키워드 ───────────────────────────────────────
   전체 검색 문서 수가 적은데(=경쟁 낮음) 오늘 새 글이 올라온 키워드.
   네이버 블로그 검색이 1,000건에서 잘리므로 잘린 값(total_capped)은 판정에서 뺀다. */
const HONEY_MAX_TOTAL = 300;   // 이보다 많으면 '경쟁 적음'이라 부르지 않는다
const HONEY_HOUSE_MAX = 120;   // 이보다 적으면 '빈집'

function honeyOf(kw) {
  if (kw.total === null || kw.total === undefined) return null;
  if (kw.total_capped) return null;          // 1,000건에서 잘린 값은 판정 불가
  if (kw.total > HONEY_MAX_TOTAL) return null;
  const today = kw.today || 0;
  if (kw.total <= HONEY_HOUSE_MAX && today >= 1) return '빈집';   // 전체 글이 거의 없는 키워드
  if (today >= 5) return '꿀키워드';                              // 오늘 5건 이상 새로 올라온 키워드
  return null;
}

function honeyKeywords(list) {
  return (list || []).filter((k) => honeyOf(k));
}

function sortHoney(list) {
  return [...list].sort((a, b) => {
    const at = a.total ?? 1e9;
    const bt = b.total ?? 1e9;
    if (at !== bt) return at - bt;          // 전체 글이 적은 순
    return (b.today ?? -1) - (a.today ?? -1);
  });
}

function renderHoneyStrip(all) {
  const wrap = $('#honeyStrip');
  if (!wrap) return;
  const honey = sortHoney(honeyKeywords(all));
  if (!honey.length) {
    wrap.hidden = true;
    wrap.innerHTML = '';
    return;
  }
  wrap.hidden = false;
  wrap.innerHTML =
    `<span class="honey-label">🍯 빈집·꿀키워드 ${honey.length}</span>` +
    honey
      .slice(0, 10)
      .map((k) => {
        const label = honeyOf(k);
        return `<button class="chip honey-chip${label === '빈집' ? ' is-house' : ''}" data-honey-open="${esc(k.keyword)}" title="전체 ${fmt(k.total)}건 · 오늘 ${fmt(k.today)}건 · ${esc(k.field)}">
          ${esc(k.keyword)}<span class="count">${fmt(k.total)}</span>
        </button>`;
      })
      .join('');
}

/* ── 출처·분야 배지 ─────────────────────────────────────── */
function shortentsTag(kw) {
  const s = kw.shortents || {};
  const cat = kw.origin_category || s.category || '';
  const tip = [
    '네이버 숏텐츠' + (s.rank ? ` ${s.rank}위` : ''),
    cat ? `원래 분야 ${cat}` : '',
    s.channel ? `원문 ${s.channel}` : '',
    s.period_label ? `${s.period_label} 집계` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return `<span class="tag-src tag-shortents" title="${esc(tip)}">📱 숏텐츠${cat ? ` · ${esc(cat)}` : ''}</span>`;
}

function sourceTags(kw) {
  const out = [];
  if (kw.shortents) out.push(shortentsTag(kw));
  if (kw.kind === 'notion') out.push(`<span class="tag-src">${esc(kw.source || '노션 소재')}</span>`);
  else if (!kw.shortents) out.push('<span class="tag-src">추적 키워드</span>');
  return out.join('');
}

function shortentsBox(kw) {
  const s = kw.shortents;
  if (!s) return '';
  const meta = [
    s.category ? `분야 ${s.category}` : '',
    s.channel ? `원문 ${s.channel}` : '',
    s.period_label ? `${s.period_label} 집계` : '',
    s.rank ? `숏텐츠 ${s.rank}위` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return `
      <div class="kw-shortents">
        <div class="detail-label">📱 네이버 숏텐츠 토픽${s.is_new ? ' <span class="tag-new">NEW</span>' : ''}</div>
        ${s.title ? `<a class="shortents-title" href="${s.url || '#'}" target="_blank" rel="noopener">${esc(s.title)}</a>` : ''}
        ${s.summary ? `<p class="shortents-summary">${esc(s.summary)}</p>` : ''}
        <p class="hint">${esc(meta)}</p>
      </div>`;
}

/* ── 가운데: 오늘 뭘 쓸까 ─────────────────────────────────── */
function renderKeywordList() {
  const list = $('#keywordList');
  const all = visibleKeywords();
  renderHoneyStrip(all);

  const honeyAll = honeyKeywords(all);
  const shortAll = all.filter((k) => k.shortents);
  const base = state.honeyOnly ? honeyAll : state.shortentsOnly ? shortAll : all;
  const kws = state.honeyOnly ? sortHoney([...base]) : sortByToday(base);
  $('#writeSummary').textContent =
    `${all.length}개${shortAll.length ? ` · 📱 ${shortAll.length}` : ''}${honeyAll.length ? ` · 🍯 ${honeyAll.length}` : ''}`;

  if (!kws.length) {
    list.innerHTML = state.honeyOnly
      ? '<li class="empty">지금은 빈집·꿀키워드가 없습니다. 전체로 돌아가 보세요.</li>'
      : state.shortentsOnly
        ? '<li class="empty">오늘 수집된 숏텐츠 토픽이 없습니다. 전체로 돌아가 보세요.</li>'
        : '<li class="empty">해당 분야 키워드가 없습니다.</li>';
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
      const honey = honeyOf(kw);
      const open = state.open.has(kw.keyword);
      return `
      <li class="kw-item" data-kw="${esc(kw.keyword)}">
        <button class="kw-row" data-toggle="${esc(kw.keyword)}" aria-expanded="${open}">
          <span class="kw-num">${i + 1}</span>
          <span class="kw-main">
            <span class="kw-name">${esc(kw.keyword)}</span>
            <span class="kw-sub">
              <span class="tag-field">${esc(kw.field)}</span>
              ${honey ? `<span class="tag-honey" title="전체 ${fmt(kw.total)}건 · 오늘 ${fmt(kw.today)}건">🍯 ${honey} · 전체 ${fmt(kw.total)}</span>` : ''}
              ${isNew ? '<span class="tag-new">NEW</span>' : ''}
              ${sourceTags(kw)}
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
      ${shortentsBox(kw)}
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
        <div class="rise-chips">${kw.shortents ? shortentsTag(kw) : ''}${chips || `<span class="chip is-off">${esc(kw.field)}</span>`}</div>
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

/* ── 🔥 실시간 이슈 (docs/data/trends.json) ───────────────── */
async function loadTrendsData() {
  try {
    state.trends = await fetchJsonNoStore('data/trends.json');
    state.trendsError = '';
  } catch (err) {
    state.trends = null;
    state.trendsError = '실시간 데이터가 아직 없습니다. blog-keyword-radar에서 scripts/fetch_trends.py를 먼저 실행해 주세요.';
    console.error(err);
  }
  renderTrends();
}

function trendsStamp() {
  return state.trends?.generated_at_label ? `${state.trends.generated_at_label} 수집` : '';
}

function srcNote(src) {
  if (!src) return '';
  if (src.status === 'ok') return '';
  if (src.status === 'skip') return src.note || '이번 수집에서 건너뛰었습니다.';
  if (src.status === 'stale') return `지난 수집값(${src.stale_from || '-'})을 보여 주고 있습니다.`;
  return src.note || '수집 실패';
}

function renderTrends() {
  renderShortents();
  renderGoogle();
  renderDaumTrends();
  renderDaumNews();
  renderNateTabs();
  renderNate();
}

/* 📱 네이버 숏텐츠 (m.naver.com 숏텐츠 NOW — AI 집계 토픽 20건) */
function renderShortents() {
  const list = $('#shortentsList');
  if (!list) return;
  const ns = state.trends?.naver_shortents;
  const items = ns?.items || [];
  const note = $('#shortentsNote');
  const catsWrap = $('#shortentsCats');
  const badge = $('#shortentsNow');

  if (badge) badge.textContent = ns?.category || 'NOW';

  // 분야 필터: 실제 데이터에 있는 분야만
  const cats = [];
  for (const it of items) {
    if (it.category && !cats.includes(it.category)) cats.push(it.category);
  }
  if (state.shortentsCat !== '전체' && !cats.includes(state.shortentsCat)) {
    state.shortentsCat = '전체';
  }
  if (catsWrap) {
    catsWrap.hidden = cats.length < 2;
    catsWrap.innerHTML = cats.length < 2
      ? ''
      : ['전체', ...cats]
          .map(
            (c) =>
              `<button class="pill${c === state.shortentsCat ? ' is-on' : ''}" data-shortents-cat="${esc(c)}">${esc(c)}</button>`
          )
          .join('');
  }

  if (!items.length) {
    note.textContent = '';
    const hintEl = $('#shortentsHint');
    if (hintEl) hintEl.textContent = '';
    list.innerHTML = `<li class="empty">${esc(srcNote(ns) || state.trendsError || '네이버 숏텐츠를 받지 못했습니다.')}</li>`;
    return;
  }

  const all = state.shortentsCat === '전체' ? items : items.filter((it) => it.category === state.shortentsCat);
  const SHOW = 10;
  const shown = state.shortentsMore ? all : all.slice(0, SHOW);
  // 머리말은 짧게 — 나머지 수집 정보는 카드 아래 한 줄로
  const countTxt = state.shortentsCat === '전체'
    ? `${items.length}건`
    : `${all.length}건 / 전체 ${items.length}건`;
  note.textContent = [countTxt, ns.period_label ? `${ns.period_label} 집계` : '']
    .filter(Boolean).join(' · ');
  const hint = $('#shortentsHint');
  if (hint) {
    // status 가 ok 가 아니면(지난 수집값·건너뜀) 그 사정을 아래 줄에 같이 적는다
    const flag = srcNote(ns);
    hint.textContent = [ns.update_time_text, trendsStamp(), '출처 네이버 모바일(m.naver.com)', flag]
      .filter(Boolean).join(' · ');
  }

  list.innerHTML = shown
    .map((it, i) => {
      const idx = items.indexOf(it);
      return `
      <li class="trend-item shortents-item">
        <span class="trend-rank">${i + 1}</span>
        <div class="trend-body">
          <div class="trend-top">
            <a class="trend-kw" href="${esc(it.topic_url || it.url || '#')}" target="_blank" rel="noopener">${esc(it.topic || it.title)}</a>
            ${it.category ? `<span class="tag-badge">${esc(it.category)}</span>` : ''}
            ${it.is_new ? '<span class="tag-new">NEW</span>' : ''}
          </div>
          <a class="shortents-title" href="${esc(it.url || '#')}" target="_blank" rel="noopener">${esc(it.title)}</a>
          ${it.channel || it.summary ? `<div class="trend-meta">
            ${it.channel ? `<span class="press">${esc(it.channel)}</span>` : ''}
            ${it.summary ? `<span class="shortents-sumy">${esc(it.summary)}</span>` : ''}
          </div>` : ''}
          <div class="trend-actions">
            <a class="btn btn-xs" href="${esc(it.url || it.topic_url || '#')}" target="_blank" rel="noopener">원문 ↗</a>
            <a class="btn btn-xs" href="${esc(it.blog_url || naverSearchUrl(it.topic || it.title))}" target="_blank" rel="noopener">네이버 블로그 검색 ↗</a>
            <button class="btn btn-xs btn-copy" data-pack="shortents" data-i="${idx}">소재 팩 복사</button>
          </div>
        </div>
      </li>`;
    })
    .join('');

  if (list && all.length > SHOW) {
    const more = document.createElement('li');
    more.className = 'more-row shortents-more';
    more.innerHTML = `<button class="btn" data-shortents-more="1">${state.shortentsMore ? '접기' : `나머지 ${all.length - SHOW}개 더 보기`}</button>`;
    list.appendChild(more);
  }
}

/* 구글 급상승 검색어 */
function renderGoogle() {
  const list = $('#googleList');
  const note = $('#googleNote');
  if (!list) return;
  const g = state.trends?.google;
  const items = g?.items || [];
  if (!items.length) {
    note.textContent = '';
    list.innerHTML = `<li class="empty">${esc(srcNote(g) || state.trendsError || '구글 급상승을 받지 못했습니다.')}</li>`;
    return;
  }
  note.textContent = `${items.length}개 · ${trendsStamp()}`;
  list.innerHTML = items
    .map((it, i) => {
      const news = (it.news || [])
        .slice(0, 2)
        .map(
          (n) => `<a class="trend-news-link" href="${esc(n.url)}" target="_blank" rel="noopener">
            <span class="trend-news-title">${esc(n.title)}</span>${n.source ? `<span class="press">${esc(n.source)}</span>` : ''}
          </a>`
        )
        .join('');
      return `
      <li class="trend-item">
        <span class="trend-rank">${it.rank ?? i + 1}</span>
        <div class="trend-body">
          <div class="trend-top">
            <a class="trend-kw" href="${esc(it.trends_url || '#')}" target="_blank" rel="noopener">${esc(it.keyword)}</a>
            ${it.traffic ? `<span class="traffic-badge">${esc(it.traffic)}</span>` : ''}
            ${it.published_label ? `<span class="trend-time">${esc(it.published_label)}</span>` : ''}
          </div>
          ${news ? `<div class="trend-news">${news}</div>` : ''}
          <div class="trend-actions">
            <a class="btn btn-xs" href="${esc(it.blog_url)}" target="_blank" rel="noopener">네이버 블로그 검색 ↗</a>
            <button class="btn btn-xs btn-copy" data-pack="google" data-i="${i}">소재 팩 복사</button>
          </div>
        </div>
      </li>`;
    })
    .join('');
}

/* 다음 실시간 트렌드 검색어 */
function renderDaumTrends() {
  const list = $('#daumTrendList');
  const note = $('#daumTrendNote');
  if (!list) return;
  const d = state.trends?.daum;
  const items = d?.trends || [];
  if (!items.length) {
    note.textContent = '';
    list.innerHTML = `<li class="empty">${esc(srcNote(d) || '다음 실시간 트렌드를 받지 못했습니다.')}</li>`;
    return;
  }
  note.textContent = `${items.length}개`;
  list.innerHTML = items
    .map(
      (it, i) => `
      <li class="trend-item">
        <span class="trend-rank">${it.rank ?? i + 1}</span>
        <div class="trend-body trend-inline">
          <a class="trend-kw" href="${esc(it.url || '#')}" target="_blank" rel="noopener">${esc(it.keyword)}</a>
          ${it.badge ? `<span class="tag-badge">${esc(it.badge)}</span>` : ''}
          <span class="trend-actions-inline">
            <a class="mini-link" href="${esc(it.blog_url)}" target="_blank" rel="noopener">블로그 ↗</a>
            <button class="mini-btn" data-pack="daumTrend" data-i="${i}">복사</button>
          </span>
        </div>
      </li>`
    )
    .join('');
}

/* 다음 주요뉴스 */
function renderDaumNews() {
  const list = $('#daumNewsList');
  const note = $('#daumNewsNote');
  if (!list) return;
  const d = state.trends?.daum;
  const items = d?.news || [];
  if (!items.length) {
    note.textContent = '';
    list.innerHTML = `<li class="empty">${esc(srcNote(d) || '다음 주요뉴스를 받지 못했습니다.')}</li>`;
    return;
  }
  note.textContent = `${items.length}건`;
  list.innerHTML = items
    .map(
      (it, i) => `
      <li class="trend-item">
        <span class="trend-rank">${it.rank ?? i + 1}</span>
        <div class="trend-body">
          <a class="trend-title" href="${esc(it.url)}" target="_blank" rel="noopener">${esc(it.title)}</a>
          <div class="trend-meta">
            ${it.press ? `<span class="press">${esc(it.press)}</span>` : ''}
            ${it.ago ? `<span>${esc(it.ago)}</span>` : ''}
            <button class="mini-btn" data-pack="daumNews" data-i="${i}">소재 팩 복사</button>
          </div>
        </div>
      </li>`
    )
    .join('');
}

/* 네이트 랭킹뉴스 */
function renderNateTabs() {
  const tabsWrap = $('#nateTabs');
  const catsWrap = $('#nateCats');
  if (!tabsWrap || !catsWrap) return;
  const tabs = state.trends?.nate?.tabs || [];
  if (!tabs.length) {
    tabsWrap.innerHTML = '';
    catsWrap.innerHTML = '';
    return;
  }
  if (!tabs.some((t) => t.key === state.nateTab)) state.nateTab = tabs[0].key;
  tabsWrap.innerHTML = tabs
    .map(
      (t) =>
        `<button class="seg-btn${t.key === state.nateTab ? ' is-on' : ''}" role="tab" aria-selected="${t.key === state.nateTab}" data-nate-tab="${esc(t.key)}">${esc(t.label)}</button>`
    )
    .join('');
  const cats = tabs.find((t) => t.key === state.nateTab)?.categories || tabs[0].categories || [];
  if (!cats.some((c) => c.key === state.nateCat)) state.nateCat = cats[0]?.key || 'all';
  catsWrap.innerHTML = cats
    .map(
      (c) =>
        `<button class="pill${c.key === state.nateCat ? ' is-on' : ''}" data-nate-cat="${esc(c.key)}">${esc(c.label)}</button>`
    )
    .join('');
}

function nateCurrent() {
  const tabs = state.trends?.nate?.tabs || [];
  const tab = tabs.find((t) => t.key === state.nateTab) || tabs[0];
  const cats = tab?.categories || [];
  const cat = cats.find((c) => c.key === state.nateCat) || cats[0];
  return { tab, cat, items: cat?.items || [] };
}

function renderNate() {
  const list = $('#nateList');
  const note = $('#nateNote');
  const hint = $('#nateHint');
  if (!list) return;
  const nate = state.trends?.nate;
  const { tab, cat, items } = nateCurrent();
  if (!items.length) {
    note.textContent = '';
    const msg = srcNote(nate) || (tab ? `${tab.label}·${cat?.label || ''} 목록이 비어 있습니다.` : '네이트 랭킹을 받지 못했습니다.');
    list.innerHTML = `<li class="empty">${esc(msg)}</li>`;
    if (hint) hint.textContent = tab?.note || '';
    return;
  }
  note.textContent = `${tab?.label || ''} ${cat?.label || ''} · ${items.length}건`;
  list.innerHTML = items
    .map((it, i) => {
      const chg = it.change === 'up' ? '<span class="chg up">▲</span>' : it.change === 'down' ? '<span class="chg down">▼</span>' : '';
      return `
      <li class="trend-item">
        <span class="trend-rank">${it.rank ?? i + 1}</span>
        <div class="trend-body">
          <a class="trend-title" href="${esc(it.url || '#')}" target="_blank" rel="noopener">${esc(it.title)}</a>
          <div class="trend-meta">
            ${it.press ? `<span class="press">${esc(it.press)}</span>` : ''}
            ${it.date ? `<span>${esc(it.date)}</span>` : ''}
            ${it.emotion !== null && it.emotion !== undefined ? `<span class="emotion">공감 ${fmt(it.emotion)}</span>` : ''}
            ${chg}
            <button class="mini-btn" data-pack="nate" data-i="${i}">소재 팩 복사</button>
          </div>
        </div>
      </li>`;
    })
    .join('');
  if (hint) {
    const bits = [trendsStamp(), `수집 페이지 ${nate?.pages_ok ?? '-'}/${nate?.pages_total ?? '-'}`];
    if (tab?.note) bits.push(tab.note);
    const extra = srcNote(nate);
    if (extra) bits.push(extra);
    hint.textContent = bits.filter(Boolean).join(' · ');
  }
}

/* 소재 팩: 군더더기 없이 [키워드/이슈] [참고 기사 제목 & URL] [네이버 블로그 검색 URL] 만 */
function buildTrendPack(ds) {
  const t = state.trends;
  if (!t) return '';
  const pack = ds.pack;
  const i = Number(ds.i);

  const wrap = (issue, refs, blog) =>
    [
      '[키워드/이슈]',
      issue,
      '',
      '[참고 기사 제목 & URL]',
      refs.length ? refs.join('\n') : '(없음)',
      '',
      '[네이버 블로그 검색 URL]',
      blog || '',
    ].join('\n');

  if (pack === 'google') {
    const it = t.google?.items?.[i];
    if (!it) return '';
    const refs = (it.news || []).map((n) => `- ${n.title}\n  ${n.url}`);
    return wrap(it.keyword, refs, it.blog_url);
  }
  if (pack === 'daumTrend') {
    const it = t.daum?.trends?.[i];
    if (!it) return '';
    return wrap(it.keyword, [`- 다음 실시간 트렌드 검색\n  ${it.url}`], it.blog_url);
  }
  if (pack === 'daumNews') {
    const it = t.daum?.news?.[i];
    if (!it) return '';
    return wrap(it.title, [`- ${it.title}\n  ${it.url}`], naverSearchUrl(it.title));
  }
  if (pack === 'nate') {
    const { items } = nateCurrent();
    const it = items[i];
    if (!it) return '';
    return wrap(it.title, [`- ${it.title}\n  ${it.url}`], naverSearchUrl(it.title));
  }
  if (pack === 'shortents') {
    const it = t.naver_shortents?.items?.[i];
    if (!it) return '';
    const refs = [];
    if (it.title) refs.push(`- ${it.title}\n  ${it.url || it.topic_url || ''}`);
    if (it.channel) refs.push(`  · 출처: ${it.channel}`);
    if (it.summary) refs.push(`  · 요약: ${it.summary}`);
    return wrap(it.topic || it.title, refs, it.blog_url || naverSearchUrl(it.topic || it.title));
  }
  return '';
}

async function copyTrendPack(ds) {
  const text = buildTrendPack(ds);
  if (!text) {
    toast('복사할 내용을 찾지 못했습니다.');
    return;
  }
  await copyText(text);
  toast('소재 팩을 복사했습니다.');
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
  const tagLine = tags.length ? tags.join(', ') : '(선택 안 함)';
  const recTags = (kw.recommended_tags || [])
    .slice(0, 10)
    .map((t) => `#${t.tag}`)
    .join(' ');

  const blogLinks = (kw.posts || [])
    .slice(0, 3)
    .map((p) => `- 블로그 ${p.rank}위: ${p.title}${p.url ? `\n  ${p.url}` : ''}`)
    .join('\n');
  const clipLinks = (kw.clips || [])
    .slice(0, 3)
    .map((c) => {
      const meta = [c.creator, c.views ? `조회 ${c.views}` : '', c.age].filter(Boolean).join(' · ');
      return `- 클립: ${c.title}${meta ? ` (${meta})` : ''}${c.url ? `\n  ${c.url}` : ''}`;
    })
    .join('\n');
  const linkBlock = [blogLinks, clipLinks].filter(Boolean).join('\n');

  const insights = (kw.content_insights || []).map((s) => `- ${s}`).join('\n');

  const detailByUrl = new Map((kw.post_details || []).map((d) => [d.url, d]));
  const blogAnalysis = (kw.posts || [])
    .slice(0, 3)
    .map((p) => {
      const d = detailByUrl.get(p.url) || {};
      const spec = d.status === 'ok'
        ? `사진 ${d.photos ?? 0}장 · 표 ${d.tables ?? 0} · 소제목 ${(d.sections || []).length}개 · ${fmtNum(d.chars)}자`
        : '';
      const head = (d.sections || []).slice(0, 5).join(' / ');
      const postTags = (d.tags || []).slice(0, 6).map((t) => `#${t}`).join(' ');
      const lines = [`${p.rank}위. ${p.title}${spec ? ` (${spec})` : ''}`];
      if (d.desc) lines.push(`  · 도입: ${d.desc}`);
      if (head) lines.push(`  · 소제목: ${head}`);
      if (postTags) lines.push(`  · 태그: ${postTags}`);
      return lines.join('\n');
    })
    .join('\n\n');

  const clipAnalysis = (kw.clips || [])
    .slice(0, 3)
    .map((c) => {
      const cTags = (c.tags || []).slice(0, 5).map((t) => `#${t}`).join(' ');
      return `- ${c.title}${cTags ? ` (${cTags})` : ''}`;
    })
    .join('\n');

  return `[키워드] ${kw.keyword} (${kw.field} · ${blog.name} ${blog.id})
[선택 초점] ${tagLine}

[추천 태그]
${recTags || '(없음)'}

[관련 자료 링크]
${linkBlock || '(없음)'}

[상위 블로그·클립 분석]
${insights || '(공통 포인트 없음)'}

${blogAnalysis || '(상위 글 상세 없음)'}${clipAnalysis ? `\n\n[뜨는 클립]\n${clipAnalysis}` : ''}`;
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
      $('#viewTrends').hidden = state.tab !== 'trends';
      const ff = $('#fieldFilter');
      if (ff) ff.style.display = state.tab === 'trends' ? 'none' : '';
      if (state.tab === 'week') renderWeek();
      if (state.tab === 'trends') renderTrends();
    });
  });

  // 📱 숏텐츠만 / 🍯 빈집만 보기
  $$('#honeyToggle .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.honeyOnly = btn.dataset.honey === 'only';
      state.shortentsOnly = btn.dataset.honey === 'shortents';
      $$('#honeyToggle .seg-btn').forEach((b) => b.classList.toggle('is-on', b === btn));
      state.showAll = false;
      renderKeywordList();
    });
  });

  // 🍯 빈집 스트립 → 바로 프롬프트
  $('#honeyStrip').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-honey-open]');
    if (!btn) return;
    const kw = (state.radar?.keywords || []).find((k) => k.keyword === btn.dataset.honeyOpen);
    if (kw) openPrompt(kw);
  });

  // 🔄 새로고침
  const refreshBtn = $('#refreshBtn');
  if (refreshBtn) refreshBtn.addEventListener('click', reloadAll);

  // 실시간 이슈: 숏텐츠 분야·네이트 기준/분야 + 소재 팩 복사
  $('#viewTrends').addEventListener('click', (e) => {
    const sCat = e.target.closest('[data-shortents-cat]');
    if (sCat) {
      state.shortentsCat = sCat.dataset.shortentsCat;
      state.shortentsMore = false;
      renderShortents();
      return;
    }
    if (e.target.closest('[data-shortents-more]')) {
      state.shortentsMore = !state.shortentsMore;
      renderShortents();
      return;
    }
    const tabBtn = e.target.closest('[data-nate-tab]');
    if (tabBtn) {
      state.nateTab = tabBtn.dataset.nateTab;
      renderNateTabs();
      renderNate();
      return;
    }
    const catBtn = e.target.closest('[data-nate-cat]');
    if (catBtn) {
      state.nateCat = catBtn.dataset.nateCat;
      renderNateTabs();
      renderNate();
      return;
    }
    const copyBtn = e.target.closest('[data-pack]');
    if (copyBtn) copyTrendPack(copyBtn.dataset);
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
  loadTrendsData();
})();
