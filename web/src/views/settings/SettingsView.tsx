import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  ArrowLeft, Bell, Bot, ChevronRight, Crown, FileText, KeyRound, Keyboard, Library, Menu, Mic, Palette, Puzzle,
  Rocket, Search, Settings2, ShieldCheck, Smile, Smartphone, X, type LucideIcon,
} from 'lucide-react'
import { ai, type Capabilities } from '../../api/v3_ai'
import { study, type Benefits } from '../../api/v3_study'
import { docs } from '../../api'
import { usePinned } from '../../library/usePinned'
import { navigate } from '../../lib/hooks'
import { subscribeMembershipModal, type PaywallRequest } from '../../lib/paywall'
import { useEscape } from '../../lib/shortcuts'
import { useRail } from '../../lib/railState'
import { cx } from '../../lib/format'
import { useApp } from '../../state/app'
import { LogoMark } from '../../components/Shell'
import NavRail from '../../components/NavRail'
import { effectiveAiUnlimited } from '../../state/authUser'
import { AgentsSection } from './AgentsSection'
import { AiAccountsSection } from './AiAccountsSection'
import { AppearanceSection } from './AppearanceSection'
import { ChatVoiceSection } from './ChatVoiceSection'
import { CompanionsSection } from './CompanionsSection'
import { DesktopBridgeProvider } from './DesktopBridge'
import { GeneralSection } from './GeneralSection'
import { LibrarySettingsSection } from './LibrarySettingsSection'
import { MobileSection } from './MobileSection'
import { NotesSection } from './NotesSection'
import { NotificationsSection } from './NotificationsSection'
import { OnboardingSection } from './OnboardingSection'
import { onboardingProgress } from './onboarding'
import { PluginsSection } from './PluginsSection'
import { PrivacySection } from './PrivacySection'
import { ShortcutsSection } from './ShortcutsSection'
import { UsageAccountSection } from './UsageAccountSection'
import { NOTES_GROUP_TITLE, NAV_GROUPS, BOTTOM_ITEMS, itemMatches, matchesSearch, type NavItem, type SectionId } from './nav'
import { loadAllNotes, type NoteEntry } from './notes'
import { loadOnboarding, useUserSettings, type UserSettings } from './settingsStore'
import { Badge, ProgressRing } from './settingsUi'
import '../../styles/settings-center.css'
import './settings-controls.css'
import './settings-agents-orb.css'
import './settings-appearance.css'
import './settings-shortcuts-notes.css'
import './settings-usage-ai.css'
import './settings-onboarding-responsive.css'
import './settings-reveal.css'

const MembershipModal = lazy(() => import('../auth/MembershipModal'))

const RETURN_KEY = 'attention.settings.return'
type ActiveSection = SectionId | 'note'
const SECTION_IDS = new Set<string>([
  ...NAV_GROUPS.flatMap((group) => group.items.map((item) => item.id)),
  ...BOTTOM_ITEMS.map((item) => item.id),
])

function hashSection(): SectionId | null {
  try {
    const query = window.location.hash.split('?')[1] ?? ''
    const section = new URLSearchParams(query.split('#')[0]).get('section') ?? ''
    return SECTION_IDS.has(section) ? section as SectionId : null
  } catch {
    return null
  }
}

const ICONS: Record<SectionId | 'note', LucideIcon> = {
  general: Settings2,
  plugins: Puzzle,
  agents: Bot,
  'ai-accounts': KeyRound,
  companions: Smile,
  'chat-voice': Mic,
  mobile: Smartphone,
  appearance: Palette,
  notifications: Bell,
  shortcuts: Keyboard,
  privacy: ShieldCheck,
  'usage-account': Crown,
  'library-settings': Library,
  onboarding: Rocket,
  note: FileText,
}

