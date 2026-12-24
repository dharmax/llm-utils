# @dharmax/llm-utils

Ultra-lean, strictly typed TypeScript primitives for LLM execution, automatic structured JSON with auto-repair, dynamic model routing, local LLM support (Ollama / OpenAI-compatible), prompt templates, context injection, autonomous tool execution (`LLMActor`), multi-turn sessions, and telemetry metrics.

```
Zero-Config Setup  →  1-Line Asks  →  Typed JSON (Zod)  →  Autonomous Acting  →  Modern Bun Native
```

---


## Audio transcription

`transcribeAudio({bytes, mimeType}, {config, modelId, signal, timeoutMs})`
returns a `GenerationResult` containing literal transcript text or a bounded
failure. The caller explicitly selects a speech-capable model and configured
provider; it does not route, retry, send URLs, or fall back to another model.
Ollama accepts WAV via its [transcription endpoint](https://docs.ollama.com/api/audio-transcriptions);
OpenAI-compatible Groq and OpenAI use a multipart file, while
[OpenRouter](https://openrouter.ai/blog/tutorials/transcription-on-openrouter/)
uses base64 JSON with zero-retention and no-data-collection preferences.
The caller retains responsibility for consent, provider eligibility, cost,
speech-model/format availability, and how untrusted transcripts are used.
All uploads are limited to 8 MiB; redirects are refused.

## Highlights

* **Pure Modern Bun**: Built natively for Bun. Direct execution from `.ts` TypeScript source via the `"bun"` export condition with zero bundle or compilation overhead.
* **First-Class Local LLM Support**: Native Ollama provider with `/api/chat`, host auto-detection (`OLLAMA_HOST` / `LOCAL_LLM_URL`), model discovery via `/api/tags`, and local-preferred routing for offline/private workloads.
* **Direct OpenAI Responses API**: Native OpenAI requests use `/responses`, including `max_output_tokens` and `text.format` structured output. Custom OpenAI-compatible `baseUrl` endpoints stay on Chat Completions for compatibility.
* **OpenAI-Compatible Local Servers**: Seamlessly connects to vLLM, LM Studio, LocalAI, or llama.cpp servers via custom `baseUrl`.
* **Zero-Ceremony Setup**: Automatically reads `OPENAI_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY`, `ANTHROPIC_API_KEY`, `OLLAMA_HOST`, and `LOCAL_LLM_URL` from `process.env`.
* **Automatic Typed JSON (`asker.json()`)**: Injects provider-native schema, strips markdown fences, repairs malformed JSON with `jsonrepair` (crucial for small local models like 3B/7B), and returns inferred `data: z.infer<typeof schema>`.
* **Autonomous Acting & Tool Execution (`LLMActor`)**: Bounded think-act-observe loops with strongly typed Zod parameter schemas, execution sandboxing, step-by-step control, and lifecycle hooks.
* **Dynamic Multi-Tier Routing**: Route by task alias (`code`, `fast`, `reasoning`, `creative`, `local`), direct provider target (`'openai/gpt-4o'`), bare model name (`'llama3.2'`, `'deepseek-r1'`, `'qwen2.5-coder'`), or custom routing hooks.
* **Fatal-Provider Circuit Breaker**: Prevents redundant network calls after fatal failures (e.g., quota exhaustion, invalid auth).
* **Multi-Turn Sessions (`LLMSession`)**: Stateful conversation tracking with sliding history and metrics.
* **Telemetry & Event Broadcasting (`LlmMetrics`)**: Measure latency, token usage, and costs with optional [`@dharmax/pubsub`](../pubsub) event broadcasting.

---

## Installation

```sh
bun add @dharmax/llm-utils zod
```

---

## Quick Reference / API Cheat Sheet

| Primitive | Primary Methods | Description |
| :--- | :--- | :--- |
| **`Asker`** | `ask(prompt, opts)`<br>`json(prompt, schema, opts)`<br>`local(prompt, opts)`<br>`prompt(name, vars, opts)`<br>`promptJson(name, vars, schema, opts)` | Unified LLM client with provider routing, schema validation, and template support. |
| **`LLMActor`** | `run(goal, opts)`<br>`step(goal, history, ctx, opts)`<br>`registerTool(tool)` | Autonomous tool execution loop (Think-Act-Observe) with error boundaries and budget control. |
| **`LLMPipeline`** | `run(goal, opts)`<br>`preprocess(goal)`<br>`plan(intent)` | Native multi-phase orchestrator (Preprocess → Plan → Scoped Act → Verify). |
| **`LLMSession`** | `ask(prompt, opts)`<br>`prompt(name, vars, opts)`<br>`clear()` | Stateful multi-turn conversation wrapper with sliding history. |
| **`PromptEngine`** | `load(name)`<br>`render(template, vars)` | Multipart prompt template engine with YAML/JSON frontmatter and dot-notation paths. |
| **`FileTemplateSource`** | `load(name)` | Filesystem template loader for `.prompt`, `.md`, and `.txt` files. |
| **`LlmMetrics`** | `record(event)`<br>`totals()`<br>`query(filter)` | Token accounting, latency tracking, pricing calculations, and PubSub event emission. |
| **`ProviderDiscovery`** | `discover()`<br>`discoverEnvironment(opts?)`<br>`probeOllama(url?, opts?)` | Discovers providers, sanitized hardware/access facts, and installed Ollama models. |
| **`ModelRouter`** | `resolve(target, opts)` | Maps task classes, bare model names, and provider targets to endpoints. |

---

## Environment Variables

| Variable | Provider / Purpose | Default / Fallback |
| :--- | :--- | :--- |
| `OPENAI_API_KEY` | OpenAI (`gpt-4o`, `o3-mini`, etc.) | None (disabled if unset) |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | Google Gemini (`gemini-2.0-flash`, `gemini-2.5-pro`, etc.) | None (disabled if unset) |
| `ANTHROPIC_API_KEY` | Anthropic Claude (`claude-3-7-sonnet`, etc.) | None (disabled if unset) |
| `OPENROUTER_API_KEY` / `OPENROUTER_BASE_URL` | OpenRouter model-catalogue candidate | `https://openrouter.ai/api/v1`; explicit inference opt-in required |
| `GROQ_API_KEY` / `GROQ_BASE_URL` | Groq model-catalogue candidate | `https://api.groq.com/openai/v1`; explicit inference opt-in required |
| `OLLAMA_HOST` / `LOCAL_LLM_URL` | Local Ollama / Local LLM Base URL | `http://127.0.0.1:11434` |

---

## Bun & Node Native Usage

In **Bun**, `@dharmax/llm-utils` runs directly from its native `.ts` TypeScript source via the `"bun"` export condition:

```ts
import { Asker } from '@dharmax/llm-utils'

const asker = new Asker()
const res = await asker.ask('Hello from Bun!')

if (res.ok) {
    console.log(res.text)
    console.log(`Used ${res.usage?.totalTokens ?? 0} tokens via ${res.model.providerId}/${res.model.modelId}`)
}
```

Run directly:
```sh
bun run index.ts
```


---

## Persistent model advice

`refreshModelAdvice(authority, workloads, options?)` is the only operation that
researches model recommendations. The caller supplies a live/web-aware authority;
llm-utils discovers the environment, builds the research prompt and JSON schema,
validates the response, and atomically saves one snapshot. There is no automatic
refresh or expiry.

```ts
import {
    Asker, ProviderDiscovery, refreshModelAdvice, readModelAdvice,
    type ModelAdviceAuthority,
} from '@dharmax/llm-utils'

const providers = await ProviderDiscovery.discover()
// Supply your live/web-aware reasoning integration; research must return an object
// (or JSON string) matching request.schema. This interface does not supply web tools.
async function updateAdvice(authority: ModelAdviceAuthority) {
    return refreshModelAdvice(authority, {
        code: {description: 'Coding with tools', constraints: ['Reliable structured output']},
        reasoning: 'Difficult analysis',
        fast: 'Short low-latency answers',
    }, {
        providers,
        entitlements: {openai: ['Caller-declared subscription']},
        constraints: ['Minimize total cost per successfully completed task'],
        // metrics: existing LlmMetrics instance (only per-model aggregates are sent)
    })
}

const advice = readModelAdvice()
console.log(advice?.recommendedPulls) // inspection only; no automatic installation
const asker = new Asker({providers})
await asker.ask('Review this code', {task: 'code'})
await asker.ask('Review this code', {model: 'ollama/my-explicit-model:latest'})
```

The authority contract is
`{id: string, research({prompt: string, schema: JsonSchema}): Promise<unknown>}`.
It returns `{workloads, recommendedPulls, notes}`; each workload contains a
`primary` recommendation and ranked `fallbacks`. Exported
`ModelAdviceResearchSchema`, `ModelRecommendationSchema` and
`ModelAdviceSnapshotSchema` describe the validated formats. Recommendations
retain context, capabilities, input/output/cached-input pricing per million
tokens, token efficiency, reasoning overhead, retry risk, local fit, quality,
reasons and evidence. The snapshot adds timestamp, advisor identity and sanitized
environment facts.

`readModelAdvice(path?)` returns `ModelAdviceSnapshot | undefined`.
`refreshModelAdvice(..., {advicePath})` writes to a custom path; pass that same
`advicePath` to `Asker` or `ModelRouter`. The default is
`$XDG_CONFIG_HOME/llm-utils/model-advice.json`, or
`~/.config/llm-utils/model-advice.json`. `modelAdvicePath()` returns it.
Set `advicePath: false` on the router/asker to disable advice.
Malformed output or a failed refresh preserves the previous file.

Routing priority is explicit model, explicit configured task route/custom hook,
usable persisted primary and ranked fallbacks, then legacy task/default routing.
When local preference is active, remote persisted advice is skipped; explicit model and configured task routes still keep their normal precedence.
Explicit configured defaults still govern calls without a task. Normal routing
does no research. `Asker` checks Ollama tags before using local advice, skips
disabled/unavailable providers and known inaccessible models, and never pulls.
For automatically routed requests, fatal or retryable provider failures cause
Asker to reroute the unchanged request among the remaining enabled providers.
Fatal failures open the existing instance circuit; retryable failures exclude
that provider only for the current request. Each attempt emits its own metric.
Explicit `model` selections and
per-request `providerConfig` overrides stay pinned; cancellation stops failover.
Nonfatal, nonretryable failures stop. `preferLocal` remains a routing
preference, not a restriction to local providers.
For synchronous `ModelRouter.resolve(task, availableProviders?, preferLocal?, providers?)`,
supply current provider configs/model lists via the fourth argument or constructor
`providers`; local advice is skipped when installation is unknown. Availability
changes do not rewrite the saved advice.

`ProviderDiscovery.discoverEnvironment(options?)` returns sanitized hardware,
installed Ollama tags/show metadata, configured/verified access, known model lists,
and explicitly declared `ProviderConfig.entitlements` or `options.entitlements`.
Unlike `discover()`, its result contains no credentials or raw provider options.
Built-in remote checks authenticate model-list requests where supported; listing
does not prove successful inference, billing access, or that a chat subscription
grants API access. Custom providers can supply `verifyProvider(config)`.
`ProviderDiscovery.configured(options?)` reads provider configuration without any network calls; `discover()` additionally probes local Ollama tags. Environment detection recognizes configured OpenRouter and Groq gateways without enabling their inference from credentials alone. Explicitly select an eligible provider/model and opt in with `available: true` on the chosen gateway configuration; their Chat Completions-compatible protocol uses the existing adapter. The Radar can inspect the public OpenRouter catalogue even when no OpenRouter credentials are configured, and reads it without credentials, account-filtered OpenRouter lists with a configured key, and authenticated Groq model lists. The optional `catalogue` field distinguishes public, account and installed evidence; `verification` still refers only to metadata access and never proves successful inference or billing. Authenticated built-in metadata requests and public OpenRouter catalogue reads refuse redirects; the separate inference redirect option is unchanged. OpenRouter model facts include published input/output modalities, supported request paths/parameters, context, completion limits and token prices. Groq model-list limits are retained without inventing modality or pricing data. Ollama optionally enriches observed installed models with advertised capabilities and modalities. Bounded metadata responses and incomplete lists do not pretend to be exhaustive.

Unknown or partial model lists remain unknown. Hardware evidence describes the
process host (RAM/CPU, optional NVIDIA or Linux DRM VRAM); remote Ollama hardware
must be supplied through `options.hardware` if relevant. Research quality and
current evidence depend on the caller's authority. Radar asks for a workload portfolio rather than one universally best model. Workload descriptions can include `inputModalities`, `outputModalities`, `requiresStructuredOutput`, `thinking`, `maxLatencyMs` and `maxCostPerTaskUsd`; recommendations distinguish observed facts from researched estimates. Loading, uncached prefill, cached prompt reuse and output generation are different latency costs; measure representative tasks, not only warm-model load or advertised generation speed.

## Core Execution: `Asker`

### 1. Plain Text Asks

```ts
import { Asker } from '@dharmax/llm-utils'

const asker = new Asker()

// Direct execution with default router
const res = await asker.ask('Explain ACID transactions in 2 sentences.')
console.log(res.text)

// Override model or task classification
const codeRes = await asker.ask('Write TypeScript debounce', { task: 'code' })
const exactRes = await asker.ask('Analyze log trace', { model: 'openai/gpt-4o' })
```

### Provider/model parameters

Common controls stay typed:

```ts
await asker.ask('...', {
  contextWindow: 32768,
  maxTokens: 4096,
  temperature: 0.2,
})
```

Provider-specific model/runtime knobs use `providerOptions`:

```ts
await asker.ask('...', {
  model: 'ollama/qwen2.5-coder:7b',
  contextWindow: 32768,
  maxTokens: 4096,
  providerOptions: {
    top_k: 40,
    top_p: 0.9,
    repeat_penalty: 1.1,
    seed: 42,
  },
})
```

Provider defaults can also be configured once:

```ts
const asker = new Asker({
  providers: {
    ollama: {
      id: 'ollama',
      host: 'http://127.0.0.1:11434',
      contextWindow: 32768,
      maxTokens: 4096,
      temperature: 0.2,
      providerOptions: {
        top_k: 40,
        top_p: 0.9,
      },
    },
  },
  defaultModel: 'ollama/qwen2.5-coder:7b',
})
```

For Ollama, `providerOptions` are sent inside the native `options` object. The same escape hatch is passed at the natural request level by the other built-in adapters.

Direct OpenAI uses the Responses API. Custom OpenAI-compatible endpoints use Chat Completions unless they are the canonical `api.openai.com` base URL, avoiding an assumption that third-party compatibility servers implement `/responses`.

`contextWindow`, `maxTokens`, and `temperature` may be provider defaults or per-call overrides; per-call values win. Typed controls also win over conflicting raw provider values: `contextWindow` controls Ollama `num_ctx`, `maxTokens` controls `num_predict`, and `temperature` controls `temperature`.

Do not put credentials or prompt/source content in `providerOptions`; it is intended only for model/runtime parameters.

For an explicitly trusted provider origin, set `redirect: 'error'` on its `ProviderConfig` (alongside `baseUrl` and `apiKey`, not inside `providerOptions`). Built-in inference adapters and explicit provider metadata probes then refuse HTTP redirects rather than forwarding a request body or credentials to the redirect target. Omitting the option preserves existing redirect behavior; explicitly local Ollama inference always refuses redirects. This is an HTTP transport boundary, not a routing policy: callers still need to select an eligible provider and avoid unapproved fallbacks.

Set optional `maxResponseBytes` on the provider configuration to limit the HTTP response body for built-in text and image inference, including error responses. Use a positive safe integer. The transport counts actual decoded response bytes, refuses an oversized advertised body conservatively, and rejects malformed UTF-8. An over-limit response produces an `invalid_response` failure (`response_size`) rather than retaining or parsing the body. Omission preserves existing behavior; custom adapters must implement their own limits. Audio transcription retains its separate fixed maximum.

### 2. Typed Structured JSON (`asker.json()`)

`asker.json()` combines three safety nets:
1. Translates Zod schemas to provider-native JSON Schemas (supported across OpenAI, Google, Anthropic, Ollama).
2. Strips markdown fences (` ```json `).
3. Automatically repairs syntax defects with `jsonrepair` before Zod parsing (vital for 3B–8B local models).

```ts
import { Asker, z } from '@dharmax/llm-utils'

const asker = new Asker()

const SentimentSchema = z.object({
    sentiment: z.enum(['positive', 'neutral', 'negative']),
    confidence: z.number().min(0).max(1),
    keyPhrases: z.array(z.string()),
})

const result = await asker.json('The delivery arrived on time and works great!', SentimentSchema)

if (result.ok && result.data) {
    // result.data is strictly typed: { sentiment: "positive" | "neutral" | "negative", confidence: number, keyPhrases: string[] }
    console.log(result.data.sentiment)   // "positive"
    console.log(result.data.confidence)  // 0.95
} else {
    console.error(result.failure?.message)
}
```

### 3. Local LLM Execution (`asker.local()`)

Execute completely offline against local Ollama models:

```ts
import { Asker } from '@dharmax/llm-utils'

const asker = new Asker()

// Prefers usable local advice/models; falls back to the legacy local route when needed.
// Explicit model/task routes remain authoritative.
const res = await asker.local('Summarize this private diff.')
console.log(res.text)

// Pass bare open-source model names; automatically routes to local Ollama:
await asker.ask('Write quicksort in Rust', { model: 'qwen2.5-coder:7b' })
await asker.ask('Explain query plan', { model: 'deepseek-r1:8b' })
await asker.ask('Summarize text', { model: 'mistral' })
```

### 4. Custom Local Endpoints (LM Studio / vLLM / llama.cpp)

Connect any OpenAI-compatible local server:

```ts
import { Asker } from '@dharmax/llm-utils'

const asker = new Asker({
    providers: {
        lmstudio: {
            id: 'lmstudio',
            baseUrl: 'http://127.0.0.1:1234/v1',
            available: true,
        },
    },
})

const res = await asker.ask('Hello from local server', { model: 'lmstudio/local-model' })
```

### Document images

Supply `images: [{mimeType: 'image/png', bytes}]` to `Asker.ask`, `Asker.json` or the template equivalents; `bytes` is the original `Uint8Array`, not a URL or file identifier. PNG, JPEG and WebP signatures are checked, with at most four images and 8 MiB of original bytes total. The caller must select a vision-capable model (explicit `model` or explicitly configured `defaultModel` / `routes.default`) and eligible provider. Image requests snapshot the chosen transport and bytes before asynchronous work, never invoke task/advice selection or provider fallback, and built-in adapters refuse HTTP redirects. Ollama checks the selected model's advertised `vision` capability before sending image bytes; other adapters implement their respective image wire protocols, so the caller must select a provider/model known to support images. A custom adapter must opt in with `supportsImages: true` and honor the supplied redirect policy. The byte limit is not a decoder or guarantee that an image or model can be interpreted successfully.

### 5. Multi-Tier Task Routing

Target high-level task aliases rather than hardcoding model names:

```ts
await asker.ask('Build an LRU cache', { task: 'code' })
await asker.ask('Quick spellcheck', { task: 'fast' })
await asker.ask('Complex logic puzzle', { task: 'reasoning' })
await asker.ask('Creative story', { task: 'creative' })
await asker.ask('Local privacy task', { task: 'local' })
// Persisted model advice is consulted before the legacy built-in task routes.
```

Configure custom routers or target models when instantiating `Asker`:

```ts
const asker = new Asker({
    routes: {
        code: 'google/gemini-2.5-pro',
        fast: 'ollama/qwen2.5-coder:7b',
    },
    preferLocal: true, // Auto-routes to local Ollama when available
})
```

---

## Autonomous Acting: `LLMActor`

`LLMActor` is a lightweight, abstract execution wrapper for tool augmentation and function calling. It orchestrates a Think-Act-Observe cycle without heavy framework bloat.

A typed Actor run validates the final result against its requested schema. An invalid final result may receive one correction within the existing step budget. The correction can reformat the observed result, but cannot execute or discover tools again; a repeated invalid result or attempted tool call terminates without a successful typed output. Prior observations and execution receipts remain available in the step history.

### 1. Defining Tools & Running an Autonomous Loop

```ts
import { Asker, LLMActor, z } from '@dharmax/llm-utils'

const asker = new Asker()

const actor = new LLMActor(asker, {
    maxSteps: 5,
    tools: [
        {
            name: 'get_weather',
            description: 'Fetch current weather temperature and condition for a given city',
            parameters: z.object({
                city: z.string().describe('Target city name'),
            }),
            execute: async ({ city }) => {
                return { city, temperatureC: 22, condition: 'Sunny' }
            },
        },
        {
            name: 'send_notification',
            description: 'Send a push notification to user device',
            parameters: z.object({
                message: z.string().describe('Notification text to display'),
            }),
            execute: async ({ message }) => {
                console.log(`[Notification] ${message}`)
                return { delivered: true }
            },
        },
    ],
})

// Autonomous run to completion
const result = await actor.run('Check weather in Tokyo and notify the user if sunny.')

if (result.ok) {
    console.log(result.finalText)
    console.log(`Completed in ${result.totalSteps} steps`)
}
```

A run may override the actor's registered catalog with an **exact run-local tool surface**:

```ts
await actor.run(goal, {
    tools: relevantTools,
})
```

When `tools` is supplied to `run()`, only those tools are rendered to the model and executable for that run by default. The actor's registered tools are not mutated or implicitly added. If a run-level `onMissingTool` handler is provided in `ActorRunOptions`, missing tool calls during that run are dispatched to the handler, and any returned `ToolDefinition` is added strictly to the run-local tool surface for that run, leaving the actor's registered tools intact.

### 2. Step-by-Step Control (Interactive UIs & Human Gates)

For stepped execution, approval workflows, or interactive agent interfaces, use `actor.step()`:

```ts
import { LLMActor, type ActorStepRecord } from '@dharmax/llm-utils'

const history: ActorStepRecord[] = []

// Turn 1
const turn1 = await actor.step('Execute diagnostic inspection', history)
history.push(turn1.record)

if (turn1.record.action === 'tool_call') {
    console.log('Model invoked tools:', turn1.record.toolCalls)
    console.log('Tool observations:', turn1.record.toolResults)
}

// Turn 2
const turn2 = await actor.step('Execute diagnostic inspection', history)
if (turn2.isDone) {
    console.log('Final resolution:', turn2.record.finalAnswer)
}
```

### 3. Concrete Desktop Example

Check [`examples/tools-actor.ts`](examples/tools-actor.ts) for a runnable demonstration equipped with:
* `run_linux_command`: Shell process execution with timeout bounds
* `popup_message`: Desktop notifications via `zenity` / `notify-send`
* `web_search`: DuckDuckGo / SearXNG search integration
* `tts`: Speech synthesis via `spd-say`

Run it instantly with Bun:
```sh
bun examples/tools-actor.ts
```

### 4. Interactive REPL CLI

Test natural language prompts, RAG, and autonomous tool augmentation interactively with your live local Ollama model or cloud models:

```sh
# Start interactive REPL
bun run repl
# or
bun run cli

# Single-shot goal execution with real-time tool logs
bun run cli "What is the git status in this repository? Use run_linux_command."
bun run cli "Calculate (45 * 12) / 3 using eval_math and tell me the result."
```

During interactive sessions, the REPL supports slash commands:
* `/tools` — View all equipped tools and parameter schemas
* `/models` — Inspect auto-detected local Ollama models
* `/clear` — Clear terminal screen
* `exit` — Exit REPL

---

## Multi-Phase Agent Pipelines: `LLMPipeline`

When prompts involve multiple dependent tasks, complex workflows, or strict constraints, monolithic ReAct loops can suffer from attention dilution on 7B models. `LLMPipeline` breaks the problem into **4 discrete, verified phases**:

```
User Prompt ──→ 1. Preprocess ──→ 2. Plan ──→ 3. Scoped Execution ──→ 4. Verify & Synthesize
```

1. **Phase 1: Preprocess (Intent & Constraints)**: Clarifies goal, identifies constraints, and **prunes the tool catalog** to only the tools relevant for this goal.
2. **Phase 2: Plan (Decomposition & Dependencies)**: Decomposes the goal into an ordered checklist of sub-tasks with explicit `dependsOn` relationships.
3. **Phase 3: Scoped Execution**: Runs each step in an isolated `LLMActor` turn, injecting prerequisite outputs into the next step's memory context.
4. **Phase 4: Synthesis & Verification**: Verifies all constraints were satisfied and produces the final answer (or validated typed Zod data).

### Basic Usage

```ts
import { Asker, LLMPipeline, z } from '@dharmax/llm-utils'

const asker = new Asker()
const pipeline = new LLMPipeline(asker, {
    tools: [
        {
            name: 'get_client_status',
            description: 'Returns client subscription tier and credits',
            parameters: z.object({ clientId: z.string() }),
            execute: ({ clientId }) => ({ clientId, tier: 'enterprise', credits: 450 }),
        },
        {
            name: 'calculate_discount',
            description: 'Calculates renewal discount based on tier and credits',
            parameters: z.object({ credits: z.number() }),
            execute: ({ credits }) => ({ discountPercent: credits > 400 ? 20 : 10 }),
        },
    ],
    onPhaseChange: (phase, data) => console.log(`[Phase: ${phase}]`),
})

const result = await pipeline.run(
    'Check status for client "c_123" with get_client_status, then calculate their discount using calculate_discount. State both tier and discount.'
)

if (result.ok) {
    console.log(result.finalText)
    console.log('Execution Plan:', result.plan.steps)
}
```

### Pluggable Architecture (Service Adapter Pattern)

`LLMPipeline` accepts optional custom adapters for preprocessing and planning:

```ts
const pipeline = new LLMPipeline(asker, {
    tools,
    preprocessor: myCustomPreprocessor, // implements IntentPreprocessorAdapter
    planner: myCustomPlanner,           // implements TaskPlannerAdapter
})
```

### Happy Path + Exception Wisdom Interceptor

Rather than managing bloated Finite State Machine (FSM) graphs, `LLMPipeline` executes the straightforward **Happy Path** by default. When reality diverges (tool authentication error, missing parameter, budget exceeded), an optional `onException` callback intercepts the failure to inject contextual **Wisdom** or fallback data:

```ts
const pipeline = new LLMPipeline(asker, {
    tools,
    maxStepRetries: 2,
    throwOnError: true, // Throws descriptive Error on unhandled abort
    onException: (exc) => {
        console.warn(`Step ${exc.step.id} failed (attempt ${exc.attempt}):`, exc.error)

        // 1. Inject Wisdom to self-correct on retry:
        if (exc.error.includes('Unauthorized')) {
            return {
                action: 'retry',
                wisdom: 'Authentication required. Call get_server_metrics with apiToken "SECRET_123".',
            }
        }

        // 2. Or provide fallback data and continue happy path:
        if (exc.step.id === 'fetch_cached_stats') {
            return { action: 'continue', fallbackOutput: 'default_stats_baseline' }
        }

        // 3. Or skip non-critical steps:
        if (exc.step.id === 'send_slack_ping') {
            return { action: 'skip' }
        }

        // 4. Or fail fast:
        return { action: 'abort', reason: 'Security violation' }
    },
})
```

---

## Prompt Templates: `PromptEngine`

### 1. Template Files with Frontmatter

Create templates as `.prompt`, `.md`, or `.txt` files:

```markdown
---
system: You are a principal database administrator.
task: reasoning
temperature: 0.2
---
Analyze this slow query log for {{ database.name }}:
{{ queryLog }}

<!-- Hidden comment stripped during rendering -->
Suggest up to {{ maxSuggestions }} indexes.
```

### 2. Loading from Filesystem (`promptsDir`)

Pass `promptsDir` directly to `Asker`:

```ts
import { Asker } from '@dharmax/llm-utils'

const asker = new Asker({
    promptsDir: new URL('./prompts', import.meta.url),
})

// Automatically loads './prompts/db-review.prompt', parses frontmatter, renders variables, and executes:
const result = await asker.prompt('db-review', {
    database: { name: 'analytics_prod' },
    queryLog: 'SELECT * FROM events WHERE user_id = 42 ORDER BY created_at DESC;',
    maxSuggestions: 3,
})

console.log(result.text)
```

### 3. Typed JSON with Prompt Templates (`asker.promptJson()`)

```ts
import { Asker, z } from '@dharmax/llm-utils'

const asker = new Asker({ promptsDir: './prompts' })

const RecommendationSchema = z.object({
    suggestedIndexes: z.array(z.string()),
    estimatedSpeedup: z.string(),
    risks: z.array(z.string()),
})

const result = await asker.promptJson('db-review', {
    database: { name: 'analytics_prod' },
    queryLog: '...',
    maxSuggestions: 3,
}, RecommendationSchema)

if (result.ok && result.data) {
    console.log(result.data.suggestedIndexes)
}
```

---

## Context Injection & RAG Protocol

`@dharmax/llm-utils` defines a pure abstract contract for context resolution (`ContextResolver`), delegating retrieval to specialized packages like [`@dharmax/context-manager`](../context-manager):

```ts
import { Asker, type ContextResolver } from '@dharmax/llm-utils'

// Functional or class-based resolver
const resolver: ContextResolver = async (req) => {
    return {
        items: [
            { id: '1', title: 'schema.sql', content: 'CREATE TABLE users (id INT, email TEXT);' },
        ],
    }
}

const asker = new Asker({ contextResolver: resolver })

// Injects resolved context automatically into prompt:
const res = await asker.ask('How is email stored in the users table?', {
    context: { query: 'users table definition' },
})
```

---

## Multi-Turn Session Memory: `LLMSession`

`LLMSession` maintains sliding conversation history across turns:

```ts
import { Asker, LLMSession } from '@dharmax/llm-utils'

const asker = new Asker()
const session = new LLMSession(asker, { maxHistoryTurns: 10 })

await session.ask('My workspace directory is /home/user/app.')
const res = await session.ask('What was my workspace path?')

console.log(res.text) // "Your workspace path is /home/user/app."
console.log(session.history) // Inspect accumulated turn records
```

---

## Telemetry & Metrics: `LlmMetrics`

Track request latency, token consumption, pricing, and stream telemetry over PubSub:

```ts
import { LlmMetrics, createMetricsPubSub } from '@dharmax/llm-utils'

const bus = createMetricsPubSub('llm-telemetry')

bus.on('metrics:recorded', (_event, metric) => {
    console.log(`[Telemetry] ${metric.providerId}/${metric.modelId}: ${metric.latencyMs}ms, ${metric.totalTokens} tokens`)
})

const metrics = new LlmMetrics(undefined, { bus })

metrics.record({
    timestamp: new Date().toISOString(),
    providerId: 'openai',
    modelId: 'gpt-4o',
    promptTokens: 120,
    completionTokens: 45,
    latencyMs: 410,
    success: true,
})

console.log(metrics.totals())
// totalCostUsd / avgCostUsd are null when any call has unknown pricing.
// execution.local / remote / unknown retain tokens, calls, latency and known/unknown cost.
// byModel() and byProvider() retain the same breakdown.
// Asker preserves ProviderConfig.local and optional pricing; provider-reported cost wins.
// { calls: 1, successes: 1, failures: 0, promptTokens: 120, completionTokens: 45, totalTokens: 165, avgLatencyMs: 410, ... }
```

---

## Public Exports

```ts
// Core Clients
export { Asker } from '@dharmax/llm-utils'
export { LLMActor } from '@dharmax/llm-utils'
export { LLMPipeline } from '@dharmax/llm-utils'
export { LLMSession } from '@dharmax/llm-utils'

// Types & Schemas
export { z } from '@dharmax/llm-utils'
export type {
    GenerationResult,
    GenerationFailure,
    ModelTarget,
    AskOptions,
    ProviderConfig,
    ProviderAdapter,
    ResponseFormat,
    ToolDefinition,
    ToolInvocation,
    ToolExecutionResult,
    ActorStepRecord,
    ActorRunResult,
    ActorRunOptions,
    PipelineStepException,
    PipelineExceptionResolution,
    PipelineExceptionHandler,
    PreprocessedIntent,
    ExecutionPlan,
    PlanStep,
    PipelineRunResult,
    ContextResolver,
    ContextRequest,
    ContextResult,
    LlmMetricEvent,
    MetricsQuery,
    AggregateMetrics,
} from '@dharmax/llm-utils'

// Utilities & Engines
export {
    CompletionEngine,
    ModelRouter,
    PromptEngine,
    FileTemplateSource,
    ProviderCircuit,
    LlmMetrics,
    InMemoryMetricsStore,
    createMetricsPubSub,
    calculateUsageCost,
    parseStructuredJson,
    parseStructuredJsonResult,
    zodToJsonSchema,
    resolveResponseFormat,
    ProviderDiscovery,
} from '@dharmax/llm-utils'
```

---

## Development & Verification

```sh
bun test           # Runs full test suite (unit + live Ollama agentic flows)
bun run typecheck  # Strict TypeScript check (tsc --noEmit)
bun run build      # Bundles neutral ESM and emits .d.ts declarations
```

---

## Modular Ecosystem

`@dharmax/llm-utils` is designed as a foundational layer in the `@dharmax` AI engineering ecosystem. See [docs/ecosystem.md](docs/ecosystem.md) for full architectural patterns:

* [`@dharmax/context-manager`](../context-manager) — RAG indexing, semantic search, token budgeting.
* [`@dharmax/block-patcher`](../block-patcher) — Precise LLM-generated code edits via search/replace blocks.
* [`@dharmax/codebase-parser`](../codebase-parser) — Multi-language AST parsing (TS, Python, Rust, Go, etc.).
* [`@dharmax/text-compiler`](../text-compiler) — JIT compilation from natural language into executable state machines.
* [`@dharmax/pubsub`](../pubsub) — Zero-overhead pubsub messaging.

---

## License

MIT © [dharmax](https://github.com/dharmax)


### Jev / TypeSafe System One

`SystemOne` models the Jev-compatible domain contract rather than the smallest backend subset: string/object/array/null state, structured or nullable instructions and criteria, Choice/Score/Noul questions, and their probability/confidence/legend results. Adapters should reject unsupported forms explicitly rather than narrowing the shared interface.

`JevSystemOne` uses the official `@typesafe-ai/sdk` when available; the package is loaded only when Jev is used. Configure it through `TYPESAFE_API_KEY` or explicit constructor options. Laya and remote backends implement the same shared contract and compose normally with `FallbackSystemOne`.
