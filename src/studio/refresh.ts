/**
 * An open Studio shows new settings by itself: `bunbase config push` starts the project again, and a page that notices another start
 * asks again for what it shows. Without this it keeps what it loaded before.
 */
export const REFRESH_MODULE = String.raw`/* Part of Bunbase, not of Supabase Studio. */
const known = {};
let client, typedAt;
async function check() {
  const ref = /\/project\/([^/?]+)/.exec(location.pathname)?.[1];
  if (!ref || document.hidden) return;
  const res = await fetch("/api/platform/projects/" + ref + "/started").catch(() => null);
  const started = res?.ok && (await res.json().catch(() => null))?.started;
  if (!started) return;
  if (known[ref] && known[ref] !== started) {
    // A form takes its values once, when they have loaded. So on pages of settings they load anew, but not under somebody who is typing.
    const isForm = /\/(settings|integrations|auth|storage)(\/|$)/.test(location.pathname) && typedAt !== location.pathname;
    if (isForm) client.resetQueries();
    else client.invalidateQueries();
  }
  known[ref] = started;
}
export function watch(queries) {
  if (!client) {
    setInterval(check, 5000);
    addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    addEventListener("input", () => { typedAt = location.pathname; }, true);
    check();
  }
  client = queries;
}
`

/** Applied as release.ts applies its own. This is where Studio's store of what it loaded (TanStack Query) begins to be used. */
export const REFRESH_REPLACED: { in: RegExp; from: RegExp; to: string }[] = [
  { in: /^assets\/.*\.js$/, from: /\bmount\(\)\{(?=this\.#\w+\+\+,this\.#\w+===1&&\(this\.#\w+=[\w$]+\.subscribe\(async)/g, to: '$&import("./bunbase-refresh.js").then(m=>m.watch(this));' },
]