function backToApp() {
  let target = '#/learn'
  try {
    const saved = sessionStorage.getItem(RETURN_KEY)
    if (saved && /^#\/(?!settings)/.test(saved)) target = saved
    sessionStorage.removeItem(RETURN_KEY)
  } catch { /* storage unavailable */ }
  window.location.hash = target
}

export default function SettingsView() {
  const app = useApp()
  const userId = app.authUser?.user_id ?? app.me?.user_id ?? ''
  const { settings, update } = useUserSettings(userId)
  const [active, setActive] = useState<ActiveSection>(() => hashSection() ?? 'general')
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [mobileNav, setMobileNav] = useState(false)
  const [notes, setNotes] = useState<NoteEntry[]>([])
  const [notesLoading, setNotesLoading] = useState(true)
  const [notesError, setNotesError] = useState(false)
  const [showAllNotes, setShowAllNotes] = useState(false)
  const [creating, setCreating] = useState(false)
  const [caps, setCaps] = useState<Capabilities | null>(null)
  const [capsFailed, setCapsFailed] = useState(false)
  const [benefits, setBenefits] = useState<Benefits | null>(null)
  const [benefitsLoading, setBenefitsLoading] = useState(true)
  const [benefitsFailed, setBenefitsFailed] = useState(false)
  const [member, setMember] = useState<PaywallRequest | null>(null)
  const rail = useRail('settings')

  useEscape(mobileNav, () => setMobileNav(false))
  useEffect(() => subscribeMembershipModal((request) => setMember(request)), [])
  useEffect(() => {
    const fromHash = () => { const id = hashSection(); if (id) { setActive(id); setMobileNav(false) } }
    const onOpen = (event: Event) => {
      const id = (event as CustomEvent<string>).detail
      if (id && SECTION_IDS.has(id)) { setActive(id as SectionId); setMobileNav(false) }
    }
    window.addEventListener('hashchange', fromHash)
    window.addEventListener('attention:open-settings-section', onOpen)
    return () => {
      window.removeEventListener('hashchange', fromHash)
      window.removeEventListener('attention:open-settings-section', onOpen)
    }
  }, [])

  const reloadNotes = useCallback(async () => {
    setNotesLoading(true)
    setNotesError(false)
    try {
      setNotes(await loadAllNotes())
    } catch {
      setNotesError(true)
    } finally {
      setNotesLoading(false)
    }
  }, [])

  const loadBenefits = useCallback(async () => {
    setBenefitsLoading(true)
    setBenefitsFailed(false)
    try {
      setBenefits(await study.benefits())
    } catch {
      setBenefits(null)
      setBenefitsFailed(true)
    } finally {
      setBenefitsLoading(false)
    }
  }, [])

  useEffect(() => { void reloadNotes() }, [reloadNotes])
  useEffect(() => { void loadBenefits() }, [loadBenefits, app.authUser?.user_id, app.authUser?.plan, app.authUser?.ai_unlimited])
  useEffect(() => {
    let alive = true
    ai.capabilities().then(
      (result) => { if (alive) setCaps(result) },
      () => { if (alive) setCapsFailed(true) },
    )
    return () => { alive = false }
  }, [])
  useEffect(() => {
    const previous = document.title
    document.title = '设置 · Attention'
    return () => { document.title = previous }
  }, [])

  const revision = useMemo(() => [notes, app.sources], [notes, app.sources])
  const pins = usePinned(userId, revision)
  const onboarding = useMemo(() => {
    const state = loadOnboarding(userId)
    return onboardingProgress({
      loggedIn: Boolean(app.authUser),
      noteCount: notes.length,
      sourceCount: app.sources.length,
      visited: state.visited,
    })
  }, [userId, app.authUser, notes.length, app.sources.length])

  const sortedNotes = useMemo(() => {
    const pinnedIds = new Set(pins.items.filter((item) => item.kind === 'note').map((item) => item.id))
    return [...notes].sort((a, b) => {
      const pinDiff = Number(pinnedIds.has(b.id)) - Number(pinnedIds.has(a.id))
      if (pinDiff) return pinDiff
      return (b.updated_at || '').localeCompare(a.updated_at || '')
    })
  }, [notes, pins.items])
  const groupMatchesNotes = matchesSearch(NOTES_GROUP_TITLE + ' 笔记 notes', query)
  const filteredNotes = useMemo(() => {
    if (!query.trim()) return sortedNotes
    const hits = sortedNotes.filter((note) => matchesSearch(`${note.title} ${note.path} ${note.tags.join(' ')}`, query))
    return hits.length ? hits : groupMatchesNotes ? sortedNotes : []
  }, [sortedNotes, query, groupMatchesNotes])
  const visibleNotes = query.trim() || showAllNotes ? filteredNotes : filteredNotes.slice(0, 15)
  const showNotesGroup = !query.trim() || filteredNotes.length > 0 || groupMatchesNotes

  const fixedMatches = useMemo(() => NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => itemMatches(item, query)),
  })).filter((group) => group.items.length > 0), [query])
  const bottomMatches = useMemo(() => BOTTOM_ITEMS.filter((item) => itemMatches(item, query)), [query])
  const noMatches = query.trim().length > 0 && fixedMatches.length === 0 && bottomMatches.length === 0 && !showNotesGroup

  const select = (id: SectionId) => {
    setActive(id)
    setMobileNav(false)
  }
  const selectNote = (id: string) => {
    setSelectedNoteId(id)
    setActive('note')
    setMobileNav(false)
  }
  const createNote = async () => {
    if (creating) return
    setCreating(true)
    try {
      const created = await docs.create({ kind: 'note', title: '未命名笔记' })
      app.bump()
      navigate('learn', { doc: created.id })
    } catch {
      app.toast('新建笔记失败，请稍后重试')
      setCreating(false)
    }
  }
  const openInWorkbench = (note: NoteEntry) => {
    navigate('learn', { doc: note.id })
  }

  const activeTitle = active === 'note' ? NOTES_GROUP_TITLE : (NAV_GROUPS.flatMap((g) => g.items).find((item) => item.id === active)?.label ?? BOTTOM_ITEMS.find((item) => item.id === active)?.label ?? '通用')
  const activeHint = active === 'note'
    ? '查看笔记元数据、FSRS-6 复习状态与置顶设置'
    : (NAV_GROUPS.flatMap((g) => g.items).find((item) => item.id === active)?.hint ?? BOTTOM_ITEMS.find((item) => item.id === active)?.hint ?? '')
  const selectedNote = selectedNoteId ? notes.find((note) => note.id === selectedNoteId) ?? null : null

  const renderNavItem = (item: NavItem, extra?: ReactNode) => {
    const Icon = ICONS[item.id]
    const current = active === item.id
    return (
      <button
        key={item.id}
        type="button"
        className={cx('sc-item', current && 'is-active')}
        aria-current={current ? 'page' : undefined}
        data-settings-nav={item.id}
        onClick={() => select(item.id)}
      >
        <Icon size={16} strokeWidth={1.8} aria-hidden />
        <span className="sc-item-label">{item.label}</span>
        {extra}
      </button>
    )
  }

  const renderSection = () => {
    const common = { settings, update } as { settings: UserSettings; update: (patch: Partial<UserSettings>) => void }
    switch (active) {
      case 'general':
        return <GeneralSection {...common} caps={caps} capsFailed={capsFailed} />
      case 'plugins':
        return <PluginsSection {...common} />
      case 'agents':
        return <AgentsSection {...common} caps={caps} capsFailed={capsFailed} />
      case 'ai-accounts':
        return <AiAccountsSection caps={caps} capsFailed={capsFailed} />
      case 'companions':
        return <CompanionsSection />
      case 'chat-voice':
        return <ChatVoiceSection {...common} />
      case 'mobile':
        return <MobileSection />
      case 'appearance':
        return <AppearanceSection {...common} />
      case 'notifications':
        return <NotificationsSection {...common} />
      case 'shortcuts':
        return <ShortcutsSection />
      case 'privacy':
        return <PrivacySection notes={notes} settings={settings} />
      case 'usage-account':
        return (
          <UsageAccountSection
            benefits={benefits}
            benefitsFailed={benefitsFailed}
            benefitsLoading={benefitsLoading}
            caps={caps}
            onRefresh={() => { void loadBenefits() }}
          />
        )
      case 'library-settings':
        return (
          <LibrarySettingsSection
            notes={notes}
            pins={pins}
            settings={settings}
            onOpenPlugins={() => select('plugins')}
            onReloadNotes={reloadNotes}
            onNewNote={() => { void createNote() }}
          />
        )
      case 'onboarding':
        return <OnboardingSection notes={notes} />
      case 'note':
        return (
          <NotesSection
            notes={notes}
            selectedId={selectedNoteId}
            pins={pins}
            loading={notesLoading}
            creating={creating}
            onNewNote={() => { void createNote() }}
            onOpenInWorkbench={openInWorkbench}
          />
        )
    }
  }

  return (
    <DesktopBridgeProvider>
      <div className="settings-center has-global-rail" data-settings-center>
        <NavRail space="settings" rail={rail} logo={<LogoMark size={26} />} appChrome={false}
          onOpenSpace={(id) => { navigate(id) }} />
        {mobileNav && <button type="button" className="sc-sidebar-backdrop" aria-label="关闭设置导航" onClick={() => setMobileNav(false)} />}
        <aside className={cx('sc-sidebar', mobileNav && 'is-open')} aria-label="设置导航">
          <div className="sc-sidebar-top">
            <button type="button" className="sc-back" data-back-to-app onClick={backToApp}>
              <ArrowLeft size={16} strokeWidth={1.9} />
              <span>返回应用</span>
            </button>
            <div className="sc-brand">
              <span className="sc-brand-mark" aria-hidden><Settings2 size={17} /></span>
              <div>
                <strong>设置</strong>
                <small>Attention 设置中心</small>
              </div>
            </div>
            <label className="sc-search">
              <Search size={15} strokeWidth={1.8} aria-hidden />
              <input
                type="search"
                placeholder="搜索设置"
                aria-label="搜索设置"
                value={query}
                data-settings-search
                onChange={(event) => setQuery(event.target.value)}
              />
              {query && (
                <button type="button" className="sc-search-clear" aria-label="清空搜索" data-settings-search-clear onClick={() => setQuery('')}>
                  <X size={14} strokeWidth={2} />
                </button>
              )}
            </label>
          </div>

          <nav className="sc-nav" aria-label="设置分组">
            {fixedMatches.map((group) => (
              <div key={group.id} className="sc-group" data-settings-group={group.id}>
                {group.title && <div className="sc-group-title">{group.title}</div>}
                <div className="sc-group-items">
                  {group.items.map((item) => renderNavItem(item))}
                </div>
              </div>
            ))}

            {showNotesGroup && (
              <div className="sc-group" data-settings-group="notes">
                <div className="sc-group-title">
                  <span>{NOTES_GROUP_TITLE}</span>
                  <span className="sc-group-count">{notes.length}</span>
                </div>
                <div className="sc-group-items sc-note-nav">
                  {notesLoading && <p className="sc-nav-hint">正在读取笔记库…</p>}
                  {!notesLoading && notesError && <p className="sc-nav-hint is-error">笔记库暂时无法读取</p>}
                  {!notesLoading && !notesError && filteredNotes.length === 0 && (
                    <p className="sc-nav-hint">{notes.length === 0 ? '还没有笔记，先去工作台新建一篇吧' : '没有匹配的笔记'}</p>
                  )}
                  {visibleNotes.map((note) => (
                    <button
                      key={note.id}
                      type="button"
                      className={cx('sc-note-item', active === 'note' && selectedNoteId === note.id && 'is-active')}
                      data-note-nav={note.id}
                      title={note.path}
                      onClick={() => selectNote(note.id)}
                    >
                      <FileText size={14} strokeWidth={1.7} aria-hidden />
                      <span className="sc-note-item-title">{note.title}</span>
                      {pins.isPinned('note', note.id) && <span className="sc-pin-dot" aria-label="已置顶" />}
                    </button>
                  ))}
                  {!query.trim() && filteredNotes.length > 15 && (
                    <button type="button" className="sc-show-all" data-show-all-notes onClick={() => setShowAllNotes((value) => !value)}>
                      {showAllNotes ? '收起' : `查看全部（${filteredNotes.length}）`}
                      <ChevronRight size={13} className={cx(showAllNotes && 'is-open')} />
                    </button>
                  )}
                </div>
              </div>
            )}

            {noMatches && (
              <div className="sc-empty-search" data-settings-search-empty>
                <Search size={18} strokeWidth={1.6} aria-hidden />
                <strong>没有找到匹配的设置项</strong>
                <p>试试「外观」「通知」「移动端」「快捷键」等关键词。</p>
                <button type="button" className="sc-btn sc-btn-sm" onClick={() => setQuery('')}>清空搜索</button>
              </div>
            )}
          </nav>

          <div className="sc-sidebar-bottom" aria-label="账户与进阶">
            {bottomMatches.map((item) => {
              let extra: ReactNode = null
              if (item.id === 'library-settings') {
                extra = <span className="sc-nav-badge" data-note-count>{notes.length}</span>
              } else if (item.id === 'onboarding') {
                extra = (
                  <span className="sc-nav-progress" data-onboarding-badge>
                    <ProgressRing value={onboarding.done} total={onboarding.total} size={22} stroke={2.6} />
                    <span>{onboarding.done}/{onboarding.total}</span>
                  </span>
                )
              }
              return renderNavItem(item, extra)
            })}
            {!query.trim() && (
              <div className="sc-sidebar-user">
                <Badge tone={app.isPro || effectiveAiUnlimited(app.authUser, app.me) ? 'accent' : 'neutral'}>{effectiveAiUnlimited(app.authUser, app.me) ? '内测特权 · AI 无限额度' : app.isPro ? 'Pro 会员' : '免费版'}</Badge>
                <span className="sc-sidebar-user-name">{app.authUser?.display_name ?? app.me?.user_id ?? ''}</span>
              </div>
            )}
          </div>
        </aside>

        <main className="sc-main">
          <div className="sc-mobile-bar">
            <button type="button" className="sc-mobile-menu" aria-label="打开设置导航" data-mobile-nav-toggle onClick={() => setMobileNav(true)}>
              <Menu size={19} />
            </button>
            <strong>{activeTitle}</strong>
            <button type="button" className="sc-mobile-back" aria-label="返回应用" onClick={backToApp}>
              <ArrowLeft size={17} />
            </button>
          </div>
          <div className="sc-content" data-settings-section={active}>
            <header className="sc-content-head">
              <span className="sc-eyebrow">Attention · 设置中心</span>
              <h1>{active === 'note' && selectedNote ? selectedNote.title : activeTitle}</h1>
              <p>{activeHint}</p>
            </header>
            {renderSection()}
          </div>
        </main>

        {member && (
          <Suspense fallback={null}>
            <MembershipModal
              open
              request={member}
              currentPlan={app.isPro ? 'pro' : 'free'}
              devMode={app.authDevMode}
              devCode="ATTENTION-PRO-TEST"
              onClose={() => setMember(null)}
              onRedeem={async (code) => {
                const result = await app.redeemCode(code)
                if (result.ok) {
                  await app.refreshAuth()
                  app.refreshMe()
                  window.dispatchEvent(new CustomEvent('attention:desktop-restarted'))
                  void loadBenefits()
                }
                return result
              }}
              onSeasonRedeem={async (code, seasonId) => {
                const result = await app.redeemSeason(code, seasonId)
                if (result.ok) { await app.refreshAuth(); app.refreshMe(); void loadBenefits() }
                return result
              }}
              onByokRedeem={app.redeemByok}
            />
          </Suspense>
        )}
      </div>
    </DesktopBridgeProvider>
  )
}
