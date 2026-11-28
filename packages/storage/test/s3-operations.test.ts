import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { s3 } from '../src/index.ts'
import type { S3DiskOptions } from '../src/index.ts'

interface Recorded {
  readonly method: string
  readonly url: URL
  readonly headers: Headers
  readonly body: string
}

const BUCKET = 'bkt'
const ENDPOINT = 'https://s3.example.test'

/**
 * A fake S3 that records every request and answers from `respond`. Requests must carry a SigV4
 * `authorization` header, otherwise the fake answers 403 like S3 does.
 */
function fakeFetch(respond: (request: Recorded) => Response | Promise<Response>): { fetch: typeof fetch; requests: Recorded[] } {
  const requests: Recorded[] = []
  const fake: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const headers = new Headers(init?.headers)
    const body = init?.body === undefined ? '' : new TextDecoder().decode(init.body as Uint8Array)
    const record: Recorded = { method: init?.method ?? 'GET', url, headers, body }
    requests.push(record)
    if (!(headers.get('authorization') ?? '').startsWith('AWS4-HMAC-SHA256 Credential=AKIATEST/')) return new Response('denied', { status: 403 })
    return respond(record)
  }
  return { fetch: fake, requests }
}

const options = (fetchImpl: typeof fetch, extra: Partial<S3DiskOptions> = {}): S3DiskOptions => ({
  endpoint: ENDPOINT,
  bucket: BUCKET,
  region: 'us-east-1',
  accessKeyId: 'AKIATEST',
  secretAccessKey: 'secret',
  forcePathStyle: true,
  fetch: fetchImpl,
  now: () => new Date('2026-11-23T00:00:00Z'),
  ...extra,
})

const ok = (body = '', headers: Record<string, string> = {}): Response => new Response(body, { status: 200, headers })

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<unknown> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.ok(isFactoriaError(caught) && caught.code === code, `expected ${code}, got ${String(caught)}`)
  return caught
}

