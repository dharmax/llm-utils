/**
 * Responsibility: Resolve a registered provider adapter and construct its generation request.
 * Scope: Protocol dispatch; image capability and transport requirements, not model routing.
 */
import {
    AnthropicAdapter,
    GoogleAdapter,
    OllamaProvider,
    OpenAIAdapter,
} from './adapters.ts'
import type {
    GenerateOptions,
    ImageInput,
    GenerationResult,
    ModelTarget,
    ProviderAdapter,
    ProviderConfig,
    ResponseFormat,
} from './types.ts'

import {validateImages} from './image-input.ts'

export interface CompletionOptions {
    images?: readonly ImageInput[]
    system?: string
    temperature?: number
    maxTokens?: number
    contextWindow?: number
    providerOptions?: Record<string, unknown>
    format?: ResponseFormat
    signal?: AbortSignal
    timeoutMs?: number
}

export function builtInAdapters(): ProviderAdapter[] {
    return [
        new OpenAIAdapter(),
        new GoogleAdapter(),
        new AnthropicAdapter(),
        new OllamaProvider(),
    ]
}

export class CompletionEngine {
    private readonly adapters = new Map<string, ProviderAdapter>()

    constructor(adapters: Iterable<ProviderAdapter> = builtInAdapters()) {
        for (const adapter of adapters)
            this.registerAdapter(adapter)
    }

    registerAdapter(adapter: ProviderAdapter): this {
        this.adapters.set(adapter.id, adapter)
        return this
    }

    getRegisteredProviderIds(): string[] {
        return [...this.adapters.keys()]
    }

    async generate(
        prompt: string,
        model: ModelTarget,
        config: ProviderConfig,
        options: CompletionOptions = {},
    ): Promise<GenerationResult> {
        let images:readonly ImageInput[]
        try {images=validateImages(options.images)}
        catch(error){return {ok:false,text:'',model,failure:{kind:'configuration',code:'image_input',message:(error as Error).message,fatal:false,retryable:false}}}
        if(images.length&&(config.id!==model.providerId||typeof model.modelId!=='string'||!model.modelId.trim()||config.enabled===false||config.available===false))
            return {ok:false,text:'',model,failure:{kind:'configuration',code:'image_route',message:'The selected image provider/model is not eligible.',fatal:false,retryable:false}}
        let adapter = this.adapters.get(model.providerId)
        if (!adapter && config.baseUrl) {
            // Universal fallback: OpenAI wire protocol is the industry standard for custom endpoints
            adapter = new OpenAIAdapter(model.providerId)
        }

        if (!adapter) {
            return {
                ok: false,
                text: '',
                model,
                failure: {
                    kind: 'unsupported',
                    message: `No adapter registered for provider: ${model.providerId}`,
                    retryable: false,
                    fatal: true,
                },
            }
        }

        if(images.length&&adapter.supportsImages!==true)return {ok:false,text:'',model,failure:{kind:'unsupported',message:'This adapter does not declare image input support.',fatal:false,retryable:false}}
        const generateOptions: GenerateOptions = {
            modelId: model.modelId,
            prompt,
            ...(images.length?{images}:{}),
            config:images.length?{...config,redirect:'error'}:config,
            system: options.system,
            temperature: options.temperature,
            maxTokens: options.maxTokens,
            contextWindow: options.contextWindow,
            providerOptions: options.providerOptions,
            format: options.format,
            signal: options.signal,
            timeoutMs: options.timeoutMs,
        }

        try {
            return await adapter.generate(generateOptions)
        } catch (err) {
            return {
                ok: false,
                text: '',
                model,
                failure: {
                    kind: 'provider',
                    message: err instanceof Error ? err.message : String(err),
                    retryable: false,
                    fatal: true,
                    raw: err,
                },
            }
        }
    }
}
