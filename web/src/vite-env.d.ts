/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_LUMINA_API?: 'live' | 'mock'
  readonly VITE_LUMINA_API_BASE?: string
  readonly VITE_LUMINA_USER?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
