#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
블로그 키워드 레이더 - 수집/빌드 스크립트
=========================================

네이버 블로그 검색(section.blog.naver.com)의 공개 검색 결과를 실제로 조회해서
docs/data/radar.json 과 docs/data/history.json 을 만든다.

- 지표는 '실제로 측정된 값'만 기록한다. 측정하지 못한 값은 null 로 두고 화면에서 '-' 로 표시한다.
- 요청 사이에 간격(기본 0.4초)을 두고, 응답이 없으면 1.5~3초 쉬었다 다시 시도한다(최대 4회).
- 네이버가 결과 건수를 1,000건에서 자르기 때문에 1,000 이면 capped=true 로 남긴다.

상위 글 분석(v2)
- 키워드마다 네이버 블로그 검색 상위 글 3편의 모바일 페이지를 실제로 열어서
  · 그 글이 단 실제 태그(tagNames)
  · 소제목·강조 문장
  · 사진 수·표 수·인용 수·글자 수·FAQ/출처 유무
  를 뽑는다. 값이 없으면 null/0 으로 두고 화면에서 '없음'으로 표시한다.
- 같은 키워드의 네이버 클립검색(숏폼) 결과에서 제목·크리에이터·조회수·해시태그를 뽑는다.
  응답이 차단되면 빈 배열로 두고 clip_status 에 이유를 남긴다.

사용 예)
    python3 scripts/fetch_radar.py                 # 전체 수집(설정 + 오늘 노션 소재 + 오늘 네이버 숏텐츠)
    python3 scripts/fetch_radar.py --limit 5       # 키워드 5개만(점검용)
    python3 scripts/fetch_radar.py --fields 연예   # 분야 제한
    python3 scripts/fetch_radar.py --no-notch      # 노션 소재 합치지 않기
    python3 scripts/fetch_radar.py --no-shortents  # 네이버 숏텐츠 토픽 합치지 않기
    python3 scripts/fetch_radar.py --no-posts      # 상위 글 상세 분석 빼기
    python3 scripts/fetch_radar.py --no-clips      # 클립 수집 빼기
