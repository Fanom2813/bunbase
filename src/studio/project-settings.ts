/**
 * Studio's page Project Settings > General shows its forms only on Supabase's hosted service. The manager has what they need, and says so with
 * `window.bunbaseManager`: then the page has name, restart, pause and delete, which the manager answers (src/manager/server.ts), and one card more,
 * for the project's addresses, made of the page's own parts. What only that service has stays away: region, members, transfer, compliance.
 * A project that runs alone keeps the page as it is.
 */
export const ADDRESSES_MODULE = String.raw`/* Part of Bunbase, not of Supabase Studio. */
const ask = async (ref, path, method, body) => {
  const res = await fetch("/api/platform/projects/" + ref + path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || "HTTP " + res.status);
  return data;
};
export function Addresses({ ui, projectRef: ref }) {
  const { React, toast, Section, Head, HeadText, Title, Body, Card, Part, Foot, Row, Copy, Input, Button, Loading } = ui;
  const h = React.createElement;
  const [at, setAt] = React.useState();
  const [form, setForm] = React.useState({});
  const [busy, setBusy] = React.useState("");
  const show = (a) => { setAt(a); setForm({ domain: a.domain, siteUrl: a.siteUrl }); };
  const run = async (what, work) => {
    setBusy(what);
    try { await work(); } catch (e) { toast.error(e.message); }
    setBusy("");
  };
  React.useEffect(() => { if (ref) run("load", async () => show(await ask(ref, "/addresses", "GET"))); }, [ref]);
  const say = ({ ok, text }) => (ok ? toast.success(text) : toast.error(text));
  const row = (label, description, control) => h(Part, { key: label }, h(Row, { layout: "flex-row-reverse", isReactForm: false, label, description, className: "[&>div]:md:w-1/2 [&>div>div]:md:w-full" }, control));
  const field = (name, label, description, placeholder) =>
    row(label, description, h(Input, { "aria-label": label, value: form[name], placeholder, autoComplete: "off", autoCapitalize: "none", spellCheck: false, onChange: (e) => setForm({ ...form, [name]: e.target.value }) }));
  const dirty = at && (form.domain !== at.domain || form.siteUrl !== at.siteUrl);
  const save = (e) => {
    e.preventDefault();
    run("save", async () => { const { notice, ...a } = await ask(ref, "/addresses", "PATCH", form); show(a); say(notice); });
  };
  const text = "text-sm text-foreground-light";
  return h(Section, { id: "custom-domains" },
    h(Head, null, h(HeadText, null, h(Title, null, "Addresses"))),
    h(Body, null, !at ? h(Card, null, h(Part, null, h(Loading))) : h("form", { onSubmit: save }, h(Card, null,
      row("API URL", "What your app uses as the Supabase URL.", h(Copy, { copy: true, readOnly: true, size: "small", value: at.url })),
      ...at.hosts.map(({ host, url }) => h(Part, { key: host }, h("div", { className: "flex items-center justify-between gap-4" },
        h("a", { className: "text-sm break-all underline underline-offset-2", href: url + "/health", target: "_blank", rel: "noreferrer" }, url),
        h(Button, { type: "button", disabled: !!busy, loading: busy === host, onClick: () => run(host, async () => say(await ask(ref, "/addresses/check", "POST", { host }))) }, url.startsWith("https") ? "Check HTTPS" : "Check")))),
      at.hint && h(Part, null, h("p", { className: text }, at.hint, " ", h("a", { className: "text-foreground underline underline-offset-2", href: "/server" }, "Server settings"))),
      field("domain", "Custom domain", "Point it at this server first, with an A record. Leave it empty to use the address above.", "api.example.com"),
      field("siteUrl", "Your app's address", "Where links in emails, and sign-ins with Google and others, lead back to.", "https://www.example.com"),
      h(Foot, { className: "justify-end space-x-2" },
        dirty && h("p", { className: text + " mr-auto" }, "Saving restarts the project, which takes a few seconds."),
        dirty && h(Button, { type: "button", disabled: !!busy, onClick: () => show(at) }, "Cancel"),
        h(Button, { variant: "primary", type: "submit", disabled: !dirty || !!busy, loading: busy === "save" }, "Save changes"))))));
}
`

/** The names that the release gave the parts, taken from the texts beside them: `$` and the like differ in each. */
const N = '([\\w$]+)'
const J = `\\(0,[\\w$]+\\.jsxs?\\)\\(`
const GENERAL = /^assets\/general-/
const UNDER = 'window.bunbaseManager'

