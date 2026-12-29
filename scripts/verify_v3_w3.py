"""Real HTTPS Uvicorn restart, controlled HTTP grader, JWT clients and production Chrome."""

import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException

from e2e_support import ADAPTER_ENV, ROOT, free_port
from verify_saas_auth import bearer, issue

sys.path.insert(0, str(ROOT))
from lumina import db, entitlements

STUDY = "/v3/study/"
FACT = "水受热变成水蒸气"
MATERIAL = dict(kind="text", title="水的物态变化", text=FACT)
CALLS = []


class Grader(BaseHTTPRequestHandler):
    def do_POST(self):
        assert self.path == "/v1/chat/completions"
        messages = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["messages"]
        assert FACT in messages[1]["content"] and "reference" in messages[1]["content"]
        CALLS.append(1)
        grade = dict(quality=.8, rating=3, missed=[], feedback="对条件的说明很准确。")
        data = json.dumps(dict(choices=[dict(message=dict(content=json.dumps(grade)))])).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


@contextmanager
def database(tmp):
    pg = os.getenv("LUMINA_E2E_PG_URL")
    if not pg:
        yield str(tmp / "test.sqlite3"), "sqlite"
        return
    assert urlsplit(pg).hostname == "127.0.0.1" and not urlsplit(pg).query
    schema = "w3_" + secrets.token_hex(8)
    with closing(db.connect(pg)) as admin:
        admin.execute(f"CREATE SCHEMA {schema}")
        try:
            yield pg + "?options=-csearch_path%3D" + schema, "postgres"
        finally:
            admin.execute(f"DROP SCHEMA {schema} CASCADE")


def certificate(tmp):
    key, cert = str(tmp / "key.pem"), str(tmp / "cert.pem")
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-days", "1", "-nodes", "-subj",
                    "/CN=127.0.0.1", "-keyout", key, "-out", cert], check=True, capture_output=True)
    public = subprocess.check_output(["openssl", "x509", "-in", cert, "-pubkey", "-noout"])
    der = subprocess.check_output(["openssl", "pkey", "-pubin", "-outform", "der"], input=public)
    return key, cert, base64.b64encode(hashlib.sha256(der).digest()).decode()


@contextmanager
def server(env, tmp, backend, key, cert):
    port = free_port()
    command = [sys.executable, "-m", "uvicorn", "lumina.app:app", "--host", "127.0.0.1", "--port", str(port),
               "--ssl-keyfile", key, "--ssl-certfile", cert]
    logfile = tmp / f"server-{port}.log"
    base = f"https://127.0.0.1:{port}"
    with logfile.open("w") as stream, httpx.Client(base_url=base, trust_env=False, verify=False) as client:
        process = subprocess.Popen(command, env=env, cwd=ROOT, stdout=stream, stderr=subprocess.STDOUT)
        try:
            for _ in range(100):
                if process.poll() is not None:
                    raise RuntimeError(logfile.read_text()[-1000:])
                try:
                    health = client.get("/health").raise_for_status().json()
                    assert health["db_backend"] == backend and health["auth_mode"] == "jwt"
                    break
                except httpx.TransportError:
                    time.sleep(.1)
            else:
                raise TimeoutError("Uvicorn failed to start")
            print(db.fmt(db.now()), backend, "HTTPS", port, "PID", process.pid, flush=True)
            yield client
        finally:
            client.close()
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
                raise
            if "Traceback" in logfile.read_text():
                raise RuntimeError(logfile.read_text()[-1200:])


