import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  anchorArticleScroll, articleFeed, articleHashNode, articlePageOf, layoutArticlePages, loadArticlePage,
  visibleArticlePages, type ArticleLocator, type ArticlePageSpec, type Place, type Source, type Unit,
} from '../../api/v3_reader'
import { createArticleLiveState, findArticleTarget, recordArticleProgress, settleArticleTarget } from './ArticlePage'

export type { ArticlePageSpec } from '../../api/v3_reader'
export type ArticleGoal = { nodeId: string; locator: ArticleLocator } | null

export function useArticleWindow({ source, units, target, onProgress, onActivePage }: {
  source: Source
  units: Unit[]
  target?: Place
  onProgress: (place: Place) => void
  onActivePage?: (page: number) => void
}) {
  const root = useRef<HTMLDivElement>(null)
  const live = useRef(createArticleLiveState()).current
  const feed = useMemo(() => articleFeed(units), [units])
  const physical = source.origin === 'docx' || source.origin === 'pptx'
  const chunk = 100
  const [revision, bump] = useState(0)
  const [windowPages, setWindowPages] = useState<number[]>([])
  const [activePage, setActivePage] = useState(1)
  const [goal, setGoal] = useState<ArticleGoal>(null)
  const [revealKey, setRevealKey] = useState(0)
  const onProgressRef = useRef(onProgress), onActiveRef = useRef(onActivePage)
  onProgressRef.current = onProgress; onActiveRef.current = onActivePage
  let maxOrdinal = -1
  for (const unit of feed) maxOrdinal = Math.max(maxOrdinal, unit.ordinal)
  const totalUnits = Math.max(source.unit_count || 0, feed.length, maxOrdinal + 1)
  const totalRef = useRef(totalUnits)
  totalRef.current = totalUnits
  const pageMap = useMemo(() => {
    const map = new Map<number, Unit[]>()
    for (const unit of feed) {
      const page = articlePageOf(unit, physical, chunk)
      const list = map.get(page) ?? []
      list.push(unit)
      map.set(page, list)
    }
    for (const list of map.values()) list.sort((a, b) => a.ordinal - b.ordinal)
    return map
  }, [feed, revision, physical, chunk])
  const blockUnits = useMemo(() => {
    const map = new Map<string, Unit>()
    for (const unit of feed) if (unit.locator?.type === 'article') map.set(unit.locator.block_id, unit)
    return map
  }, [feed, revision])
  const blockUnitsRef = useRef(blockUnits)
  blockUnitsRef.current = blockUnits
  const pages = useMemo(
    () => layoutArticlePages(pageMap, totalUnits, physical, chunk, live.measured),
    [pageMap, revision, physical, chunk, totalUnits, live],
  )
  const totalHeight = pages.length ? pages[pages.length - 1].top + pages[pages.length - 1].height : 0
  const record = useCallback((el: HTMLElement) => {
    if (!live.forceReveal) recordArticleProgress(el, blockUnitsRef.current, live.progress, (place) => onProgressRef.current(place))
  }, [live])
  const computeWindow = useCallback((scrollTop: number, over: number) => {
    const el = root.current
    const rows = live.layout
    if (!el || !rows.length) return
    const height = el.clientHeight || window.innerHeight
    const view = visibleArticlePages(rows, scrollTop, height, over, live.forced)
    if (view.pages.length !== live.window.length || view.pages.some((page, i) => page !== live.window[i])) {
      live.window = view.pages
      setWindowPages(view.pages)
    }
    if (view.active !== live.active) {
      live.active = view.active
      setActivePage(view.active)
      onActiveRef.current?.(view.active)
    }
    if (live.reveal && live.doneKey === live.reveal.key && Date.now() < live.revealHold && live.window.includes(live.reveal.page)) settleArticleTarget(el, live.reveal.locator.block_id)
    const bottom = rows[rows.length - 1].top + rows[rows.length - 1].height
    if (physical && scrollTop + height >= bottom - 500 && !feed.complete && !live.moreBusy) {
      live.moreBusy = true
      void feed.loadNext().then(() => bump((v) => v + 1), () => {}).finally(() => { live.moreBusy = false })
    }
  }, [live, physical, feed])
  const onScroll = useCallback(() => {
    const el = root.current
    if (!el) return
    const top = el.scrollTop
    const delta = Math.abs(top - live.lastScroll)
    live.lastScroll = top
    if (delta > 320 && !live.overTimer) {
      live.over = 2
      live.overTimer = window.setTimeout(() => {
        live.overTimer = 0
        live.over = 1
        if (root.current) computeWindow(root.current.scrollTop, 1)
      }, 180)
    } else if (delta <= 320 && !live.overTimer) live.over = 1
    if (live.raf) return
    live.raf = requestAnimationFrame(() => {
      live.raf = 0
      if (!root.current) return
      computeWindow(root.current.scrollTop, live.over)
      record(root.current)
    })
  }, [computeWindow, record, live])
  const measure = useCallback((page: number, height: number) => {
    const previous = live.measured.get(page)
    if (previous !== undefined && Math.abs(previous - height) < 1) return
    live.measured.set(page, height)
    bump((v) => v + 1)
  }, [live])
  useLayoutEffect(() => {
    const el = root.current
    if (el) {
      const anchored = anchorArticleScroll(live.prev, pages, el.scrollTop)
      if (anchored !== null) el.scrollTop = anchored
    }
    live.prev = pages
    live.layout = pages
    if (el) {
      computeWindow(el.scrollTop, live.over)
      if (!goal && !live.forceReveal) record(el)
    }
  }, [pages, computeWindow, record, goal, live])
  useEffect(() => {
    const el = root.current
    if (!el) return
    const resizer = new ResizeObserver(() => {
      if (el.clientWidth !== live.width) {
        live.width = el.clientWidth
        live.measured.clear()
        bump((v) => v + 1)
      }
      computeWindow(el.scrollTop, live.over)
    })
    resizer.observe(el)
    return () => resizer.disconnect()
  }, [computeWindow, live])
  const urlNode = articleHashNode()
  const goalNode = urlNode ?? (target?.locator?.type === 'article' ? target.node_id : null)
  useEffect(() => {
    if (!goalNode) { setGoal(null); return }
    let alive = true
    const run = async () => {
      let unit = feed.byNode.get(goalNode)
      if (!unit) {
        await feed.loadAround(goalNode).catch(() => [])
        if (!alive) return
        unit = feed.byNode.get(goalNode)
      }
      if (!alive || !unit) return
      const page = articlePageOf(unit, physical, chunk)
      await loadArticlePage(feed, page, physical, chunk, totalRef.current)
      if (!alive) return
      const locator = target && target.node_id === goalNode && target.locator.type === 'article'
        ? target.locator as ArticleLocator : unit.locator as ArticleLocator
      live.forced = [page]
      const key = ++live.seq
      live.reveal = { key, nodeId: goalNode, locator, page }
      setGoal({ nodeId: goalNode, locator })
      setRevealKey(key)
      bump((v) => v + 1)
    }
    void run()
    return () => { alive = false }
  }, [goalNode, target, feed, physical, chunk, live])
  useEffect(() => {
    const missing = windowPages.filter((page) => {
      const row = live.layout.find((item) => item.page === page)
      return row && !row.loaded
    })
    if (!missing.length) return
    let alive = true
    void (async () => {
      let changed = false
      for (const page of missing) changed = (await loadArticlePage(feed, page, physical, chunk, totalRef.current)) || changed
      if (alive && changed) bump((v) => v + 1)
    })()
    return () => { alive = false }
  }, [windowPages, pages, feed, physical, chunk, live])
  useLayoutEffect(() => {
    const reveal = live.reveal
    if (!reveal || live.doneKey === reveal.key || !windowPages.includes(reveal.page)) return
    const el = root.current
    if (!el) return
    const targetEl = findArticleTarget(el, reveal.locator.block_id)
    if (!targetEl) return
    live.doneKey = reveal.key
    live.forceReveal = true
    live.revealHold = Date.now() + 450
    targetEl.scrollIntoView({ block: 'center' })
    const unit = feed.byNode.get(reveal.nodeId)
    if (unit) {
      live.progress.last = unit.node_id
      onProgressRef.current({ node_id: unit.node_id, locator: unit.locator })
      const page = articlePageOf(unit, physical, chunk)
      live.active = page
      setActivePage(page)
      onActiveRef.current?.(page)
    }
    window.setTimeout(() => {
      live.forceReveal = false
      live.forced = []
      if (!root.current) return
      live.lastScroll = root.current.scrollTop
      computeWindow(root.current.scrollTop, 1)
      record(root.current)
    }, 60)
  }, [revealKey, windowPages, pages, feed, computeWindow, record, physical, chunk, live])
  useEffect(() => () => {
    if (live.overTimer) clearTimeout(live.overTimer)
    if (live.raf) cancelAnimationFrame(live.raf)
  }, [live])
  const mounted = useMemo(
    () => windowPages.map((page) => pages.find((row) => row.page === page)).filter((row): row is ArticlePageSpec => Boolean(row)),
    [windowPages, pages],
  )
  return { root, onScroll, mounted, totalHeight, activePage, setActivePage, measure, blockUnits, goal, showHeads: physical, inkSlices: physical ? 0 : Math.max(1, Math.ceil(totalUnits / chunk)) }
}
