function initScope<T>() {
    let current: T | undefined
    const currentScope = (): T | undefined => current

    function useScope(): T {
        if (!current) {
            throw new ReferenceError(`useScope() called outside of a scope`)
        }
        return current
    }

    /** 同步地在指定作用域中执行 fn */
    function runIn<R>(scope: T, fn: () => R): R {
        const previous = current
        current = scope
        try {
            return fn()
        } finally {
            current = previous
        }
    }

    /** 绑定当前作用域，用于事件监听、定时器等回调 */
    function bind<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
        const scope = useScope()
        return (...args) => runIn(scope, () => fn(...args))
    }

    return { currentScope, useScope, runIn, bind }
}

//=================================================================================

/** 只依赖 AbortSignal 的工具与定时器，可脱离 Scope 单独使用 */

export interface TimerOptions {
    readonly signal: AbortSignal
    /** 在 Node / Bun 中不让定时器阻止进程退出 */
    readonly unref?: boolean
}

export const noop = () => { }

/** 订阅一次中止事件（已中止则立即执行），返回供 using 使用的退订句柄 */
export function onAbort(signal: AbortSignal, listener: () => void): Disposable {
    if (signal.aborted) {
        listener()
    } else {
        signal.addEventListener(`abort`, listener, { once: true })
    }
    return { [Symbol.dispose]: () => signal.removeEventListener(`abort`, listener) }
}

/** 等待 value，中止时立即以 signal.reason 拒绝（底层操作需自行接收 signal 才会真正停止） */
export async function abortable<T>(value: T, signal: AbortSignal): Promise<Awaited<T>> {
    const { promise, reject } = Promise.withResolvers<never>()
    using _subscription = onAbort(signal, () => reject(signal.reason))
    // promise 排在前面：已中止时优先于任何已就绪的 value
    return await Promise.race([promise, value])
}

/** 限时执行 task；ms 超出定时器上限（含 Infinity）视为不限时 */
export async function deadline(task: () => unknown, ms: number): Promise<void> {
    const limit = new AbortController()
    const timer = ms < 2 ** 31
        ? setTimeout(() => limit.abort(new DOMException(`Timed out after ${ms}ms`, `TimeoutError`)), ms)
        : undefined
    try {
        await abortable(Promise.try(task), limit.signal)
    } finally {
        clearTimeout(timer)
    }
}

/** 一次性定时器，返回幂等的取消函数。signal 中止后调用无效果 */
export function timeout(callback: () => void, ms: number, options: TimerOptions): () => void {
    return schedule(setTimeout, callback, ms, options)
}

/** 周期定时器，约定同 timeout */
export function interval(callback: () => void, ms: number, options: TimerOptions): () => void {
    return schedule(setInterval, callback, ms, options)
}

/** 到时或中止时 resolve，之后可按需检查 signal.aborted */
export function sleep(ms: number, options: TimerOptions): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    schedule(setTimeout, resolve, ms, options, resolve)
    return promise
}

export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number, options: TimerOptions) {
    let cancel: () => void = noop
    const debounced = (...args: A) => {
        cancel()
        cancel = timeout(() => fn(...args), ms, options)
    }
    return Object.assign(debounced, { cancel: () => cancel() })
}

function schedule(
    set: typeof setTimeout | typeof setInterval,
    callback: () => void,
    ms: number,
    { signal, unref = false }: TimerOptions,
    onAborted: () => void = noop,
): () => void {
    if (signal.aborted) {
        onAborted()
        return noop
    }
    const timer = set(() => {
        if (set === setTimeout) {
            cancel()
        }
        callback()
    }, ms)
    // clearTimeout 同样能清除 interval
    const subscription = onAbort(signal, () => {
        clearTimeout(timer)
        onAborted()
    })
    const cancel = () => {
        clearTimeout(timer)
        subscription[Symbol.dispose]()
    }
    if (unref) {
        (timer as { unref?: () => void }).unref?.()
    }
    return cancel
}

//=================================================================================

export class ScopeError extends Error {
    override readonly name = `ScopeError`
    readonly path: string
    readonly stage: `setup` | `dispose`

