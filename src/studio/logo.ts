/** Bunbase's logo in the forms Studio needs, in place of Supabase's. assets/logo.svg is the original. */
export const LOGO_SVG = `<svg width="120" height="120" viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bunTop" x1="38" y1="10" x2="82" y2="62" gradientUnits="userSpaceOnUse">
      <stop stop-color="#ffd083"/><stop offset=".55" stop-color="#f9ad4f"/><stop offset="1" stop-color="#ec8a2e"/>
    </linearGradient>
    <linearGradient id="bunMid" x1="23" y1="0" x2="97" y2="0" gradientUnits="userSpaceOnUse">
      <stop stop-color="#e8842f"/><stop offset="1" stop-color="#d0651d"/>
    </linearGradient>
    <linearGradient id="bunLow" x1="23" y1="0" x2="97" y2="0" gradientUnits="userSpaceOnUse">
      <stop stop-color="#c8611f"/><stop offset="1" stop-color="#a34612"/>
    </linearGradient>
  </defs>
  <path d="M18 46C18 24 36 9 60 9s42 15 42 37A42 14 0 0 1 18 46Z" fill="url(#bunTop)"/>
  <path d="M28 36C31 24 41 17 53 15.500" stroke="#fff" stroke-opacity=".45" stroke-width="4" stroke-linecap="round"/>
  <g fill="#fff6e3">
    <path d="M0-5C2.400-3 3.300-.8 3.300 1.200A3.300 3.300 0 0 1-3.300 1.200C-3.300-.8-2.400-3 0-5Z" transform="translate(47 31) rotate(38)"/>
    <path d="M0-5C2.400-3 3.300-.8 3.300 1.200A3.300 3.300 0 0 1-3.300 1.200C-3.300-.8-2.400-3 0-5Z" transform="translate(67 23) rotate(-62)"/>
    <path d="M0-5C2.400-3 3.300-.8 3.300 1.200A3.300 3.300 0 0 1-3.300 1.200C-3.300-.8-2.400-3 0-5Z" transform="translate(82 37) rotate(-36)"/>
    <path d="M0-5C2.400-3 3.300-.8 3.300 1.200A3.300 3.300 0 0 1-3.300 1.200C-3.300-.8-2.400-3 0-5Z" transform="translate(63 43) rotate(74)"/>
  </g>
  <g stroke-width="4" stroke-linejoin="round">
    <path d="M25 62A40 12.500 0 0 0 95 62V70A35 11.500 0 0 1 25 70Z" fill="url(#bunMid)" stroke="url(#bunMid)"/>
    <path d="M25 85A40 12.500 0 0 0 95 85V93A35 11.500 0 0 1 25 93Z" fill="url(#bunLow)" stroke="url(#bunLow)"/>
  </g>
</svg>
`

/** The same at 192x192: `rsvg-convert -w 192 assets/logo.svg`, with 128 colors. */
export const LOGO_PNG = Buffer.from(
  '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',
  'base64'
)

/** The logo with the name beside it, for a light or a dark background. */
export const wordmark = (textColor: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 120" fill="none">${LOGO_SVG.slice(LOGO_SVG.indexOf('<defs>'))
    .replace('</svg>', '')
    .trim()}<text x="122" y="86" font-family="ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif" font-size="80" font-weight="600" fill="${textColor}">Bunbase</text></svg>`

/** The logo's shapes without gradients, for the PDF Studio makes of a notebook. */
export const LOGO_TOP = 'M18 46C18 24 36 9 60 9s42 15 42 37A42 14 0 0 1 18 46Z'
export const LOGO_LAYERS =
  'M23 60A42 13.5 0 0 0 97 60V70A37 13.5 0 0 1 23 70ZM23 83A42 13.5 0 0 0 97 83V93A37 13.5 0 0 1 23 93Z'

/**
 * The logo's outlines, which a short line runs around while a page loads: the bun and each layer on its own, as they do not touch.
 * Each outline is a mask that stays, over a light that moves: around for the bun, and for a layer to the right along its upper edge
 * and back along the lower one. Only transforms change, so the GPU does it alone, and it runs on smoothly while the browser is busy
 * starting the app.
 */
const LAYER_EDGES = [60, 83].flatMap((y) => [`M23 ${y + 5}V${y}A42 13.5 0 0 0 97 ${y}V${y + 5}`, `M23 ${y + 5}V${y + 10}A37 13.5 0 0 0 97 ${y + 10}V${y + 5}`])
const OUTLINES = [LOGO_TOP, ...LAYER_EDGES]
export const LOADER_PARTS = OUTLINES.length

/** The style of the loading animation: `box` holds one <i> for each outline. */
export function loaderStyle(box: string, name: string): string {
  const light = 'hsl(var(--brand-default))'
  const masks = OUTLINES.map((d, i) => {
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='10.6 7 98.8 102'><path d='${d}' fill='none' stroke='#000' stroke-width='3.3' stroke-linejoin='round'/></svg>`
    const mask = `url("data:image/svg+xml,${encodeURIComponent(svg)}") center/100% 100%`
    return `${box} i:nth-child(${i + 1}){-webkit-mask:${mask};mask:${mask}}`
  })
  return (
    `${box}{position:relative;width:60px;height:62px}${box} i{position:absolute;inset:0;overflow:hidden}` +
    // to the right: from where its head is at the left end, to where it has gone the width of the layer (78.2%) twice
    `${box} i::before{content:"";position:absolute;top:0;bottom:0;left:-37.1%;width:48%;background:linear-gradient(90deg,#0000,${light} 50%);animation:${name} 1.3s linear infinite}` +
    `@keyframes ${name}{to{transform:translateX(325.8%)}}` +
    // back: the same in a mirror, half a round later
    `${box} i:nth-child(2n+3){transform:scaleX(-1)}${box} i:nth-child(2n+3)::before{animation-delay:-.65s}` +
    // around, pressed flat like the bun, and at its left end when the others are
    `${box} i:first-child::before{left:-50%;width:200%;aspect-ratio:1;top:28%;bottom:auto;margin-top:-100%;background:conic-gradient(#0000 65%,${light} 82%);animation-name:${name}_turn;animation-delay:-.975s}` +
    `@keyframes ${name}_turn{0%{transform:scaleY(.6) rotate(0)}to{transform:scaleY(.6) rotate(1turn)}}` +
    masks.join('') +
    `@media (prefers-reduced-motion:reduce){${box} i::before{inset:0!important;width:auto!important;margin:0!important;background:${light}!important;animation:none!important}}`
  )
}
