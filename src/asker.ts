/**
 * Responsibility: Orchestrate neutral model selection, inference, budgets and structured answers.
 * Scope: Caller-configured provider policy; protocol transport belongs to CompletionEngine and adapters.
 */
import {createHash} from 'node:crypto'
import {validateImages,encodedImageSize} from './image-input.ts'
import type {ZodType} from 'zod'
import {CompletionEngine} from './completion.ts'
import {type ContextRequest, type ContextResolver, resolveContext} from './context.ts'
import {FileTemplateSource, PromptEngine} from './prompts.ts'
import {ProviderCircuit} from './provider-circuit.ts'
import {ModelRouter, parseModelTarget} from './routing.ts'
import type {SystemOne} from './system-one.ts'
import {ProviderDiscovery} from './discovery.ts'
import {childMetricsContext, emitMetric, calculateUsageCost, type MetricsSink} from './metrics.ts'
import {
    parseStructuredJsonResult,
    resolveResponseFormat,
} from './structured-json.ts'
import type {
    AskOptions,
    GenerationResult,
    ImageInput,
    ModelTarget,
    ProviderConfig,
    ProviderId,
} from './types.ts'

function providerOptionsEvidence(config: ProviderConfig, callOptions?: Record<string, unknown>): {keys: string[]; hash?: string} {
    const merged = {...(config.providerOptions ?? {}), ...(callOptions ?? {})}
    const keys = Object.keys(merged).sort()
    if (!keys.length)
        return {keys}
    const canonical = JSON.stringify(Object.fromEntries(keys.map(key => [key, merged[key]])))
    return {keys, hash: createHash('sha256').update(canonical).digest('hex')}
}

export interface AskerOptions {
    providers?: Record<string, ProviderConfig> | ProviderConfig[]
    providerState?: {providers: Record<string, ProviderConfig>}
    router?: ModelRouter
    routes?: Record<string, string | ModelTarget>
    fallbacks?: Record<string, Array<string | ModelTarget>>
    defaultModel?: string | ModelTarget
    preferLocal?: boolean
    completion?: CompletionEngine
    promptEngine?: PromptEngine
    promptsDir?: string | URL
    context?: ContextResolver
    contextResolver?: ContextResolver
    circuit?: ProviderCircuit
    metricsSink?: MetricsSink
    advicePath?: string | false
    systemOne?: SystemOne
}

type PreparedImages =
    | {ok:true;images:readonly ImageInput[];target?:ModelTarget;config?:ProviderConfig}
    | {ok:false;result:GenerationResult<never>}

function imageRejection(code:string,message:string,model?:ModelTarget):PreparedImages {
    return {ok:false,result:{ok:false,text:'',model:model??{providerId:'unknown',modelId:'unknown'},
        failure:{kind:'configuration',code,message,fatal:false,retryable:false}}}
}

export class Asker {
    private readonly providers = new Map<ProviderId, ProviderConfig>()
    private readonly completion: CompletionEngine
    private readonly promptEngine: PromptEngine
    private readonly router: ModelRouter
    private readonly circuit: ProviderCircuit
    private readonly defaultContext?: ContextResolver
    private readonly preferLocal: boolean
    private readonly metricsSink?: MetricsSink
    private readonly systemOne?: SystemOne
    private readonly imageDefault?: ModelTarget
    private previousLocalModel?: string