    constructor(path: string, stage: `setup` | `dispose`, cause: unknown) {
        super(`scope "${path}" ${stage} failed`, { cause })
        this.path = path
        this.stage = stage
    }
}

export interface DisposeErrorContext {
    readonly phase: `react-unmount` | `signal` | `app-exit` | `manual`
    readonly scope?: Scope
}

export type DisposeErrorSink = (error: unknown, context: DisposeErrorContext) => void

// 挂在 globalThis 上，使模块的多份副本共享同一个 sink
const SINK_KEY: unique symbol = Symbol.for(`@silvery/scope/disposeErrorSink`)
const host = globalThis as typeof globalThis & { [SINK_KEY]?: { sink: DisposeErrorSink } }
const registry = (host[SINK_KEY] ??= {
    sink: (error, { phase, scope }) => {
        console.error(`[scope dispose error] phase=${phase} scope=${scope?.path ?? `?`}`, error)
    },
})

export function setDisposeErrorSink(sink: DisposeErrorSink): void {
    registry.sink = sink
}

/** 供 fire-and-forget 场景使用，永不抛出 */
export function reportDisposeError(error: unknown, context: DisposeErrorContext): void {
    // 上报失败（含异步 sink 的拒绝）不能打断清理流程
    Promise.try(registry.sink, error, context).catch(noop)
}

//=================================================================================

export interface ScopeOptions {
    readonly name?: string
    readonly parent?: Scope
    /** 额外的取消来源 */
    readonly signal?: AbortSignal
    /** 释放时等待 setup 及每个清理项的上限（毫秒），默认继承父级；Infinity 表示不限 */
    readonly timeout?: number
}

export type ChildOptions = Omit<ScopeOptions, `parent`>

export interface ScopeSnapshot {
    readonly name: string
    readonly state: `setup` | `active` | `disposing`
    /** effect 的创建位置 */
    readonly origin?: string
    readonly children: ScopeSnapshot[]
}

export class ContextKey<T> {
    readonly name: string
    readonly fallback?: T

    constructor(name: string, fallback?: T) {
        this.name = name
        this.fallback = fallback
    }
}

/**
 * 生命周期树上的一个节点。
 * 释放顺序：中止 signal → 等待 setup → 子作用域（后建先释放）→ 自身资源（LIFO）。
 */
const { currentScope, useScope, runIn, bind } = initScope<Scope>();
export class Scope implements AsyncDisposable {
    readonly name: string
    readonly path: string
    readonly signal: AbortSignal

    readonly #parent?: Scope
    readonly #timeout: number
    readonly #controller = new AbortController()
    readonly #stack = new AsyncDisposableStack()
    readonly #children = new Set<Scope>()
    readonly #values = new Map<ContextKey<unknown>, unknown>()
    #ready = Promise.resolve()
    /** 仅在 setup 进行中存在 */
    #setup?: Promise<void>
    #closing?: Promise<void>
    #origin?: string

