#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
블로그 키워드 레이더 - 실시간 트렌드 수집 (빠른 스크립트)
=========================================================

키워드 52개를 도는 fetch_radar.py(약 330초)와 별개로, 실시간 이슈만 모아
docs/data/trends.json 을 몇 초 안에 만든다.

수집 대상 (모두 실제 페이지를 열어 파싱한다. 실패한 항목은 status 에 이유를 남기고 비운다)
1) 네이트 랭킹뉴스  https://news.nate.com/rank/{interest|pop|cmt|emoticon}?sc={..}&p=day
   - 관심(interest) / 조회(pop) / 댓글(cmt) / 공감(emoticon)
   - 분야: 전체(all) 연예(ent) 스포츠(spo) 경제(eco) 사회(soc)
2) 구글 트렌드 한국 급상승  https://trends.google.com/trending/rss?geo=KR
3) 다음 뉴스  https://news.daum.net/
   - 실시간 트렌드(검색어 15개) + 이 시각 주요뉴스
4) 네이버 모바일 숏텐츠 NOW  https://m.naver.com/
   - 메인 HTML 안의 홈피드 JSON(<script id="MM_homefeed_weaving_first">)에서
     code=searchShortentsNow 카드(약 20건: 토픽·제목·출처·분야·링크·요약)를 꺼낸다.
   - 별도 API·자바스크립트 렌더링 없이 한 번의 GET 으로 끝난다.

사용 예)
    python3 scripts/fetch_trends.py            # 전체 수집 → docs/data/trends.json
    python3 scripts/fetch_trends.py --limit 2  # 탭·분야 2개씩만(점검용)
    python3 scripts/fetch_trends.py --no-nate  # 네이트 빼고 점검
