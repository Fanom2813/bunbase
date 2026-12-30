/**
 * Bunbase's green in place of Supabase's: the only place where it is set. Studio's stylesheet gets it when the pack is
 * made, and the manager's pages (src/manager/pages.ts) use that same stylesheet.
 */

/** Where Studio writes the color itself instead of a variable: charts and code. */
export const GREEN = '#22a06b'

/** Goes at the end of Studio's stylesheet, whose own values these replace. */
export const THEME = `
:root{--primary-hue:159;--brand-hue-reference:159;--variables-colors-brand-primary:155deg 65% 38%;--variables-colors-brand-accent:155deg 70% 32%}
:root,:host{--color-brand-700:#7cc7a3;--color-brand-800:${GREEN};--color-brand-900:#2bb079;--color-brand-1000:#259a6a}
[data-theme=dark],.dark{--primary:oklch(.68 .135 var(--primary-hue));--primary-bright:var(--primary);--primary-solid:oklch(.528 .117 var(--primary-hue));--brand-default:155deg 65% 38%;--brand-600:155deg 48% 62%;--brand-500:155deg 79% 20%;--brand-400:155deg 75% 12%;--brand-300:155deg 70% 9%;--brand-200:158deg 65% 5%}
[data-theme=light],.light{--primary:oklch(.513 .114 var(--primary-hue));--primary-bright:oklch(.587 .13 var(--primary-hue));--brand-default:155deg 65% 38%;--brand-600:156deg 79% 23%;--brand-500:156deg 79% 29%;--brand-400:154deg 42% 68%;--brand-300:153deg 45% 83%;--brand-200:152deg 48% 93%}
`

/** Studio's choice between light and dark, for a page that is not Studio's. In the head, so that nothing flashes. */
export const THEME_SCRIPT = `(()=>{const dark=matchMedia('(prefers-color-scheme:dark)');const set=()=>{let t;try{t=localStorage.getItem('theme')}catch{}t=t==='light'||t==='dark'||t==='classic-dark'?t.replace('classic-',''):dark.matches?'dark':'light';const r=document.documentElement;r.dataset.theme=t;r.style.colorScheme=t};set();dark.addEventListener('change',set);addEventListener('storage',set)})()`
