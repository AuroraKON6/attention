import type { BackgroundTheme } from './types'

/** Soft CSS gradients shown behind the canvas and whenever WebGL2 is unavailable. */
export const FALLBACK_GRADIENTS: Record<string, Record<BackgroundTheme, string>> = {
  'quantum-glitch': {
    light: 'radial-gradient(70% 60% at 18% 16%, #f6e3cf 0%, transparent 65%), radial-gradient(60% 55% at 84% 80%, #cfe2dd 0%, transparent 68%), linear-gradient(150deg, #faf9f5 0%, #f3ece1 55%, #e9dfd1 100%)',
    dark: 'radial-gradient(70% 60% at 18% 16%, rgba(224, 139, 108, 0.32) 0%, transparent 65%), radial-gradient(60% 55% at 84% 80%, rgba(82, 152, 141, 0.28) 0%, transparent 68%), linear-gradient(150deg, #1a1917 0%, #221d19 55%, #1b1f1e 100%)',
  },
  'faulty-terminal': {
    light: 'radial-gradient(75% 65% at 50% 45%, #f1e2d0 0%, transparent 64%), repeating-linear-gradient(0deg, rgba(150, 92, 64, 0.06) 0 1px, transparent 1px 4px), linear-gradient(160deg, #faf9f5 0%, #efe6d8 100%)',
    dark: 'radial-gradient(75% 65% at 50% 45%, rgba(224, 139, 108, 0.22) 0%, transparent 64%), repeating-linear-gradient(0deg, rgba(242, 195, 139, 0.05) 0 1px, transparent 1px 4px), linear-gradient(160deg, #1a1917 0%, #171918 100%)',
  },
  'gravity-dots': {
    light: 'radial-gradient(48% 42% at 30% 34%, rgba(201, 126, 90, 0.42) 0%, transparent 70%), radial-gradient(50% 46% at 74% 66%, rgba(111, 152, 146, 0.42) 0%, transparent 72%), linear-gradient(145deg, #faf9f5 0%, #f1e9dd 100%)',
    dark: 'radial-gradient(48% 42% at 30% 34%, rgba(124, 104, 232, 0.45) 0%, transparent 70%), radial-gradient(50% 46% at 74% 66%, rgba(224, 139, 108, 0.42) 0%, transparent 72%), linear-gradient(145deg, #1a1917 0%, #1e1a24 100%)',
  },
  'gravity-contour': {
    light: 'radial-gradient(62% 52% at 50% 58%, rgba(182, 107, 78, 0.28) 0%, transparent 68%), repeating-radial-gradient(circle at 50% 62%, rgba(125, 90, 68, 0.12) 0 2px, transparent 2px 18px), linear-gradient(160deg, #faf9f5 0%, #f2eadf 100%)',
    dark: 'radial-gradient(62% 52% at 50% 58%, rgba(224, 139, 108, 0.32) 0%, transparent 68%), repeating-radial-gradient(circle at 50% 62%, rgba(242, 195, 139, 0.09) 0 2px, transparent 2px 18px), linear-gradient(160deg, #1a1917 0%, #201a17 100%)',
  },
  'aurora-waves': {
    light: 'radial-gradient(70% 55% at 24% 62%, rgba(201, 123, 88, 0.32) 0%, transparent 68%), radial-gradient(65% 50% at 78% 36%, rgba(108, 143, 139, 0.34) 0%, transparent 70%), linear-gradient(150deg, #faf9f5 0%, #f4eadc 100%)',
    dark: 'radial-gradient(70% 55% at 24% 62%, rgba(224, 139, 108, 0.36) 0%, transparent 68%), radial-gradient(65% 50% at 78% 36%, rgba(76, 70, 180, 0.42) 0%, transparent 70%), linear-gradient(150deg, #1a1917 0%, #181923 100%)',
  },
  'ghost-fibers': {
    light: 'radial-gradient(55% 48% at 42% 46%, rgba(201, 113, 79, 0.34) 0%, transparent 68%), radial-gradient(50% 45% at 72% 60%, rgba(217, 160, 111, 0.34) 0%, transparent 70%), linear-gradient(145deg, #faf9f5 0%, #f0e7da 100%)',
    dark: 'radial-gradient(55% 48% at 42% 46%, rgba(139, 124, 240, 0.42) 0%, transparent 68%), radial-gradient(50% 45% at 72% 60%, rgba(224, 139, 108, 0.32) 0%, transparent 70%), linear-gradient(145deg, #1a1917 0%, #1b1824 100%)',
  },
  'dimension-waves': {
    light: 'radial-gradient(58% 50% at 50% 54%, rgba(214, 158, 107, 0.36) 0%, transparent 68%), radial-gradient(48% 42% at 74% 28%, rgba(107, 146, 140, 0.34) 0%, transparent 70%), linear-gradient(160deg, #faf9f5 0%, #f2e9dc 100%)',
    dark: 'radial-gradient(58% 50% at 50% 54%, rgba(224, 139, 108, 0.36) 0%, transparent 68%), radial-gradient(48% 42% at 74% 28%, rgba(139, 124, 240, 0.34) 0%, transparent 70%), linear-gradient(160deg, #1a1917 0%, #1b1a21 100%)',
  },
  'harmonic-waves': {
    light: 'repeating-radial-gradient(circle at 46% 52%, rgba(168, 94, 67, 0.12) 0 2px, transparent 2px 14px), radial-gradient(60% 55% at 46% 52%, rgba(217, 160, 102, 0.32) 0%, transparent 68%), linear-gradient(155deg, #faf9f5 0%, #f1e8dc 100%)',
    dark: 'repeating-radial-gradient(circle at 46% 52%, rgba(242, 211, 179, 0.08) 0 2px, transparent 2px 14px), radial-gradient(60% 55% at 46% 52%, rgba(224, 139, 108, 0.34) 0%, transparent 68%), linear-gradient(155deg, #1a1917 0%, #201b18 100%)',
  },
  'hyper-slats': {
    light: 'repeating-linear-gradient(90deg, rgba(182, 116, 85, 0.16) 0 9px, transparent 9px 16px), radial-gradient(58% 52% at 52% 50%, rgba(217, 160, 102, 0.34) 0%, transparent 68%), linear-gradient(160deg, #faf9f5 0%, #f2e9dd 100%)',
    dark: 'repeating-linear-gradient(90deg, rgba(199, 166, 255, 0.13) 0 9px, transparent 9px 16px), radial-gradient(58% 52% at 52% 50%, rgba(224, 139, 108, 0.34) 0%, transparent 68%), linear-gradient(160deg, #1a1917 0%, #1c1922 100%)',
  },
  'nebula-ascii': {
    light: 'radial-gradient(62% 55% at 50% 60%, rgba(211, 154, 98, 0.34) 0%, transparent 68%), radial-gradient(52% 45% at 30% 28%, rgba(107, 146, 140, 0.34) 0%, transparent 70%), linear-gradient(150deg, #faf9f5 0%, #f1e8db 100%)',
    dark: 'radial-gradient(62% 55% at 50% 60%, rgba(224, 139, 108, 0.36) 0%, transparent 68%), radial-gradient(52% 45% at 30% 28%, rgba(74, 91, 184, 0.42) 0%, transparent 70%), linear-gradient(150deg, #1a1917 0%, #181a22 100%)',
  },
}

export function fallbackGradient(id: string, theme: BackgroundTheme): string {
  const entry = FALLBACK_GRADIENTS[id]
  if (entry) return entry[theme]
  return theme === 'light'
    ? 'linear-gradient(160deg, #faf9f5 0%, #f1e8dc 100%)'
    : 'linear-gradient(160deg, #1a1917 0%, #211d19 100%)'
}
