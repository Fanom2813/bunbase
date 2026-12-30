/**
 * Studio's Connect panel for Bunbase: a module of our own beside Studio's (it takes React and the code block from them),
 * and the places in Studio that use it. What it shows comes from `GET /platform/projects/<ref>/connect`.
 */

/** The names in Studio's chunks are those of the release that release.ts pins; a build fails when one has moved. */
export const CONNECT_MODULE = String.raw`/* Part of Bunbase, not of Supabase Studio. */
import { a as interop } from "./rolldown-runtime-BWaJ3C7D.js";
import { Ta as loadReact } from "./lucide-react-DCr-W_8N.js";
import { n as loadJsx } from "./react-vendor-DJjGT7FT.js";
import { n as CodeBlock } from "./CodeBlock-BHtixDvW.js";
import { t as useMcpUrl } from "./useMcpUrl-BuHN21fF.js";
import { setPassword } from "./ConnectionString.utils-DTm9xbyj.js";
const React = interop(loadReact(), 1), { jsx, jsxs } = loadJsx();
const PLACEHOLDER = "[YOUR-DATABASE-PASSWORD]";

let known, asked;
function ask() {
  const ref = /\/project\/([^/?]+)/.exec(location.pathname)?.[1] ?? "default";
  return (asked ??= fetch("/api/platform/projects/" + ref + "/connect")
    .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
    .then((data) => {
      known = data;
      if (data.database) setPassword(data.database.password);
      return data;
    })
    .catch(() => { asked = undefined; }));
}
function useConnection() {
  const [data, set] = React.useState(known);
  React.useEffect(() => { let on = true; ask().then((d) => on && d && set(d)); return () => { on = false; }; }, []);
  return data;
}
/** Studio's connection strings, with the password in its place. */
export function useStrings(strings) {
  const password = useConnection()?.database?.password;
  return React.useMemo(
    () => password ? Object.fromEntries(Object.entries(strings).map(([k, v]) => [k, typeof v === "string" ? v.replaceAll(PLACEHOLDER, password) : v])) : strings,
    [strings, password]
  );
}

const Code = ({ value, language = "bash" }) => jsx(CodeBlock, { className: "[&_code]:text-foreground", value, hideLineNumbers: true, language, children: value });
const Text = ({ children }) => jsx("p", { className: "text-sm text-foreground-lighter", children });
const Stack = ({ children }) => jsx("div", { className: "flex flex-col gap-3", children: children.filter(Boolean).map((c, i) => jsx("div", { children: c }, i)) });

export const Icon = () => jsxs("svg", { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true,
  children: [jsx("path", { d: "m4 17 6-6-6-6" }), jsx("path", { d: "M12 19h8" })] });

export function Tunnel() {
  const port = useConnection()?.database?.port;
  if (!port) return null;
  return jsx(Stack, { children: [
    jsx(Text, { children: "The database listens only on the computer Bunbase runs on. From another one, keep this open while you use it, with your own login for that server:" }),
    jsx(Code, { value: "ssh -N -L " + port + ":127.0.0.1:" + port + " user@your-server" }),
  ] });
}

export const Link = ({ projectKeys }) => jsx(Code, { value: "bunbase link " + (projectKeys.apiUrl ?? location.origin) });
export function Token() {
  const data = useConnection();
  return jsx(Stack, { children: [
    jsx("div", { "data-connect-prompt-ignore": true, children: jsx(Code, { value: data?.token ?? "..." }) }),
    jsx(Text, { children: "Treat it like a password: whoever has it can change the database and the functions. It is kept in .bunbase/access-token on the server; delete that file to make a new one." }),
  ] });
}
export const Commands = () => jsx(Code, { value: [
  "# bring the project's settings, schema and functions here",
  "bunbase pull",
  "",
  "# change supabase/config.toml, then send it to the project",
  "bunbase config push",
  "",
  "# write a change, then run it on the project",
  "bunbase migration new add_todos",
  "bunbase db push",
  "",
  "# TypeScript types of the project",
  "bunbase gen types --linked > database.types.ts",
  "",
  "# send supabase/functions to the project",
  "bunbase functions deploy",
  "bunbase secrets set MY_KEY=value",
].join("\n") });
/** What the home page gives to a coding assistant. Nothing in it is secret. */
export const prompt = ({ project: p }) => [
  "Help me connect my app to my Bunbase project" + (p.name ? ' "' + p.name + '"' : "") + ". Bunbase is a backend on my own server that works like Supabase: apps use Supabase's client libraries with it. Before you create anything or change my files, tell me your plan and wait for my go-ahead.",
  "",
  "My project (none of this is secret):",
  p.apiUrl && "- SUPABASE_URL: " + p.apiUrl,
  p.publishableKey && "- SUPABASE_PUBLISHABLE_KEY: " + p.publishableKey,
  p.jwksUrl && "- SUPABASE_JWKS_URL, for checking user tokens on a server: " + p.jwksUrl,
  "",
  "Never ask me to paste a secret into chat. If you need one, tell me which, and ask me to put it into my env file myself. Studio shows them under Connect.",
  "",
  "Do the following:",
  "1. Look at my workspace, and ask me only what it does not tell you: what I want to build, and with which framework if there is no app yet.",
  "2. Check that the bunbase command is there (bunbase --version). If not, install it from https://github.com/Fanom2813/bunbase as its README says. Do not use the npm package called bunbase: it is something else.",
  "3. Ask me to run this in my own terminal, as it may ask for my access token. It makes the supabase/ folder if there is none: bunbase link " + (p.apiUrl ?? "<address>"),
  "4. Run bunbase db pull, so that the project's schema is in supabase/migrations.",
  "5. Connect my app with the client library for its framework. Put the values above into my env file under the names the framework expects, and make sure git ignores that file.",
  "6. Check the connection by reading a row from my app. Tell me what you changed, and how to run the app.",
  "",
  "As we build, keep every change in my code. Do not use the Supabase CLI: these commands take its place.",
  "- Database: bunbase migration new <name>, write the SQL, then bunbase db push --dry-run. Tell me what will change and wait for my OK before bunbase db push --yes. Turn on row level security for new tables.",
  "- Settings (sign-in, email, storage buckets, API): edit supabase/config.toml, which explains each one, then bunbase config diff. Tell me what will change and wait for my OK before bunbase config push --yes, as the project starts again. If I changed something in Studio, bunbase config pull brings it here. Never write a secret into that file: use env(NAME).",
  "- Types: bunbase gen types --linked > database.types.ts",
  "- Edge functions: bunbase functions new <name>, then, after my OK, bunbase functions deploy <name>. They run on Bun.",
].filter((l) => l !== undefined && l !== null && l !== false).join("\n");
export const Install = () => jsx(Code, { value: "git clone https://github.com/Fanom2813/bunbase\ncd bunbase\nbun install && bun run build && bun link" });

const json = (value) => JSON.stringify(value, null, 2);
const quoted = (url) => JSON.stringify(url);
/** How each assistant is told of a server with a header. Settings of the user, not of the project: a token must not end up in git. */
export const clients = {
  "claude-code": (url, auth) => ({ command: "claude mcp add --transport http bunbase " + quoted(url) + ' --header "Authorization: ' + auth + '"' }),
  codex: (url, auth) => ({ file: "~/.codex/config.toml", language: "toml", text: "[mcp_servers.bunbase]\nurl = " + quoted(url) + '\nhttp_headers = { "Authorization" = ' + quoted(auth) + " }" }),
  cursor: (url, auth) => ({ file: "~/.cursor/mcp.json", language: "json", text: json({ mcpServers: { bunbase: { url, headers: { Authorization: auth } } } }) }),
  vscode: (url, auth) => ({ file: "mcp.json (command: MCP: Open User Configuration)", language: "json", text: json({ servers: { bunbase: { type: "http", url, headers: { Authorization: auth } } } }) }),
  "gemini-cli": (url, auth) => ({ file: "~/.gemini/settings.json", language: "json", text: json({ mcpServers: { bunbase: { httpUrl: url, headers: { Authorization: auth } } } }) }),
  "copilot-cli": (url, auth) => ({ file: "~/.copilot/mcp-config.json", language: "json", text: json({ mcpServers: { bunbase: { type: "http", url, headers: { Authorization: auth }, tools: ["*"] } } }) }),
  opencode: (url, auth) => ({ command: "opencode mcp add bunbase --global --url " + quoted(url) + ' --header "Authorization=' + auth + '"' }),
};
export function Mcp({ state, projectKeys }) {
  const url = useMcpUrl(state, projectKeys), data = useConnection();
  const how = (clients[state.mcpClient] ?? clients["claude-code"])(url, "Bearer " + (data?.token ?? "..."));
  return jsx(Stack, { children: [
    jsx(Text, { children: how.command ? "Run this in the folder of your app:" : "Add this to " + how.file + ":" }),
    jsx(Code, { value: how.command ?? how.text, language: how.language }),
    jsx(Text, { children: "It contains the access token of this project, so keep it out of git. Any other client that takes an address and a header works too." }),
  ] });
}
`

