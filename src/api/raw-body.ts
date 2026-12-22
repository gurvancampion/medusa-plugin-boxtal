import type { IncomingMessage } from 'node:http'

/**
 * The request's body as the exact bytes received, at most `maxBytes`. The
 * route that calls it is declared with `bodyParser: false`, so that Medusa's
 * parsers leave the stream alone whatever the content type. `too_large`
 * once the declared length or the bytes read pass the limit: the rest is not
 * read.
 */
export function readRawBody(request: IncomingMessage, maxBytes: number): Promise<Buffer | 'too_large'> {
  const declared = Number(request.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes)
    return Promise.resolve('too_large')
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const done = () => {
      request.off('data', onData)
      request.off('end', onEnd)
      request.off('error', onError)
    }
    const onData = (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        done()
        request.pause()
        resolve('too_large')
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      done()
      resolve(Buffer.concat(chunks))
    }
    const onError = (error: Error) => {
      done()
      reject(error)
    }
    request.on('data', onData)
    request.on('end', onEnd)
    request.on('error', onError)
  })
}
