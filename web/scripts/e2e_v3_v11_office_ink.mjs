// Production bundle + real Chrome E2E for DOCX/PPTX/image import and PDF/DOCX ink annotation.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-attention-v11-lane-c/screenshots')
await mkdir(shots, { recursive: true })

const generate = String.raw`
import io, sys, zipfile
from pathlib import Path
from PIL import Image
from scripts.verify_v3_w2 import pdf_fixture

out = Path(sys.argv[1])

def png_bytes(color="orange", size=(160, 90)):
    buf = io.BytesIO()
    exif = Image.Exif()
    exif[0x010E] = "private-camera-info"
    Image.new("RGB", size, color).save(buf, format="PNG", exif=exif)
    return buf.getvalue()

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
P = "http://schemas.openxmlformats.org/presentationml/2006/main"
WP = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"

def para(text, style=None, page_break=False):
    ppr = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ""
    runs = '<w:r><w:br w:type="page"/></w:r>' if page_break else ""
    runs += f'<w:r><w:t xml:space="preserve">{text}</w:t></w:r>'
    return f"<w:p>{ppr}{runs}</w:p>"

def table(rows):
    xml = "".join("<w:tr>" + "".join(f"<w:tc><w:p><w:r><w:t>{c}</w:t></w:r></w:p></w:tc>" for c in row) + "</w:tr>" for row in rows)
    return f"<w:tbl>{xml}</w:tbl>"

def drawing():
    return ('<w:r><w:drawing><wp:inline><wp:docPr id="1" name="Picture 1" descr="光路示意图"/>'
            '<a:graphic><a:graphicData><a:blip r:embed="rId1"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>')

body = (
    para("光学讲义", "Heading1")
    + para("光的折射遵循折射定律，入射角与折射角满足斯涅尔定律。")
    + table([["物理量", "符号"], ["波长", "λ"], ["折射率", "n"]])
    + '<w:p><w:r><w:t>光路示意图如下：</w:t></w:r>' + drawing() + "</w:p>"
    + para("第二页：透镜成像公式与焦距关系。", page_break=True)
)
with zipfile.ZipFile(out / "光学讲义.docx", "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
    z.writestr("word/document.xml", f'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:r="{R}" xmlns:a="{A}" xmlns:wp="{WP}"><w:body>{body}</w:body></w:document>')
    z.writestr("word/_rels/document.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
               f'<Relationship Id="rId1" Type="{R}/image" Target="media/image1.png"/></Relationships>')
    z.writestr("word/media/image1.png", png_bytes("orange"))

def title_shape(text):
    return ('<p:sp><p:nvSpPr><p:cNvPr id="1" name="Title"/><p:cNvSpPr/>'
            '<p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>'
            f"<a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp>")

def body_shape(paragraphs):
    paras = "".join(f"<a:p><a:r><a:t>{text}</a:t></a:r></a:p>" for text in paragraphs)
    return ('<p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/>'
            '<p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>'
            f"{paras}</p:txBody></p:sp>")

def pptx_table(rows):
    xml = "".join("<a:tr>" + "".join(f"<a:tc><a:txBody><a:p><a:r><a:t>{c}</a:t></a:r></a:p></a:txBody></a:tc>" for c in row) + "</a:tr>" for row in rows)
    return ('<p:graphicFrame><p:nvGraphicFramePr/><p:xfrm/><a:graphic><a:graphicData>'
            f"<a:tbl>{xml}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>")

def pptx_pic():
    return ('<p:pic><p:nvPicPr><p:cNvPr id="3" name="Picture" descr="幻灯片示意图"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>'
            '<p:blipFill><a:blip r:embed="rId1"/></p:blipFill><p:spPr/></p:pic>')

def slide(shapes):
    return f'<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="{P}" xmlns:a="{A}" xmlns:r="{R}"><p:cSld><p:spTree>{shapes}</p:spTree></p:cSld></p:sld>'

slides = [
    title_shape("第一张幻灯片") + body_shape(["PPT 正文段落", "第二条说明"]) + pptx_table([["项目", "数值"], ["焦距", "50mm"]]) + pptx_pic(),
    title_shape("第二张幻灯片") + body_shape(["第二页内容"]),
]
with zipfile.ZipFile(out / "物理演示.pptx", "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
    ids = "".join(f'<p:sldId id="{256+i}" r:id="rId{i+1}"/>' for i in range(len(slides)))
    z.writestr("ppt/presentation.xml", f'<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="{P}" xmlns:r="{R}"><p:sldIdLst>{ids}</p:sldIdLst></p:presentation>')
    rels = "".join(f'<Relationship Id="rId{i+1}" Type="{R}/slide" Target="slides/slide{i+1}.xml"/>' for i in range(len(slides)))
    z.writestr("ppt/_rels/presentation.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + rels + "</Relationships>")
    for i, content in enumerate(slides, 1):
        z.writestr(f"ppt/slides/slide{i}.xml", slide(content))
        z.writestr(f"ppt/slides/_rels/slide{i}.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   f'<Relationship Id="rId1" Type="{R}/image" Target="../media/image1.png"/></Relationships>')
    z.writestr("ppt/media/image1.png", png_bytes("teal"))

(out / "资料图.png").write_bytes(png_bytes("purple", (220, 140)))
binary, _ = pdf_fixture(3)
(out / "光学小讲义.pdf").write_bytes(binary)
`