describe('s3 operations (fake S3)', () => {
  it('visibility: x-amz-acl is sent, signed, on a single PUT and on CreateMultipartUpload', async () => {
    const fake = fakeFetch((request) => (request.url.searchParams.has('uploads') ? ok('<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>') : ok('', { etag: '"e"' })))
    const disk = s3(options(fake.fetch))
    await disk.put('pub.txt', 'x', { visibility: 'public' })
    await disk.put('priv.txt', 'x', { visibility: 'private' })
    assert.equal(fake.requests[0]?.headers.get('x-amz-acl'), 'public-read')
    assert.equal(fake.requests[1]?.headers.get('x-amz-acl'), 'private')
    assert.ok((fake.requests[0]?.headers.get('authorization') ?? '').includes('x-amz-acl'), 'x-amz-acl is part of the signature')
    fake.requests.length = 0
    const big = new Uint8Array(6 * 1024 * 1024)
    await s3(options(fake.fetch, { multipartThreshold: 1024 * 1024 })).put('big.bin', big, { visibility: 'public' })
    const create = fake.requests.find((request) => request.url.searchParams.has('uploads'))
    assert.equal(create?.headers.get('x-amz-acl'), 'public-read')
  })

  it('copy: CopyObject is a signed PUT with x-amz-copy-source, each key segment encoded', async () => {
    const fake = fakeFetch(() => ok('<CopyObjectResult><ETag>"e"</ETag></CopyObjectResult>'))
    await s3(options(fake.fetch)).copy('src dir/a+b.txt', 'dst/c.txt')
    const request = fake.requests[0]
    assert.equal(request?.method, 'PUT')
    assert.equal(request?.url.pathname, '/bkt/dst/c.txt')
    assert.equal(request?.headers.get('x-amz-copy-source'), '/bkt/src%20dir/a%2Bb.txt')
    assert.ok((request?.headers.get('authorization') ?? '').includes('x-amz-copy-source'))
  })

  it('copy: a 200 answer whose body is an <Error> is a failure', async () => {
    const fake = fakeFetch(() => ok('<Error><Code>InternalError</Code><Message>boom</Message></Error>'))
    await rejectsWith(s3(options(fake.fetch)).copy('a.txt', 'b.txt'), 'FCT_E107')
  })

  it('copy: a missing source (404) is FCT_E105', async () => {
    const fake = fakeFetch(() => new Response('', { status: 404 }))
    await rejectsWith(s3(options(fake.fetch)).copy('missing.txt', 'b.txt'), 'FCT_E105')
  })

  it('move: copies then deletes the source', async () => {
    const fake = fakeFetch((request) => (request.method === 'PUT' ? ok('<CopyObjectResult/>') : new Response(null, { status: 204 })))
    await s3(options(fake.fetch)).move('old.txt', 'new/x.txt')
    assert.deepEqual(
      fake.requests.map((request) => request.method),
      ['PUT', 'DELETE'],
    )
    assert.equal(fake.requests[1]?.url.pathname, '/bkt/old.txt')
  })

  it('stat: HEAD gives size, last-modified and content-type; a 404 is FCT_E105', async () => {
    const fake = fakeFetch((request) =>
      request.url.pathname === '/bkt/there.txt'
        ? new Response(null, { status: 200, headers: { 'content-length': '42', 'last-modified': 'Mon, 02 Jan 2006 15:04:05 GMT', 'content-type': 'text/plain' } })
        : new Response(null, { status: 404 }),
    )
    const disk = s3(options(fake.fetch))
    const info = await disk.stat('there.txt')
    assert.equal(fake.requests[0]?.method, 'HEAD')
    assert.equal(info.size, 42)
    assert.equal(info.lastModified.toISOString(), '2006-01-02T15:04:05.000Z')
    assert.equal(info.contentType, 'text/plain')
    await rejectsWith(disk.stat('gone.txt'), 'FCT_E105')
  })

  it('list: non-recursive uses delimiter and emits CommonPrefixes as directories', async () => {
    const fake = fakeFetch(() => ok('<ListBucketResult><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>docs/sub/</Prefix></CommonPrefixes><Contents><Key>docs/a.txt</Key></Contents></ListBucketResult>'))
    const entries: string[] = []
    for await (const entry of s3(options(fake.fetch)).list('docs')) entries.push(`${entry.type}:${entry.path}`)
    assert.equal(fake.requests[0]?.url.searchParams.get('list-type'), '2')
    assert.equal(fake.requests[0]?.url.searchParams.get('prefix'), 'docs/')
    assert.equal(fake.requests[0]?.url.searchParams.get('delimiter'), '/')
    assert.deepEqual(entries, ['directory:docs/sub', 'file:docs/a.txt'])
  })

  it('list: pages with continuation-token until IsTruncated is false, and unescapes keys', async () => {
    const pages = [
      '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok2</NextContinuationToken><Contents><Key>r/a&amp;b.txt</Key></Contents></ListBucketResult>',
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>r/c.txt</Key></Contents></ListBucketResult>',
    ]
    const fake = fakeFetch(() => ok(pages.shift() ?? ''))
    const entries: string[] = []
    for await (const entry of s3(options(fake.fetch)).list('r', { recursive: true })) entries.push(entry.path)
    assert.equal(fake.requests.length, 2)
    assert.equal(fake.requests[1]?.url.searchParams.get('continuation-token'), 'tok2')
    assert.deepEqual(entries, ['r/a&b.txt', 'r/c.txt'])
  })

  it('list: recursive mode has no delimiter, emits each intermediate directory once and skips the folder marker', async () => {
    const fake = fakeFetch(() =>
      ok('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>r/</Key></Contents><Contents><Key>r/x/1.txt</Key></Contents><Contents><Key>r/x/2.txt</Key></Contents><Contents><Key>r/y/z/3.txt</Key></Contents></ListBucketResult>'),
    )
    const entries: string[] = []
    for await (const entry of s3(options(fake.fetch)).list('r', { recursive: true })) entries.push(`${entry.type}:${entry.path}`)
    assert.equal(fake.requests[0]?.url.searchParams.has('delimiter'), false)
    assert.deepEqual(entries, ['directory:r/x', 'file:r/x/1.txt', 'file:r/x/2.txt', 'directory:r/y', 'directory:r/y/z', 'file:r/y/z/3.txt'])
  })

  it('list: the root uses no prefix', async () => {
    const fake = fakeFetch(() => ok('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>top.txt</Key></Contents></ListBucketResult>'))
    const entries: string[] = []
    for await (const entry of s3(options(fake.fetch)).list('')) entries.push(entry.path)
    assert.equal(fake.requests[0]?.url.searchParams.has('prefix'), false)
    assert.deepEqual(entries, ['top.txt'])
  })

  it('deleteDirectory: refuses the root with FCT_E104 and never sends a request', async () => {
    const fake = fakeFetch(() => ok())
    const disk = s3(options(fake.fetch))
    for (const root of ['', '.']) {
      const caught = await rejectsWith(disk.deleteDirectory(root), 'FCT_E104')
      assert.equal(isFactoriaError(caught) && caught.meta.reason, 'root')
    }
    assert.equal(fake.requests.length, 0)
  })

  it('deleteDirectory: DeleteObjects is split at 1000 keys, with content-md5 of the body', async () => {
    const keys = Array.from({ length: 1001 }, (_, index) => `big/k${String(index).padStart(4, '0')}.txt`)
    const fake = fakeFetch((request) => {
      if (request.method === 'POST') return ok('<DeleteResult></DeleteResult>')
      const page = request.url.searchParams.get('continuation-token') === null
      return ok(page ? `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t</NextContinuationToken>${keys.slice(0, 1000).map((key) => `<Contents><Key>${key}</Key></Contents>`).join('')}</ListBucketResult>` : `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${keys[1000]}</Key></Contents></ListBucketResult>`)
    })
    await s3(options(fake.fetch)).deleteDirectory('big')
    const deletes = fake.requests.filter((request) => request.method === 'POST')
    assert.equal(deletes.length, 2)
    assert.equal(deletes[0]?.url.searchParams.has('delete'), true)
    assert.equal(deletes[0]?.body.split('<Object>').length - 1, 1000)
    assert.equal((deletes[1]?.body ?? '').split('<Object>').length - 1, 1)
    const first = deletes[0]
    assert.equal(first?.headers.get('content-md5'), createHash('md5').update(first?.body ?? '').digest('base64'))
    assert.ok(first?.body.startsWith('<Delete><Quiet>true</Quiet>'))
    assert.ok((first?.headers.get('authorization') ?? '').includes('content-md5'), 'content-md5 is signed')
    assert.ok((first?.headers.get('x-amz-content-sha256') ?? '') === createHash('sha256').update(first?.body ?? '').digest('hex'))
  })

  it('deleteDirectory: a per-key <Error> fails with FCT_E107 and lists the failed keys', async () => {
    const fake = fakeFetch((request) => {
      if (request.method === 'POST') return ok('<DeleteResult><Error><Key>d/a&amp;1.txt</Key><Code>AccessDenied</Code></Error></DeleteResult>')
      return ok('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>d/a&amp;1.txt</Key></Contents></ListBucketResult>')
    })
    const caught = await rejectsWith(s3(options(fake.fetch)).deleteDirectory('d'), 'FCT_E107')
    assert.deepEqual(isFactoriaError(caught) ? caught.meta.failed : undefined, ['d/a&1.txt'])
  })

  it('makeDirectory is a no-op: S3 sends no request', async () => {
    const fake = fakeFetch(() => ok())
    await s3(options(fake.fetch)).makeDirectory('any/dir')
    assert.equal(fake.requests.length, 0)
  })

  it('getVisibility: public when AllUsers has READ or FULL_CONTROL, private otherwise', async () => {
    const publicAcl = '<AccessControlPolicy><AccessControlList><Grant><Grantee><URI>http://acs.amazonaws.com/groups/global/AllUsers</URI></Grantee><Permission>READ</Permission></Grant></AccessControlList></AccessControlPolicy>'
    const privateAcl = '<AccessControlPolicy><AccessControlList><Grant><Grantee><ID>owner</ID></Grantee><Permission>FULL_CONTROL</Permission></Grant></AccessControlList></AccessControlPolicy>'
    const fake = fakeFetch((request) => (request.url.pathname === '/bkt/pub.txt' ? ok(publicAcl) : request.url.pathname === '/bkt/priv.txt' ? ok(privateAcl) : new Response('', { status: 404 })))
    const disk = s3(options(fake.fetch))
    assert.equal(await disk.getVisibility('pub.txt'), 'public')
    assert.equal(await disk.getVisibility('priv.txt'), 'private')
    assert.equal(fake.requests[0]?.url.searchParams.has('acl'), true)
    await rejectsWith(disk.getVisibility('missing.txt'), 'FCT_E105')
  })

  it('setVisibility: PUT ?acl with x-amz-acl and the empty-payload hash', async () => {
    const fake = fakeFetch(() => ok())
    await s3(options(fake.fetch)).setVisibility('obj.txt', 'public')
    const request = fake.requests[0]
    assert.equal(request?.method, 'PUT')
    assert.equal(request?.url.searchParams.has('acl'), true)
    assert.equal(request?.url.pathname, '/bkt/obj.txt')
    assert.equal(request?.headers.get('x-amz-acl'), 'public-read')
    assert.equal(request?.headers.get('x-amz-content-sha256'), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  })

  it('setVisibility: aborts when signal is aborted', async () => {
    const fake = fakeFetch((_req) => new Promise(() => {}))
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    const err = await rejectsWith(s3(options(fake.fetch)).setVisibility('obj.txt', 'public', { signal: controller.signal }), 'FCT_E107')
    assert.ok(isFactoriaError(err))
  })

  it('temporaryUploadUrl: presigned PUT with X-Amz-Expires and the content-type signed', async () => {
    const fake = fakeFetch(() => ok())
    const { url, headers } = await s3(options(fake.fetch)).temporaryUploadUrl('up/file.png', 900, { contentType: 'image/png' })
    const parsed = new URL(url)
    assert.equal(parsed.searchParams.get('X-Amz-Expires'), '900')
    assert.match(parsed.searchParams.get('X-Amz-Signature') ?? '', /^[0-9a-f]{64}$/)
    assert.equal(parsed.searchParams.get('X-Amz-SignedHeaders'), 'content-type;host')
    assert.deepEqual(headers, { 'content-type': 'image/png' })
    assert.equal(fake.requests.length, 0)
  })

  it('temporaryUploadUrl without a content type signs only host', async () => {
    const fake = fakeFetch(() => ok())
    const { url, headers } = await s3(options(fake.fetch)).temporaryUploadUrl('up/x.bin', 60)
    assert.equal(new URL(url).searchParams.get('X-Amz-SignedHeaders'), 'host')
    assert.deepEqual(headers, {})
  })
})