"""

import argparse
import datetime as dt
import html
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
from collections import Counter

try:
    from zoneinfo import ZoneInfo
    KST = ZoneInfo("Asia/Seoul")
except Exception:  # pragma: no cover
    KST = dt.timezone(dt.timedelta(hours=9))

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))          # blog-keyword-radar/
WORKSPACE = os.path.dirname(ROOT)                                            # /workspace
CONFIG_PATH = os.path.join(ROOT, "config", "keywords.json")
DOCS_DATA = os.path.join(ROOT, "docs", "data")
RADAR_PATH = os.path.join(DOCS_DATA, "radar.json")
HISTORY_PATH = os.path.join(DOCS_DATA, "history.json")
DOWNLOADS = os.path.join(WORKSPACE, "downloads")

ENDPOINT = "https://section.blog.naver.com/ajax/SearchList.naver"
REFERER = "https://section.blog.naver.com/Search/Post.naver"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
MOBILE_UA = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
             "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")
CLIP_ENDPOINT = "https://search.naver.com/search.naver?ssc=tab.clip.all&where=clip&query={query}"

WEEKDAYS = ["월", "화", "수", "목", "금", "토", "일"]

# ---------------------------------------------------------------- 유틸


def now_kst():
    return dt.datetime.now(KST)


CHROMIUM_LIB_HINTS = [
    os.path.join(WORKSPACE, ".local", "chromium-libs"),
    os.path.join(WORKSPACE, ".local", "lib", "chromium-libs"),
]


def ensure_browser_libs():
    """리눅스에서 Chromium 공유 라이브러리를 워크스페이스 안에서 찾을 수 있게 한다."""
    paths = []
    for root in CHROMIUM_LIB_HINTS:
        for sub in ("usr/lib/x86_64-linux-gnu", "lib/x86_64-linux-gnu"):
            p = os.path.join(root, sub)
            if os.path.isdir(p):
                paths.append(p)
    if not paths:
        return
    cur = os.environ.get("LD_LIBRARY_PATH", "")
    os.environ["LD_LIBRARY_PATH"] = ":".join(paths + ([cur] if cur else []))


def date_label(d):
    return f"{d.month}월 {d.day}일 ({WEEKDAYS[d.weekday()]})"


def log(msg):
    print(msg, flush=True)


# ---------------------------------------------------------------- HTTP


class BrowserFetcher:
    """검색 페이지를 한 번 열어 두고, 그 안에서 fetch() 로 JSON 을 받아 온다.

    네이버는 XHR 이 아닌 요청을 CSRF 로 거절하기 때문에(curl 직접 호출은 간헐적으로 응답이 끊김)
    실제 브라우저의 same-origin fetch 를 그대로 쓴다.
    """

    JS = """
    async (url) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 12000);
      try {
        const r = await fetch(url, {
          credentials: 'include',
          signal: ctl.signal,
          headers: {'accept': 'application/json, text/plain, */*'}
        });
        return await r.text();
      } catch (e) {
        return '';
      } finally {
        clearTimeout(timer);
      }
    }
    """

    def __init__(self):
        ensure_browser_libs()
        from playwright.sync_api import sync_playwright

        self._pw = sync_playwright().start()
        self.browser = self._pw.chromium.launch(args=["--no-sandbox"])
        self.ctx = self.browser.new_context(locale="ko-KR", user_agent=UA)
        self.page = self.ctx.new_page()
        self.page.set_default_timeout(15000)
        self.warm()

    def warm(self):
        try:
            self.page.goto(f"{REFERER}?keyword=%EA%B2%80%EC%83%89", wait_until="domcontentloaded", timeout=25000)
            self.page.wait_for_timeout(1200)
        except Exception:
            pass

    def get(self, url):
        for attempt in range(2):
            try:
                return self.page.evaluate(self.JS, url)
            except Exception:
                if attempt == 0:
                    self.warm()
        return ""

    def close(self):
        for fn in (self.browser.close, self._pw.stop):
            try:
                fn()
            except Exception:
                pass


FETCHER = {"browser": None, "mode": "curl"}


def _curl(url, referer, ua=None, timeout=2.5):
    """curl 로 GET. 네이버가 간헐적으로 응답을 끊기 때문에 호출부에서 재시도한다."""
    cmd = [
        "curl", "-sS", "--compressed", "-m", str(timeout),
        "-A", ua or UA,
        "-H", f"Referer: {referer}",
        "-H", "Accept-Language: ko-KR,ko;q=0.9,en-US;q=0.8",
        url,
    ]
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
        return out.stdout or ""
    except Exception:
        return ""


def _urllib(url, referer):
    """curl 이 없는 환경용 대체 경로."""
    import urllib.request
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Referer": referer,
        "Accept-Language": "ko-KR,ko;q=0.9",
    })
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.read().decode("utf-8", "replace")
    except Exception:
        return ""


def http_get(url, referer):
    if FETCHER["browser"] is not None:
        return FETCHER["browser"].get(url)
    body = _curl(url, referer)
    if not body.strip():
        body = _urllib(url, referer)
    return body


def search(keyword, per=30, page=1, order="sim", start_date="", end_date="", retries=8):
    """네이버 블로그 검색 결과 1페이지를 dict 로 돌려준다. 실패하면 None."""
    params = [
        ("countPerPage", per),
        ("currentPage", page),
        ("endDate", end_date),
        ("keyword", keyword),
        ("orderBy", order),
        ("startDate", start_date),
        ("type", "post"),
    ]
    query = urllib.parse.urlencode(params, quote_via=urllib.parse.quote_plus)
    url = f"{ENDPOINT}?{query}"
    referer = f"{REFERER}?keyword={urllib.parse.quote(keyword)}"

    wait = 0.6
    for attempt in range(retries):
        body = http_get(url, referer)
        start = body.find("{")
        if start >= 0:
            try:
                data = json.loads(body[start:])
            except json.JSONDecodeError:
                data = None
            if data:
                result = data.get("result")
                if isinstance(result, dict) and "code" not in result:
                    return result
                if isinstance(result, dict) and result.get("code") == "csrf" and FETCHER["browser"]:
                    FETCHER["browser"].warm()   # 세션이 끊겼으면 다시 열고 재시도
                    time.sleep(0.5)
                    continue
        time.sleep(wait)
        wait = min(wait + 0.4, 1.8)
    return None


def warmup():
    """첫 요청이 자주 비어서 돌아온다. 검색 페이지를 한 번 열어 두면 이후가 안정적이다."""
    if FETCHER["browser"] is not None:
        FETCHER["browser"].warm()
        return
    http_get(f"{REFERER}?keyword=%EA%B2%80%EC%83%89", REFERER)
    time.sleep(0.3)


# ---------------------------------------------------------------- 텍스트

TAG_SUFFIXES = [
    "으로써", "으로서", "이라고", "라고는", "이라는", "라는", "이라", "라고",
    "에서도", "에서", "에게", "한테", "부터", "까지", "보다", "처럼", "만큼",
    "이며", "이고", "인데", "이라면", "한다", "했다", "한다는", "된다", "됐다",
    "하는", "한", "된", "될", "돼", "위해", "대해", "통해", "관련", "으로",
    "은", "는", "이", "가", "을", "를", "의", "에", "와", "과", "도", "로",
    "만", "요", "며", "고", "나", "랑", "께", "엔", "께서", "에서의",
]

# 제목에 늘 붙는 일반어 — '초점 태그'로는 의미가 없어 뺀다.
TAG_STOP = {
    "총정리", "정리", "모음", "리스트", "정보", "방법", "이유", "뜻", "의미",
    "프로필", "나이", "키", "본명", "학력", "가족", "재산", "근황", "사건",
    "순위", "비교", "확인", "공개", "발표", "최초", "단독", "속보", "오늘",
    "내일", "어제", "이번", "지금", "현재", "최신", "업데이트", "완벽", "진짜",
    "제대로", "다시", "관련", "대해", "대한", "위한", "하는", "있는", "없는",
    "이런", "그런", "저런", "어떤", "무슨", "몇", "얼마", "여기", "저기",
    "그리고", "하지만", "그래서", "때문", "경우", "정도", "이상", "이하",
    "없이", "있이", "같이", "보다", "만큼", "처럼", "만에", "개월", "년째",
    "짓", "직후", "이후", "이전", "당시", "속내", "소식", "사진", "영상", "모습",
    "반응", "화제", "관심", "충격", "논란", "고백", "공개", "선언", "폭로",
    "차이", "수준", "이유가", "이유는", "이유와", "전말", "상황", "내막",
    "어떻게", "무엇", "누가", "언제", "어디", "왜", "과연", "결국", "사실",
    "드디어", "벌써", "아직", "이미", "모두", "전체", "하나", "두", "세", "네",
    "사람", "숫자", "가지", "줄이", "정말", "너무", "완전", "역시", "최고",
    "the", "and", "for", "with", "a", "an", "of", "to", "in", "is",
}

# 동사·형용사 활용형(짧은 토큰)은 초점 태그에서 뺐다
VERB_LIKE = re.compile(r"^[가-힣]{1,2}(은|는|던|을|며|고|지|게|다|요|나|면|죠)$")

_HTML_TAG = re.compile(r"<[^>]+>")
_TOKEN = re.compile(r"[가-힣]+|[A-Za-z]{2,}|\d+")


def clean_text(s):
    return html.unescape(_HTML_TAG.sub("", s or "")).strip()


def strip_suffix(token):
    for suf in TAG_SUFFIXES:
        if len(token) > len(suf) + 1 and token.endswith(suf):
            return token[: -len(suf)]
    return token


def title_tokens(title):
    out = []
    for raw in _TOKEN.findall(clean_text(title)):
        tok = raw if raw.isdigit() or re.match(r"[A-Za-z]", raw) else strip_suffix(raw)
        if len(tok) < 2:
            continue
        if tok.lower() in TAG_STOP or tok in TAG_STOP:
            continue
        if tok.isdigit():
            continue
        if VERB_LIKE.match(tok):
            continue
        out.append(tok)
    return out


def extract_tags(titles, keyword, limit=6, sample=15):
    """상위 글 제목에서 자주 같이 쓰인 명사·명사구를 뽑는다.

    반환: [{"tag": str, "count": int}] — count 는 표본(sample)개 제목 안에서 나온 횟수.
    """
    kw_tokens = set(title_tokens(keyword)) | {t.lower() for t in title_tokens(keyword)}
    uni = Counter()
    bi = Counter()
    for title in titles[:sample]:
        toks = [t for t in title_tokens(title) if t not in kw_tokens]
        for t in toks:
            uni[t] += 1
        for a, b in zip(toks, toks[1:]):
            if len(a) + len(b) <= 14:
                bi[f"{a} {b}"] += 1

    scored = []
    for phrase, c in bi.items():
        if c >= 2:
            scored.append((phrase, c, c * 1.35 + 0.4))
    for word, c in uni.items():
        if c >= 2:
            scored.append((word, c, c * 1.0))
    # 긴 제목어(한 단어 안에 키워드가 들어간 경우)는 제외
    scored.sort(key=lambda x: (-x[2], -x[1], len(x[0])))

    picked, used = [], set()
    for phrase, c, _ in scored:
        parts = set(phrase.split())
        if parts & used:
            continue
        if len(picked) >= limit:
            break
        used |= parts
        picked.append({"tag": phrase, "count": c})
    return picked


# ---------------------------------------------------------------- 상위 글 상세

# 해시태그·태그로 쓸 수 없는 쓰레기 값(색상코드, HTML 엔티티 조각, 순수 숫자 등)
TAG_JUNK = re.compile(r"^(?:#?[0-9a-fA-F]{3,8}|\d{1,4}|x27|x3[0-9]|nbsp|amp|quot|apos|lt|gt|u[0-9a-f]{4})$")
HANGUL = re.compile(r"[가-힣]")

EMOJI_HEAD = re.compile("[\U0001F300-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF\uFE0F"
                       "\u25B6\u25A0\u25C6\u2022\u25CF\u2714\u2705\u274C\u2757\u2753]")
NUM_HEAD = re.compile(r"^(\d{1,2}[\.\)]\s|[\u2460-\u2469]|\[[^\]]{1,12}\])")
SENT_END = re.compile(r"(?:니다|습니다|입니다|해요|예요|이에요|네요|죠|까요|세요|했다|된다|"
                      r"이다|있다|없다|보세요|주세요|하세요)[\.\?\!\u2026]*$")

_OG_DESC = re.compile(r'<meta property="og:description" content="([^"]*)"', re.S)
_OG_TITLE = re.compile(r'<meta property="og:title" content="([^"]*)"', re.S)
_TAG_NAMES = re.compile(r'\\"tagNames\\":\\"(.*?)\\"')
_PARA = re.compile(r'<p class="se-text-paragraph[^"]*"[^>]*>([\s\S]*?)</p>')
_QUOTE = re.compile(r'<blockquote class="se-quotation-container">([\s\S]*?)</blockquote>')


def _plain(fragment):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", "", fragment))).strip()


def clean_tag(tag):
    """태그 하나를 정리. 쓸 수 없는 값이면 None."""
    t = html.unescape(str(tag or "")).strip().lstrip("#").strip()
    t = re.sub(r"\s+", "", t)
    if not t or len(t) > 20:
        return None
    if TAG_JUNK.match(t):
        return None
    if not HANGUL.search(t) and not re.fullmatch(r"[A-Za-z0-9]{2,20}", t):
        return None
    return t


def extract_sections(body, limit=8):
    """본문에서 소제목·강조 문장을 뽑는다(emoji 머리, 번호 머리, 대괄호 라벨, 통째로 굵은 줄, 인용구)."""
    body_nt = re.sub(r"<table[\s\S]*?</table>", "", body)
    out, seen = [], set()

    def add(text):
        text = re.sub(r"\s+", " ", text).strip()
        if not text or len(text) > 45 or not HANGUL.search(text):
            return
        if text in seen:
            return
        seen.add(text)
        out.append(text)

    # 인용구(blockquote)는 작성자가 강조한 핵심 문장이다.
    for block in _QUOTE.findall(body_nt)[:4]:
        text = " ".join(_plain(p) for p in _PARA.findall(block))
        text = re.sub(r"\s+", " ", text).strip()
        if 4 <= len(text) <= 60:
            add(text)

    for p in _PARA.findall(body_nt):
        if len(out) >= limit:
            break
        t = _plain(p)
        if not t or len(t) > 45:
            continue
        if SENT_END.search(t) or t.endswith((".", "?", "!", "\u2026", "\u00b7")):
            continue
        if EMOJI_HEAD.match(t) and len(t) <= 42:
            add(t)
            continue
        if NUM_HEAD.match(t) and len(t) <= 42:
            add(t)
            continue
        bold = "".join(_plain(b) for b in re.findall(r"<(?:b|strong)[^>]*>([\s\S]*?)</(?:b|strong)>", p))
        if bold and re.sub(r"\s+", "", bold) == re.sub(r"\s+", "", t) and len(t) <= 28:
            add(t)
    return out[:limit]


def fetch_post_detail(url, delay=0.25, retries=2):
    """모바일 블로그 페이지에서 실제 태그·소제목·구성(사진/표/인용/글자수)을 뽑는다."""
    if not url or "/" not in url:
        return None
    m = re.match(r"https?://(?:m\.)?blog\.naver\.com/([^/?]+)/(\d+)", url)
    if not m:
        return None
    page_url = f"https://m.blog.naver.com/{m.group(1)}/{m.group(2)}"

    body = ""
    for attempt in range(retries):
        body = _curl(page_url, "https://m.blog.naver.com/", ua=MOBILE_UA, timeout=8)
        redirect = re.search(r"top\.location\.replace\('([^']+)'\)", body or "")
        if redirect:
            nxt = redirect.group(1).replace("\\/", "/")
            body = _curl(html.unescape(nxt), page_url, ua=MOBILE_UA, timeout=8)
        if body and ("se-main-container" in body or "postViewArea" in body):
            break
        time.sleep(delay + 0.4)
    if not body:
        return None
    if "서비스 이용이 제한" in body or "자동 검색을 방지" in body:
        return {"status": "blocked"}
    if "se-main-container" not in body and "postViewArea" not in body and "tagNames" not in body:
        time.sleep(delay)
        return {"status": "fail"}

    tags = []
    m = _TAG_NAMES.search(body)
    if m:
        try:
            raw = json.loads('"' + m.group(1) + '"')
        except (json.JSONDecodeError, ValueError):
            raw = ""
        for t in raw.split(","):
            ct = clean_tag(t)
            if ct and ct not in tags:
                tags.append(ct)

    start = body.find("se-main-container")
    end = body.find("wrap_tag")
    if start < 0:
        start = body.find("postViewArea")
    if end < start or end < 0:
        end = len(body)
    content = body[start:end] if start >= 0 else body

    text_all = _plain(re.sub(r"<(script|style)[\s\S]*?</\1>", " ", content))
    desc = ""
    md = _OG_DESC.search(body)
    if md:
        desc = _plain(md.group(1))
    if len(desc) > 160:
        desc = desc[:158].rstrip() + "\u2026"

    detail = {
        "status": "ok",
        "tags": tags[:20],
        "sections": extract_sections(content),
        "desc": desc,
        "photos": content.count('class="se-module se-module-image"'),
        "tables": len(re.findall(r'class="se-component se-table', content)),
        "quotes": len(re.findall(r'class="se-component se-quotation', content)),
        "chars": len(re.sub(r"\s+", "", text_all)),
        "faq": bool(re.search(r"(Q\s*&\s*A|Q&A|자주\s*묻는\s*질문|FAQ|Q\.\s)", text_all)),
        "source": bool(re.search(r"(출처|참고\s*자료|참고자료)", text_all)),
    }
    time.sleep(delay)
    return detail


# ---------------------------------------------------------------- 클립(숏폼)

_CLIP_CARD = 'data-template-id="clipItem"'
# 2026-12 이후 클립검색 카드: 제목·채널 모두 data-heatmap-target 로 묶이고,
# 안쪽 span 클래스는 매번 바뀌는 해시라 쓰지 않는다.
_CLIP_TITLE = re.compile(r'data-heatmap-target="\.title">([\s\S]*?)</a>')
_CLIP_NAME = re.compile(r'data-heatmap-target="\.channel">([\s\S]*?)</a>')
_CLIP_AGE = re.compile(r"(\d+)\s*(초|분|시간|일|주|개월)\s*전")
_CLIP_VIEWS = re.compile(r"조회\s*([\d,\.]+\s*[만천억]?)")
_CLIP_HREF = re.compile(r'href="(https://m\.naver\.com/shorts/\?[^"]+)"')
_CLIP_MEDIA = re.compile(r'data-media-id="([^"]+)"')
_HASHTAG = re.compile(r"#([0-9A-Za-z가-힣_]{1,20})")
_CLIP_JUNK = re.compile(r"새 창 열림|프로필 이미지")


def _clip_plain(fragment):
    """카드 조각에서 태그를 지우고 글자만 남긴다(강조 <mark> 로 갈린 단어도 붙여 준다)."""
    fragment = re.sub(r"<(script|style)[\s\S]*?</\1>", " ", fragment)
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", "", fragment))).strip()


def parse_clip_page(page):
    """클립검색 결과 HTML 에서 카드 단위로 제목·크리에이터·조회수·해시태그를 뽑는다."""
    items = []
    for card in page.split(_CLIP_CARD)[1:]:
        m = _CLIP_TITLE.search(card)
        if not m:
            continue
        title = _clip_plain(m.group(1).replace("새 창 열림", ""))
        if not title:
            continue
        name = _CLIP_NAME.search(card)
        creator = ""
        if name:
            frag = name.group(1)
            # 채널 앵커 안에 '4시간 전 · 조회 5' 가 같이 들어 있다 → 나이 앞까지만 이름
            am = _CLIP_AGE.search(frag)
            if am:
                frag = frag[:am.start()]
            creator = re.sub(r"\s+", " ", _CLIP_JUNK.sub("", _clip_plain(frag))).strip()
        age = _CLIP_AGE.search(card)
        views = _CLIP_VIEWS.search(card)
        href = _CLIP_HREF.search(card)
        media = _CLIP_MEDIA.search(card)
        tags = []
        for raw in _HASHTAG.findall(title):
            ct = clean_tag(raw)
            if ct and ct.lower() not in {t.lower() for t in tags}:
                tags.append(ct)
        items.append({
            "title": title,
            "creator": creator,
            "age": f"{age.group(1)}{age.group(2)} 전" if age else "",
            "views": views.group(1).strip() if views else "",
            "url": html.unescape(href.group(1)) if href else "",
            "media_id": media.group(1) if media else "",
            "tags": tags[:8],
        })
    return items


def collect_clips(keyword, limit=6, delay=1.0):
    """네이버 클립검색에서 이 키워드의 숏폼을 가져온다. 막히면 빈 결과 + 이유."""
    url = CLIP_ENDPOINT.format(query=urllib.parse.quote(keyword))
    page = ""
    for attempt in range(2):
        page = _curl(url, "https://search.naver.com/", timeout=12)
        if page and (_CLIP_CARD in page or "서비스 이용이 제한" in page):
            break
        time.sleep(delay)
    if not page:
        return [], {"status": "fail", "note": "클립검색 응답 없음"}
    if "서비스 이용이 제한" in page or "자동 검색을 방지" in page:
        return [], {"status": "blocked", "note": "네이버 검색 자동화 차단(보안 절차 요구)"}
    items = parse_clip_page(page)
    if not items:
        return [], {"status": "none", "note": "이 키워드의 클립 결과 없음"}
    return items[:limit], {"status": "ok", "note": ""}


# ---------------------------------------------------------------- 추천 태그·인사이트


def build_recommended_tags(keyword, details, clips, title_tags, limit=10):
    """상위 블로그·클립이 실제로 단 태그 + 제목에서 뽑은 초점 태그를 빈도로 조합."""
    score, order, score_src = Counter(), [], {}

    def bump(tag, weight, src):
        ct = clean_tag(tag)
        if not ct:
            return
        key = re.sub(r"\s+", "", ct).lower()
        if key not in score:
            order.append((key, ct))
            score[key] = 0.0
        score[key] += weight
        score_src.setdefault(key, set()).add(src)

    for d in details or []:
        for tag in d.get("tags") or []:
            bump(tag, 2.0, "blog")
    for c in clips or []:
        for tag in c.get("tags") or []:
            bump(tag, 1.0, "clip")
    for t in (title_tags or []):
        bump(t.get("tag", ""), 0.8, "title")

    kw_key = re.sub(r"\s+", "", keyword).lower()
    picked = [{"tag": keyword, "weight": round(score.get(kw_key, 0.0), 1),
               "src": sorted(score_src.get(kw_key, ["keyword"]))}]
    ranked = sorted(order, key=lambda kv: (-score[kv[0]], len(kv[1]), kv[1]))
    for key, disp in ranked:
        if len(picked) >= limit:
            break
        if key == kw_key:
            continue
        picked.append({"tag": disp, "weight": round(score[key], 1),
                       "src": sorted(score_src.get(key, []))})
    return picked


def build_insights(details, clips):
    """상위 글·클립이 실제로 어떻게 썼는지 측정값만으로 요약한다."""
    out = []
    details = [d for d in (details or []) if d.get("status") == "ok"]
    n = len(details)
    if n:
        with_table = sum(1 for d in details if (d.get("tables") or 0) > 0)
        if with_table:
            out.append(f"상위 {n}편 중 {with_table}편이 표로 한 번 더 정리했습니다.")
        photos = [d.get("photos") or 0 for d in details]
        if max(photos) > 0:
            if min(photos) == 0:
                out.append(f"사진은 {max(photos)}장까지 넣었고, 사진 없는 글도 있습니다.")
            else:
                out.append(f"사진은 글마다 {min(photos)}~{max(photos)}장 넣었습니다.")
        heads = [d for d in details if d.get("sections")]
        if heads:
            avg = sum(len(d["sections"]) for d in heads) / len(heads)
            out.append(f"{len(heads)}편이 소제목 평균 {avg:.0f}개로 목차를 만들었습니다.")
        else:
            out.append("소제목 없이 문단으로만 이어가는 구성입니다.")
        faq = sum(1 for d in details if d.get("faq"))
        if faq:
            out.append(f"{faq}편이 FAQ·Q&A 형태로 마무리했습니다.")
        src = sum(1 for d in details if d.get("source"))
        if src:
            out.append(f"{src}편이 본문에 출처·참고자료를 남겼습니다.")

        # 소제목에 두 편 이상 같이 나온 말 = 상위 글이 공통으로 잡은 포인트
        df = Counter()
        for d in details:
            seen = set()
            for s in d.get("sections") or []:
                for tok in title_tokens(s):
                    if tok not in seen:
                        seen.add(tok)
                        df[tok] += 1
        common = [(t, c) for t, c in df.most_common(6) if c >= 2]
        if common:
            words = ", ".join(f"{t}({c}편)" for t, c in common[:3])
            out.append(f"소제목에서 겹친 말: {words}")

    if clips:
        tagged = sum(1 for c in clips if c.get("tags"))
        out.append(f"클립 {len(clips)}개를 찾았고 그중 {tagged}개가 제목에 해시태그를 달았습니다.")
    return out


# ---------------------------------------------------------------- 노션 소재


# 브리핑 제목은 "## 📱 1. 연예 · 엔터담", "## 연예 [엔터담]" 처럼 앞에 이모지·번호가 붙는다.
# 앞머리 장식과 번호를 함께 건너뛰고 분야를 잡는다.
FIELD_HEAD = re.compile(r"^#+\s*[^\w가-힣]{0,6}\d{0,2}\s*[.)]?\s*(연예|건강|경제|리빙)")
FIELD_MARK = re.compile(r"[\[\(]\s*(연예|건강|경제|리빙)[\s·\]\)]")
# 키워드 줄은 두 형식이 쓰인다: "핵심 키워드: `...`"(옛 형식),
# "- **키워드**: `...`"(2026-12-10 이후 노션 브리핑 형식).
KEYWORD_LINE = re.compile(r"(?:핵심\s*)?키워드\*{0,2}\s*:\s*(.+)$")


def notion_sources(today):
    """downloads/notion_*.md 중 오늘(없으면 가장 최근) 파일에서 소재 키워드를 뽑는다."""
    if not os.path.isdir(DOWNLOADS):
        return []
    files = []
    for name in os.listdir(DOWNLOADS):
        m = re.match(r"notion_(\d{4}-\d{2}-\d{2})_(\d{4})\.md$", name)
        if not m:
            continue
        files.append((m.group(1), m.group(2), os.path.join(DOWNLOADS, name)))
    if not files:
        return []

    today_s = today.isoformat()
    same_day = [f for f in files if f[0] == today_s]
    picked = same_day or sorted(files)[-1:]
    picked = sorted(picked, key=lambda x: x[1])[-1:]  # 가장 늦은 회차 1개

    out = []
    for day, hhmm, path in picked:
        try:
            text = open(path, encoding="utf-8").read()
        except OSError:
            continue
        field = None
        seen = set()
        for line in text.splitlines():
            stripped = line.strip()
            head = FIELD_HEAD.match(stripped)
            if head:
                field = head.group(1)
            mark = FIELD_MARK.search(stripped)
            if mark:
                field = mark.group(1)
            km = KEYWORD_LINE.search(line)
            if km and field:
                for kw in re.findall(r"`([^`]+)`", km.group(1)):
                    kw = kw.strip()
                    if not kw or kw in seen:
                        continue
                    seen.add(kw)
                    out.append({
                        "keyword": kw,
                        "field": field,
                        "kind": "notion",
                        "source": f"노션 {day} {hhmm[:2]}:{hhmm[2:]}",
                    })
    return out


# ---------------------------------------------------------------- 숏텐츠 소스

TRENDS_PATH = os.path.join(DOCS_DATA, "trends.json")
NAVER_M = "https://m.naver.com/"
NAVER_SHORTENTS_UA = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
                      "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")
NAVER_FEED_SCRIPT = re.compile(
    r'<script id="MM_homefeed_weaving_first" type="application/json">(.*?)</script>', re.S)

# 숏텐츠 토픽 → 4대 분야. 카테고리(엔터·스포츠·경제·생활·사회·세계·IT)를 먼저 쓰고,
# 사회·세계·생활은 토픽 말 속 내용 단서로 경제·건강·연예를 골라 준다. 나머지는 리빙.
SHORTENTS_FIELD_HINTS = [
    ("경제", ("증시", "코스피", "코스닥", "주가", "증안펀드", "환율", "금리", "부동산", "재건축",
             "아파트", "집값", "전세", "청약", "대출", "세금", "연금", "물가", "투자", "펀드",
             "수출", "실적", "반도체", "엔비디아", "삼성전자", "현대차", "SK하이닉스", "가격")),
    ("건강", ("건강", "질환", "병원", "치료", "다이어트", "식단", "운동", "혈압", "혈당", "암",
             "독감", "백신", "영양", "수면", "누룩", "피부", "노화")),
    ("연예", ("배우", "가수", "아이돌", "결혼", "이혼", "열애", "예능", "드라마", "영화",
             "방송", "콘서트", "컴백", "출연", "무대", "팬")),
]



def shortents_field_of(topic, category):
    cat = (category or "").strip()
    if cat in ("엔터", "연예", "스포츠"):
        return "연예"
    if cat == "경제":
        return "경제"
    if cat == "건강":
        return "건강"
    for field, words in SHORTENTS_FIELD_HINTS:
        if any(w in topic for w in words):
            return field
    return "리빙"


def _parse_shortents_card(page):
    """m.naver.com HTML → 숏텐츠 NOW 카드(제목·기간·항목)."""
    m = NAVER_FEED_SCRIPT.search(page or "")
    if not m:
        return None
    try:
        feed = json.loads(m.group(1))
    except (json.JSONDecodeError, TypeError):
        return None
    for card in feed.get("cards") or []:
        cont = card.get("contents") or {}
        if (card.get("code") == "searchShortentsNow"
                or card.get("cgid") == "shortents_now"
                or cont.get("prid") == "shortents-now"):
            return cont
    return None


def _shortents_from_card(card, limit=20):
    items, seen = [], set()
    for raw in (card.get("items") or []):
        if not isinstance(raw, dict):
            continue
        topic = clean_text(raw.get("airsKeyword"))
        if not topic or topic in seen:
            continue
        seen.add(topic)
        topic_url = clean_text(raw.get("url"))
        end_url = clean_text(raw.get("endUrl"))
        items.append({
            "rank": len(items) + 1,
            "topic": topic,
            "title": clean_text(raw.get("title")),
            "category": clean_text(raw.get("category")),
            "channel": clean_text(raw.get("channelName")),
            "service": clean_text(raw.get("serviceName")),
            "summary": clean_text(raw.get("topicSummary"))[:160],
            "is_new": str(raw.get("isNew")) == "1",
            "url": end_url or topic_url,
            "topic_url": topic_url,
        })
        if len(items) >= limit:
            break
    return items


def _shortents_live():
    """m.naver.com 을 직접 열어 숏텐츠 NOW 를 읽는다(trends.json 이 오늘 것이 아닐 때)."""
    for ua in (NAVER_SHORTENTS_UA, UA):
        page = _curl(NAVER_M, "https://naver.com/", ua=ua, timeout=12)
        if not page.strip():
            continue
        card = _parse_shortents_card(page)
        if not card:
            continue
        items = _shortents_from_card(card)
        if not items:
            continue
        return items, {
            "source": "m.naver.com",
            "date": now_kst().date().isoformat(),
            "period_label": _period_label(card.get("periodStart"), card.get("periodEnd")),
            "update_time_text": clean_text(card.get("updateTimeText")),
        }
    return [], {"source": "m.naver.com", "date": None, "note": "숏텐츠 직접 조회 실패"}


def _period_label(start, end):
    def hhmm(s):
        try:
            return dt.datetime.fromisoformat(s).strftime("%H:%M")
        except (TypeError, ValueError, AttributeError):
            return ""
    a, b = hhmm(start), hhmm(end)
    return f"{a}~{b}" if a and b else (a or b)


def shortents_feed(today):
    """오늘의 숏텐츠 토픽. docs/data/trends.json(오늘 수집분) → 없으면 m.naver.com 직접."""
    if os.path.exists(TRENDS_PATH):
        try:
            d = json.load(open(TRENDS_PATH, encoding="utf-8"))
            se = d.get("naver_shortents") or {}
            if d.get("date") == today.isoformat() and se.get("items"):
                return se["items"], {
                    "source": "docs/data/trends.json",
                    "date": d.get("date"),
                    "period_label": se.get("period_label"),
                    "update_time_text": se.get("update_time_text"),
                    "status": se.get("status"),
                }
        except (OSError, json.JSONDecodeError):
            pass
    return _shortents_live()


def _norm_kw(s):
    return re.sub(r"\s+", "", s or "").lower()


def _is_dup(cand, seen_norm):
    n = _norm_kw(cand)
    if not n:
        return True
    return any(n == s or n in s or s in n for s in seen_norm)


def shortents_sources(today):
    """숏텐츠 토픽 → 수집 계획 항목. 오늘 목록을 중복만 빼고 전부 넣는다."""
    raw, meta = shortents_feed(today)
    out, seen = [], set()
    for it in raw:
        topic = (it.get("topic") or "").strip()
        if not topic or topic in seen:
            continue
        seen.add(topic)
        field = shortents_field_of(topic, it.get("category"))
        out.append({
            "keyword": topic,
            "field": field,
            "kind": "shortents",
            "source": "shortents",
            "origin_category": it.get("category") or "",
            "shortents": {
                "rank": it.get("rank"),
                "category": it.get("category") or "",
                "channel": it.get("channel") or "",
                "service": it.get("service") or "",
                "title": it.get("title") or "",
                "summary": it.get("summary") or "",
                "is_new": bool(it.get("is_new")),
                "url": it.get("url") or "",
                "topic_url": it.get("topic_url") or "",
                "period_label": meta.get("period_label") or "",
            },
        })
    return out, meta


# ---------------------------------------------------------------- 수집


def my_rank_in(items, blogs, start_rank):
    hits = {}
    for i, item in enumerate(items):
        bid = (item.get("domainIdOrBlogId") or "").lower()
        if bid in blogs and bid not in hits:
            hits[bid] = {
                "rank": start_rank + i,
                "title": clean_text(item.get("title")),
                "url": item.get("postUrl"),
            }
    return hits


def post_summary(item, rank=None):
    add = item.get("addDate")
    date = ""
    if isinstance(add, (int, float)) and add > 0:
        date = dt.datetime.fromtimestamp(add / 1000, KST).strftime("%Y-%m-%d")
    thumbs = item.get("thumbnails") or []
    return {
        "rank": rank,
        "title": clean_text(item.get("title")),
        "url": item.get("postUrl"),
        "blog": item.get("domainIdOrBlogId"),
        "blog_name": item.get("blogName"),
        "date": date,
        "thumb": thumbs[0].get("url") if thumbs else None,
    }


def is_capped(total):
    return isinstance(total, int) and total >= 1000


def collect(keyword, meta, blogs, today, yesterday, rank_depth, delay, analysis=None):
    today_s, yest_s = today.isoformat(), yesterday.isoformat()
    blogs_l = {b.lower() for b in blogs}
    analysis = analysis or {}
    n_posts = analysis.get("posts", 0)
    n_clips = analysis.get("clips", 0)

    item = {
        "keyword": keyword,
        "field": meta["field"],
        "kind": meta.get("kind", "config"),
        "source": meta.get("source", "config"),
        "origin_category": meta.get("origin_category"),
        "shortents": meta.get("shortents"),
        "status": "ok",
        "total": None,
        "total_capped": False,
        "today": None,
        "yesterday": None,
        "my": {},
        "my_best": None,
        "checked_depth": 0,
        "tags": [],
        "posts": [],
        "today_posts": [],
        "post_details": [],
        "clips": [],
        "clip_status": {"status": "skip", "note": ""},
        "recommended_tags": [],
        "content_insights": [],
    }

    sim = search(keyword, per=30, page=1, order="sim")
    if sim is None:
        item["status"] = "fail"
        item["note"] = "네이버 블로그 검색 응답 없음(재시도 8회 실패)"
        print(f"    ! 검색 실패: {keyword}")
        return item

    total = sim.get("totalCount")
    item["total"] = total
    item["total_capped"] = is_capped(total)
    sim_items = sim.get("searchList") or []
    item["posts"] = [post_summary(it, r) for r, it in enumerate(sim_items[:5], start=1)]
    item["tags"] = extract_tags([it.get("title") for it in sim_items], keyword)

    my = my_rank_in(sim_items, blogs_l, 1)
    depth = len(sim_items)
    if not my and (total or 0) > 30 and rank_depth >= 60:
        time.sleep(delay)
        sim2 = search(keyword, per=30, page=2, order="sim")
        if sim2:
            more = sim2.get("searchList") or []
            my.update(my_rank_in(more, blogs_l, 31))
            depth += len(more)
    item["my"] = my
    item["checked_depth"] = depth
    if my:
        best = min(my.items(), key=lambda kv: kv[1]["rank"])
        item["my_best"] = {
            "blog": best[0],
            "rank": best[1]["rank"],
            "title": best[1]["title"],
            "url": best[1]["url"],
        }

    time.sleep(delay)
    tod = search(keyword, per=7, page=1, order="date", start_date=today_s, end_date=today_s)
    if tod is not None:
        item["today"] = tod.get("totalCount")
        item["today_posts"] = [
            post_summary(it) for it in (tod.get("searchList") or [])[:6]
        ]
        if is_capped(item["today"]):
            item["today_capped"] = True
    else:
        item["status"] = "partial"
        item["note"] = "오늘 새 글 수 측정 실패"

    time.sleep(delay)
    yes = search(keyword, per=7, page=1, order="date", start_date=yest_s, end_date=yest_s)
    if yes is not None:
        item["yesterday"] = yes.get("totalCount")
        if is_capped(item["yesterday"]):
            item["yesterday_capped"] = True
    else:
        item["status"] = "partial" if item["status"] == "ok" else item["status"]
        item["note"] = (item.get("note") or "") + " 어제 새 글 수 측정 실패"

    if item["status"] == "ok" and (item["today"] is None and item["yesterday"] is None):
        item["status"] = "partial"

    # ---- 상위 글 상세: 태그·소제목·사진/표/인용 구성
    if n_posts and sim_items:
        todays_urls = {p.get("url") for p in item["today_posts"] if p.get("url")}
        cand = []
        for it in sim_items[:5]:
            summ = post_summary(it, len(cand) + 1)
            summ["is_today"] = summ.get("url") in todays_urls
            cand.append((0 if summ["is_today"] else 1, summ))
        cand.sort(key=lambda x: x[0])
        picked = [c[1] for c in cand[:n_posts]]
        for p in picked:
            detail = fetch_post_detail(p.get("url") or "", delay=max(delay, 0.2))
            if not detail:
                item["post_details"].append({"rank": p.get("rank"), "url": p.get("url"),
                                             "title": p.get("title"), "blog": p.get("blog"),
                                             "status": "fail"})
                continue
            detail.update({"rank": p.get("rank"), "url": p.get("url"),
                           "title": p.get("title"), "blog": p.get("blog"),
                           "blog_name": p.get("blog_name"), "date": p.get("date")})
            item["post_details"].append(detail)

    # ---- 네이버 클립(숏폼)
    if n_clips:
        clips, cstat = collect_clips(keyword, limit=min(n_clips, 8), delay=max(delay, 0.6))
        item["clips"] = clips
        item["clip_status"] = cstat
        time.sleep(max(delay, 0.6))

    # ---- 추천 태그·인사이트
    item["recommended_tags"] = build_recommended_tags(
        keyword, item["post_details"], item["clips"], item.get("tags")
    )
    item["content_insights"] = build_insights(item["post_details"], item["clips"])
    return item


# ---------------------------------------------------------------- 히스토리


def load_history():
    if os.path.exists(HISTORY_PATH):
        try:
            return json.load(open(HISTORY_PATH, encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            pass
    return {"updated_at": None, "dates": {}}


def update_history(history, items, today, yesterday, measured_at):
    dates = history.setdefault("dates", {})
    today_s, yest_s = today.isoformat(), yesterday.isoformat()

    slot = dates.setdefault(today_s, {"measured_at": measured_at, "keywords": {}})
    slot["measured_at"] = measured_at
    for it in items:
        if it["today"] is None and it["total"] is None:
            continue
        slot["keywords"][it["keyword"]] = {
            "new": it["today"],
            "new_capped": bool(it.get("today_capped")),
            "total": it["total"],
            "total_capped": it["total_capped"],
            "field": it["field"],
            "my": {k: v["rank"] for k, v in it["my"].items()},
        }

    # 어제 새 글 수는 오늘 측정으로도 정확히 알 수 있어 1회 채워 둔다(과거 스냅샷이 없을 때만).
    prev = dates.setdefault(yest_s, {"measured_at": measured_at, "keywords": {}, "note": "오늘 실행에서 역산한 어제 새 글 수"})
    prev.setdefault("keywords", {})
    for it in items:
        if it["yesterday"] is None:
            continue
        cur = prev["keywords"].get(it["keyword"])
        if cur and cur.get("new") is not None and not cur.get("backfilled_from_today"):
            continue
        prev["keywords"][it["keyword"]] = {
            "new": it["yesterday"],
            "new_capped": bool(it.get("yesterday_capped")),
            "total": (cur or {}).get("total"),
            "total_capped": (cur or {}).get("total_capped", False),
            "field": it["field"],
            "my": (cur or {}).get("my", {}),
            "backfilled_from_today": True,
        }
    history["updated_at"] = measured_at
    return history


# ---------------------------------------------------------------- main


def build_keyword_plan(config, fields, include_notion, today, max_notion_per_field=4,
                       include_shortents=True):
    # 노션 소재는 분야마다 '⭐ 당일 최우선' 항목이 보통 2건(키워드 2개씩)이라,
    # 4개까지 받아야 두 항목이 모두 수집 대상에 들어간다.
    plan = []
    seen = set()
    notion = notion_sources(today) if include_notion else []

    # 숏텐츠는 분야별로 나쳐 돌려도 늘 같은 토픽이 뽑히도록 전 분야 기준으로 먼저 정한다.
    shortents, short_meta = shortents_sources(today) if include_shortents else ([], {})

    # 중복 판정 기준: 설정 키워드(전 분야) + 이번에 실제로 넣은 소재.
    # 노션에서 분야별 4개 제한으로 빠진 키워드는 숏텐츠로 살린다.
    dedupe_norm = {_norm_kw(kw)
                   for conf in (config["keywords"] or {}).values()
                   for kind in ("core", "watch")
                   for kw in conf.get(kind, [])}

    per_field_notion = Counter()
    # 노션 소재에 이미 있는 숏텐츠 토픽은 노션 항목에 📱 숏텐츠 표시를 붙여서 한 번만 수집한다.
    short_by_norm = {_norm_kw(s["keyword"]): s for s in shortents}

    def match_short(kw):
        n = _norm_kw(kw)
        for k, s in short_by_norm.items():
            if n == k or n in k or k in n:
                return s
        return None

    for item in notion:
        if item["field"] not in fields:
            continue
        if per_field_notion[item["field"]] >= max_notion_per_field:
            continue
        if item["keyword"] in seen:
            continue
        per_field_notion[item["field"]] += 1
        seen.add(item["keyword"])
        s = match_short(item["keyword"])
        if s:
            item = dict(item)
            item["shortents"] = s["shortents"]
            item["origin_category"] = s["origin_category"]
            item["also_shortents"] = True
        plan.append(item)

    for item in shortents:
        if item["field"] not in fields:
            continue
        if _is_dup(item["keyword"], dedupe_norm | {_norm_kw(k) for k in seen}):
            continue
        seen.add(item["keyword"])
        plan.append(item)

    for field in fields:
        conf = config["keywords"].get(field) or {}
        for kind in ("core", "watch"):
            for kw in conf.get(kind, []):
                if kw in seen:
                    continue
                seen.add(kw)
                entry = {"keyword": kw, "field": field, "kind": kind, "source": "config"}
                s = match_short(kw)
                if s:
                    entry["shortents"] = s["shortents"]
                    entry["origin_category"] = s["origin_category"]
                    entry["also_shortents"] = True
                plan.append(entry)
    return plan, short_meta


def main():
    ap = argparse.ArgumentParser(description="네이버 블로그 검색 기반 키워드 레이더 수집")
    ap.add_argument("--limit", type=int, default=0, help="키워드 수 제한(점검용)")
    ap.add_argument("--fields", default="", help="분야 제한(쉼표): 연예,건강,경제,리빙")
    ap.add_argument("--no-notch", action="store_true", help="노션 소재 키워드 합치지 않기")
    ap.add_argument("--no-shortents", action="store_true", help="네이버 숏텐츠 토픽 합치지 않기")
    ap.add_argument("--delay", type=float, default=0.4, help="요청 간격(초)")
    ap.add_argument("--rank-depth", type=int, default=30, choices=[30, 60], help="내 글 순위 확인 범위(30=1페이지, 60=2페이지까지)")
    ap.add_argument("--backend", default="auto", choices=["auto", "browser", "curl"], help="수집 경로")
    ap.add_argument("--merge", action="store_true", help="같은 날 기존 radar.json 과 합치기(분야별로 나춰 돌릴 때)")
    ap.add_argument("--posts", type=int, default=3, help="키워드당 상위 글 상세 수집 편수(0=안 함)")
    ap.add_argument("--no-posts", action="store_true", help="상위 글 상세 수집 빼기")
    ap.add_argument("--clips", type=int, default=6, help="키워드당 클립 수(0=안 함)")
    ap.add_argument("--no-clips", action="store_true", help="클립 수집 빼기")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args()

    n_posts = 0 if args.no_posts else max(0, args.posts)
    n_clips = 0 if args.no_clips else max(0, args.clips)
    analysis = {"posts": n_posts, "clips": n_clips}

    if args.backend in ("auto", "browser"):
        try:
            FETCHER["browser"] = BrowserFetcher()
            FETCHER["mode"] = "browser"
        except Exception as exc:  # 브라우저가 없으면 curl 로 떨어진다
            if args.backend == "browser":
                raise
            log(f"[radar] 브라우저 준비 실패({type(exc).__name__}) → curl 모드로 계속")
            FETCHER["browser"] = None
            FETCHER["mode"] = "curl"

    config = json.load(open(CONFIG_PATH, encoding="utf-8"))
    fields = config["fields"]
    if args.fields:
        wanted = [f.strip() for f in args.fields.split(",") if f.strip()]
        fields = [f for f in fields if f in wanted] or fields

    now = now_kst()
    today = now.date()
    yesterday = today - dt.timedelta(days=1)
    measured_at = now.strftime("%Y-%m-%dT%H:%M:%S%z")

    plan, short_meta = build_keyword_plan(config, fields, not args.no_notch, today,
                                          include_shortents=not args.no_shortents)
    if args.limit:
        plan = plan[: args.limit]
    short_plan_n = sum(1 for p in plan if p.get("source") == "shortents")

    blogs = [b["id"] for b in config["blogs"]]
    warmup()
    log(f"[radar] {date_label(today)} · 키워드 {len(plan)}개(숏텐츠 {short_plan_n}) · 요청 간격 {args.delay}s · 순위확인 {args.rank_depth}위")

    t0 = time.time()
    items = []
    fails_in_row = 0
    for i, meta in enumerate(plan, start=1):
        log(f"  ({i}/{len(plan)}) {meta['field']} · {meta['keyword']}")
        item = collect(meta["keyword"], meta, blogs, today, yesterday, args.rank_depth, args.delay, analysis)
        items.append(item)
        fails_in_row = fails_in_row + 1 if item["status"] == "fail" else 0
        if fails_in_row >= 3:
            log("  … 연속 실패 — 20초 쉬었다 계속")
            time.sleep(20)
            fails_in_row = 0
        time.sleep(args.delay)

    # 같은 날 여러 번 나춰 돌릴 때는 기존 결과와 합친다
    if args.merge and os.path.exists(RADAR_PATH):
        try:
            prev = json.load(open(RADAR_PATH, encoding="utf-8"))
            if prev.get("date") == today.isoformat():
                merged = {it["keyword"]: it for it in prev.get("keywords", [])}
                for it in items:
                    old = merged.get(it["keyword"])
                    if old and old.get("status") == "ok" and it["status"] != "ok":
                        continue          # 이번에 실패한 키워드는 이전 성공값을 지킨다
                    merged[it["keyword"]] = it
                order = [m["keyword"] for m in plan if m["keyword"] in merged]
                rest = [k for k in merged if k not in order]
                items = [merged[k] for k in order] + [merged[k] for k in rest]
                log(f"[radar] 기존 {len(prev.get('keywords', []))}개와 합쳐 {len(items)}개")
        except (OSError, json.JSONDecodeError):
            pass

    ok = sum(1 for it in items if it["status"] == "ok")
    present_fields = [f for f in config["fields"] if any(it["field"] == f for it in items)] or fields
    partial = sum(1 for it in items if it["status"] == "partial")
    failed = sum(1 for it in items if it["status"] == "fail")
    detail_ok = sum(1 for it in items for d in it.get("post_details", []) if d.get("status") == "ok")
    detail_n = sum(len(it.get("post_details", [])) for it in items)
    clip_ok = sum(1 for it in items if it.get("clip_status", {}).get("status") == "ok")
    clip_n = sum(len(it.get("clips", [])) for it in items)
    duration = round(time.time() - t0, 1)
    radar = {
        "generated_at": measured_at,
        "generated_at_label": now.strftime("%Y-%m-%d %H:%M"),
        "date": today.isoformat(),
        "date_label": date_label(today),
        "yesterday": yesterday.isoformat(),
        "yesterday_label": date_label(yesterday),
        "source": {
            "engine": "네이버 블로그 검색",
            "endpoint": ENDPOINT,
            "fetcher": FETCHER["mode"],
            "note": "section.blog.naver.com 검색 결과를 실제 조회. 결과 건수가 1,000에서 잘리면 '1,000+'로 표시.",
        },
        "analysis": {
            "posts_per_keyword": n_posts,
            "clips_per_keyword": n_clips,
            "post_detail_ok": detail_ok,
            "post_detail_total": detail_n,
            "clip_keywords_ok": clip_ok,
            "clips": clip_n,
            "note": "상위 글의 태그·소제목은 m.blog.naver.com 실제 페이지, 클립은 네이버 클립검색 결과에서 수집.",
        },
        "stats": {
            "keywords": len(items),
            "ok": ok,
            "partial": partial,
            "failed": failed,
            "duration_s": duration,
            "rank_depth": args.rank_depth,
        },
        "blogs": config["blogs"],
        "fields": present_fields,
        "shortents": {
            "source": short_meta.get("source") or "",
            "date": short_meta.get("date"),
            "period_label": short_meta.get("period_label") or "",
            "update_time_text": short_meta.get("update_time_text") or "",
            "topics_this_run": short_plan_n,
            "topics_collected": sum(1 for it in items if it.get("shortents")),
            "note": "네이버 숏텐츠(\uc624\ub298 \ud1a0\ud53d)를 4\ub300 \ubd84\uc57c\ub85c \ub9e4\ud551\ud574 \uac19\uc740 \ubc29\ubc95\uc73c\ub85c \uc218\uc9d1.",
        },
        "keywords": items,
    }

    os.makedirs(DOCS_DATA, exist_ok=True)
    with open(RADAR_PATH, "w", encoding="utf-8") as f:
        json.dump(radar, f, ensure_ascii=False, indent=1)

    history = load_history()
    history = update_history(history, items, today, yesterday, measured_at)
    with open(HISTORY_PATH, "w", encoding="utf-8") as f:
        json.dump(history, f, ensure_ascii=False, indent=1)

    log(f"[radar] 완료 — 정상 {ok} · 부분 {partial} · 실패 {failed} · {duration}s")
    log(f"[radar] 저장: {RADAR_PATH}")
    log(f"[radar] 저장: {HISTORY_PATH}")

    if FETCHER["browser"] is not None:
        FETCHER["browser"].close()
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
