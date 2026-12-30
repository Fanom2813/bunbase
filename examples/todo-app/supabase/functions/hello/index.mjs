// An edge function is plain Bun code: export a fetch handler
export default {
  async fetch(req) {
    const { name = 'world' } = await req.json().catch(() => ({}))
    return Response.json({ message: `Hello ${name}!` })
  },
}
