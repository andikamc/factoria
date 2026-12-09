import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, it } from 'node:test'
import { InjectionToken, createContainer, createRequestContext, disposeRequestContext, inject, runWithContext } from '../src/index.ts'
import { containerControl } from '../src/container.ts'

describe('container and inject()', () => {
  it('resolves an unbound class to the same singleton twice', () => {
    class Service {}
    const container = createContainer()
    assert.equal(container.make(Service), container.make(Service))
  })

  it('creates a new instance each time for transient()', () => {
    class Service {}
    const container = createContainer().transient(Service)
    assert.notEqual(container.make(Service), container.make(Service))
  })

  it('resolves inject() in class field initializers', () => {
    class Db {}
    class Users {
      db = inject(Db)
    }
    const container = createContainer()
    assert.equal(container.make(Users).db, container.make(Db))
  })

  it('swap() replaces a binding and restore() brings the original back', () => {
    class Mailer {
      kind = 'smtp'
    }
    class FakeMailer extends Mailer {
      override kind = 'fake'
    }
    const container = createContainer().singleton(Mailer, () => new Mailer())
    assert.equal(container.make(Mailer).kind, 'smtp')
    container.swap(Mailer, () => new FakeMailer())
    assert.equal(container.make(Mailer).kind, 'fake')
    assert.equal(container.bindings().find((b) => b.token === 'Mailer')?.swapped, true)
    container.restore(Mailer)
    assert.equal(container.make(Mailer).kind, 'smtp')
  })

  it('restore() without arguments undoes every swap', () => {
    const A = new InjectionToken<string>('A')
    const B = new InjectionToken<string>('B')
    const container = createContainer().instance(A, 'a').singleton(B, () => 'b')
    container.swap(A, () => 'x').swap(B, () => 'y')
    container.restore()
    assert.equal(container.make(A), 'a')
    assert.equal(container.make(B), 'b')
  })

  it('inject() works inside container.run() across await', async () => {
    class Db {}
    const container = createContainer()
    const seen = await container.run(async () => {
      await sleep(5)
      const first = inject(Db)
      await new Promise<void>((resolve) => setImmediate(resolve))
      return [first, inject(Db)]
    })
    assert.equal(seen[0], seen[1])
    assert.equal(seen[0], container.make(Db))
  })

  it('inject() works inside runWithContext() nested in container.run()', async () => {
    class Db {}
    const container = createContainer()
    const ctx = createRequestContext()
    const found = await container.run(() =>
      runWithContext(ctx, async () => {
        await sleep(1)
        return inject(Db)
      }),
    )
    assert.equal(found, container.make(Db))
  })

  it('inject() outside any container context throws FCT_E005', () => {
    assert.throws(() => inject(class Nothing {}), { code: 'FCT_E005' })
  })

  it('throws FCT_E003 for tokens it cannot construct', () => {
    const token = new InjectionToken<string>('Config value')
    const container = createContainer()
    assert.throws(() => container.make(token), { code: 'FCT_E003', message: /Config value/ })
    class NeedsArgs {
      readonly value: string
      constructor(value: string) {
        this.value = value
      }
    }
    assert.throws(() => container.make(NeedsArgs), { code: 'FCT_E003' })
    assert.throws(() => (container.make as (key: string) => unknown)('missing.key'), { code: 'FCT_E003' })
  })

  it('binds instances and string keys', () => {
    const token = new InjectionToken<number>('answer')
    const container = createContainer().instance(token, 42)
    assert.equal(container.make(token), 42)
    assert.equal(container.has(token), true)
    assert.equal(container.has('nope' as never), false)
  })
})

describe('graph validation', () => {
  it('reports the full cycle path', () => {
    class A {
      b = inject(B)
    }
    class B {
      c = inject(C)
    }
    class C {
      a = inject(A)
    }
    const container = createContainer()
    assert.throws(() => container.make(A), { code: 'FCT_E001', message: 'Dependency cycle: A → B → C → A' })
  })

  it('names InjectionTokens by description in a cycle', () => {
    const X = new InjectionToken<object>('X')
    const Y = new InjectionToken<object>('Y')
    const container = createContainer()
    container.singleton(X, () => container.make(Y))
    container.singleton(Y, () => container.make(X))
    assert.throws(() => container.make(X), { code: 'FCT_E001', message: /X → Y → X/ })
  })

  it('rejects a singleton that holds a disposable transient (FCT_E002)', () => {
    class Connection {
      dispose(): void {}
    }
    class Repo {
      connection = inject(Connection)
    }
    const container = createContainer().transient(Connection)
    assert.throws(() => container.make(Repo), { code: 'FCT_E002', message: /Repo.*Connection/ })
  })

  it('detects Symbol.asyncDispose and Symbol.dispose transients too', () => {
    class AsyncConn {
      async [Symbol.asyncDispose](): Promise<void> {}
    }
    class SyncConn {
      [Symbol.dispose](): void {}
    }
    class UsesAsync {
      c = inject(AsyncConn)
    }
    class UsesSync {
      c = inject(SyncConn)
    }
    const container = createContainer().transient(AsyncConn).transient(SyncConn)
    assert.throws(() => container.make(UsesAsync), { code: 'FCT_E002' })
    assert.throws(() => container.make(UsesSync), { code: 'FCT_E002' })
  })

  it('allows a non-disposable transient inside a singleton', () => {
    class Plain {}
    class Holder {
      plain = inject(Plain)
    }
    const container = createContainer().transient(Plain)
    assert.ok(container.make(Holder).plain instanceof Plain)
  })

  it('validate() eagerly resolves explicit singletons', () => {
    let created = 0
    class Eager {
      constructor() {
        created++
      }
    }
    const container = createContainer().singleton(Eager)
    assert.equal(created, 0)
    container.validate()
    assert.equal(created, 1)
    assert.equal(container.make(Eager), container.make(Eager))
    assert.equal(created, 1)
  })

  it('validate() surfaces a broken graph', () => {
    const Missing = new InjectionToken<string>('Missing')
    class Broken {
      value = inject(Missing)
    }
    const container = createContainer().singleton(Broken)
    assert.throws(() => container.validate(), { code: 'FCT_E003' })
  })
})