def exercise(client, secret):
    headers = bearer(issue(secret, "A"))
    other = bearer(issue(secret, "B"))
    assert client.get("/v3/entitlements").status_code == 401
    assert client.post(STUDY + "today").status_code == 401
    sw = client.get("/sw.js").raise_for_status()
    assert "notificationclick" in sw.text and "fetch" not in sw.text.split("\n", 1)[1] and "caches." not in sw.text
    assert client.get("/sw.js/other").status_code == 401
    manifest = client.get("/manifest.webmanifest").raise_for_status().json()
    assert manifest["display"] == "standalone" and manifest["start_url"] == "/"
    assert client.get(STUDY + "settings", headers=headers).json()["settings"]["mode"] == "gentle"
    sid = client.post("/sources", headers=headers, json=MATERIAL).raise_for_status().json()["source_id"]
    settings = dict(mode="strict", source_ids=[sid], base_rev=0)
    assert client.patch(STUDY+"settings", headers=other, json=settings).status_code == 404
    client.patch(STUDY+"settings", headers=headers, json=settings).raise_for_status()

    def post(path, payload=None):
        result = client.post(STUDY+path, headers=headers, json=payload).raise_for_status()
        assert result.headers["cache-control"] == "private, no-store"
        return result.json()

    day = post("today")
    date = day["local_day"]
    item = day["items"][0]
    assert day == post("today")

    def race(path, body):
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda _: client.post(STUDY+path, headers=headers, json=body), range(2)))
        codes = sorted(r.status_code for r in results)
        print(path, "expected [200, 409], got", codes)
        assert codes == [200, 409], [r.json().get("detail") for r in results]
        return next(r.json() for r in results if r.status_code == 200)

    day = race("focus", dict(local_day=date, base_rev=day["rev"], action="start"))
    time.sleep(1.05)
    day = race("focus", dict(local_day=date, base_rev=day["rev"], action="stop"))
    assert 1 <= day["focus_sec"] < 5
    day = post("progress", dict(local_day=date, base_rev=day["rev"], item_id=item["item_id"], through=item["to"]))
    assert not day["checked_at"]
    q = post("challenge", dict(local_day=date, base_rev=day["rev"]))
    body = dict(local_day=date, base_rev=q["rev"], challenge_id=q["challenge_id"], input="voice",
                seconds=1, answer="例如水壶烧水时水吸收热量汽化。")
    assert client.post(STUDY+"checkin", headers=other, json=body).status_code == 409
    assert race("checkin", body)["passed"] and len(CALLS) == 1
    assert client.get("/v3/entitlements", headers=headers).json()["ai_used"] == 1
    assert client.get("/me", headers=headers).json()["voice_used_sec"] == 1
    assert client.get("/reviews/summary", headers=headers).json()["review_count"] == 1
    assert not client.post(STUDY+"today", headers=other).json()["checked_at"]
    return post("today"), body


def race_limits(path):
    uid = "last-unit"
    with closing(db.connect(path)) as conn:
        account = db.ensure_user(conn, uid)
        limits = entitlements.benefits(account, db.now())
        conn.execute("UPDATE users SET ai_day=?,ai_used=?,storage_bytes=?,voice_limit_sec=1 WHERE id=?",
                     (limits["ai_day"], limits["ai_limit"] - 1, limits["storage_limit_bytes"] - 1, uid))
    barrier = threading.Barrier(2)

    def attempt(kind):
        with closing(db.connect(path)) as conn:
            barrier.wait(timeout=5)
            try:
                with db.tx(conn, uid):
                    if kind == "voice":
                        return db.charge_voice(conn, uid, 1)
                    if kind == "ai":
                        entitlements.charge_ai(conn, uid)
                        return True
                    entitlements.charge_storage(conn, uid, 1)
                    return True
            except HTTPException as error:
                assert error.detail == kind + "_quota" and error.status_code == 429
                return False

    with ThreadPoolExecutor(2) as pool:
        for kind in ("ai", "voice", "storage"):
            assert sorted(pool.map(attempt, [kind, kind])) == [False, True]
    with closing(db.connect(path)) as conn:
        row = entitlements.account(conn, uid)
        assert row["ai_used"] == limits["ai_limit"] and row["voice_used_sec"] == 1
        assert row["storage_bytes"] == limits["storage_limit_bytes"]
    print("Two DB sessions: one winner per last AI call, voice second and storage byte")


