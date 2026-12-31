import { expect, it } from 'bun:test'
import { parseQueryParams } from '../src/rest/postgrest/query.js'

it('parses plain fields the same as quoted identifiers', () => {
  const parse = (raw: string) => {
    const { select, filters, order, ranges } = parseQueryParams(raw, false)
    return { select, filters, order, ranges }
  }
  expect(parse('select=id,count,a_$2&order=id&id=eq.3&limit=1')).toEqual(
    parse('select="id","count","a_$2"&order="id"&"id"=eq.3&limit=1')
  )
})

it('keeps compound expressions and malformed lists on the full grammar', () => {
  const q = parseQueryParams('select=id,name:title,author(id)&order=id.desc&author.id=eq.2', false)
  expect(q.select.map(s => s.kind)).toEqual(['field', 'field', 'rel'])
  expect(q.order[0][1][0].dir).toBe('desc')
  expect(q.filters[0][0]).toEqual(['author'])
  expect(() => parseQueryParams('select=id,,title', false)).toThrow('failed to parse select')
})

it('preserves literal comparison suffixes and falls back for other filter syntax', () => {
  const q = parseQueryParams('a=eq.a%2Eb+c&b=lt.&c=not.eq.4&d=like(any).{x,y}&e=in.(1,2)&f=hello', true)
  expect(q.filters.map(([, f]) => f.op)).toEqual([
    { k: 'quant', op: 'eq', val: 'a.b c' },
    { k: 'quant', op: 'lt', val: '' },
    { k: 'quant', op: 'eq', val: '4' },
    { k: 'quant', op: 'like', quant: 'any', val: '{x,y}' },
    { k: 'in', vals: ['1', '2'] },
  ])
  expect(q.filters[2][1].not).toBe(true)
  expect(q.params).toEqual([['f', 'hello']])
})

it('keeps tolerant decoding of mixed valid and invalid URL escapes', () => {
  const q = parseQueryParams('a=eq.%E2%9C%93%2B&b=eq.%zz%20%FF&c=%EF%BB%BFeq.1', false)
  expect(q.filters.map(([, f]) => f.op)).toEqual([
    { k: 'quant', op: 'eq', val: '✓+' },
    { k: 'quant', op: 'eq', val: '%zz �' },
    { k: 'quant', op: 'eq', val: '1' },
  ])
})

it('keeps first values, duplicate ordering and separate ranges for embedded tables', () => {
  const q = parseQueryParams('select&select=id&offset=2&limit=3&limit=7&child.offset=4&id=gt.1&id=lt.9&apikey=ignored', false)
  expect(q.select).toEqual([{ kind: 'field', field: { name: '*', path: [] } }])
  expect(q.ranges.get('limit')).toEqual({ lo: 2, hi: 4 })
  expect(q.ranges.get('child.limit')).toEqual({ lo: 4, hi: null })
  expect(q.canonical).toBe('child.offset=4&id=gt.1,lt.9&limit=3,7&offset=2&select=,id')
  expect([...q.filterNames]).toEqual(['id'])
})

it('keeps Unicode, whitespace, punctuation and aliases intact in nested selections', () => {
  const raw = 'select=key:id,related:books!inner(café_名,display-name,info->>label,"a,b",writers(first%20name))'
  const q = parseQueryParams(raw, false)
  const child = q.select[1]
  if (child.kind !== 'rel') throw Error('Expected an embedded relation')
  expect(child.alias).toBe('related')
  expect(child.join).toBe('inner')
  expect(child.children.map(x => x.kind === 'field' ? x.field.name : x.name)).toEqual([
    'café_名', 'display-name', 'info', 'a,b', 'writers',
  ])
  expect(child.children[2]).toMatchObject({ field: { path: [{ text: true, key: 'label' }] } })
  expect(child.children[4]).toMatchObject({ children: [{ field: { name: 'first name' } }] })
  expect(() => parseQueryParams('select=id,books(café_名,)', false)).toThrow('failed to parse select')
})

it('distinguishes a count column, aggregates and empty embeds in a nested projection', () => {
  const [posts] = parseQueryParams('select=posts(count,count(),id,users(),n:count())', false).select
  if (posts.kind !== 'rel') throw Error('Expected posts relation')
  expect(posts.children).toEqual([
    { kind: 'field', field: { name: 'count', path: [] } },
    { kind: 'field', field: { name: '*', path: [] }, agg: 'count' },
    { kind: 'field', field: { name: 'id', path: [] } },
    { kind: 'rel', name: 'users', spread: false, children: [] },
    { kind: 'field', field: { name: '*', path: [] }, agg: 'count', alias: 'n' },
  ])
})

it('keeps the diagnostic at the missing closing parenthesis after nested bare fields', () => {
  try {
    parseQueryParams('select=id,posts(id,authors(name)', false)
  } catch (e) {
    expect(e).toMatchObject({
      message: '"failed to parse select parameter (id,posts(id,authors(name))" (line 1, column 26)',
      details: 'unexpected end of input expecting "," or ")"',
    })
    return
  }
  throw Error('Expected a missing closing parenthesis error')
})

it('distinguishes logical groups from column names and preserves value boundaries', () => {
  const q = parseQueryParams('not.or=(and.eq.a.b,or.ilike."a,b",id.eq.{1,2},not.and(id.gt.1,title.eq.))', false)
  expect(q.logic[0][1]).toMatchObject({
    not: true, op: 'or', children: [
      { filter: { field: { name: 'and' }, op: { op: 'eq', val: 'a.b' } } },
      { filter: { field: { name: 'or' }, op: { op: 'ilike', val: 'a,b' } } },
      { filter: { field: { name: 'id' }, op: { op: 'eq', val: '{1,2}' } } },
      { not: true, op: 'and', children: [
        { filter: { field: { name: 'id' }, op: { op: 'gt', val: '1' } } },
        { filter: { field: { name: 'title' }, op: { op: 'eq', val: '' } } },
      ] },
    ],
  })
})

it('reports a missing outer parenthesis after a nested comparison', () => {
  try {
    parseQueryParams('or=(id.eq.1,and(id.gt.1,id.lt.3)', false)
  } catch (e) {
    expect(e).toMatchObject({
      message: '"failed to parse logic tree ((id.eq.1,and(id.gt.1,id.lt.3))" (line 1, column 32)',
      details: 'unexpected end of input expecting "," or ")"',
    })
    return
  }
  throw Error('Expected an incomplete logical group error')
})

it('reads simple column lists the same bare, in quotes and through the full grammar', () => {
  const parse = (list: string) => {
    const { columns, onConflict } = parseQueryParams(`columns=${list}&on_conflict=${list}`, false)
    return { columns, onConflict }
  }
  // the spaces send it through the grammar
  const full = parse('b_1 , a$ , b_1')
  expect(full).toEqual({ columns: ['a$', 'b_1'], onConflict: ['b_1', 'a$', 'b_1'] })
  expect(parse('b_1,a$,b_1')).toEqual(full)
  expect(parse('"b_1",a$,"b_1"')).toEqual(full)
  expect(parse('"a,b",c-d').onConflict).toEqual(['a,b', 'c-d'])
  for (const bad of ['a,,b', 'a,', '"a']) {
    expect(() => parseQueryParams(`columns=${bad}`, false)).toThrow('failed to parse columns parameter')
    expect(() => parseQueryParams(`on_conflict=${bad}`, false)).toThrow('failed to parse on_conflict parameter')
  }
})