    constructor(options: AskerOptions = {}) {
        this.completion = options.completion ?? new CompletionEngine()
        this.promptEngine = options.promptEngine ?? (options.promptsDir ? new PromptEngine(new FileTemplateSource(options.promptsDir)) : new PromptEngine())
        this.circuit = options.circuit ?? new ProviderCircuit()
        this.defaultContext = options.contextResolver ?? options.context
        this.preferLocal = Boolean(options.preferLocal)
        this.metricsSink = options.metricsSink
        this.systemOne = options.systemOne
        const imageDefault=options.defaultModel??options.routes?.default
        if(imageDefault)this.imageDefault={...parseModelTarget(imageDefault)}

        // Configure router
        this.router = options.router ?? new ModelRouter({
            routes: options.routes,
            fallbacks: options.fallbacks,
            defaultModel: options.defaultModel,
            preferLocal: this.preferLocal,
            advicePath: options.advicePath,
        })

        // Configure providers (with environment variable auto-discovery)
        const explicit = options.providers
            ? Array.isArray(options.providers)
                ? Object.fromEntries(options.providers.map(p => [p.id, p]))
                : options.providers
            : options.providerState?.providers

        if (explicit) {
            for (const [id, config] of Object.entries(explicit))
                this.providers.set(id, config)
        } else {
            // Synchronous discovery from process.env
            const env = typeof process !== 'undefined' ? process.env : {}
            const rawHost = env.OLLAMA_HOST ?? env.LOCAL_LLM_URL ?? 'http://127.0.0.1:11434'
            const ollamaHost = rawHost.startsWith('http://') || rawHost.startsWith('https://')
                ? rawHost
                : `http://${rawHost}`
            const discovered: Record<string, ProviderConfig> = {
                ollama: {
                    id: 'ollama',
                    host: ollamaHost,
                    available: true,
                    local: true,
                },
                openai: {
                    id: 'openai',
                    apiKey: env.OPENAI_API_KEY,
                    baseUrl: env.OPENAI_BASE_URL,
                    available: Boolean(env.OPENAI_API_KEY || env.OPENAI_BASE_URL),
                },
                google: {
                    id: 'google',
                    apiKey: env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY,
                    baseUrl: env.GEMINI_BASE_URL,
                    available: Boolean(env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY),
                },
                anthropic: {
                    id: 'anthropic',
                    apiKey: env.ANTHROPIC_API_KEY,
                    baseUrl: env.ANTHROPIC_BASE_URL,
                    available: Boolean(env.ANTHROPIC_API_KEY),
                },
            }
            for (const [id, config] of Object.entries(discovered)) {
                if (config.available)
                    this.providers.set(id, config)
            }
        }
    }

    setProvider(config: ProviderConfig): this {
        this.providers.set(config.id, config)
        return this
    }

    getProvider(id: ProviderId): ProviderConfig | undefined {
        return this.providers.get(id)
    }

    getPromptEngine(): PromptEngine {
        return this.promptEngine
    }

    getCompletion(): CompletionEngine {
        return this.completion
    }

    getRouter(): ModelRouter {
        return this.router
    }

    /** Capture the exact image input and chosen transport before any asynchronous caller or routing work. */
    private prepareImages<T>(options:AskOptions<T>):PreparedImages {
        let images:readonly ImageInput[]
        try{images=validateImages(options.images)}
        catch(error){return imageRejection('image_input',(error as Error).message)}
        if(!images.length)return {ok:true,images}
        const requested=options.model?parseModelTarget(options.model):this.imageDefault
        if(typeof requested?.providerId!=='string'||!requested.providerId.trim()||typeof requested.modelId!=='string'||!requested.modelId.trim())
            return imageRejection('image_route','Image input requires an explicit model or explicitly configured default.')
        const target={...requested}
        const config=options.providerConfig??this.providers.get(target.providerId)
        if(!config||config.id!==target.providerId||config.enabled===false||config.available===false||
            (options.allowedProviders&&!options.allowedProviders.includes(target.providerId)))
            return imageRejection('image_route','The selected image provider/model is not eligible.',target)
        return {ok:true,images,target,config:{...config,redirect:'error'}}
    }