# Kept here so the worker's single allowed verification entry also exercises the real production JS.
BROWSER = r"""
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
const { URL_BASE, PIN, AUTH, OTHER, ALERTS, SHOTS } = process.env
const browser = await chromium.launch({ channel: 'chrome', headless: true,
  args: ['--ignore-certificate-errors-spki-list=' + PIN] })
const errors = []
try {
  const context = await browser.newContext({ viewport: { width:1440, height:900 } })
  await context.addInitScript(token => {
    if (!localStorage.getItem('lumina_bearer_token')) localStorage.setItem('lumina_bearer_token',token)
    for (const uid of ['desktop', 'touch', 'alerts'])
      localStorage.setItem('attention.settings.v1:' + uid, JSON.stringify({dailyReviewTime:'00:00'}))
  }, AUTH)
  const page = await context.newPage()
  page.setDefaultTimeout(6500)
  const requests = []
  page.on('request', r => requests.push(r.url()))
  page.on('pageerror', e => errors.push(String(e)))
  const button = name => page.getByRole('button', { name, exact:true })
  const click = name => button(name).click()
  const wait = text => page.getByText(text, {exact:true}).first().waitFor()
  const capture = async name => {
    assert.ok(await page.locator('.study-page').evaluate(el=>el.scrollWidth <= el.clientWidth))
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
    await page.screenshot({path: SHOTS + '/' + name + '.png', animations:'disabled'})
  }
  await context.grantPermissions([], { origin:URL_BASE })
  await page.goto(URL_BASE + '/#/today')
  await wait('今日任务')
  assert.equal(await page.getByRole('button',{name:'温和'}).getAttribute('aria-pressed'), 'true')
  await click('自由')
  await wait('自主记录')
  await page.getByLabel('自主记录').fill('自选阅读')
  await click('保存记录')
  await wait('自选阅读')
  await click('严格')
  await page.getByLabel('加入计划').selectOption({ label:'水的物态变化' })
  await wait('确认读完本段')
  await click('开始')
  await click('停止')
  await page.getByText('时间与提醒',{exact:true}).click()
  await page.locator('[name=time]').fill('00:00')
  await click('保存时间与提醒')
  await click('允许本设备通知')
  await page.waitForFunction(()=>Notification.permission === 'denied')
  await page.getByText('时间与提醒',{exact:true}).click()
  await capture('desktop')
  await page.setViewportSize({ width:390, height:844 })
  await capture('phone')
  await click('确认读完本段')
  await click('开始两分钟验真')
  await page.getByLabel('回答', {exact:true}).fill('例如烧开水吸收热量就能从液态变成气态。')
  await capture('quiz')
  await click('提交回答')
  await wait('已通过验真')
  await page.reload()
  await wait('已通过验真')
  await page.evaluate(value => localStorage.setItem('lumina_bearer_token', value), OTHER)
  await page.reload()
  await wait('今日任务')
  assert.equal(await page.getByText('自选阅读').count(), 0)
  assert.equal(await page.getByText('已通过验真').count(), 0)
  assert.equal(await page.locator('[role=timer]').innerText(), '00:00:00')
  assert.ok(!requests.some(x=>/VrmStage|OrbStage|\.vrm|\/ws\/|\/sw\.js/.test(x)))
  console.log(browser.version(), 'desktop + phone denial, focus, free, strict, account switch, no 3D/WS')
  await context.grantPermissions(['notifications'], {origin:URL_BASE})
  await page.setViewportSize({width:1440, height:900})
  await page.evaluate(value => localStorage.setItem('lumina_bearer_token',value), ALERTS)
  await page.reload()
  await page.getByLabel('加入计划').selectOption({label:'水的物态变化'})
  await wait('确认读完本段')
  await page.getByText('时间与提醒', {exact:true}).click()
  await page.locator('[name=time]').fill('00:00')
  await click('保存时间与提醒')
  await click('允许本设备通知')
  await page.waitForFunction(()=>Object.keys(localStorage).some(k=>k.endsWith('.last')))
  await click('自由')
  await wait('自主记录')
  await page.evaluate(()=>{
    for (const key of Object.keys(localStorage)) if (key.endsWith('.last')) localStorage.removeItem(key)
  })
  const quietCheck = page.waitForResponse(r=>r.url().endsWith('/study/settings'))
  await page.evaluate(()=>window.dispatchEvent(new Event('study-reminders')))
  await quietCheck
  assert.equal(await page.evaluate(()=>Object.keys(localStorage).some(k=>k.endsWith('.last'))),false)
  console.log('Desktop notification permission granted, then free mode stays silent')
  await context.close()

  const tablet = await browser.newContext({viewport:{width: 768,height:1024}, hasTouch:true, isMobile:true})
  await tablet.addInitScript(token=>{
    localStorage.setItem('lumina_bearer_token',token)
    localStorage.setItem('attention.settings.v1:touch',JSON.stringify({dailyReviewTime:'00:00'}))
  }, OTHER)
  await tablet.grantPermissions(['notifications'], {origin:URL_BASE})
  const tab = await tablet.newPage()
  tab.setDefaultTimeout(8000)
  tab.on('pageerror', e => errors.push(String(e)))
  await tab.goto(URL_BASE + '/#/today')
  await tab.getByLabel('加入计划').selectOption({label:'水的物态变化'})
  await tab.getByText('确认读完本段').waitFor()
  await tab.getByText('时间与提醒',{exact:true}).click()
  await tab.locator('[name=time]').fill('00:00')
  await tab.getByText('保存时间与提醒').click()
  await tab.getByText('允许本设备通知').click()
  await tab.getByText('关闭本设备通知').waitFor()
  await tab.waitForFunction(()=>Object.keys(localStorage).some(k=>k.endsWith('.last')))
  await tab.evaluate(()=>window.dispatchEvent(new Event('study-reminders')))
  await tab.screenshot({path:SHOTS + '/tablet.png', animations:'disabled'})
  const worker = tablet.serviceWorkers()[0]
  assert.ok(worker)
  assert.equal(await worker.evaluate(async()=> (await self.registration.getNotifications()).length),1)
  await tab.evaluate(()=>location.hash='/index')
  await tab.waitForURL(/#\/index/)
  await worker.evaluate(async()=>{
    const [notification] = await self.registration.getNotifications()
    self.dispatchEvent(new NotificationEvent('notificationclick', {notification}))
  })
  await tab.waitForURL(/#\/today/)
  await tab.getByText('今日任务').waitFor()
  assert.deepEqual(await tab.evaluate(()=>caches.keys()), [])
  assert.deepEqual(errors, [])
  console.log('768px touch emulation, real SW notification + synthetic click, no private caches')
  await tablet.close()
} finally {
  await browser.close()
}
"""


