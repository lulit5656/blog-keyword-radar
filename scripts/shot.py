#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""키워드 레이더 화면 캡처(검수용).

docs/ 를 로컬 http 로 띄우고, playwright 로 각 화면을 찍는다.
    python3 scripts/shot.py                 # 전체 캡처
    python3 scripts/shot.py --only trends    # 이름에 trends 가 든 것만
"""

import argparse
import functools
import http.server
import os
import socketserver
import sys
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DOCS = os.path.join(ROOT, "docs")
SHOTS = os.path.join(ROOT, "screenshots")
PORT = 8765


def serve():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=DOCS)
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", PORT), handler)
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="")
    args = ap.parse_args()

    try:
        from playwright.sync_api import sync_playwright
    except Exception as exc:
        print(f"playwright 없음: {exc}")
        return 2

    # 리눅스에서 Chromium 공유 라이브러리 경로
    lib_dirs = []
    for base in (os.path.join(ROOT, "..", ".local", "chromium-libs"),
                 os.path.join(ROOT, "..", ".local", "lib", "chromium-libs")):
        for sub in ("usr/lib/x86_64-linux-gnu", "lib/x86_64-linux-gnu"):
            p = os.path.normpath(os.path.join(base, sub))
            if os.path.isdir(p):
                lib_dirs.append(p)
    if lib_dirs:
        os.environ["LD_LIBRARY_PATH"] = ":".join(lib_dirs + [os.environ.get("LD_LIBRARY_PATH", "")]).strip(":")
        print("libs:", lib_dirs)

    httpd = serve()
    os.makedirs(SHOTS, exist_ok=True)
    base = f"http://127.0.0.1:{PORT}/index.html"

    shots = []

    def want(name):
        return not args.only or args.only in name

    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--no-sandbox"])
        for label, vw, vh, dsf in (
            ("pc", 1440, 1020, 1),
            ("mobile", 430, 900, 2),
        ):
            ctx = browser.new_context(viewport={"width": vw, "height": vh},
                                      device_scale_factor=dsf, locale="ko-KR")
            page = ctx.new_page()
            page.goto(base, wait_until="networkidle")
            page.wait_for_timeout(700)

            def shot(name, full=False):
                if not want(name):
                    return
                path = os.path.join(SHOTS, f"{name}.png")
                page.screenshot(path=path, full_page=full)
                shots.append(path)

            # 1) 오늘 탭 — 🍯 배지·필터
            shot(f"{label}-today-honey")
            if label == "pc":
                # 빈집만 보기
                page.click('#honeyToggle [data-honey="only"]')
                page.wait_for_timeout(400)
                shot("pc-today-honey-only")
                page.click('#honeyToggle [data-honey="all"]')
                page.wait_for_timeout(300)

            # 2) 실시간 이슈 탭
            page.click('.seg-btn[data-tab="trends"]')
            page.wait_for_timeout(800)
            shot(f"{label}-trends", full=(label == "mobile"))

            if label == "pc":
                # 네이트 분야·기준 전환
                try:
                    page.click('#nateCats [data-nate-cat="eco"]')
                    page.wait_for_timeout(350)
                    shot("pc-trends-nate-filter")
                    page.click('#nateTabs [data-nate-tab="cmt"]')
                    page.wait_for_timeout(350)
                    shot("pc-trends-nate-cmt")
                except Exception as exc:
                    print("네이트 필터 캡처 실패:", exc)

                # 다크 모드
                page.click("#themeToggle")
                page.wait_for_timeout(400)
                shot("pc-trends-dark")
                page.click('.seg-btn[data-tab="today"]')
                page.wait_for_timeout(400)
                shot("pc-today-honey-dark")
                page.click("#themeToggle")
                page.wait_for_timeout(300)
            else:
                page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
                page.wait_for_timeout(300)

            ctx.close()
        browser.close()

    httpd.shutdown()
    for p in shots:
        print("saved:", p)
    return 0


if __name__ == "__main__":
    sys.exit(main())
