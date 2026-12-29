// Self-contained startup splash: inline SVG + CSS only, no scripts, no preload, no network.
// The 01-Peak five-prism mark and orbit sphere mirror web/src/components/BrandLoader.tsx.
const STOPS = [
  ['0%', '#F8BCB8'],
  ['25%', '#CABAF9'],
  ['55%', '#B8EAF7'],
  ['75%', '#D2F6DF'],
  ['90%', '#FCEDB4'],
  ['100%', '#F9CBC7'],
] as const

const STOPS_SVG = STOPS.map(([offset, color]) => `<stop offset="${offset}" stop-color="${color}"/>`).join('')

export function splashHtml(dark: boolean): string {
  const bg = dark ? '#1A1917' : '#FAF9F5'
  const ink = dark ? '#FAF9F5' : '#141413'
  const muted = dark ? '#C3B3A2' : '#736960'
  return `<!doctype html>
<html lang="zh-CN" data-theme="${dark ? 'dark' : 'light'}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Attention</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;width:100%;height:100%;background:${bg};color:${ink};overflow:hidden}
body{display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC','Segoe UI',sans-serif;user-select:none;-webkit-user-select:none}
.splash{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center}
.mark{position:relative;width:78px;aspect-ratio:300/320}
.mark svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.orbit{transform-origin:50% 50%;animation:orbit-spin 16s linear infinite;will-change:transform}
.bar{transform-box:fill-box;animation:bar-pulse 1.35s cubic-bezier(.4,0,.2,1) infinite;animation-delay:var(--d,0ms);will-change:transform}
.node{fill:${bg}}
.word{margin-top:14px;font-size:24px;font-weight:600;letter-spacing:-.03em;line-height:1.05}
.tag{font-size:10.5px;letter-spacing:.09em;line-height:1.4;color:${muted}}
@keyframes orbit-spin{to{transform:rotate(360deg)}}
@keyframes bar-pulse{0%,100%{transform:translateY(0);opacity:.86}45%{transform:translateY(-8px);opacity:1}}
@media (prefers-reduced-motion:reduce){.orbit,.bar{animation:none;opacity:1}}
</style>
</head>
<body>
<!-- 01-Peak startup splash: inline only, zero scripts or external requests. -->
<main class="splash" data-brand="01-Peak" data-brand-loader="splash" role="status" aria-label="正在启动 Attention">
  <div class="mark">
    <svg class="orbit" viewBox="0 0 300 320" fill="none" aria-hidden="true">
      <path d="M52.4 257.6A138 138 0 1 1 247.6 257.6" stroke="${ink}" stroke-width="5.4" stroke-linecap="round"/>
      <circle cx="150" cy="160" r="128" stroke="${ink}" stroke-width="1.4" stroke-dasharray="1.5 6.5" opacity=".5"/>
      <circle cx="150" cy="160" r="121" stroke="${ink}" stroke-width="1.2" opacity=".28"/>
      <ellipse cx="150" cy="160" rx="137" ry="52" stroke="${ink}" stroke-width="1.3" opacity=".42" transform="rotate(-24 150 160)"/>
      <ellipse cx="150" cy="160" rx="137" ry="46" stroke="${ink}" stroke-width="1.1" opacity=".34" transform="rotate(38 150 160)"/>
      <ellipse cx="150" cy="160" rx="56" ry="137" stroke="${ink}" stroke-width="1.2" opacity=".36" transform="rotate(14 150 160)"/>
      <circle cx="86" cy="232" r="4.4" fill="${ink}" opacity=".72"/>
      <circle class="node" cx="226" cy="103" r="7.6" stroke="${ink}" stroke-width="2"/>
    </svg>
    <svg viewBox="0 0 300 320" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="splash-left" x1="42" y1="254" x2="85" y2="201" gradientUnits="userSpaceOnUse">${STOPS_SVG}</linearGradient>
        <linearGradient id="splash-high" x1="85" y1="177" x2="135" y2="97" gradientUnits="userSpaceOnUse">${STOPS_SVG}</linearGradient>
      </defs>
      <g transform="translate(49.65 52)">
        <g class="bar" style="--d:240ms"><path fill="${ink}" fill-rule="evenodd" d="M0 136L28.7 112.6V203.6L0 227Z"/></g>
        <g class="bar" style="--d:120ms"><path fill="url(#splash-left)" fill-rule="evenodd" d="M43 213V258.6L71.7 235.3V187Z"/><path fill="${ink}" fill-rule="evenodd" d="M43 79.65L71.7 56.2V191.5L43 215.2Z"/></g>
        <g class="bar" style="--d:0ms"><path fill="url(#splash-high)" fill-rule="evenodd" d="M86 114V183.1L114.8 159.65V91Z"/><path fill="${ink}" fill-rule="evenodd" d="M86 23.6L114.8 0V93.8L86 117.25Z"/></g>
        <g class="bar" style="--d:120ms"><path fill="${ink}" fill-rule="evenodd" d="M129 56.25L157.7 79.6V258.6L129 235.2Z"/></g>
        <g class="bar" style="--d:240ms"><path fill="${ink}" fill-rule="evenodd" d="M172 112.6L200.7 136V227L172 203.6Z"/></g>
      </g>
    </svg>
  </div>
  <div class="word">attention</div>
  <div class="tag">attention is all we need</div>
</main>
</body>
</html>`
}