await withServer(async ({ browser, base, token, dir, calls, read }) => {
  execFileSync(join(root, '.venv/bin/python'), ['-c', generate, dir], { cwd: root })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' })
  page.setDefaultTimeout(15000)
  const errors = []
  const sockets = []
  const imageResponses = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()) })
  page.on('websocket', () => sockets.push('ws'))
  page.on('response', res => {
    const path = new URL(res.url()).pathname
    if (/^\/v3\/sources\/[^/]+\/images\//.test(path)) imageResponses.push([path, res.status()])
  })
  await page.addInitScript(({ base, token }) => {
    if (location.origin === base) localStorage.setItem('lumina_bearer_token', token)
  }, { base, token })
  const loc = selector => page.locator(selector)
  const click = name => page.getByRole('button', { name, exact: true }).click()

  const waitPainted = (selector, minimum = 50) => page.waitForFunction(({ selector, minimum }) => {
    const canvas = document.querySelector(selector)
    if (!(canvas instanceof HTMLCanvasElement) || !canvas.width || !canvas.height) return false
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
    let count = 0
    for (let i = 3; i < data.length; i += 4) if (data[i]) count++
    return count >= minimum
  }, { selector, minimum })
  const drawStroke = async (selector, points) => {
    await loc(selector).scrollIntoViewIfNeeded()
    await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('data-ink-loaded') === 'true', selector)
    const box = await loc(selector).boundingBox()
    assert.ok(box && box.width > 20 && box.height > 20, 'ink canvas must be visible')
    const [x1, y1, x2, y2] = points
    await page.mouse.move(box.x + box.width * x1, box.y + box.height * y1)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * (x1 + x2) / 2, box.y + box.height * (y1 + y2) / 2, { steps: 4 })
    await page.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps: 4 })
    await page.mouse.up()
  }
  const waitInkPut = sid => page.waitForResponse(r => r.request().method() === 'PUT'
    && new URL(r.url()).pathname.startsWith(`/v3/sources/${sid}/ink/`))
  const uploadOffice = async (file, badge) => {
    await loc('.library-sources [aria-label="添加资料"]').click()
    await loc('.reader-import').waitFor()
    await click('Word/PPT/图片')
    await loc('.office-import input[type=file]').setInputFiles(join(dir, file))
    await loc('.office-badge').filter({ hasText: badge }).first().waitFor()
    const response = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/v3/sources')
    await click('导入')
    const res = await response
    assert.equal(res.status(), 201)
    const source = await res.json()
    await page.waitForURL(url => url.hash.includes(source.source_id))
    return source
  }
  const waitImage = async () => {
    await loc('.article-figure img').first().waitFor()
    await page.waitForFunction(() => {
      const img = document.querySelector('.article-figure img')
      return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0
    })
  }

  await page.goto(base + '/#/learn')
  await loc('.note-empty-actions').waitFor()

  // DOCX import and rendering
  const docx = await uploadOffice('光学讲义.docx', 'DOCX')
  assert.equal(docx.origin, 'docx')
  await loc('.article-page[data-page="1"] .article-page-head').filter({ hasText: '第 1 页' }).waitFor()
  await loc('.reader-article').filter({ hasText: '光的折射遵循折射定律' }).waitFor()
  await loc('.reader-article [data-kind=table]').filter({ hasText: '波长\tλ' }).waitFor()
  await waitImage()
  assert.equal(await loc('.article-figure img').first().getAttribute('alt'), '光路示意图')
  await loc('.article-page[data-page="2"] .article-page-head').filter({ hasText: '第 2 页' }).waitFor()
  await loc('.reader-article').filter({ hasText: '第二页：透镜成像公式' }).waitFor()
  await loc('.toast').first().waitFor({ state: 'hidden', timeout: 6000 }).catch(() => {})
  await page.screenshot({ path: join(shots, 'office-docx-reader.png'), animations: 'disabled', caret: 'hide' })
  console.log('PASS DOCX upload, pages, table, embedded image and screenshot')

  // PPTX import and rendering
  const pptx = await uploadOffice('物理演示.pptx', 'PPTX')
  assert.equal(pptx.origin, 'pptx')
  await loc('.article-page[data-page="1"] .article-page-head').filter({ hasText: '幻灯片 1' }).waitFor()
  await loc('.reader-article').filter({ hasText: '第一张幻灯片' }).waitFor()
  await loc('.reader-article [data-kind=table]').filter({ hasText: '焦距\t50mm' }).waitFor()
  await waitImage()
  await loc('.article-page[data-page="2"] .article-page-head').filter({ hasText: '幻灯片 2' }).waitFor()
  await loc('.reader-article').filter({ hasText: '第二页内容' }).waitFor()
  console.log('PASS PPTX upload, slide order, table and image')

  // Pure image import
  const image = await uploadOffice('资料图.png', 'PNG')
  assert.equal(image.origin, 'image')
  await waitImage()
  assert.equal(await loc('.article-figure img').first().getAttribute('alt'), '资料图')
  const imageUnit = (await read(`/v3/sources/${image.source_id}/units`)).items[0]
  assert.ok(imageUnit.image_id.startsWith('img_'))
  const imagePath = `/v3/sources/${image.source_id}/images/${imageUnit.image_id}`
  assert.ok(imageResponses.some(([path, status]) => path === imagePath && status === 200),
    'authenticated source image endpoint must return 200: ' + JSON.stringify(imageResponses))
  console.log('PASS pure image upload and authenticated image rendering')

  // PDF upload and ink persistence
  await loc('.library-sources [aria-label="添加资料"]').click()
  await loc('.reader-import').waitFor()
  await click('PDF')
  await loc('.reader-import input[type=file]').setInputFiles(join(dir, '光学小讲义.pdf'))
  const pdfResponse = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/v3/sources')
  await click('导入')
  const pdfRes = await pdfResponse
  assert.equal(pdfRes.status(), 201)
  const pdf = await pdfRes.json()
  await page.waitForURL(url => url.hash.includes(pdf.source_id))
  await loc('[data-page="1"][aria-busy=false]').waitFor()

  await click('画笔标注')
  await loc('.ink-toolbar').waitFor()
  const penPut = waitInkPut(pdf.source_id)
  await drawStroke('.ink-canvas[data-ink-page="1"]', [0.2, 0.25, 0.65, 0.5])
  const penSaved = await (await penPut).json()
  assert.equal(penSaved.page, 1)
  assert.equal(penSaved.strokes.length, 1)
  assert.equal(penSaved.strokes[0].tool, 'pen')
  assert.ok(penSaved.strokes[0].points.every(n => n >= 0 && n <= 1))

  await click('荧光笔')
  const highPut = waitInkPut(pdf.source_id)
  await drawStroke('.ink-canvas[data-ink-page="1"]', [0.2, 0.55, 0.7, 0.55])
  const highSaved = await (await highPut).json()
  assert.equal(highSaved.strokes.length, 2)
  assert.equal(highSaved.strokes[1].tool, 'highlighter')
  assert.equal(highSaved.strokes[1].color, '#FFD43B')

  const undoPut = waitInkPut(pdf.source_id)
  await click('撤销')
  const undone = await (await undoPut).json()
  assert.equal(undone.strokes.length, 1)
  assert.equal(undone.strokes[0].tool, 'pen')
  console.log('PASS PDF pen, highlighter, undo and debounced PUT')

  // Reload restores vector ink; zoom and rotation redraw without changing stored coordinates
  const storedBefore = await read(`/v3/sources/${pdf.source_id}/ink/1`)
  await page.reload()
  await loc('[data-page="1"][aria-busy=false]').waitFor()
  await waitPainted('.ink-canvas[data-ink-page="1"]', 50)
  const storedAfter = await read(`/v3/sources/${pdf.source_id}/ink/1`)
  assert.deepEqual(storedAfter.strokes, storedBefore.strokes)

  await click('画笔标注')
  await loc('.ink-toolbar').waitFor()
  await click('放大')
  await click('放大')
  await loc('[data-page="1"][aria-busy=false]').waitFor()
  await waitPainted('.ink-canvas[data-ink-page="1"]', 50)
  for (let i = 0; i < 4; i++) {
    await click('旋转 90°')
    await page.waitForTimeout(180)
    await loc('[data-page="1"][aria-busy=false]').waitFor()
  }
  await waitPainted('.ink-canvas[data-ink-page="1"]', 50)
  await click('缩小')
  await click('缩小')
  await loc('.page-number').fill('1')
  await loc('.page-number').press('Enter')
  await loc('[data-page="1"][aria-busy=false]').waitFor()
  await page.waitForTimeout(300)
  assert.deepEqual((await read(`/v3/sources/${pdf.source_id}/ink/1`)).strokes, storedBefore.strokes)
  console.log('PASS reload, zoom and 90-degree rotation keep vector ink aligned')

  // Add a highlighter stroke for the final screenshot, then test select/box mutual exclusion
  await click('荧光笔')
  const shotPut = waitInkPut(pdf.source_id)
  await drawStroke('.ink-canvas[data-ink-page="1"]', [0.25, 0.62, 0.72, 0.62])
  await shotPut
  await loc('.toast').first().waitFor({ state: 'hidden', timeout: 6000 }).catch(() => {})
  await page.screenshot({ path: join(shots, 'pdf-ink-annotations.png'), animations: 'disabled', caret: 'hide' })

  await click('退出画笔')
  await loc('.ink-toolbar').waitFor({ state: 'detached' })
  assert.equal(await loc('.ink-canvas.is-active').count(), 0)
  const span = loc('[data-page="1"] .textLayer span').first()
  await span.waitFor()
  await span.evaluate(el => window.getSelection().setBaseAndExtent(el.firstChild, 0, el.firstChild, 4))
  await loc('.reader-selection').waitFor()
  await page.keyboard.press('Escape')
  await loc('.reader-selection').waitFor({ state: 'detached' })
  await click('框选公式/图表')
  await loc('.pdf-box').first().waitFor()
  assert.equal(await loc('.ink-toolbar').count(), 0)
  await click('退出框选')
  await loc('.pdf-box').first().waitFor({ state: 'detached' })
  console.log('PASS select, box and ink modes stay mutually exclusive')

  // DOCX ink pages, undo, reload
  await page.goto(base + '/#/learn?source=' + docx.source_id)
  await loc('.article-page[data-page="1"]').waitFor()
  await waitImage()
  await click('画笔标注')
  await loc('.ink-toolbar').waitFor()
  const docxPen = waitInkPut(docx.source_id)
  await drawStroke('.article-page[data-page="1"] .ink-canvas', [0.15, 0.2, 0.6, 0.4])
  const docxPenSaved = await (await docxPen).json()
  assert.equal(docxPenSaved.strokes.length, 1)
  await click('荧光笔')
  const docxHigh = waitInkPut(docx.source_id)
  await drawStroke('.article-page[data-page="1"] .ink-canvas', [0.2, 0.45, 0.65, 0.45])
  const docxHighSaved = await (await docxHigh).json()
  assert.equal(docxHighSaved.strokes.length, 2)
  const docxUndo = waitInkPut(docx.source_id)
  await click('撤销')
  const docxUndone = await (await docxUndo).json()
  assert.equal(docxUndone.strokes.length, 1)

  await loc('.article-page[data-page="2"]').scrollIntoViewIfNeeded()
  const docxPage2 = waitInkPut(docx.source_id)
  await drawStroke('.article-page[data-page="2"] .ink-canvas', [0.2, 0.2, 0.7, 0.35])
  const docxPage2Saved = await (await docxPage2).json()
  assert.equal(docxPage2Saved.page, 2)
  assert.equal(docxPage2Saved.strokes.length, 1)

  await page.reload()
  await loc('.article-page[data-page="1"]').waitFor()
  await page.waitForFunction(() => document.querySelectorAll('.article-page .ink-canvas').length >= 2)
  await waitPainted('.article-page[data-page="1"] .ink-canvas', 30)
  await waitPainted('.article-page[data-page="2"] .ink-canvas', 30)
  assert.equal((await read(`/v3/sources/${docx.source_id}/ink/1`)).strokes.length, 1)
  assert.equal((await read(`/v3/sources/${docx.source_id}/ink/2`)).strokes.length, 1)
  console.log('PASS DOCX ink pages, highlighter, undo, page isolation and reload restore')

  assert.deepEqual(sockets, [], 'default reading/ink must not open WebSocket')
  assert.deepEqual(calls, [], 'office/ink flow must not call the external model')
  assert.deepEqual(errors, [])
  console.log('PASS e2e_v3_v11_office_ink: 0 pageerror, 0 console error')
}, null, { localOnly: true })