describe('disposal', () => {
  it('disposes in reverse creation order, including transients', async () => {
    const log: string[] = []
    const make = (name: string) =>
      class {
        dispose(): void {
          log.push(name)
        }
      }
    const First = make('first')
    const Second = make('second')
    const Third = make('third')
    const container = createContainer().singleton(First).singleton(Second).transient(Third)
    container.make(First)
    container.make(Third)
    container.make(Second)
    container.make(Third)
    await container.dispose()
    assert.deepEqual(log, ['third', 'second', 'third', 'first'])
  })

  it('awaits async disposers one after another', async () => {
    const log: string[] = []
    class Slow {
      async [Symbol.asyncDispose](): Promise<void> {
        log.push('slow:start')
        await sleep(10)
        log.push('slow:end')
      }
    }
    class Fast {
      dispose(): void {
        log.push('fast')
      }
    }
    const container = createContainer()
    container.make(Slow)
    container.make(Fast)
    await container.dispose()
    assert.deepEqual(log, ['fast', 'slow:start', 'slow:end'])
  })

  it('keeps disposing after an error and rethrows an AggregateError', async () => {
    const log: string[] = []
    class Bad {
      dispose(): void {
        log.push('bad')
        throw new Error('boom')
      }
    }
    class Good {
      dispose(): void {
        log.push('good')
      }
    }
    const container = createContainer()
    container.make(Good)
    container.make(Bad)
    await assert.rejects(container.dispose(), (error: unknown) => {
      assert.ok(error instanceof AggregateError)
      assert.equal(error.errors.length, 1)
      return true
    })
    assert.deepEqual(log, ['bad', 'good'])
  })

  it('supports `await using`', async () => {
    const log: string[] = []
    class Svc {
      dispose(): void {
        log.push('disposed')
      }
    }
    {
      await using container = createContainer()
      container.make(Svc)
    }
    assert.deepEqual(log, ['disposed'])
  })
})

const disposable = (name: string, log: string[]) =>
  class {
    dispose(): void {
      log.push(name)
    }
  }

describe('request-scoped transients', () => {
  it('disposes request transients in reverse order via disposeRequestContext, not container.dispose()', async () => {
    const log: string[] = []
    const First = disposable('first', log)
    const Second = disposable('second', log)
    const container = createContainer().transient(First).transient(Second)
    const ctx = createRequestContext()
    runWithContext(ctx, () => {
      container.make(First)
      container.make(Second)
    })
    await disposeRequestContext(ctx)
    assert.deepEqual(log, ['second', 'first'])
    await disposeRequestContext(ctx)
    await container.dispose()
    assert.deepEqual(log, ['second', 'first'])
  })

  it('does not hand a child context the parent disposables', async () => {
    const log: string[] = []
    const Svc = disposable('svc', log)
    const container = createContainer().transient(Svc)
    const parent = createRequestContext()
    runWithContext(parent, () => container.make(Svc))
    const child = createRequestContext({ locals: parent.locals })
    await disposeRequestContext(child)
    assert.deepEqual(log, [])
    await disposeRequestContext(parent)
    assert.deepEqual(log, ['svc'])
  })
})

describe('registration lock and owners', () => {
  it('throws FCT_E004 when resolving while registration is locked', () => {
    class Svc {}
    const container = createContainer()
    const control = containerControl(container)
    control.lockRegistration()
    control.setOwner('@acme/audit')
    assert.throws(() => container.make(Svc), { code: 'FCT_E004', message: /^\[@acme\/audit\]/ })
    control.unlockRegistration()
    assert.ok(container.make(Svc) instanceof Svc)
  })

  it('records the owner of explicit bindings', () => {
    class Mine {}
    class Core {}
    const container = createContainer()
    const control = containerControl(container)
    container.singleton(Core)
    control.setOwner('billing')
    container.singleton(Mine)
    const owners = Object.fromEntries(container.bindings().map((b) => [b.token, b.owner]))
    assert.deepEqual(owners, { Core: undefined, Mine: 'billing' })
  })
})
