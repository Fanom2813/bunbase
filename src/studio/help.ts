/**
 * Where Studio sends somebody who needs help. Supabase's status page, support form and community are about its hosted service and
 * can do nothing for a Bunbase server, so those go, and "Contact support" leads to Bunbase's issues. Its documentation stays: it
 * describes the same APIs.
 */
const ISSUES = 'https://github.com/Fanom2813/bunbase/issues'

export const HELP_REPLACED: { in: RegExp; from: RegExp; to: string }[] = [
  // the Help panel: the dot that tells how Supabase's servers do, and its Discord
  { in: /^assets\/HelpPanel-/, from: /children:\[\(0,[\w$]+\.jsx\)\([\w$]+,\{\}\),(?=\(0,[\w$]+\.jsx\)\([\w$]+,\{variant:`text`,className:`w-7 h-7`)/g, to: 'children:[' },
  { in: /^assets\/HelpPanel-/, from: /,\(0,[\w$]+\.jsxs\)\(`div`,\{className:`flex flex-col gap-4 border-t pt-5`.*?`Join us on Discord`\}\)\}\)\]\}\)\}\)\}\)\]\}\)/gs, to: '' },
  // its entries
  { in: /^assets\/help-panel-state-/, from: /\[`assistant`,`docs`,`troubleshooting`,`discord`,`status`,`support`\]/g, to: '[`assistant`,`docs`,`support`]' },
  { in: /^assets\/help-panel-state-/, from: /([\w$]+)===`status`\|\|\1===`support`\?[\w$]+:!0/g, to: '!0' },
  { in: /^assets\/.*\.js$/, from: /\bSupabase Assistant\b/g, to: 'Assistant' },
  { in: /^assets\/help-panel-state-/, from: /`Browse guides, references, and product documentation\.`/g, to: '`Supabase\'s guides and references, which describe the same APIs.`' },
  {
    in: /^assets\/help-panel-state-/,
    from: /title:`Contact support`,description:`[^`]*`,onClick:[\w$]+/g,
    to: `title:\`Report a problem\`,description:\`Tell us on GitHub what does not work in Bunbase.\`,href:\`${ISSUES}\``,
  },
  // the search box (⌘K)
  {
    in: /^assets\/CommandMenu-/,
    from: /\{id:`system-status`.*?\},\{id:`discord-community`.*?\},\{id:`support-team`,name:`Contact support`,value:`Support: Contact support`,route:`[^`]*`/gs,
    to: `{id:\`support-team\`,name:\`Report a problem\`,value:\`Support: Report a problem, Contact support\`,route:\`${ISSUES}\``,
  },
  // the form that errors link to with "Contact support"
  { in: /^assets\/new-/, from: /^[\s\S]*Check the Supabase status page[\s\S]*$/, to: `var c=()=>(location.replace(\`${ISSUES}\`),null);export{c as component};` },
  { in: /^assets\/.*\.js$/, from: /https:\/\/supabase\.com\/dashboard\/support\/new/g, to: ISSUES },
  // when the metrics of the Observability page do not load
  {
    in: /^assets\/observability-/,
    from: /children:\[`Check the`,` `,\(0,[\w$]+\.jsx\)\([\w$]+,\{href:`https:\/\/status\.supabase\.com\/`,children:`Supabase status page`\}\),` for service updates\.`\]/g,
    to: 'children:[`Check that the database is running: the Postgres logs say what is wrong.`]',
  },
]
