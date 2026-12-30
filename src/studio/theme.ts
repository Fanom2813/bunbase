/**
 * Bunbase's orange, from its logo, in place of Supabase's green: the only place where it is set. Studio's stylesheet gets it when the pack is
 * made, and the manager's pages (src/manager/pages.ts) use that same stylesheet.
 */

/** Where Studio writes the color itself instead of a variable: charts and code. */
export const ORANGE = '#e8842f'

/**
 * Goes at the end of Studio's stylesheet, whose own values these replace. The buttons are the bun: its orange, with dark
 * brown text, as white could not be read on it. Warnings are yellower than Studio's, so that they do not look like the brand.
 */
export const THEME = `
:root{--primary-hue:55;--brand-hue-reference:55;--variables-colors-brand-primary:26deg 80% 55%;--variables-colors-brand-accent:22deg 74% 45%}
:root,:host{--color-brand-700:#f4b98a;--color-brand-800:#d0651d;--color-brand-900:${ORANGE};--color-brand-1000:#dc7626}
[data-theme=dark],.dark,[data-theme=light],.light{--primary-solid:oklch(.745 .155 60);--primary-solid-foreground:oklch(.24 .05 50);--primary-solid-hover:oklch(.79 .145 65)}
[data-theme=dark],.dark{--primary:oklch(.76 .15 60);--primary-bright:var(--primary);--warning-hue:95;--brand-default:26deg 80% 55%;--brand-600:28deg 88% 68%;--brand-500:22deg 75% 26%;--brand-400:21deg 65% 15%;--brand-300:20deg 60% 11%;--brand-200:20deg 55% 6%}
[data-theme=light],.light{--primary:oklch(.54 .135 48);--primary-bright:oklch(.68 .16 55);--warning-hue:88;--brand-default:24deg 80% 50%;--brand-600:20deg 80% 32%;--brand-500:21deg 80% 42%;--brand-400:26deg 85% 72%;--brand-300:28deg 90% 86%;--brand-200:30deg 95% 95%}
@media (min-width:80rem){.xl\\:grid-cols-7{grid-template-columns:repeat(7,minmax(0,1fr))}}
`

/** Studio's choice between light and dark, for a page that is not Studio's. In the head, so that nothing flashes. */
export const THEME_SCRIPT = `(()=>{const dark=matchMedia('(prefers-color-scheme:dark)');const set=()=>{let t;try{t=localStorage.getItem('theme')}catch{}t=t==='light'||t==='dark'||t==='classic-dark'?t.replace('classic-',''):dark.matches?'dark':'light';const r=document.documentElement;r.dataset.theme=t;r.style.colorScheme=t};set();dark.addEventListener('change',set);addEventListener('storage',set)})()`