def browser(client, secret, pin, tmp):
    tokens = [issue(secret, name) for name in ("desktop", "touch", "alerts")]
    for token in tokens:
        client.post("/sources", headers=bearer(token), json=MATERIAL).raise_for_status()
    shots = Path(os.getenv("LUMINA_W3_PROOF_DIR", tmp))
    shots.mkdir(exist_ok=True, parents=True)
    env = dict(os.environ, URL_BASE=str(client.base_url).rstrip("/"), PIN=pin, AUTH=tokens[0], OTHER=tokens[1],
               SHOTS=str(shots.resolve()), ALERTS=tokens[2])
    subprocess.run(["node", "--input-type=module"], input=BROWSER, text=True, cwd=ROOT / "web",
                   env=env, check=True, timeout=80)


def main(tmp):
    if not (ROOT / "web/dist/sw.js").exists():
        subprocess.run(["npm", "run", "build"], cwd=ROOT / "web", check=True)
    key, cert, pin = certificate(tmp)
    secret = secrets.token_urlsafe(32)
    with database(tmp) as (path, backend), ThreadingHTTPServer(("127.0.0.1", 0), Grader) as grader:
        thread = threading.Thread(target=grader.serve_forever, daemon=True)
        thread.start()
        env = {k: v for k, v in os.environ.items() if k not in ADAPTER_ENV and "proxy" not in k.lower()}
        env.update(LUMINA_DATABASE_URL=path, LUMINA_JWT_SECRET=secret, OPENAI_MODEL="controlled",
                   NO_PROXY="127.0.0.1", no_proxy="127.0.0.1",
                   OPENAI_BASE_URL=f"http://127.0.0.1:{grader.server_port}/v1", OPENAI_API_KEY="local-test")
        try:
            with server(env, tmp, backend, key, cert) as client:
                day, payload = exercise(client, secret)
                race_limits(path)
            with server(env, tmp, backend, key, cert) as client:
                auth = bearer(issue(secret, "A"))
                assert client.post(STUDY+"today", headers=auth).json() == day and day["checked_at"]
                assert client.post(STUDY+"checkin", headers=auth, json=payload).status_code == 409
                assert client.get("/reviews/summary", headers=auth).json()["review_count"] == 1
                assert client.get("/v3/entitlements", headers=auth).json()["ai_used"] == 1
                assert client.get("/me", headers=auth).json()["voice_used_sec"] == 1
                assert len(CALLS) == 1
                print("Restart matched day, one model call, one log and one voice second", flush=True)
                browser(client, secret, pin, tmp)
                assert len(CALLS) == 2
        finally:
            grader.shutdown()
            thread.join()
    print("Wave 3 PASS", backend, db.fmt(db.now()))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="lumina-w3-") as folder:
        main(Path(folder))
