/** XML for the S3 API: building responses, and reading the few request bodies it takes with `Bun.XML`. */
import { S3Error } from './errors.js'

const S3_NS = 'http://s3.amazonaws.com/doc/2006-03-01/'

/** `<name>escaped value</name>`; an undefined/null value omits the element. */
export function xmlElement(name: string, value: string | number | boolean | null | undefined): string {
  if (value === undefined || value === null) return ''
  return `<${name}>${Bun.escapeHTML(String(value))}</${name}>`
}

/** `<name>` wrapping already-built child XML. */
export function xmlNode(name: string, children: string): string {
  return `<${name}>${children}</${name}>`
}

/** A full XML document with the S3 namespace on the root element. */
export function xmlDocument(root: string, children: string, namespace = true): string {
  const ns = namespace ? ` xmlns="${S3_NS}"` : ''
  return `<?xml version="1.0" encoding="UTF-8"?>\n<${root}${ns}>${children}</${root}>`
}

export type XmlNode = Bun.XML.Node

const localName = (name: string): string => name.slice(name.indexOf(':') + 1)

/**
 * Parse a request body whose root element is `<root>`.
 *
 * @throws S3Error MalformedXML when it is anything else
 */
export function xmlParse(xml: string, root: string): XmlNode {
  let doc: XmlNode | undefined
  try {
    doc = Bun.XML.parse(xml, { compact: false })
  } catch {
    // not well-formed: refused below
  }
  if (!doc || localName(doc.name) !== root) {
    throw new S3Error('MalformedXML', 'The XML you provided was not well-formed or did not validate against our published schema')
  }
  return doc
}

/** The direct `<tag>` children of an element (namespace prefixes ignored). */
export function xmlChildren(node: XmlNode, tag: string): XmlNode[] {
  return node.children.filter((c): c is XmlNode => typeof c === 'object' && 'name' in c && localName(c.name) === tag)
}

/** The text of the first `<tag>` child, or undefined. */
export function xmlText(node: XmlNode, tag: string): string | undefined {
  return xmlChildren(node, tag)[0]?.children.filter((c) => typeof c === 'string').join('')
}

/** Render an S3Error as S3 does: an XML `<Error>` document (no body for HEAD). */
export function errorResponse(err: S3Error, resource: string, requestId: string, head = false): Response {
  const headers: Record<string, string> = { 'x-amz-request-id': requestId }
  if (head) return new Response(null, { status: err.status, headers })
  const body = xmlDocument(
    'Error',
    [
      xmlElement('Code', err.code),
      xmlElement('Message', err.message),
      ...Object.entries(err.extra).map(([k, v]) => xmlElement(k, v)),
      xmlElement('Resource', resource),
      xmlElement('RequestId', requestId),
    ].join(''),
    false
  )
  headers['content-type'] = 'application/xml'
  return new Response(body, { status: err.status, headers })
}
