"""Private media generation and transactional storage for Studio artifacts."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from hashlib import sha256
from io import BytesIO
import json
import math
from urllib.parse import urlsplit
import wave

from fastapi import HTTPException
from fastapi.responses import FileResponse
import httpx
from PIL import Image, ImageOps

from . import bailian_ai, db, storage, usage

_PROVIDER_ERRORS = (httpx.HTTPError, httpx.InvalidURL, ValueError, LookupError, TypeError, AttributeError,
                    EOFError, OSError, wave.Error, Image.DecompressionBombError, Image.DecompressionBombWarning)
PROVIDER_ERRORS = _PROVIDER_ERRORS
TARGET_SIZES = {"1280*720": (1280, 720), "720*1280": (720, 1280), "1024*1024": (1024, 1024)}


def _sentinel(size):
    return 0x7FFFFF00 <= size <= 0x7FFFFFFF or 0xFFFFFF00 <= size <= 0xFFFFFFFF


def _clip(part, key):
    """Accept a 32-bit streaming placeholder, not a large header with only a short PCM payload."""
    if part[1] != "audio/wav" or (key and key.encode() in part[0]):
        raise ValueError("invalid_wav")
    with wave.open(BytesIO(part[0])) as wav:
        rate, channels, width = wav.getframerate(), wav.getnchannels(), wav.getsampwidth()
        frame_size = width * channels
        count = wav.getnframes()
        pcm = wav.readframes(count)
    if rate <= 0 or frame_size <= 0 or not pcm or len(pcm) % frame_size:
        raise ValueError("incomplete_wav")
    declared = count * frame_size
    riff_size = int.from_bytes(part[0][4:8], "little")
    streamed = _sentinel(riff_size) and _sentinel(declared) and declared > len(part[0])
    if len(pcm) != declared and not streamed:
        raise ValueError("incomplete_wav")
    return channels, width, rate, pcm, len(pcm) // frame_size


def _wav(channels, width, rate, blocks):
    output = BytesIO()
    with wave.open(output, "wb") as dest:
        dest.setnchannels(channels)
        dest.setsampwidth(width)
        dest.setframerate(rate)
        for block in blocks:
            dest.writeframes(block)
    return output.getvalue()


def _narrate(cfg, kind, content):
    compatible = urlsplit(cfg.speech_url).path.rstrip("/").endswith("/audio/speech")
    texts = ([d["text"] for d in content["dialogue"]] if kind == "audio"
             else [scene["narration"] for scene in content["scenes"]])
    jobs = [(index, text[offset:offset + 600])
            for index, text in enumerate(texts) for offset in range(0, len(text), 600)]
    if not jobs:
        raise ValueError("incomplete_wav")

    def synth(job):
        index, text = job
        with httpx.Client(timeout=60, follow_redirects=False) as client:
            part = bailian_ai._synthesize(client, cfg, text, cfg.speech_voice, compatible, response_format="wav")
        return (index, *_clip(part, cfg.key))

    with ThreadPoolExecutor(max_workers=4) as pool:
        pieces = list(pool.map(synth, jobs))
    channels, width, rate = pieces[0][1:4]
    if any(piece[1:4] != (channels, width, rate) for piece in pieces):
        raise ValueError("inconsistent WAV")
    totals = [0] * len(texts)
    for index, _, _, _, _, frames in pieces:
        totals[index] += frames
    audio = _wav(channels, width, rate, [piece[4] for piece in pieces])
    cursor = 0
    if kind == "video":
        for scene, frames in zip(content["scenes"], totals, strict=True):
            scene.update(start_sec=cursor / rate, end_sec=(cursor + frames) / rate)
            cursor += frames
    else:
        content["duration_est_sec"] = math.ceil(sum(totals) / rate)
    return audio


def _decode_image(raw, cfg, size):
    if any(key and key.encode() in raw for key in (cfg.key, cfg.speech_key)):
        raise ValueError("invalid_image")
    target = TARGET_SIZES[size]
    with Image.open(BytesIO(raw), formats=("PNG", "JPEG", "WEBP")) as source:
        if source.width * source.height > 16_000_000:
            raise ValueError("invalid_image_size")
        rgb = ImageOps.fit(source.convert("RGB"), target, method=Image.LANCZOS)
        rgb.info.clear()
        buffer = BytesIO()
        rgb.save(buffer, "WEBP", quality=90)
    return buffer.getvalue()


def generate_image(cfg, prompt, size="1024*1024", *, client=None):
    """Real text-to-image with 16:9/portrait/square center-crop and metadata stripping."""
    if size not in TARGET_SIZES:
        raise ValueError("invalid_size")
    endpoint = cfg.base.removesuffix("/compatible-mode/v1") + bailian_ai._NATIVE
    message = dict(role="user", content=[dict(text=prompt)])
    request = dict(model=cfg.image_model, input=dict(messages=[message]),
                   parameters=dict(size=size, n=1, watermark=False))

    def paint(http):
        response = http.post(endpoint, headers={"Authorization": "Bearer " + cfg.key}, json=request)
        response.raise_for_status()
        content = response.json()["output"]["choices"][0]["message"]["content"]
        link = next((item["image"] for item in content if item.get("image")), None)
        if not isinstance(link, str) or any(key and key in link for key in (cfg.key, cfg.speech_key)):
            raise ValueError("invalid_image_link")
        return _decode_image(bailian_ai._download(http, endpoint, link), cfg, size)

    if client is not None:
        return paint(client)
    with httpx.Client(timeout=75, follow_redirects=False) as http:
        return paint(http)


def _illustrate(client, cfg, characters, panel):
    prompt = ("单格教学漫画，清新水彩插画，色彩统一，人物造型一致。纯画面，禁止任何文字、"
              "字母、数字、标注、水印或对话框。角色：" + "、".join(characters) + "。场景：" + panel["scene_desc"])
    return generate_image(cfg, prompt, "1024*1024", client=client)


def enabled(cfg, kind, use_images):
    return (kind in ("audio", "video") and bool(cfg.speech_key)) or (
        kind == "comic" and cfg.image_enabled and use_images)


def render(cfg, aid, kind, content):
    """A failed voice track leaves the script intact. Each illustration is optional."""
    images, audio = {}, None
    if kind == "comic":
        panels = content["panels"]

        def paint(panel):
            try:
                with httpx.Client(timeout=75, follow_redirects=False) as client:
                    return _illustrate(client, cfg, content["characters"], panel)
            except _PROVIDER_ERRORS:
                return None

        with ThreadPoolExecutor(max_workers=4) as pool:
            drawn = pool.map(paint, panels)
            for panel, data in zip(panels, drawn, strict=True):
                if data is None:
                    continue
                asset = db.new_id("stua_")
                images[asset] = data
                panel.update(asset_id=asset, image_url=f"/v3/studio/assets/{asset}")
    else:
        try:
            audio = _narrate(cfg, kind, content)
        except _PROVIDER_ERRORS:
            return None, {}
        content.update(has_audio=True, audio_url=f"/v3/studio/artifacts/{aid}/media")
    return audio, images


def _encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def persist(ctx, artifact, audio, images):
    """Keep every staged object under rollback ownership until the database commits."""
    conn, user = ctx
    uid = user["id"]
    with ExitStack() as stack:
        rows = []
        total = 0
        for sid, data in [(artifact["id"], audio), *images.items()]:
            parent = sid == artifact["id"]
            kind = "studio" if parent else "studio_asset"
            body = _encode(artifact if parent else dict(parent_id=artifact["id"]))
            atoms = _encode([dict(ordinal=-1, body=body)])
            key, size, digest = stack.enter_context(storage._stage(
                uid, BytesIO(data) if data else None, "wav" if parent else "webp"))
            rows.append((sid, kind, artifact["title"], "studio", atoms, uid,
                         digest or sha256(body.encode()).hexdigest(), key, size))
            total += size + usage.size(body)
        with db.tx(conn, uid):
            usage.adjust(conn, uid, total)
            for row in rows:
                conn.execute("INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id,snapshot_hash,"
                             "blob_key,blob_bytes) VALUES(?,?,?,?,?,?,?,?,?)", row)


def _lookup(ctx, sid, kind):
    if "\0" not in sid:
        row = ctx[0].execute("SELECT id,atoms_json,blob_key,blob_bytes FROM sources "
                             "WHERE owner_id=? AND id=? AND kind=? AND origin='studio'",
                             (ctx[1]["id"], sid, kind)).fetchone()
        if row:
            return row
    raise HTTPException(404, "artifact_not_found")


def body(row):
    return json.loads(row["atoms_json"])[0]["body"]


def detail(ctx, aid):
    from .studio_store import normalize, prune_mappings
    return prune_mappings(ctx[0], ctx[1]["id"], normalize(json.loads(body(_lookup(ctx, aid, "studio")))))


def _parent_ok(ctx, row):
    try:
        data = json.loads(body(row))
        pid = data.get("parent_id") if isinstance(data, dict) else None
    except (ValueError, TypeError):
        return False
    return isinstance(pid, str) and "\0" not in pid and ctx[0].execute(
        "SELECT 1 FROM sources WHERE owner_id=? AND id=? AND kind='studio' AND origin='studio'",
        (ctx[1]["id"], pid)).fetchone() is not None


def media(ctx, sid, kind):
    row = _lookup(ctx, sid, kind)
    if kind == "studio_asset" and not _parent_ok(ctx, row):
        raise HTTPException(404, "artifact_not_found")
    key = row["blob_key"]
    if not key or not (path := storage._path(key)).is_file():
        raise HTTPException(404, "file_not_found")
    mime = "image/webp" if kind == "studio_asset" else "audio/wav"
    return FileResponse(path, media_type=mime, headers={"Cache-Control": "private, no-store"})


def remove(ctx, aid):
    from . import studio_store
    studio_store.delete(ctx, aid)