"""

import argparse
import datetime as dt
import html as htmlmod
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor

try:
    from zoneinfo import ZoneInfo
    KST = ZoneInfo("Asia/Seoul")
except Exception:  # pragma: no cover
    KST = dt.timezone(dt.timedelta(hours=9))

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DOCS_DATA = os.path.join(ROOT, "docs", "data")
TRENDS_PATH = os.path.join(DOCS_DATA, "trends.json")

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

NATE_BASE = "https://news.nate.com/rank/{tab}"
# 공감순(/rank/emoticon)만 분야를 cate= 로 받고, 경제·사회를 따로 주지 않는다(시사로 묶임).
# 나머지는 sc= 로 받고 p=day(일간) 기준이다.
NATE_CATS = [
    ("all", "전체"),
    ("ent", "연예"),
    ("spo", "스포츠"),
    ("eco", "경제"),
    ("soc", "사회"),
]
EMOTICON_CATS = [
    ("all", "전체"),
    ("ent", "연예"),
    ("spo", "스포츠"),
    ("sisa", "시사"),
]
CMT_CATS = [("all", "전체")]        # 댓글순은 네이트가 분야 구분 없이 전체만 준다(sc 무시)
NATE_TABS = [
    ("interest", "관심", NATE_CATS, ""),
    ("pop", "조회", NATE_CATS, ""),
    ("cmt", "댓글", CMT_CATS, "댓글순은 네이트가 분야 구분 없이 전체만 제공합니다."),
    ("emoticon", "공감", EMOTICON_CATS,
     "공감순은 전체·연예·스포츠·시사로만 나뉩니다(경제·사회는 따로 없음)."),
]
NATE_PER_PAGE = 15          # 분야별로 화면에 보여줄 상위 건수
GOOGLE_RSS = "https://trends.google.com/trending/rss?geo=KR"
DAUM_NEWS = "https://news.daum.net/"


def log(msg):
    print(msg, flush=True)


def now_kst():
    return dt.datetime.now(KST)


# ---------------------------------------------------------------- HTTP


def http_get(url, referer="", encoding="utf-8", timeout=15, retries=2, headers=None, ua=None):
    """curl 로 GET. nate 는 euc-kr 이라 호출부에서 encoding 을 바꾼다."""
    cmd = [
        "curl", "-sS", "--compressed", "-m", str(timeout),
        "-A", ua or UA,
        "-H", "Accept-Language: ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
    ]
    if referer:
        cmd += ["-H", f"Referer: {referer}"]
    for k, v in (headers or {}).items():
        cmd += ["-H", f"{k}: {v}"]
    cmd.append(url)
    for attempt in range(retries + 1):
        try:
            out = subprocess.run(cmd, capture_output=True, timeout=timeout + 10)
            raw = out.stdout or b""
            if raw.strip():
                if encoding == "euc-kr":
                    return raw.decode("euc-kr", "replace")
                return raw.decode(encoding, "replace")
        except Exception:
            pass
        if attempt < retries:
            time.sleep(0.6 * (attempt + 1))
    return ""


def clean(s):
    s = htmlmod.unescape(s or "")
    s = re.sub(r"<[^>]+>", "", s)
    return re.sub(r"\s+", " ", s).strip()


def absolute(url, base="https:"):
    if not url:
        return ""
    url = htmlmod.unescape(url)
    if url.startswith("//"):
        return base + url
    if url.startswith("/"):
        return "https://news.nate.com" + url
    return url


def naver_blog_url(keyword):
    return "https://search.naver.com/search.naver?where=blog&query=" + urllib.parse.quote(keyword)


# ---------------------------------------------------------------- 네이트 랭킹


NATE_CHUNK = re.compile(r'<dl class="mduRank rank(\d+)"')
NATE_TITLE_CLASS = re.compile(r'<h2 class="tit">(.*?)</h2>', re.S)
NATE_TITLE_PLAIN = re.compile(r"<h2>(.*?)</h2>", re.S)
NATE_HREF = re.compile(r'href="([^"]*?/view/[^"]*)"')
NATE_MEDIA_PLAIN = re.compile(r'<span class="medium">([^<]*)</span>')
NATE_MEDIA_DATE = re.compile(r'<span class="medium">([^<]*)<em>([^<]*)</em>')
NATE_PRESS_COUNT = re.compile(r'<span class="teCnt">([^<]*)</span>')
NATE_EMOTION = re.compile(r'<span class="emcnt"><em>([\d,]+)</em>')
NATE_DESC = re.compile(r'<span class="desc">(.*?)</span>', re.S)
NATE_UP = re.compile(r'<span class="up">')
NATE_DOWN = re.compile(r'<span class="down">')


def parse_nate(page, limit=NATE_PER_PAGE):
    """랭킹 HTML 한 장을 기사 목록으로. 항목마다 <dl class="mduRank rankN"> 로 시작한다."""
    marks = list(NATE_CHUNK.finditer(page))
    items, seen = [], set()
    for i, m in enumerate(marks):
        rank = int(m.group(1))
        end = marks[i + 1].start() if i + 1 < len(marks) else len(page)
        chunk = page[m.end():end]

        tm = NATE_TITLE_CLASS.search(chunk) or NATE_TITLE_PLAIN.search(chunk)
        if not tm:
            continue
        title = clean(tm.group(1))
        if not title or title in seen:
            continue

        hm = NATE_HREF.search(chunk)
        url = absolute(hm.group(1)) if hm else ""

        press, date = "", ""
        pm = NATE_MEDIA_PLAIN.search(chunk)
        if pm:
            press = clean(pm.group(1))
        else:
            pm = NATE_MEDIA_DATE.search(chunk)
            if pm:
                press, date = clean(pm.group(1)), clean(pm.group(2))
        if not press:
            pm = NATE_PRESS_COUNT.search(chunk)
            if pm:
                press = clean(pm.group(1))

        em = NATE_EMOTION.search(chunk)
        dm = NATE_DESC.search(chunk)

        seen.add(title)
        items.append({
            "rank": rank,
            "title": title,
            "press": press,
            "date": date,
            "url": url,
            "desc": clean(dm.group(1))[:180] if dm else "",
            "emotion": int(em.group(1).replace(",", "")) if em else None,
            "change": "up" if NATE_UP.search(chunk) else ("down" if NATE_DOWN.search(chunk) else "same"),
        })
        if len(items) >= limit:
            break

    items.sort(key=lambda x: x["rank"])
    return items


def nate_url(tab, cat):
    if tab == "emoticon":
        return f"https://news.nate.com/rank/emoticon?cate={cat}"
    return f"{NATE_BASE.format(tab=tab)}?sc={cat}&p=day"


def fetch_nate_page(tab, cat, limit):
    url = nate_url(tab, cat)
    # 막힌 상태에서는 연결 자체가 끊기므로 짧게 끊고 바로 다음 판단으로 넘어간다.
    page = http_get(url, referer="https://news.nate.com/rank/", encoding="euc-kr",
                    timeout=8, retries=0)
    if not page:
        return tab, cat, [], "응답 없음"
    if "mduRank" not in page:
        return tab, cat, [], "랭킹 목록을 찾지 못함(차단 또는 구조 변경)"
    items = parse_nate(page, limit)
    if not items:
        return tab, cat, [], "기사를 파싱하지 못함"
    return tab, cat, items, ""


READER = "https://r.jina.ai/"


def fetch_nate_page_reader(tab, cat, limit):
    """네이트 뉴스 서버가 이 IP를 잠시 막았을 때 쓰는 우회 경로.

    공개 읽기 프록시(r.jina.ai)에 원본 HTML 을 그대로 달라고 해서 같은 파서로 읽는다.
    사용자 정보는 가지 않고 공개 뉴스 페이지만 읽는다(주소와 결과만 거쳐 간다).
    """
    url = nate_url(tab, cat)
    page = http_get(READER + url, encoding="utf-8", timeout=30, retries=1,
                    headers={"x-return-format": "html"})
    if not page or "mduRank" not in page:
        return tab, cat, [], "읽기 프록시 응답 없음", "reader"
    items = parse_nate(page, limit)
    if not items:
        return tab, cat, [], "읽기 프록시 파싱 실패", "reader"
    return tab, cat, items, "", "reader"


def load_previous():
    """직전에 만든 trends.json. 네이트가 잠시 막을 때 지난 값을 그대로 보여 주는 데 쓴다."""
    try:
        with open(TRENDS_PATH, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return None


def previous_nate_items(prev, tab, cat):
    for t in (prev or {}).get("nate", {}).get("tabs", []) or []:
        if t.get("key") != tab:
            continue
        for c in t.get("categories", []) or []:
            if c.get("key") == cat:
                return c.get("items") or []
    return []


def collect_nate(limit=NATE_PER_PAGE, workers=1, delay=1.0, tabs=None, prev=None, reader=True):
    """네이트 랭킹을 탭별 분야만큼 가져온다(관심·조회·댓글 5분야 + 공감 4분야 = 19장).

    뉴스 서버는 짧은 시간에 몰아 치면 IP를 잠시 막는다(연결 자체가 끊김).
    그래서 기본은 순차 + 1초 간격이다. 그래도 막히면
      ① 공개 읽기 프록시로 같은 HTML 을 받아 오고
      ② 그것도 안 되면 직전 수집값을 그대로 쓴다(화면에 '지난 수집값'으로 표시).
    """
    tabs = tabs or NATE_TABS
    jobs = [(t[0], c[0]) for t in tabs for c in t[2]]
    results, errors, stale, via_reader = {}, {}, [], []
    fails_in_row = 0
    reader_mode = False

    def note_fail(job, err):
        errors[f"{job[0]}/{job[1]}"] = err
        cached = previous_nate_items(prev, job[0], job[1])
        results[job] = cached
        if cached:
            stale.append(f"{job[0]}/{job[1]}")

    if workers <= 1:
        for i, job in enumerate(jobs):
            res = None
            if not reader_mode:
                res = fetch_nate_page(job[0], job[1], limit)
                if res[3] and reader:
                    # 한 페이지라도 직접 실패하면 이 서버가 우리를 막은 것으로 보고
                    # 남은 페이지는 처음부터 프록시로 받는다(매번 8초씩 기다리지 않게).
                    reader_mode = True
            if reader_mode or res is None or res[3]:
                alt = fetch_nate_page_reader(job[0], job[1], limit) if reader else (job[0], job[1], [], "프록시 사용 안 함", "reader")
                if alt[3]:
                    fails_in_row += 1
                    note_fail(job, (res[3] if res and res[3] else alt[3]))
                else:
                    fails_in_row = 0
                    results[job] = alt[2]
                    via_reader.append(f"{job[0]}/{job[1]}")
            else:
                fails_in_row = 0
                results[job] = res[2]

            if fails_in_row >= 3:
                for j in jobs[i + 1:]:
                    note_silent = "연속 실패로 건너뜀"
                    errors[f"{j[0]}/{j[1]}"] = note_silent
                    cached = previous_nate_items(prev, j[0], j[1])
                    results[j] = cached
                    if cached:
                        stale.append(f"{j[0]}/{j[1]}")
                break
            time.sleep(delay)
    else:
        with ThreadPoolExecutor(max_workers=workers) as ex:
            for res in ex.map(lambda j: fetch_nate_page(j[0], j[1], limit), jobs):
                if res[3]:
                    note_fail((res[0], res[1]), res[3])
                else:
                    results[(res[0], res[1])] = res[2]

    out = []
    total = 0
    for key, label, tab_cats, tab_note in tabs:
        cats_out = []
        for ckey, clabel in tab_cats:
            items = results.get((key, ckey), [])
            total += len(items)
            cats_out.append({"key": ckey, "label": clabel, "count": len(items), "items": items})
        out.append({"key": key, "label": label, "note": tab_note, "categories": cats_out})

    ok_pages = len(jobs) - len(errors)
    if not errors:
        status = "ok"
    elif ok_pages == 0 and stale:
        status = "stale"
    elif ok_pages == 0:
        status = "fail"
    else:
        status = "partial"

    note_bits = []
    if errors:
        note_bits.append(f"{len(errors)}/{len(jobs)} 페이지 수집 실패")
    if stale:
        note_bits.append(f"{len(stale)}개는 지난 수집값")
    if via_reader:
        note_bits.append(f"{len(via_reader)}개는 읽기 프록시 경유")
    if errors and ok_pages == 0:
        note_bits.append("네이트 뉴스 서버 응답 없음")

    return {
        "status": status,
        "note": " · ".join(note_bits),
        "source": "https://news.nate.com/rank/",
        "pages_ok": ok_pages,
        "pages_total": len(jobs),
        "stale_pages": stale,
        "reader_pages": via_reader,
        "stale_from": (prev or {}).get("generated_at_label", "") if stale else "",
        "count": total,
        "tabs": out,
    }


# ---------------------------------------------------------------- 구글 트렌드


def parse_google(xml):
    items = []
    for chunk in re.findall(r"<item>(.*?)</item>", xml, re.S):
        tm = re.search(r"<title>(.*?)</title>", chunk, re.S)
        if not tm:
            continue
        keyword = clean(tm.group(1))
        if not keyword:
            continue
        traffic = re.search(r"<ht:approx_traffic>(.*?)</ht:approx_traffic>", chunk)
        pub = re.search(r"<pubDate>(.*?)</pubDate>", chunk)
        published_at, published_label = "", ""
        if pub:
            raw = clean(pub.group(1))
            for fmt in ("%a, %d %b %Y %H:%M:%S %z", "%a, %d %b %Y %H:%M:%S"):
                try:
                    d = dt.datetime.strptime(raw, fmt)
                    if d.tzinfo is None:
                        d = d.replace(tzinfo=dt.timezone.utc)
                    d = d.astimezone(KST)
                    published_at = d.isoformat()
                    published_label = d.strftime("%m/%d %H:%M")
                    break
                except ValueError:
                    continue

        news = []
        for n in re.findall(r"<ht:news_item>(.*?)</ht:news_item>", chunk, re.S):
            nt = re.search(r"<ht:news_item_title>(.*?)</ht:news_item_title>", n, re.S)
            nu = re.search(r"<ht:news_item_url>(.*?)</ht:news_item_url>", n, re.S)
            ns = re.search(r"<ht:news_item_source>(.*?)</ht:news_item_source>", n, re.S)
            if nt:
                news.append({
                    "title": clean(nt.group(1)),
                    "url": clean(nu.group(1)) if nu else "",
                    "source": clean(ns.group(1)) if ns else "",
                })
        items.append({
            "rank": len(items) + 1,
            "keyword": keyword,
            "traffic": clean(traffic.group(1)) if traffic else "",
            "published_at": published_at,
            "published_label": published_label,
            "news": news[:3],
            "blog_url": naver_blog_url(keyword),
            "trends_url": "https://trends.google.com/trends/explore?geo=KR&q=" + urllib.parse.quote(keyword),
        })
    return items


def collect_google():
    xml = http_get(GOOGLE_RSS, referer="https://trends.google.com/")
    if not xml:
        return {"status": "fail", "note": "구글 트렌드 RSS 응답 없음", "source": GOOGLE_RSS, "count": 0, "items": []}
    items = parse_google(xml)
    if not items:
        return {"status": "fail", "note": "RSS 는 왔지만 급상승 항목이 없음", "source": GOOGLE_RSS, "count": 0, "items": []}
    return {"status": "ok", "note": "", "source": GOOGLE_RSS, "count": len(items), "items": items}


# ---------------------------------------------------------------- 다음


DAUM_TREND = re.compile(
    r'<a href="([^"]+)" class="item_trendranking"[^>]*data-tiara-copy="([^"]*)"'
    r'[^>]*data-tiara-ordnum="(\d+)"[^>]*data-tiara-custom="badge=([a-z]+)',
)
DAUM_HEAD = re.compile(
    r'<a class="item_newsheadline2"[^>]*data-tiara-ordnum="(\d+)"[^>]*href="([^"]+)"[^>]*>(.*?)</a>',
    re.S,
)
DAUM_HEAD_TITLE = re.compile(r'<strong class="tit_txt">(.*?)</strong>', re.S)
DAUM_HEAD_INFO = re.compile(r'<span class="txt_info">([^<]*)</span>')

BADGE_LABEL = {"new": "신규", "up": "상승", "down": "하락", "same": "변동없음"}


def collect_daum():
    page = http_get(DAUM_NEWS, referer="https://www.daum.net/")
    if not page:
        return {"status": "fail", "note": "다음 뉴스 응답 없음", "source": DAUM_NEWS,
                "trends": [], "news": []}

    # 실시간 트렌드 검색어
    trends, seen = [], set()
    for href, kw, num, badge in DAUM_TREND.findall(page):
        keyword = clean(kw)
        if not keyword or keyword in seen:
            continue
        seen.add(keyword)
        trends.append({
            "rank": int(num),
            "keyword": keyword,
            "badge": BADGE_LABEL.get(badge, ""),
            "url": absolute(href, "https:"),
            "blog_url": naver_blog_url(keyword),
        })
    trends.sort(key=lambda x: x["rank"])

    # 이 시각 주요뉴스
    news, seen_t = [], set()
    for num, href, body in DAUM_HEAD.findall(page):
        tm = DAUM_HEAD_TITLE.search(body)
        if not tm:
            continue
        title = clean(tm.group(1))
        if not title or title in seen_t:
            continue
        seen_t.add(title)
        infos = [clean(x) for x in DAUM_HEAD_INFO.findall(body)]
        news.append({
            "rank": int(num),
            "title": title,
            "press": infos[0] if infos else "",
            "ago": infos[1] if len(infos) > 1 else "",
            "url": absolute(href, "https:"),
        })
    # 이 시각 주요뉴스: 페이지에 모듈이 여러 개라 ordnum 이 1부터 다시 시작한다.
    # 문서 순서대로 앞 10건만 쓰고 순위는 1..N 으로 다시 매긴다.
    news = news[:10]
    for i, n in enumerate(news, start=1):
        n["rank"] = i

    status = "ok" if (trends or news) else "fail"
    note = "" if status == "ok" else "페이지는 왔지만 트렌드·주요뉴스를 찾지 못함"
    return {"status": status, "note": note, "source": DAUM_NEWS,
            "trend_count": len(trends), "news_count": len(news),
            "trends": trends, "news": news}


# ---------------------------------------------------------------- 네이버 숏텐츠

NAVER_M = "https://m.naver.com/"
NAVER_SHORTENTS_LIMIT = 20
# m.naver.com 은 모바일 응답이 가장 완전하다. 안 되면 데스크톱 UA 로 한 번 더.
NAVER_UA_MOBILE = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
                   "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")
NAVER_FEED_SCRIPT = re.compile(
    r'<script id="MM_homefeed_weaving_first" type="application/json">(.*?)</script>', re.S)


def parse_naver_feed(page):
    """메인 HTML 에 박혀 있는 홈피드 JSON. 카드 배열(cards)을 담고 있다."""
    m = NAVER_FEED_SCRIPT.search(page or "")
    if not m:
        return None
    try:
        return json.loads(m.group(1))
    except json.JSONDecodeError:
        return None


def find_shortents_card(feed):
    """숏텐츠 NOW 카드(code/cgid/prid 중 하나로 확인). 없으면 None."""
    for card in (feed or {}).get("cards") or []:
        cont = card.get("contents") or {}
        if (card.get("code") == "searchShortentsNow"
                or card.get("cgid") == "shortents_now"
                or cont.get("prid") == "shortents-now"):
            return cont
    return None


def period_label(start, end):
    """"2026-11-28T18:00:00+09:00" → "18:00~18:30"."""
    def hhmm(s):
        try:
            return dt.datetime.fromisoformat(s).strftime("%H:%M")
        except (TypeError, ValueError):
            return ""
    a, b = hhmm(start), hhmm(end)
    return f"{a}~{b}" if a and b else (a or b)


def parse_shortents(card, limit=NAVER_SHORTENTS_LIMIT):
    """숏텐츠 NOW 카드 → 항목 목록. 비어 있거나 이상하면 빈 목록."""
    items, seen = [], set()
    for raw in (card.get("items") or []):
        if not isinstance(raw, dict):
            continue
        topic = clean(raw.get("airsKeyword"))
        title = clean(raw.get("title"))
        if not topic and not title:
            continue
        key = topic or title
        if key in seen:
            continue
        seen.add(key)

        topic_url = clean(raw.get("url"))          # 토픽 검색 링크
        end_url = clean(raw.get("endUrl"))         # 원문 기사·블로그
        items.append({
            "rank": len(items) + 1,
            "topic": topic,                        # AI 가 뽑은 토픽 키워드
            "title": title,                        # 원문 문서 제목
            "category": clean(raw.get("category")),  # 사회·경제·엔터·생활·세계·IT
            "channel": clean(raw.get("channelName")),  # 출처(언론사·블로그·채널)
            "service": clean(raw.get("serviceName")),  # news / blog ...
            "summary": clean(raw.get("topicSummary"))[:160],
            "is_new": str(raw.get("isNew")) == "1",
            "url": end_url or topic_url,
            "topic_url": topic_url,
            "blog_url": naver_blog_url(topic or title),
        })
        if len(items) >= limit:
            break
    return items


def previous_shortents(prev):
    return ((prev or {}).get("naver_shortents") or {}).get("items") or []


def collect_naver_shortents(limit=NAVER_SHORTENTS_LIMIT, prev=None):
    """네이버 모바일 숏텐츠 NOW 목록을 실제 페이지에서 꺼낸다.

    실패하면(페이지 구조 변경·차단) 지난 수집값을 stale 로 표시해 그대로 쓰고,
    그마저 없으면 status=fail 로 비워 둔다. 항목을 지어내지 않는다.
    """
    meta, problems = {}, []
    for ua in (NAVER_UA_MOBILE, UA):
        page = http_get(NAVER_M, referer="https://naver.com/", timeout=12, retries=1, ua=ua)
        if not page:
            problems.append("응답 없음")
            continue
        feed = parse_naver_feed(page)
        if not feed:
            problems.append("홈피드 JSON 없음")
            continue
        card = find_shortents_card(feed)
        if not card:
            problems.append("숏텐츠 NOW 카드 없음")
            continue
        items = parse_shortents(card, limit)
        if not items:
            problems.append("숏텐츠 항목 비어 있음")
            continue
        return {
            "status": "ok",
            "note": "",
            "source": NAVER_M,
            "category": card.get("categoryDisplay") or card.get("category") or "NOW",
            "update_time_text": clean(card.get("updateTimeText")),
            "period_label": period_label(card.get("periodStart"), card.get("periodEnd")),
            "period_start": card.get("periodStart") or "",
            "period_end": card.get("periodEnd") or "",
            "publish_time": card.get("publishTime") or "",
            "tooltip": clean(card.get("tooltip")),
            "count": len(items),
            "items": items,
        }

    note = " · ".join(dict.fromkeys(problems)) or "숏텐츠 수집 실패"
    cached = previous_shortents(prev)
    if cached:
        return {
            "status": "stale",
            "note": f"{note} · 지난 수집값 표시",
            "source": NAVER_M,
            "stale_from": (prev or {}).get("generated_at_label", ""),
            "count": len(cached),
            "items": cached,
        }
    return {"status": "fail", "note": note, "source": NAVER_M, "count": 0, "items": []}


# ---------------------------------------------------------------- main


def main():
    ap = argparse.ArgumentParser(description="실시간 트렌드(네이트·구글·다음) 수집")
    ap.add_argument("--limit", type=int, default=NATE_PER_PAGE, help="네이트 분야별 상위 건수")
    ap.add_argument("--no-nate", action="store_true")
    ap.add_argument("--no-reader", action="store_true", help="네이트가 막혔을 때 읽기 프록시를 쓰지 않음")
    ap.add_argument("--no-google", action="store_true")
    ap.add_argument("--no-daum", action="store_true")
    ap.add_argument("--no-shortents", action="store_true", help="네이버 숏텐츠를 빼고 점검")
    ap.add_argument("--workers", type=int, default=1, help="네이트 동시 요청 수(기본 1: 서버가 몰아 치면 막힘)")
    ap.add_argument("--delay", type=float, default=1.0, help="네이트 요청 간격(초)")
    ap.add_argument("--tabs", default="", help="탭 제한(쉼표): interest,pop,cmt,emoticon")
    ap.add_argument("--cats", default="", help="분야 제한(쉼표): all,ent,spo,eco,soc")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args()

    def say(msg):
        if not args.quiet:
            log(msg)

    t0 = time.time()
    now = now_kst()

    tabs = NATE_TABS
    if args.tabs:
        want = {x.strip() for x in args.tabs.split(",") if x.strip()}
        tabs = [t for t in NATE_TABS if t[0] in want] or NATE_TABS
    if args.cats:
        want = {x.strip() for x in args.cats.split(",") if x.strip()}
        tabs = [(k, l, [c for c in cs if c[0] in want] or cs, n) for k, l, cs, n in tabs]

    nate = {"status": "skip", "note": "이번 실행에서 건너뜀", "tabs": [], "count": 0}
    google = {"status": "skip", "note": "이번 실행에서 건너뜀", "items": [], "count": 0}
    daum = {"status": "skip", "note": "이번 실행에서 건너뜀", "trends": [], "news": []}
    shortents = {"status": "skip", "note": "이번 실행에서 건너뜀", "items": [], "count": 0}
    prev = load_previous()

    # 서로 다른 서비스라 동시에 받는다.
    with ThreadPoolExecutor(max_workers=4) as ex:
        fut_nate = ex.submit(collect_nate, args.limit, args.workers, args.delay, tabs, prev,
                             not args.no_reader) if not args.no_nate else None
        fut_google = ex.submit(collect_google) if not args.no_google else None
        fut_daum = ex.submit(collect_daum) if not args.no_daum else None
        fut_short = ex.submit(collect_naver_shortents, NAVER_SHORTENTS_LIMIT, prev) \
            if not args.no_shortents else None
        if fut_nate:
            nate = fut_nate.result()
            say(f"[trends] 네이트 랭킹 {nate['count']}건 · 페이지 {nate['pages_ok']}/{nate['pages_total']}")
            if nate["note"]:
                say(f"[trends]   ! {nate['note']}")
        if fut_google:
            google = fut_google.result()
            say(f"[trends] 구글 급상승 {google['count']}건")
            if google.get("note"):
                say(f"[trends]   ! {google['note']}")
        if fut_daum:
            daum = fut_daum.result()
            say(f"[trends] 다음 트렌드 {len(daum.get('trends') or [])}건 · 주요뉴스 {len(daum.get('news') or [])}건")
            if daum.get("note"):
                say(f"[trends]   ! {daum['note']}")
        if fut_short:
            shortents = fut_short.result()
            say(f"[trends] 네이버 숏텐츠 {shortents['count']}건"
                + (f" ({shortents.get('period_label')})" if shortents.get("period_label") else ""))
            if shortents.get("note"):
                say(f"[trends]   ! {shortents['note']}")

    elapsed = round(time.time() - t0, 1)
    out = {
        "generated_at": now.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "generated_at_label": now.strftime("%Y-%m-%d %H:%M"),
        "date": now.date().isoformat(),
        "date_label": f"{now.month}월 {now.day}일",
        "elapsed_s": elapsed,
        "stats": {
            "google": google.get("count", 0),
            "nate": nate.get("count", 0),
            "nate_pages": f"{nate.get('pages_ok', 0)}/{nate.get('pages_total', 0)}",
            "daum_trends": len(daum.get("trends") or []),
            "daum_news": len(daum.get("news") or []),
            "naver_shortents": shortents.get("count", 0),
        },
        "google": google,
        "nate": nate,
        "daum": daum,
        "naver_shortents": shortents,
    }

    os.makedirs(DOCS_DATA, exist_ok=True)
    with open(TRENDS_PATH, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)

    say(f"[trends] 완료 — {elapsed}s")
    say(f"[trends] 저장: {TRENDS_PATH}")
    bad = [k for k, v in (("구글", google), ("네이트", nate), ("다음", daum), ("네이버 숏텐츠", shortents))
           if v.get("status") == "fail"]
    if bad:
        say(f"[trends] 실패: {', '.join(bad)}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