export const PROJECT_SETTINGS_REPLACED: { in: RegExp; from: RegExp; to: string | ((...found: any[]) => string) }[] = [
  { in: GENERAL, from: /General configuration, domains, ownership, and lifecycle/g, to: 'General configuration, domains, and lifecycle' },
  // the first card: with the form, without the region, and ours in place of the members
  { in: GENERAL, from: /return [\w$]+\?(?=\(0,[\w$]+\.jsxs\)\([\w$]+\.Fragment,\{children:\[\(0,[\w$]+\.jsxs\)\([\w$]+,\{children:\[[^`]*`General settings`)/g, to: `return ${UNDER}?` },
  {
    in: GENERAL,
    from: new RegExp(
      `,${J}${N},\\{children:${J}${N},\\{layout:\`flex-row-reverse\`,label:\`\\$\\{\\w+\\} region\`.*?${J}[\\w$]+,\\{children:${J}${N},\\{copy:!0.*?value:${N}\\.region,.*?\\}\\)\\}\\)\\}\\)\\}\\)` +
        `(,${J}${N},\\{className:\`justify-end space-x-2\`.*?${J}${N},\\{type:\`button\`.*?children:\`Save changes\`.*?),${J}[\\w$]+,\\{\\}\\)\\]\\}\\)` +
        `(:${J}${N},\\{children:\\[${J}${N},\\{children:${J}${N},\\{children:${J}${N},\\{children:\`General settings\`\\}\\)\\}\\)\\}\\),${J}${N},\\{className:\`space-y-4\`,children:\\[[^(]*${J}${N},\\{children:${J}[\\w$]+,\\{children:${J}${N},\\{\\}\\).*?${J}${N},\\{readOnly:!0,value:)`,
      'gs'
    ),
    to: (_, Part, Row, Copy, project, form, Foot, Button, alone, Section, Head, HeadText, Title, Body, Card, Loading, Input, _at, text) => {
      const React = /\(0,([\w$]+)\.useState\)/.exec(text)?.[1]
      const [, jsx] = /\(0,([\w$]+)\.jsx\)/.exec(form)!
      const toast = /([\w$]+)\.success\(`Successfully saved settings`\)/.exec(text)?.[1]
      const ui = Object.entries({ React, toast, Section, Head, HeadText, Title, Body, Card, Part, Foot, Row, Copy, Input, Button, Loading })
      return `${form},(0,${jsx}.jsx)(bunbaseAddresses,{projectRef:${project}?.ref,ui:{${ui.map(([k, v]) => `${k}:${v}`).join(',')}}})]})${alone}`
    },
  },
  { in: GENERAL, from: /^import\{/, to: 'import{Addresses as bunbaseAddresses}from"./bunbase-addresses.js";import{' },
  // below it: availability and deletion
  {
    in: GENERAL,
    from: /[\w$]+&&(\(0,[\w$]+\.jsxs\)\([\w$]+\.Fragment,\{children:\[\(0,[\w$]+\.jsx\)\([\w$]+,\{\}\)),\(0,[\w$]+\.jsx\)\([\w$]+,\{\}\)(?:,[!\w$&]*\(0,[\w$]+\.jsx\)\([\w$]+,\{\}\)){5},[\w$]+\?\(0,[\w$]+\.jsx\)\([\w$]+,\{\}\):(\(0,[\w$]+\.jsx\)\([\w$]+,\{\}\)\]\}\))/g,
    to: `${UNDER}&&$1,$2`,
  },
  // the answer comes when the project runs again, or has stopped
  { in: GENERAL, from: /[\w$]+\(\{ref:[\w$]+,status:[\w$]+\.RESTARTING\}\),([\w$]+)\.success\(`Restarting server\.\.\.`\),[\w$]+\(\{to:`\/project\/\$ref`,params:\{ref:[\w$]+\}\}\)/g, to: '$1.success(`The project runs again`)' },
  { in: GENERAL, from: /[\w$]+\(\{ref:[\w$.]+,status:[\w$]+\.PAUSING\}\),[\w$]+\.success\(`Pausing project\.\.\.`\),[\w$]+\(\{to:`\/project\/\$ref`,params:\{ref:[\w$]+\}\}\)/g, to: 'location.assign(`/`)' },
  // (its database cannot restart without it)
  { in: GENERAL, from: /([\w$]+=)[\w$]+&&[\w$]+&&![\w$]+(?=,[\w$]+=\(\)=>\{if\(![\w$]+\)return [\w$]+\.error\(`You do not have the required permissions to restart this project`)/g, to: '$1!1' },
  { in: GENERAL, from: /will not be available for a few minutes\./g, to: 'will not be available for a few seconds.' },
  { in: GENERAL, from: /There will be a few minutes of downtime\./g, to: 'Apps cannot reach it for a few seconds.' },
  { in: GENERAL, from: /(` will be unavailable while paused\. )Paused `,[\w$]+,` can be resumed for up to 1 year\. After that, backups remain available to download\.`/g, to: '$1Its data stays, and you can resume it at any time.`' },
  // the question before deleting
  {
    in: /^assets\/db-integrity-query-/,
    from: /\(0,[\w$]+\.jsx\)\(`span`,\{children:`Read the`\}\).*?children:`for prerequisites, implications, and recovery information\.`\}\)/gs,
    to: '`There is no backup.`',
  },
  { in: /^assets\/db-integrity-query-/, from: /\(0,([\w$]+)\.jsx\)\([\w$]+,\{children:\(0,[\w$]+\.jsx\)\([\w$]+,\{className:[^{}]*,children:\(0,[\w$]+\.jsx\)\([\w$]+,\{title:`Back up your database with the Supabase CLI`,children:\(0,[\w$]+\.jsx\)\([\w$]+,\{enabled:[\w$]+,showResetPassword:!1\}\)\}\)\}\)\}\)/g, to: '(0,$1.jsxs)(`div`,{className:`space-y-2 text-sm text-foreground-light`,children:[(0,$1.jsx)(`p`,{children:`To keep the data, save it first, in a folder linked to the project:`}),(0,$1.jsx)(`pre`,{className:`text-xs text-foreground`,children:`bunbase db dump -f schema.sql\nbunbase db dump --data-only -f data.sql`})]})' },
]