const PANEL = /^assets\/DefaultLayout-.*\.js$/
const step = (id: string, title: string, description: string, content: string, optional = false) =>
  `{id:\`${id}\`,title:\`${title}\`,description:\`${description}\`,content:\`bunbase/${content}\`${optional ? ',optional:!0' : ''}}`
const CLI_STEPS = [
  step('cli-link', 'Link your folder', 'Run this in the folder of your app. The commands are those of the Supabase CLI, with bunbase in place of supabase.', 'link'),
  step('cli-token', 'Access token', 'Paste this when link asks for it. For a project on this same computer it does not ask.', 'token'),
  step('cli-commands', 'Work on your project', 'Everything below now goes to this project.', 'commands'),
  step('cli-install', 'No bunbase command there yet?', 'Install it once on each computer you work on. It needs git and Bun.', 'install', true),
].join()

/** Applied as release.ts applies its own: each must match something. */
export const CONNECT_REPLACED: { in: RegExp; from: RegExp; to: string }[] = [
  { in: PANEL, from: /var Ba=\{\};Ba=Object\.assign\(\{/g, to:
    'import*as BB from"./bunbase-connect.js";var Ba={};Ba=Object.assign({' +
    ['link:Link', 'token:Token', 'commands:Commands', 'install:Install', 'mcp:Mcp'].map((s) => s.split(':')).map(([path, name]) => `"./content/bunbase/${path}/content.tsx":()=>Promise.resolve({default:BB.${name}}),`).join('') },
  { in: PANEL, from: /Choose how you want to use Supabase/g, to: 'Choose how you want to connect' },
  // the CLI, first
  { in: PANEL, from: /Q=\{modes:\[/g, to: 'Q={modes:[{id:`cli`,label:`CLI`,description:`Link a folder`,fields:[]},' },
  { in: PANEL, from: /steps:\{mode:\{framework:/g, to: `steps:{mode:{cli:[${CLI_STEPS}],framework:` },
  { in: PANEL, from: /Sa=\{framework:/g, to: 'Sa={cli:(0,J.jsx)(BB.Icon,{}),framework:' },
  { in: /^assets\/useAvailableConnectModes-/, from: /\{id:`framework`,enabled:e\|\|t\}/g, to: '{id:`cli`,enabled:!0},$&' },
  { in: /^assets\/index-.*\.js$/, from: /\[`framework`,`direct`,`orm`,`mcp`,`server`,`warehouse`\]/g, to: '[`cli`,`framework`,`direct`,`orm`,`mcp`,`server`,`warehouse`]' },
  { in: /^assets\/_ref-/, from: /gi=\[\{id:`framework`,/g, to: 'gi=[{id:`cli`,mode:`cli`,heading:`CLI`,subheading:`Link a folder`,icon:(0,Z.jsx)(BBIcon,{})},{id:`framework`,' },
  { in: /^assets\/_ref-/, from: /var Y=|var q=e\(g\(\),1\)/g, to: 'import{Icon as BBIcon,prompt as BBPrompt}from"./bunbase-connect.js";$&' },
  { in: /^assets\/_ref-/, from: /h=Jr\(\{project:/g, to: 'h=BBPrompt({project:' },
  { in: /^assets\/_ref-/, from: /xl:grid-cols-6 divide-y/g, to: 'xl:grid-cols-7 divide-y' },
  // one PostgreSQL, reached directly: what Studio has for a project of the CLI. No poolers.
  { in: PANEL, from: /o=Jt\(\),s=jt\(\),c=za\(o\)/g, to: 'o={isCli:!0,isSelfHosted:!1,isPlatform:!1},s=jt(),c=BB.useStrings(za(o))' },
  { in: PANEL, from: /a=Jt\(\),\[o,s\]=(?=\(0,q\.useState\)\(\(\)=>\{let t=to\()/g, to: 'a={isCli:!0,isSelfHosted:!1,isPlatform:!1},[o,s]=' },
  { in: /^assets\/useAvailableConnectModes-/, from: /\{id:`direct`,enabled:!0\}/g, to: '{id:`direct`,enabled:a}' },
  { in: /^assets\/ConnectionString\.utils-/, from: /export\{/g, to: 'export function setPassword(e){t=e}export{' },
  { in: /^assets\/ConnectionString\.utils-/, from: /`psql -h \$\{e\.host\}[^`]*`/g, to: '`psql "postgresql://${e.user}:${t}@${e.host}:${e.port}/${e.database}"`' },
  { in: /^assets\/ConnectionString\.utils-/, from: /;SSL Mode=Require;Trust Server Certificate=true/g, to: '' },
  { in: /^assets\/ConnectionString\.utils-/, from: /\{key:`user`,value:e\.user\}/g, to: '$&,{key:`password`,value:t}' },
  { in: /^assets\/PasswordEncodingNote-/, from: /o=\(\)=>\(0,i\.jsxs\)\(`p`,.*?\}\);export\{/gs, to: 'o=()=>(0,i.jsx)(Tunnel,{});import{Tunnel}from"./bunbase-connect.js";export{' },
  { in: PANEL, from: /Set up your ORM configuration\./g, to: 'The address works on the computer Bunbase runs on. From another one, open the SSH tunnel shown under Direct first.' },
  // these files are for Prisma 6 (7 and 8 are set up otherwise), which reads .env; Drizzle's need the driver
  { in: /^assets\/content-/, from: /`npm install prisma --save-dev`,`npx prisma init`/g, to: '`npm install prisma@6 --save-dev`,`npx prisma init`' },
  { in: /^assets\/content-/, from: /`npm install drizzle-orm`/g, to: '`npm install drizzle-orm postgres`' },
  { in: /^assets\/content-/, from: /`\.env\.local`(?=,language:`bash`,code:s\(\{connectionStringPooler)/g, to: '`.env`' },
  // nobody sets a password for the database: Bunbase made one, and shows it
  { in: /^assets\/ExportDialog-/, from: /You will be prompted for your database password, and the output file/g, to: 'It asks for the password of the database, which is shown under Connect > Direct. The output file' },
  // assistants: with a token instead of a login, and only those known to send one
  { in: PANEL, from: /mcp:\{mcpClient:\{codex:.*?DEFAULT:\[Ui,Z\]\}\}/g, to: 'mcp:[Ui]' },
  { in: PANEL, from: /content:`steps\/mcp\/cursor`/g, to: 'content:`bunbase/mcp`' },
  { in: PANEL, from: /return wi\.map\(/g, to: 'return wi.filter(e=>BB.clients[e.key]).map(' },
  { in: PANEL, from: /Which MCP tools to include\. Storage is off by default to keep tool counts manageable\./g, to: 'Which tools the assistant gets.' },
  { in: /^assets\/clients\.data-/, from: /\[`docs`,`database`,`development`,`debugging`\]/g, to: '[`database`,`development`,`debugging`]' },
  // instructions for agents that lead to Supabase's own service
  { in: PANEL, from: /(?<=\[[A-Z]i|\[X|,[A-Z]i),Z\]/g, to: ']' },
  { in: PANEL, from: /DEFAULT:\[Z\]/g, to: 'DEFAULT:[]' },
  // the same commands on other pages
  { in: /^assets\/migrations-/, from: /command:`supabase link --project-ref \$\{e\}`/g, to: 'command:`bunbase link <address>`' },
  { in: /^assets\/migrations-/, from: /children:`supabase`\}\),` link --project-ref `,e\]/g, to: 'children:`bunbase`}),` link <address>`]' },
  { in: /^assets\/migrations-/, from: /Link your project(?=`)/g, to: 'Link your project (the address is under Connect > CLI)' },
  { in: /^assets\/migrations-/, from: /using the Supabase CLI/g, to: 'with the bunbase command' },
  { in: /^assets\/(functions|EdgeFunctionDetails|migrations)/, from: /(command:`)supabase (?=migration new|db push|functions (new|deploy))/g, to: '$1bunbase ' },
  { in: /^assets\/(functions|EdgeFunctionDetails|migrations)/, from: /children:`supabase`(?=\}\),` (migration new|db push|functions (new|deploy)))/g, to: 'children:`bunbase`' },
  { in: /^assets\/functions-/, from: /(?<=functions deploy hello-world) --project-ref (\$\{c\}`|`,c)/g, to: '`' },
  {
    in: /^assets\/functions-/,
    from: /\[`Place each function at `,\(0,Z\.jsx\)\(`code`,\{children:`volumes.*?` service to pick up changes\.`\]/g,
    to: '[`Link your folder (Connect > CLI), write a function with `,(0,Z.jsx)(`code`,{children:`bunbase functions new <name>`}),` and send it here with `,(0,Z.jsx)(`code`,{children:`bunbase functions deploy`}),`.`]',
  },
  { in: /^assets\/DocsTab-/, from: /npx supabase gen types typescript --project-id "\$\{e\}" --schema public/g, to: 'bunbase gen types --linked' },
  { in: /^assets\/DocsTab-/, from: /npx supabase login/g, to: 'bunbase link <address>' },
]
