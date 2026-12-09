import assert from 'node:assert/strict'
import { readFile, readdir } from '@factoria-js/support/fs/promises'
import { dirname } from 'node:path'
import { after, describe, it } from 'node:test'
import { createPictureLoader, createWorkbook } from '../src/index.ts'
import { cleanup, pngBytes, tempFile } from './helpers.ts'

after(cleanup)

/** A fresh, empty spool directory for one loader, so a test can check it is empty after `close()`. */
const freshSpool = (): string => dirname(tempFile('spool'))

const ok = (bytes: Uint8Array): Response => new Response(bytes)

const pictureFetch = async (): Promise<Response> => ok(pngBytes(8, 8))

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const columns = [
  { key: 'store', header: 'Toko' },
  { key: 'photo', header: 'Foto', width: 11 },
]

describe('createPictureLoader', () => {
  it('keeps at most concurrency downloads in flight (SPR-P12)', async () => {
    const spoolDir = freshSpool()
    const urls = Array.from({ length: 12 }, (_, index) => `https://cdn.example/${index}.png`)
    let active = 0
    let peak = 0
    const loader = createPictureLoader({
      concurrency: 3,
      spoolDir,
      fetch: async () => {
        active += 1
        peak = Math.max(peak, active)
        await sleep(10)
        active -= 1
        return ok(pngBytes(8, 8))
      },
    })
    try {
      const results = await Promise.all(urls.map((url) => loader(url)))
      assert.equal(peak, 3)
      for (const [index, result] of results.entries()) {
        assert.ok(result !== undefined && 'path' in result)
        assert.equal(result.key, urls[index])
        assert.deepEqual(await readFile(result.path), pngBytes(8, 8))
      }
      assert.deepEqual(loader.stats, { requested: 12, loaded: 12, failed: 0, skipped: 0 })
    } finally {
      await loader.close()
    }
  })

  it('keeps at most transformConcurrency transforms in flight', async () => {
    const spoolDir = freshSpool()
    const urls = Array.from({ length: 16 }, (_, index) => `https://cdn.example/t${index}.png`)
    let active = 0
    let peak = 0
    const loader = createPictureLoader({
      concurrency: 8,
      transformConcurrency: 2,
      spoolDir,
      fetch: async () => ok(pngBytes(8, 8)),
      transform: async (bytes) => {
        active += 1
        peak = Math.max(peak, active)
        await sleep(10)
        active -= 1
        return bytes
      },
    })
    try {
      const results = await Promise.all(urls.map((url) => loader(url)))
      assert.equal(peak, 2)
      assert.equal(results.filter((result) => result !== undefined).length, 16)
      assert.equal(loader.stats.loaded, 16)
    } finally {
      await loader.close()
    }
  })

  it('fetches a URL once however often it is asked for (SPR-P16)', async () => {
    const spoolDir = freshSpool()
    let calls = 0
    const loader = createPictureLoader({
      concurrency: 2,
      spoolDir,
      fetch: async () => {
        calls += 1
        return ok(pngBytes(8, 8))
      },
    })
    try {
      const url = 'https://cdn.example/a.png'
      const first = loader(url)
      const others: Promise<unknown>[] = []
      for (let index = 1; index < 1000; index++) others.push(loader(url))
      for (const promise of others) assert.equal(promise, first)
      await first
      assert.equal(calls, 1)
      assert.equal(loader.stats.requested, 1)
    } finally {
      await loader.close()
    }
  })

  it('stores the transform output, not the download', async () => {
    const spoolDir = freshSpool()
    const loader = createPictureLoader({
      concurrency: 1,
      spoolDir,
      fetch: async () => ok(pngBytes(8, 8)),
      transform: async () => pngBytes(4, 4, 0x33),
    })
    try {
      const result = await loader('https://cdn.example/small.png')
      assert.ok(result !== undefined && 'path' in result)
      assert.deepEqual(await readFile(result.path), pngBytes(4, 4, 0x33))
    } finally {
      await loader.close()
    }
  })

  it('refuses a picture over maxSourceBytes by its declared length or while it is read', async () => {
    const spoolDir = freshSpool()
    const loader = createPictureLoader({
      concurrency: 2,
      maxSourceBytes: 100,
      spoolDir,
      fetch: async (url) => {
        if (url.endsWith('/declared.png')) return new Response('x'.repeat(50), { headers: { 'content-length': '5000' } })
        return new Response(
          new ReadableStream({
            start(controller) {
              for (let index = 0; index < 3; index++) controller.enqueue(new Uint8Array(60))
              controller.close()
            },
          }),
        )
      },
    })
    try {
      await assert.rejects(loader('https://cdn.example/declared.png'))
      await assert.rejects(loader('https://cdn.example/streamed.png'))
      assert.deepEqual(loader.stats, { requested: 2, loaded: 0, failed: 2, skipped: 0 })
    } finally {
      await loader.close()
    }
  })

  it('gives up on a photo at timeoutMs even when fetch ignores the signal', async () => {
    const spoolDir = freshSpool()
    const loader = createPictureLoader({
      concurrency: 1,
      timeoutMs: 30,
      spoolDir,
      fetch: () => new Promise<Response>(() => {}),
    })
    try {
      const started = performance.now()
      await assert.rejects(loader('https://cdn.example/slow.png'))
      assert.ok(performance.now() - started < 2_000)
      assert.equal(loader.stats.failed, 1)
    } finally {
      await loader.close()
    }
  })

  it('does not retry an HTTP error', async () => {
    const spoolDir = freshSpool()
    let calls = 0
    const loader = createPictureLoader({
      concurrency: 1,
      spoolDir,
      fetch: async () => {
        calls += 1
        return new Response('nope', { status: 404 })
      },
    })
    try {
      await assert.rejects(loader('https://cdn.example/missing.png'))
      assert.equal(calls, 1)
    } finally {
      await loader.close()
    }
  })

  it('stops new work once the failure ratio is passed (SPR-P14)', async () => {
    const spoolDir = freshSpool()
    let calls = 0
    const loader = createPictureLoader({
      concurrency: 1,
      failSample: 4,
      failRatio: 0.5,
      retries: 0,
      spoolDir,
      fetch: async () => {
        calls += 1
        return new Response('no', { status: 500 })
      },
    })
    try {
      const urls = Array.from({ length: 6 }, (_, index) => `https://cdn.example/f${index}.png`)
      const results = await Promise.allSettled(urls.map((url) => loader(url)))
      assert.deepEqual(
        results.map((result) => result.status),
        ['rejected', 'rejected', 'rejected', 'rejected', 'fulfilled', 'fulfilled'],
      )
      for (const result of results.slice(4)) assert.equal(result.status === 'fulfilled' ? result.value : 'not undefined', undefined)
      assert.equal(calls, 4)
      assert.deepEqual(loader.stats, { requested: 6, loaded: 0, failed: 4, skipped: 2, stoppedBy: 'failRatio' })
      assert.equal(await loader('https://cdn.example/f6.png'), undefined)
    } finally {
      await loader.close()
    }
  })

  it('stops new work once timeBudgetMs has passed (SPR-P14)', async () => {
    const spoolDir = freshSpool()
    const loader = createPictureLoader({
      concurrency: 1,
      timeBudgetMs: 60,
      spoolDir,
      fetch: async () => {
        await sleep(25)
        return ok(pngBytes(8, 8))
      },
    })
    try {
      const urls = Array.from({ length: 10 }, (_, index) => `https://cdn.example/b${index}.png`)
      const results = await Promise.allSettled(urls.map((url) => loader(url)))
      assert.ok(results.every((result) => result.status === 'fulfilled'))
      const values = results.map((result) => (result.status === 'fulfilled' ? result.value : undefined))
      assert.ok(values.some((value) => value !== undefined))
      assert.ok(values.some((value) => value === undefined))
      assert.equal(loader.stats.stoppedBy, 'timeBudget')
      assert.equal(loader.stats.loaded + loader.stats.skipped, 10)
      assert.equal(loader.stats.failed, 0)
    } finally {
      await loader.close()
    }
  })

  it('close() removes the spool, is idempotent and refuses later loads', async () => {
    const spoolDir = freshSpool()
    const loader = createPictureLoader({
      concurrency: 2,
      spoolDir,
      fetch: async () => ok(pngBytes(8, 8)),
    })
    await loader('https://cdn.example/one.png')
    await loader('https://cdn.example/two.png')
    await loader.close()
    assert.deepEqual(await readdir(spoolDir), [])
    await loader.close()
    assert.equal(await loader('https://cdn.example/late.png'), undefined)
    assert.ok(Symbol.asyncDispose in loader)
  })

  it('stops the loads of a caller that aborts its signal', async () => {
    const spoolDir = freshSpool()
    const controller = new AbortController()
    const loader = createPictureLoader({
      concurrency: 3,
      spoolDir,
      signal: controller.signal,
      fetch: () => new Promise<Response>(() => {}),
    })
    try {
      const pending = [
        loader('https://cdn.example/c1.png'),
        loader('https://cdn.example/c2.png'),
        loader('https://cdn.example/c3.png'),
      ]
      controller.abort()
      assert.deepEqual(await Promise.all(pending), [undefined, undefined, undefined])
      assert.equal(loader.stats.skipped, 3)
    } finally {
      await loader.close()
    }
  })

  it('does not raise an unhandled rejection for a failed photo nobody awaits', async () => {
    const spoolDir = freshSpool()
    const loader = createPictureLoader({
      concurrency: 1,
      retries: 0,
      spoolDir,
      fetch: async () => {
        throw new Error('down')
      },
    })
    try {
      void loader('https://cdn.example/bad.png')
      await sleep(20)
      assert.equal(loader.stats.failed, 1)
    } finally {
      await loader.close()
    }
  })

  it('rejects an invalid pool size with RangeError', () => {
    assert.throws(() => createPictureLoader({ concurrency: 0, fetch: pictureFetch }), RangeError)
    assert.throws(() => createPictureLoader({ concurrency: 1.5, fetch: pictureFetch }), RangeError)
    assert.throws(() => createPictureLoader({ concurrency: 2, transformConcurrency: 0, fetch: pictureFetch }), RangeError)
  })

  it('feeds a workbook: placed pictures, a failed one kept as a link, and empty spools after close', async () => {
    const loaderSpool = freshSpool()
    const bookSpool = freshSpool()
    const loader = createPictureLoader({
      concurrency: 4,
      spoolDir: loaderSpool,
      fetch: async (url) => {
        if (url.endsWith('1.png')) return ok(pngBytes(40, 40, 0x10))
        if (url.endsWith('2.png')) return ok(pngBytes(40, 40, 0x20))
        return new Response('nope', { status: 404 })
      },
    })
    try {
      const path = tempFile('photos.xlsx')
      const book = createWorkbook(path, { pictures: { spoolDir: bookSpool, maxBytes: 1024 * 1024 } })
      const sheet = book.addWorksheet('Kunjungan', { columns })
      const urls = ['https://cdn.example/1.png', 'https://cdn.example/2.png', 'https://cdn.example/1.png', 'https://cdn.example/bad.png', 'https://cdn.example/2.png']
      for (const [index, url] of urls.entries()) {
        await sheet.addRow({ store: `S${index}`, photo: { picture: loader(url), link: url, text: 'Lihat foto' } })
      }
      const result = await book.close()
      assert.deepEqual(result.pictures, {
        requested: 5,
        placed: 4,
        failed: 1,
        skipped: 0,
        distinct: 2,
        bytes: pngBytes(40, 40, 0x10).length + pngBytes(40, 40, 0x20).length,
      })
    } finally {
      await loader.close()
    }
    assert.deepEqual(await readdir(loaderSpool), [])
    assert.deepEqual(await readdir(bookSpool), [])
  })
})

