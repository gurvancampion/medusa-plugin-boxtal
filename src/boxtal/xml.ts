/**
 * A small XML reader for Boxtal's API v1 answers: elements, attributes, text
 * and CDATA, the five predefined entities and numeric references. No DTD, no
 * namespace handling, no external entity: what it does not understand makes
 * it throw `XmlError`, never fetch anything.
 */

export interface XmlElement {
  name: string
  attributes: Record<string, string>
  children: XmlElement[]
  /** The element's own text, CDATA included, trimmed. */
  text: string
}

export class XmlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'XmlError'
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' }

function decode(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
    if (entity[0] === '#') {
      const code = entity[1]?.toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : whole
    }
    return ENTITIES[entity] ?? whole
  })
}

const NAME = /^[A-Z_][\w.:-]*/i
const ATTRIBUTE = /^\s+([A-Z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/i

/** Parses a document and returns its root element. */
export function parseXml(source: string): XmlElement {
  let position = 0
  const stack: XmlElement[] = []
  const texts: string[][] = []
  let root: XmlElement | undefined

  const rest = () => source.slice(position)
  const last = <T>(list: T[]): T | undefined => list[list.length - 1]
  while (position < source.length) {
    const next = source.indexOf('<', position)
    if (next < 0) {
      if (source.slice(position).trim() && !stack.length)
        throw new XmlError('text outside the root element')
      last(texts)?.push(decode(source.slice(position)))
      break
    }
    if (next > position)
      last(texts)?.push(decode(source.slice(position, next)))
    position = next

    if (source.startsWith('<?', position)) {
      const end = source.indexOf('?>', position)
      if (end < 0)
        throw new XmlError('unterminated processing instruction')
      position = end + 2
      continue
    }
    if (source.startsWith('<!--', position)) {
      const end = source.indexOf('-->', position)
      if (end < 0)
        throw new XmlError('unterminated comment')
      position = end + 3
      continue
    }
    if (source.startsWith('<![CDATA[', position)) {
      const end = source.indexOf(']]>', position)
      if (end < 0)
        throw new XmlError('unterminated CDATA section')
      last(texts)?.push(source.slice(position + 9, end))
      position = end + 3
      continue
    }
    if (source.startsWith('<!', position))
      throw new XmlError('a DOCTYPE or declaration is not accepted')

    if (source.startsWith('</', position)) {
      const name = rest().slice(2).match(NAME)?.[0]
      const element = stack.pop()
      if (!name || !element || element.name !== name)
        throw new XmlError(`unexpected closing tag ${name ?? ''}`)
      const close = source.indexOf('>', position)
      if (close < 0)
        throw new XmlError('unterminated closing tag')
      element.text = texts.pop()!.join('').trim()
      position = close + 1
      if (!stack.length)
        root = element
      continue
    }

    position += 1
    const name = rest().match(NAME)?.[0]
    if (!name)
      throw new XmlError('malformed tag')
    position += name.length
    const element: XmlElement = { name, attributes: {}, children: [], text: '' }
    for (;;) {
      const attribute = rest().match(ATTRIBUTE)
      if (!attribute)
        break
      element.attributes[attribute[1]!] = decode(attribute[2] ?? attribute[3] ?? '')
      position += attribute[0].length
    }
    const end = rest().match(/^\s*(\/?)>/)
    if (!end)
      throw new XmlError(`malformed tag ${name}`)
    position += end[0].length
    if (!stack.length && root)
      throw new XmlError('more than one root element')
    last(stack)?.children.push(element)
    if (end[1]) {
      if (!stack.length)
        root = element
      continue
    }
    stack.push(element)
    texts.push([])
  }
  if (stack.length || !root)
    throw new XmlError(stack.length ? `unclosed element ${last(stack)!.name}` : 'no root element')
  return root
}

/** The first child named `name`, following a path such as `operator/code`. */
export function child(element: XmlElement | undefined, path: string): XmlElement | undefined {
  let current = element
  for (const name of path.split('/'))
    current = current?.children.find(candidate => candidate.name === name)
  return current
}

/** Every child named `name`, following a path whose last step may match several. */
export function children(element: XmlElement | undefined, path: string): XmlElement[] {
  const steps = path.split('/')
  const last = steps.pop()!
  const parent = steps.length ? child(element, steps.join('/')) : element
  return parent?.children.filter(candidate => candidate.name === last) ?? []
}