    /**
     * Executes a direct prompt with automatic text model routing and optional typed Zod schema validation.
     * Image input uses only the explicitly selected model or configured default.
     */
    async ask<T = unknown>(
        prompt: string,
        options: AskOptions<T> = {},
    ): Promise<GenerationResult<T>> {
        const prepared=this.prepareImages(options)
        if(!prepared.ok)return prepared.result
        const {images}=prepared
        const current = Object.fromEntries(this.providers)
        if (!images.length && !options.model && this.router.needsLocalAdviceCheck(options.task) && current.ollama && current.ollama.enabled !== false && current.ollama.available !== false) {
            const probe = await ProviderDiscovery.probeOllama(current.ollama.host, {redirect: current.ollama.redirect})
            current.ollama = {...current.ollama, available: probe.installed, models: probe.models}
        }
        const allowFallback = !images.length && !options.model && !options.providerConfig
        const failedProviders = new Set<string>()
        const eligibleProviders = () => Object.entries(current).filter(([id, config]) =>
            config.available !== false && config.enabled !== false && (!options.allowedProviders || options.allowedProviders.includes(id)) && (!allowFallback || (!this.circuit.failure(id) && !failedProviders.has(id))),
        ).map(([id]) => id)
        const available = eligibleProviders()
        const selected = !images.length && this.systemOne && !options.model && !options.providerConfig && options.task
            ? await this.router.select(options.task, options.routingContext?.query ?? prompt,
                this.systemOne, available, current, {
                    ...options.routingContext, previousLocalModel: this.previousLocalModel,
                    preferLocal: options.preferLocal ?? this.preferLocal,
                    metrics: options.metrics, metricsSink: options.metricsSink ?? this.metricsSink,
                })
            : undefined
        let target = prepared.target ?? selected ?? this.router.resolve(
            options.model ? parseModelTarget(options.model) : options.task,
            available,
            options.preferLocal ?? this.preferLocal,
            current,
        )
        let config = prepared.config ?? options.providerConfig
            ?? this.providers.get(target.providerId)
            ?? {id: target.providerId}
        if ((options.allowedProviders && !options.allowedProviders.includes(target.providerId)) ||
            (allowFallback && !available.includes(target.providerId))) return {
            ok: false, text: '', model: target,
            failure: {kind: 'configuration', message: 'No eligible configured provider/model target for this request.', fatal: false, retryable: false},
        }

        const format = options.schema
            ? resolveResponseFormat(options.schema)
            : undefined

        let attempt = 0
        const executeAttempt = async (callPrompt: string): Promise<GenerationResult<T>> => {
            attempt += 1
            const started = performance.now()
            const parentMetrics = options.metrics
            const callMetrics = parentMetrics ? childMetricsContext(parentMetrics) : undefined
            const providerEvidence = providerOptionsEvidence(config, options.providerOptions)
            const maxTokens = options.maxTokens ?? config.maxTokens
            const temperature = options.temperature ?? config.temperature
            const contextWindow = options.contextWindow ?? config.contextWindow
            const timeoutMs = options.timeoutMs ?? config.timeoutMs ?? (config.local ? 180_000 : 60_000)
            const serializedInput = callPrompt + (options.system ?? '') + (format ? JSON.stringify(format) : '')
            const inputBytes = new TextEncoder().encode(serializedInput).length + encodedImageSize(images)
            if (options.maxInputBytes !== undefined && (!Number.isSafeInteger(options.maxInputBytes) || options.maxInputBytes <= 0)) return {
                ok: false,
                text: '',
                model: target,
                failure: {
                    kind: 'configuration',
                    code: 'input_size_config',
                    message: 'maxInputBytes must be a positive safe integer.',
                    fatal: false,
                    retryable: false,
                },
            }
            if (options.maxInputBytes !== undefined && inputBytes > options.maxInputBytes) return {
                ok: false,
                text: '',
                model: target,
                failure: {
                    kind: 'configuration',
                    code: 'input_size',
                    message: `Model input exceeds byte limit (${inputBytes} > ${options.maxInputBytes}). Narrow context or explicitly revise the byte limit.`,
                    fatal: false,
                    retryable: false,
                },
            }

            // Token budgets are token-denominated. Bytes remain only a serialization guard.
            // The pre-call estimate is conservative and is reconciled to provider-reported usage.
            const estimatedInputTokens = Math.max(1, Math.ceil(inputBytes / 3))
            const maxOutputTokens = Math.max(1, maxTokens ?? 1024)
            const reservation = estimatedInputTokens + maxOutputTokens
            const tokenBudget = options.tokenBudget
            if (tokenBudget && (!Number.isSafeInteger(tokenBudget.remainingTokens) || tokenBudget.remainingTokens < 0)) return {
                ok: false,
                text: '',
                model: target,
                failure: {
                    kind: 'configuration',
                    code: 'actor_budget_policy',
                    message: 'Token budget remainingTokens must be a non-negative safe integer.',
                    fatal: false,
                    retryable: false,
                },
            }
            if (tokenBudget && reservation > tokenBudget.remainingTokens && tokenBudget.requestExtension) {
                const granted = await tokenBudget.requestExtension({
                    requiredTokens: reservation,
                    remainingTokens: tokenBudget.remainingTokens,
                    estimatedInputTokens,
                    maxOutputTokens,
                    providerId: target.providerId,
                    modelId: target.modelId,
                    local: config.local === true,
                })
                if (!Number.isSafeInteger(granted) || granted < 0 || !Number.isSafeInteger(tokenBudget.remainingTokens + granted)) return {
                    ok: false,
                    text: '',
                    model: target,
                    failure: {
                        kind: 'configuration',
                        code: 'actor_budget_policy',
                        message: 'Token-budget policy returned an invalid extension.',
                        fatal: false,
                        retryable: false,
                    },
                }
                tokenBudget.remainingTokens += granted
            }
            if (tokenBudget && reservation > tokenBudget.remainingTokens) return {
                ok: false,
                text: '',
                model: target,
                failure: {
                    kind: 'configuration',
                    code: 'actor_budget',
                    message: `Actor token budget exceeded before provider call (estimated input ${estimatedInputTokens} tokens, reservation ${reservation}, remaining ${tokenBudget.remainingTokens}). Narrow context or explicitly revise the budget.`,
                    fatal: false,
                    retryable: false,
                },
            }
            if (tokenBudget) tokenBudget.remainingTokens -= reservation

            const res = await this.circuit.execute(target, () => this.completion.generate(
                callPrompt,
                target,
                config,
                {
                    system: options.system,
                    ...(images.length?{images}:{}),
                    temperature,
                    maxTokens,
                    contextWindow,
                    providerOptions: options.providerOptions,
                    format,
                    signal: options.signal,
                    timeoutMs,
                },
            )) as GenerationResult<T>
            const usage = res.usage
            const local = config.local
            if (res.ok && local) this.previousLocalModel = `${target.providerId}/${target.modelId}`
            const costUsd = typeof res.costUsd === 'number' && Number.isFinite(res.costUsd) && res.costUsd >= 0 ? res.costUsd : calculateUsageCost(usage, config.pricing)
            if (tokenBudget) {
                const reportedTokens = usage?.available && Number.isSafeInteger(usage.totalTokens) && usage.totalTokens > 0
                    ? usage.totalTokens
                    : undefined
                const estimatedOutputTokens = Math.max(1, Math.ceil(new TextEncoder().encode(res.text ?? '').length / 3))
                const chargedTokens = reportedTokens ?? (estimatedInputTokens + estimatedOutputTokens)
                tokenBudget.remainingTokens = Math.max(0, tokenBudget.remainingTokens + reservation - chargedTokens)
            }
            emitMetric(options.metricsSink ?? this.metricsSink, {
                kind: 'llm',
                timestamp: new Date().toISOString(),
                providerId: target.providerId,
                modelId: target.modelId,
                local,
                ...(costUsd !== null ? {costUsd} : {}),
                promptTokens: usage?.promptTokens ?? 0,
                completionTokens: usage?.completionTokens ?? 0,
                totalTokens: usage?.totalTokens ?? 0,
                latencyMs: performance.now() - started,
                success: res.ok,
                error: res.failure?.message,
                failureKind: res.failure?.kind,
                finishReason: res.finishReason,
                taskClass: callMetrics?.taskClass ?? options.task,
                traceId: callMetrics?.traceId,
                spanId: callMetrics?.spanId,
                parentSpanId: callMetrics?.parentSpanId,
                tags: callMetrics?.tags,
                attempt,
                metadata: {
                    ...(maxTokens !== undefined ? {maxTokens} : {}),
                    ...(temperature !== undefined ? {temperature} : {}),
                    ...(contextWindow !== undefined ? {contextWindow} : {}),
                    timeoutMs,
                    ...(providerEvidence.keys.length ? {providerOptionKeys: providerEvidence.keys, providerOptionsHash: providerEvidence.hash} : {}),
                },
            })
            return {...res, local, ...(costUsd !== null ? {costUsd} : {})}
        }

        const executeCall = async (callPrompt: string): Promise<GenerationResult<T>> => {
            while (true) {
                const result = await executeAttempt(callPrompt)
                if (result.ok || !(result.failure?.fatal || result.failure?.retryable) || !allowFallback || options.signal?.aborted)
                    return result
                failedProviders.add(target.providerId)
                const remaining = eligibleProviders()
                if (!remaining.length) return result
                const next = this.router.resolve(options.task, remaining, options.preferLocal ?? this.preferLocal, current)
                // Explicit custom routers must not defeat provider exclusion or loop.
                if (!remaining.includes(next.providerId)) return result
                target = next
                config = this.providers.get(target.providerId) ?? {id: target.providerId}
            }
        }

        let effectivePrompt = prompt
        const reqContext = options.context
        const activeResolver = (typeof reqContext === 'function' || (reqContext && 'resolve' in reqContext))
            ? (reqContext as ContextResolver)
            : this.defaultContext

        if (activeResolver) {
            const req: ContextRequest = (reqContext && typeof reqContext === 'object' && 'query' in reqContext)
                ? reqContext as ContextRequest
                : {query: prompt}
            const contextText = await resolveContext(activeResolver, req)
            if (contextText) {
                effectivePrompt = `## Retrieved Context\n${contextText}\n\n## Question\n${prompt}`
            }
        }

        const initial = await executeCall(effectivePrompt)
        if (!initial.ok || !options.schema)
            return initial

        // Parse and validate structured JSON
        const parsed = parseStructuredJsonResult(initial.text, options.schema)
        if (parsed.ok)
            return {...initial, data: parsed.data}

        // Bounded corrective retry if requested
        const maxRetries = Math.max(0, options.maxRetries ?? 0)
        let lastResult = initial
        let lastError = parsed.message

        for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
            const correctionPrompt = `${effectivePrompt}\n\nPrevious response failed validation:\n${lastError}\nPlease output the correct JSON matching the required schema.`
            const retryRes = await executeCall(correctionPrompt)
            if (!retryRes.ok)
                return retryRes

            const retryParsed = parseStructuredJsonResult(retryRes.text, options.schema)
            if (retryParsed.ok)
                return {...retryRes, data: retryParsed.data}

            lastResult = retryRes
            lastError = retryParsed.message
        }