describe('createPictureLoader retries (SPR-P15)', () => {
  it('retries a 500 once and then resolves', async () => {
    const spoolDir = freshSpool()
    let calls = 0
    const loader = createPictureLoader({
      concurrency: 1,
      retryDelayMs: 5,
      spoolDir,
      fetch: async () => {
        calls += 1
        return calls === 1 ? new Response('no', { status: 500 }) : ok(pngBytes(8, 8))
      },
    })
    try {
      const result = await loader('https://cdn.example/r1.png')
      assert.ok(result !== undefined && 'path' in result)
      assert.equal(result.key, 'https://cdn.example/r1.png')
      assert.deepEqual(await readFile(result.path), pngBytes(8, 8))
      assert.equal(calls, 2)
      assert.deepEqual(loader.stats, { requested: 1, loaded: 1, failed: 0, skipped: 0 })
    } finally {
      await loader.close()
    }
  })

  it('retries a fetch that rejects once', async () => {
    const spoolDir = freshSpool()
    let calls = 0
    const loader = createPictureLoader({
      concurrency: 1,
      retryDelayMs: 5,
      spoolDir,
      fetch: async () => {
        calls += 1
        if (calls === 1) throw new Error('socket hang up')
        return ok(pngBytes(8, 8))
      },
    })
    try {
      const result = await loader('https://cdn.example/hang.png')
      assert.ok(result !== undefined && 'path' in result)
      assert.equal(calls, 2)
    } finally {
      await loader.close()
    }
  })

  it('retries a 429 once and then resolves', async () => {
    const spoolDir = freshSpool()
    let calls = 0
    const loader = createPictureLoader({
      concurrency: 1,
      retryDelayMs: 5,
      spoolDir,
      fetch: async () => {
        calls += 1
        return calls === 1 ? new Response('slow down', { status: 429 }) : ok(pngBytes(8, 8))
      },
    })
    try {
      const result = await loader('https://cdn.example/limited.png')
      assert.ok(result !== undefined && 'path' in result)
      assert.equal(calls, 2)
    } finally {
      await loader.close()
    }
  })

  it('gives up after one retry on two 503 answers', async () => {
    const spoolDir = freshSpool()
    let calls = 0
    const loader = createPictureLoader({
      concurrency: 1,
      retryDelayMs: 5,
      spoolDir,
      fetch: async () => {
        calls += 1
        return new Response('busy', { status: 503 })
      },
    })
    try {
      await assert.rejects(loader('https://cdn.example/busy.png'))
      assert.equal(calls, 2)
      assert.equal(loader.stats.failed, 1)
    } finally {
      await loader.close()
    }
  })

  it('requests a 404 or a 403 once', async () => {
    for (const status of [404, 403]) {
      const spoolDir = freshSpool()
      let calls = 0
      const loader = createPictureLoader({
        concurrency: 1,
        retryDelayMs: 5,
        spoolDir,
        fetch: async () => {
          calls += 1
          return new Response('no', { status })
        },
      })
      try {
        await assert.rejects(loader(`https://cdn.example/${status}.png`))
        assert.equal(calls, 1)
      } finally {
        await loader.close()
      }
    }
  })

  it('does not retry a 500 when retries is 0', async () => {
    const spoolDir = freshSpool()
    let calls = 0
    const loader = createPictureLoader({
      concurrency: 1,
      retries: 0,
      retryDelayMs: 5,
      spoolDir,
      fetch: async () => {
        calls += 1
        return new Response('no', { status: 500 })
      },
    })
    try {
      await assert.rejects(loader('https://cdn.example/none.png'))
      assert.equal(calls, 1)
    } finally {
      await loader.close()
    }
  })

  it('makes up to retries extra tries', async () => {
    const spoolDir = freshSpool()
    let calls = 0
    const loader = createPictureLoader({
      concurrency: 1,
      retries: 2,
      retryDelayMs: 5,
      spoolDir,
      fetch: async () => {
        calls += 1
        return calls < 3 ? new Response('no', { status: 500 }) : ok(pngBytes(8, 8))
      },
    })
    try {
      const result = await loader('https://cdn.example/two.png')
      assert.ok(result !== undefined && 'path' in result)
      assert.equal(calls, 3)
    } finally {
      await loader.close()
    }
  })

  it('retries a body cut off mid-way', async () => {
    const spoolDir = freshSpool()
    let calls = 0
    const loader = createPictureLoader({
      concurrency: 1,
      retryDelayMs: 5,
      spoolDir,
      fetch: async () => {
        calls += 1
        if (calls === 1) {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(10))
                controller.error(new Error('reset'))
              },
            }),
          )
        }
        return ok(pngBytes(8, 8))
      },
    })
    try {
      const result = await loader('https://cdn.example/cut.png')
      assert.ok(result !== undefined && 'path' in result)
      assert.deepEqual(await readFile(result.path), pngBytes(8, 8))
      assert.equal(calls, 2)
    } finally {
      await loader.close()
    }
  })

  it('does not retry an oversized body', async () => {
    const spoolDir = freshSpool()
    let calls = 0
    const loader = createPictureLoader({
      concurrency: 1,
      maxSourceBytes: 100,
      retryDelayMs: 5,
      spoolDir,
      fetch: async () => {
        calls += 1
        return new Response('x'.repeat(50), { headers: { 'content-length': '5000' } })
      },
    })
    try {
      await assert.rejects(loader('https://cdn.example/big.png'))
      assert.equal(calls, 1)
    } finally {
      await loader.close()
    }
  })

  it('does not retry a failed transform', async () => {
    const spoolDir = freshSpool()
    let fetches = 0
    let transforms = 0
    const loader = createPictureLoader({
      concurrency: 1,
      retryDelayMs: 5,
      spoolDir,
      fetch: async () => {
        fetches += 1
        return ok(pngBytes(8, 8))
      },
      transform: async () => {
        transforms += 1
        throw new Error('bad image')
      },
    })
    try {
      await assert.rejects(loader('https://cdn.example/transform.png'))
      assert.equal(fetches, 1)
      assert.equal(transforms, 1)
    } finally {
      await loader.close()
    }
  })

  it('waits before a retry', async () => {
    const spoolDir = freshSpool()
    const times: number[] = []
    const loader = createPictureLoader({
      concurrency: 1,
      retryDelayMs: 80,
      spoolDir,
      fetch: async () => {
        times.push(performance.now())
        return times.length === 1 ? new Response('no', { status: 500 }) : ok(pngBytes(8, 8))
      },
    })
    try {
      await loader('https://cdn.example/wait.png')
      assert.equal(times.length, 2)
      assert.ok(times[1]! - times[0]! >= 60)
    } finally {
      await loader.close()
    }
  })

  it("ends a retry wait at the photo's own timeout", async () => {
    const spoolDir = freshSpool()
    let calls = 0
    const loader = createPictureLoader({
      concurrency: 1,
      timeoutMs: 40,
      retryDelayMs: 5000,
      spoolDir,
      fetch: async () => {
        calls += 1
        return new Response('no', { status: 500 })
      },
    })
    try {
      const started = performance.now()
      await assert.rejects(loader('https://cdn.example/timeout.png'))
      assert.ok(performance.now() - started < 1000)
      assert.equal(calls, 1)
      assert.equal(loader.stats.failed, 1)
    } finally {
      await loader.close()
    }
  })

  it('close() ends a retry wait without a retry', async () => {
    const spoolDir = freshSpool()
    let calls = 0
    const loader = createPictureLoader({
      concurrency: 1,
      retryDelayMs: 5000,
      spoolDir,
      fetch: async () => {
        calls += 1
        return new Response('no', { status: 500 })
      },
    })
    try {
      const started = performance.now()
      const pending = loader('https://cdn.example/closing.png')
      await sleep(20)
      await loader.close()
      assert.equal(await pending, undefined)
      assert.equal(calls, 1)
      assert.equal(loader.stats.skipped, 1)
      assert.ok(performance.now() - started < 1000)
    } finally {
      await loader.close()
    }
  })

  it('rejects a negative or fractional retries with RangeError', () => {
    assert.throws(() => createPictureLoader({ concurrency: 1, retries: -1, spoolDir: freshSpool(), fetch: pictureFetch }), RangeError)
    assert.throws(() => createPictureLoader({ concurrency: 1, retries: 1.5, spoolDir: freshSpool(), fetch: pictureFetch }), RangeError)
  })
})
