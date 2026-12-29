import type { CSSProperties } from 'react'

export type BackgroundTheme = 'light' | 'dark'

export interface BackgroundRenderProps {
  theme: BackgroundTheme
  reducedMotion?: boolean
  opacity?: number
}

export interface BackgroundRootProps extends BackgroundRenderProps {
  className?: string
  style?: CSSProperties
}

export type SkinPageKey = 'index' | 'learn' | 'graph' | 'today' | 'review'

export type SkinPageScopes = Record<SkinPageKey, boolean>