    constructor({ name = `anonymous`, parent, signal, timeout }: ScopeOptions = {}) {
        parent?.signal.throwIfAborted()
        this.name = name
        this.path = parent ? `${parent.path}/${name}` : name
        this.#parent = parent
        this.#timeout = timeout ?? (parent ? parent.#timeout : 10_000)
        this.signal = AbortSignal.any(
            [this.#controller.signal, parent?.signal, signal].filter((source) => source !== undefined),
        )
        if (parent) {
            parent.#children.add(this)
        }
    }

    /** effect 初始化完成时 resolve，失败时先回滚再 reject */
    get ready(): Promise<void> {
        return this.#ready
    }

    child(options?: ChildOptions): Scope {
        return new Scope({ ...options, parent: this })
    }

    /** 唯一的资源登记入口。作用域已释放时立即回收，避免泄漏 */
    use<T extends Cleanup>(cleanup: T): T {
        const dispose = toDisposer(cleanup)
        if (dispose) {
            const release = () => this.#guard(dispose)
            if (this.#stack.disposed) {
                release().catch((error) => this.#report(error))
            } else {
                this.#stack.defer(release)
            }
        }
        return cleanup
    }

    /**
     * 创建子作用域并执行 setup，其返回（或产出）的清理项自动登记。
     * setup 内已经 use() 过的资源无需再返回。
     */
    effect(setup: (scope: Scope) => EffectResult, options?: ChildOptions): Scope {
        const scope = this.child(options)
        scope.#start(setup)
        return scope
    }

    set<T>(key: ContextKey<T>, value: T): this {
        this.#values.set(key, value)
        return this
    }

    /** 沿父链查找 */
    get<T>(key: ContextKey<T>): T | undefined {
        if (this.#values.has(key)) {
            return this.#values.get(key) as T
        }
        return this.#parent ? this.#parent.get(key) : key.fallback
    }

    inspect(): ScopeSnapshot {
        return {
            name: this.name,
            state: this.signal.aborted ? `disposing` : this.#setup ? `setup` : `active`,
            origin: this.#origin,
            children: this.#children.values().map((child) => child.inspect()).toArray(),
        }
    }

    /** 幂等：所有调用方得到同一个结果 */
    disposeAsync(reason?: unknown): Promise<void> {
        if (!this.#closing) {
            // 先缓存再 abort，abort 监听器里重入时拿到的是同一个
            const { promise, resolve } = Promise.withResolvers<void>()
            this.#closing = promise
            this.#controller.abort(reason)
            resolve(this.#close())
        }
        return this.#closing
    }

    /** 只发起释放、不等待。在 setup 或清理函数内部撤销自身时使用，避免互相等待 */
    cancel(reason?: unknown): void {
        this.disposeAsync(reason).catch((error) => this.#report(error))
    }

    [Symbol.asyncDispose](): Promise<void> {
        return this.disposeAsync()
    }

    #start(setup: (scope: Scope) => EffectResult): void {
        const settled = Promise.withResolvers<void>()
        this.#setup = settled.promise
        this.#origin = new Error().stack

        // Promise.try 同步执行回调：同步资源立即登记，同步异常转为 rejection
        this.#ready = Promise.try(() => runIn(this, () => collect(setup(this), this)))
            .finally(() => {
                this.#setup = undefined
                settled.resolve()
            })
            .catch(async (error) => {
                // 须在回滚之前判断：回滚本身会中止 signal
                if (!isCancel(error, this.signal)) {
                    this.#report(new ScopeError(this.path, `setup`, error))
                }
                // 释放若已由他人发起，其错误归发起方处理
                await (this.#closing?.catch(noop) ?? this.disposeAsync().catch((reason) => this.#report(reason)))
                throw error
            })
        // 错误已上报，不读取 ready 时也不产生 unhandled rejection
        this.#ready.catch(noop)
    }

    async #close(): Promise<void> {
        // 先等 setup 结束，期间产出的清理项照常入栈
        const settled = this.#guard(() => this.#setup)
        await Promise.allSettled([settled])
        // 依次压到栈顶，由原生栈决定顺序并聚合错误
        this.#stack.defer(() => settled)
        for (const child of this.#children) {
            this.#stack.use(child)
        }
        try {
            await this.#stack.disposeAsync()
        } finally {
            if (this.#parent) {
                this.#parent.#children.delete(this)
            }
        }
    }

    #guard(task: () => unknown): Promise<void> {
        return deadline(task, this.#timeout).catch((cause) => {
            throw new ScopeError(this.path, `dispose`, cause)
        })
    }

    #report(error: unknown): void {
        reportDisposeError(error, { phase: `manual`, scope: this })
    }
}

function isCancel(error: unknown, signal: AbortSignal): boolean {
    if (!signal.aborted) {
        return false
    }
    const { name, cause } = (error ?? {}) as Partial<Error>
    return error === signal.reason || cause === signal.reason || name === `AbortError`
}

//=================================================================================

/** 清理函数、可释放对象，或无需清理 */
export type Cleanup = (() => unknown) | Disposable | AsyncDisposable | null | undefined | void

export type EffectResult = Cleanup | PromiseLike<Cleanup> | Iterable<Cleanup> | AsyncIterable<Cleanup>

