"""Optional Chromium regressions. Run after web build with Playwright installed."""

import json
import os
import subprocess
import sys
import tempfile
import time

import httpx
from playwright.sync_api import expect, sync_playwright
from e2e_support import ADAPTER_ENV, ROOT, free_port


def check_retries(page, base):
    page.goto(base + "/?user=editor#/learn")
    page.locator('[data-tools-trigger]:visible').click()
    page.get_by_role("menuitemcheckbox", name="陪学模式").click()
    expect(page.locator(".composer-input")).to_be_enabled()
    page.locator(".library-sources").get_by_role("button", name="添加资料").click()
    page.locator("input[inputmode=url]").fill("https://example.org/a")
    page.locator(".import textarea").fill("[0-30] original")
    submit = page.get_by_role("button", name="导入", exact=True)
    requests = []
    page.route("**/sources", lambda route: requests.append(route))
    with page.expect_request("**/sources"):
        submit.evaluate("b => { b.click(); b.click() }")
    expect(submit).to_be_disabled()
    assert len(requests) == 1
    requests.pop().fulfill(status=503, json={})
    page.unroute("**/sources")
    expect(submit).to_be_enabled()
    submit.click()

    page.get_by_label("编辑笔记").click()
    editor = page.locator(".note-textarea")
    editor.fill("changed")
    save = page.get_by_role("button", name="保存", exact=True)
    page.route("**/nodes/*", lambda route: requests.append(route))
    with page.expect_request("**/nodes/*"):
        editor.press("Control+Enter")
    editor.press("Control+Enter")
    expect(save).to_be_disabled()
    assert len(requests) == 1
    requests.pop().fulfill(status=503, json={})
    page.unroute("**/nodes/*")
    expect(save).to_be_enabled()
    save.click()
    expect(page.locator(".note-text")).to_have_text("changed")

    other = page.request.post(base + "/sources", headers={"X-User-Id": "editor"},
                              data={"kind": "course", "text": "[0-30] second"}).json()
    page.reload()
    expect(page.locator(".note-text")).to_have_text("changed")
    page.get_by_role("button", name="资料选项").click()
    page.get_by_role("menuitemradio", name="智能跳播").click()
    expect(page.locator(".pane-head .pill")).to_have_text("智能跳播")
    page.locator(".library-sources").get_by_role("button", name="second").click()
    expect(page).to_have_url(base + "/?user=editor#/learn?source=" + other["source_id"])
    expect(page.locator(".note-text")).to_have_text("second")
    page.get_by_role("button", name="资料选项").click()
    expect(page.get_by_role("menuitemradio", name="完整看课")).to_have_attribute("aria-checked", "true")
    page.keyboard.press("Escape")
    expect(page.locator(".note-text")).to_have_text("second")


def check_stale_ack(page, base):
    sockets = []
    page.route_web_socket("**/ws/tutor/**", lambda ws: sockets.append(ws))
    page.goto(base + "/?user=editor&replay=1#/learn")
    page.locator('[data-tools-trigger]:visible').click()
    page.get_by_role("menuitemcheckbox", name="陪学模式").click()
    expect(page.locator(".composer-input")).to_be_enabled()
    ws = sockets[-1]

    def frame(turn, event, **payload):
        ws.send(json.dumps({"type": event, "turn_id": turn, "payload": payload}))

    frame("t1", "tutor_reply", delta="old", final=True)
    frame("t2", "tutor_reply", delta="new", final=False)
    frame("t1", "interrupted", latency_ms=1)
    frame("t1", "tutor_reply", delta="", final=True, error="duplicate_turn")
    expect(page.locator(".msg-tutor").last).to_have_text("new")
    expect(page.locator(".barge-btn")).to_be_enabled()
    frame("t2", "tutor_reply", delta=" done", final=True)
    expect(page.locator(".msg-tutor").last).to_have_text("new done")
    expect(page.locator(".barge-btn")).to_be_disabled()


def check_batch(page, base, size):
    uid = f"batch-{size}"
    headers = {"X-User-Id": uid}
    cards = "\n\n".join(f"card-{i}" for i in range(size or 1))
    body = page.request.post(base + "/sources", headers=headers, data={"kind": "text", "text": cards}).json()
    if not size:
        page.request.post(base + "/reviews/" + body["nodes"][0]["node_id"] + "/rate",
                          headers=headers, data={"rating": 4})
    page.goto(f"{base}/?user={uid}#/review")
    if not size:
        expect(page.get_by_text("现在没有到期的笔记")).to_be_visible()
        return
    for index in range(size):
        if index and index % 50 == 0:
            if size == 51:
                expect(page.get_by_text("到期队列加载失败")).to_be_visible()
                page.get_by_role("button", name="重试").click()
            page.get_by_role("button", name="继续下一批").click()
        if index % 50 == 0:
            page.locator(".rv-progress .switch").click()
        if size == 51 and index == 49:
            page.route("**/reviews/due?*", lambda route: route.fulfill(status=503, json={}), times=1)
        page.locator(".rate-4:enabled").evaluate("b => b.click()")
    expect(page.get_by_text("今天的笔记复习完成了")).to_be_visible()
    assert page.request.get(base + "/reviews/due", headers=headers).json()["items"] == []
    assert page.request.get(base + "/reviews/summary", headers=headers).json()["review_count"] == size


def main():
    assert (ROOT / "web/dist/index.html").exists(), "Run npm run build in web/ first"
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    with tempfile.TemporaryDirectory() as folder, sync_playwright() as p:
        env = {k: v for k, v in os.environ.items() if k not in ADAPTER_ENV}
        env["LUMINA_DB"] = os.path.join(folder, "ui.sqlite3")
        server = subprocess.Popen([sys.executable, "-m", "uvicorn", "lumina.app:app", "--port", str(port),
                                   "--log-level", "warning"], cwd=ROOT, env=env)
        try:
            browser = p.chromium.launch()
            page = browser.new_page(viewport={"width": 1440, "height": 900})
            page.set_default_timeout(5000)
            for _ in range(50):
                try:
                    if httpx.get(base + "/health", trust_env=False).is_success:
                        break
                except httpx.ConnectError:
                    time.sleep(0.1)
            check_retries(page, base)
            print("PASS import, keyboard save, retry, course switch")
            check_stale_ack(page, base)
            print("PASS delayed interruption and duplicate notifications")
            for size in (0, 50, 51, 101):
                check_batch(page, base, size)
                print("PASS review queue", size)
            browser.close()
        finally:
            server.terminate()
            server.wait(timeout=5)


if __name__ == "__main__":
    main()
