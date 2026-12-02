#!/usr/bin/env python3
"""Drive a T3 Code web UI (backed by fake_codex.py) through the #40353 scenarios and record them.

Usage: python driver.py PAIRING_URL OUT_DIR [--runs ...] [--server http://127.0.0.1:PORT]

Each run opens a new thread in the auto-created demo project, picks the permission mode,
sends one prompt and records a browser video (OUT_DIR/<run>.webm) plus PNG screenshots.
The prompt's "kind=..." tag tells fake_codex.py which subAgentActivity kind to send.
Needs: pip install playwright && playwright install chromium
"""

import argparse
import json
import re
import time
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

RUNS = {
    # name: (permission mode, subAgentActivity kind, what the fake reports when it works)
    "bug-full": ("Full access", "interacted"),
    "bug-supervised": ("Supervised", "interacted"),
    "control-supervised": ("Supervised", "started"),
    "control-full": ("Full access", "started"),
}
VIEWPORT = {"width": 1280, "height": 720}
ANSWERED = re.compile(r"was answered: (\w+)")


def pause(page, seconds):
    page.wait_for_timeout(int(seconds * 1000))


def caption(page, text):
    """Overlay a small caption so each video explains itself."""
    page.evaluate(
        """text => {
        let el = document.getElementById('poc-caption');
        if (!el) {
          el = document.createElement('div'); el.id = 'poc-caption';
          Object.assign(el.style, {position: 'fixed', left: '50%', bottom: '120px', transform: 'translateX(-50%)',
            zIndex: 2147483647, background: 'rgba(20,20,20,.88)', color: '#fff', font: '600 15px system-ui',
            padding: '8px 14px', borderRadius: '8px', pointerEvents: 'none', maxWidth: '900px', textAlign: 'center'});
          document.body.appendChild(el);
        }
        el.textContent = text; }""",
        text,
    )


def pick_permission(page, mode):
    page.get_by_role("button", name=re.compile("Fake model")).first.click()
    pause(page, 0.6)
    page.get_by_role("button", name=re.compile("Full access|Supervised|Auto")).last.click()
    pause(page, 0.6)
    page.get_by_role("menuitemradio", name=mode, exact=True).click()
    pause(page, 0.8)
    page.keyboard.press("Escape")
    pause(page, 0.3)
    page.keyboard.press("Escape")


def approval_card(page):
    return page.get_by_role("button", name=re.compile(r"^(Approve|Allow|Accept)", re.I))


def run(browser, state, base, out, name):
    mode, kind = RUNS[name]
    shots = []
    ctx = browser.new_context(viewport=VIEWPORT, storage_state=state,
                              record_video_dir=str(out / f"video-{name}"), record_video_size=VIEWPORT)
    page = ctx.new_page()
    page.goto(base)
    page.get_by_role("button", name=re.compile("^New thread in demo-project")).first.wait_for()
    pause(page, 1)
    page.get_by_role("button", name=re.compile("^New thread in demo-project")).first.click()
    pause(page, 1)
    expectation = ("T3 should auto-accept the worker's MCP request" if mode == "Full access"
                   else "T3 should show an approval card and wait for the user")
    caption(page, f"{name}: permission = {mode}, subagent kind = {kind}. {expectation}.")
    pick_permission(page, mode)
    box = page.get_by_role("textbox").first
    box.click()
    box.type(f"Ask the demo worker to send the message (subagent kind={kind}).", delay=15)
    pause(page, 0.5)
    page.get_by_role("button", name="Submit message").click()

    result = {"run": name, "mode": mode, "kind": kind, "approval_card_shown": False, "answer": None}
    deadline = time.time() + 60
    while time.time() < deadline:
        if approval_card(page).count() > 0:
            result["approval_card_shown"] = True
            pause(page, 1.5)
            path = out / f"{name}-approval-card.png"
            page.screenshot(path=str(path)); shots.append(path.name)
            caption(page, "Approval card shown, as expected. Clicking it ...")
            pause(page, 2)
            approval_card(page).first.click()
        text = page.inner_text("body")
        match = ANSWERED.search(text)
        if match:
            result["answer"] = match.group(1)
            break
        pause(page, 0.25)
    else:
        (out / f"{name}-debug.txt").write_text("\n".join(
            f"{b.get_attribute('aria-label')!r} {b.inner_text()[:60]!r}" for b in page.query_selector_all("button"))
            + "\n\n" + page.inner_text("body"))
    pause(page, 1)
    if result["answer"] is not None:
        ok = (result["answer"] == "ACCEPT")
        caption(page, (f"{'OK' if ok else 'BUG'}: T3 answered the worker's MCP request with "
                       f"{result['answer']}" + ("" if result["approval_card_shown"] or mode == "Full access"
                                                 else " and never showed an approval card") + "."))
    pause(page, 2.5)
    path = out / f"{name}-result.png"
    page.screenshot(path=str(path)); shots.append(path.name)
    result["screenshots"] = shots
    video = page.video
    ctx.close()
    Path(video.path()).rename(out / f"{name}.webm")
    (out / f"video-{name}").rmdir()
    return result


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pairing_url")
    ap.add_argument("out_dir")
    ap.add_argument("--runs", default="bug-full,bug-supervised,control-supervised,control-full")
    ap.add_argument("--server", help="reach the server here instead of the pairing URL's host (port forwards)")
    args = ap.parse_args()
    out = Path(args.out_dir); out.mkdir(parents=True, exist_ok=True)
    parts = urlsplit(args.pairing_url)
    base = (args.server or f"{parts.scheme}://{parts.netloc}").rstrip("/") + "/"
    pairing_url = base + "pair#" + parts.fragment
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(viewport=VIEWPORT)
        page = ctx.new_page()
        page.goto(pairing_url)  # one-time token; the session cookie is reused by every run
        page.get_by_role("button", name=re.compile("^New thread in demo-project")).first.wait_for(timeout=60000)
        state = ctx.storage_state()
        ctx.close()
        results = [run(browser, state, base, out, name) for name in args.runs.split(",")]
        browser.close()
    (out / "results.json").write_text(json.dumps(results, indent=2))
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