        return {
            ...lastResult,
            ok: false,
            failure: {
                kind: 'invalid_response',
                message: `JSON schema validation failed: ${lastError}`,
                retryable: false,
                fatal: false,
            },
        }
    }

    /**
     * Convenience method for typed structured JSON generation.
     */
    async json<T>(
        prompt: string,
        schema: ZodType<T>,
        options: Omit<AskOptions<T>, 'schema'> = {},
    ): Promise<GenerationResult<T>> {
        return this.ask(prompt, {...options, schema})
    }

    /**
     * Convenience method for local-preferred execution (defaults to Ollama / local models).
     * Explicit model/task routes remain authoritative.
     */
    async local<T = unknown>(
        prompt: string,
        options: AskOptions<T> = {},
    ): Promise<GenerationResult<T>> {
        return this.ask(prompt, {...options, preferLocal: true})
    }

    /**
     * Loads a prompt template, resolves context injection, renders variables, and executes the request.
     */
    async prompt<T = unknown>(
        templateName: string,
        data: Record<string, unknown> = {},
        options: AskOptions<T> & {contextResolver?: ContextResolver} = {},
    ): Promise<GenerationResult<T>> {
        const prepared=this.prepareImages(options)
        if(!prepared.ok)return prepared.result
        if(prepared.target)
            options={...options,images:prepared.images,model:prepared.target,providerConfig:prepared.config}
        const {content, manifest} = await this.promptEngine.load(templateName)
        const variables = {...data}

        // Context injection
        const reqContext = options.context
        const contextResolver = (typeof reqContext === 'function' || (reqContext && 'resolve' in reqContext))
            ? (reqContext as ContextResolver)
            : (options.contextResolver ?? this.defaultContext)

        if (contextResolver) {
            const request: ContextRequest = (reqContext && typeof reqContext === 'object' && 'query' in reqContext)
                ? (reqContext as ContextRequest)
                : {
                    query: String(data.inputText ?? data.prompt ?? data.query ?? ''),
                    taskType: options.task ?? (typeof manifest.taskType === 'string' ? manifest.taskType : undefined),
                    history: Array.isArray(data.history) ? data.history : undefined,
                }
            const contextText = await resolveContext(contextResolver, request)
            if (contextText)
                variables.context = contextText
        }

        const renderedPrompt = this.promptEngine.render(content, variables)
        const system = options.system ?? (typeof manifest.system === 'string' ? manifest.system : undefined)

        return this.ask(renderedPrompt, {
            ...options,
            system,
        })
    }

    /**
     * Convenience method for template-based typed structured JSON generation.
     */
    async promptJson<T>(
        templateName: string,
        data: Record<string, unknown>,
        schema: ZodType<T>,
        options: Omit<AskOptions<T>, 'schema'> = {},
    ): Promise<GenerationResult<T>> {
        return this.prompt(templateName, data, {...options, schema})
    }
}