/** 释放协议优先于函数调用，与原生 use() 语义一致 */
export function toDisposer(cleanup: any): (() => unknown) | undefined {
    if (cleanup === null || cleanup === undefined) {
        return
    }
    const dispose = cleanup[Symbol.asyncDispose] ?? cleanup[Symbol.dispose]
    if (typeof dispose === `function`) {
        return () => dispose.call(cleanup)
    }
    if (typeof cleanup === `function`) {
        return cleanup as () => unknown
    }
    throw new TypeError(`Invalid cleanup`)
}

/** 把任意返回形态交给 scope.use()：同步形态同步完成，异步形态返回 Promise */
export function collect(result: any, scope: Scope): void | Promise<void> {
    if (result && typeof result === `object`) {
        if (typeof result.then === `function`) {
            return Promise.resolve(result).then((value) => runIn(scope, () => collect(value, scope)))
        }
        // 生成器兼具迭代与释放协议，按迭代器处理；其它可释放对象（如 Node Stream）即使可迭代也按资源处理
        const isResource = !(`next` in result) && (Symbol.asyncDispose in result || Symbol.dispose in result)
        if (!isResource && Symbol.asyncIterator in result) {
            return collectAsync(result[Symbol.asyncIterator](), scope)
        }
        if (!isResource && Symbol.iterator in result) {
            return collectSync(result[Symbol.iterator](), scope)
        }
    }
    scope.use(result)
}

function collectSync(iterator: Iterator<Cleanup>, scope: Scope): void {
    let done: boolean | undefined
    try {
        do {
            const step = iterator.next()
            scope.use(step.value)
            done = step.done
        } while (!done)
    } finally {
        // 仅在中途被打断时关闭迭代器
        if (!done) {
            iterator.return?.()
        }
    }
}

async function collectAsync(iterator: AsyncIterator<Cleanup>, scope: Scope): Promise<void> {
    let done: boolean | undefined
    try {
        while (!done && !scope.signal.aborted) {
            const step = await runIn(scope, () => iterator.next())
            scope.use(step.value)
            done = step.done
        }
    } finally {
        if (!done) {
            await iterator.return?.()
        }
    }
}

/** 为任意对象附加释放协议（覆盖同名协议），dispose 最多执行一次 */
export function disposable<T extends object>(value: T, dispose: (value: T) => Promise<void>): T & AsyncDisposable
export function disposable<T extends object>(value: T, dispose: (value: T) => void): T & Disposable
export function disposable<T extends object>(value: T, dispose: (value: T) => unknown): T {
    let released = false
    let result: unknown
    const release = () => {
        if (!released) {
            released = true
            result = dispose(value)
        }
        return result
    }
    return Object.assign(value, {
        [Symbol.dispose]() {
            // 仅首次释放负责上报，避免同一错误重复记录
            if (!released) {
                Promise.resolve(release()).catch((error) => reportDisposeError(error, { phase: `manual` }))
            }
        },
        async [Symbol.asyncDispose]() {
            await release()
        },
    })
}

//=================================================================================

export type Task<T> = (scope: Scope) => Generator<unknown, T, unknown>

export interface WithScopeOptions {
    /** 外部取消信号 */
    readonly signal?: AbortSignal
    /** 默认为当前作用域；没有时新建根作用域 */
    readonly parent?: Scope
}

/** 带类型的等待：const user = yield* wait(fetchUser()) */
export function* wait<T>(value: T): Generator<unknown, Awaited<T>, unknown> {
    return (yield value) as Awaited<T>
}

/** 在新作用域中运行任务，任务退出后自动释放 */
export async function withScope<T>(
    task: Task<T>,
    { signal, parent = currentScope() }: WithScopeOptions = {},
): Promise<T> {
    signal?.throwIfAborted()
    await using scope = new Scope({ parent, signal })

    const iterator = runIn(scope, () => task(scope))
    let resume = () => iterator.next()
    while (true) {
        // 放在 try 之外：生成器自身抛出的错误直接向外传播
        const step = runIn(scope, resume)
        if (step.done) {
            return step.value
        }
        try {
            const value = await abortable(step.value, scope.signal)
            resume = () => iterator.next(value)
        } catch (error) {
            resume = () => iterator.throw(error)
        }
    }
}
