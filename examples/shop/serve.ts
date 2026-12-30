// Serves the shop page. API=<bunbase url> ANON_KEY=<anon key> bun shop/serve.ts
const { API = 'http://127.0.0.1:54321', ANON_KEY, PORT = '3000' } = process.env
if (!ANON_KEY) throw new Error('set ANON_KEY')
const page = Bun.file(import.meta.dir + '/web/index.html')
const s = Bun.serve({ hostname: '127.0.0.1', port: +PORT, routes: { '/': () => new Response(page), '/config.json': Response.json({ url: API, anonKey: ANON_KEY }) } })
console.log('shop on ' + s.url)
