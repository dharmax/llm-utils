# System-1 — Design

Status: implemented shared fast semantic-assessment primitive; hosts retain domain policy.

## Purpose

`llm-utils` already owns generic model execution, routing, structured output, actors, sessions and metrics. Fast non-generative semantic assessment belongs at the same layer.

Hosts such as `ai-cli` and `ai-workflow` should not each wrap Laya independently.

System-1 answers **typed decisions**, not generated prose:

```text
compact state + typed questions
            ↓
      one fast assessment
            ↓
 choices / scores / yes-no probabilities
```

Typical uses:

- intent/routing classification;
- scope/complexity estimation;
- candidate relevance filtering;
- reasoning-depth / escalation decisions;
- failure-family classification;
- safety hints.

It is advisory. Host/domain code remains authoritative.

## Boundary

`llm-utils` owns:

- the tiny backend-neutral System-1 contract;
- typed question/result shapes;
- optional Laya adapter;
- quality/confidence metadata;
- latency metrics/failure fallback behavior.

Hosts own:

- the questions;
- domain thresholds/policy;
- what evidence enters the compact state;
- escalation;
- mutations and side effects.

System-1 never owns authorization, workflow state, graph persistence, or product semantics.

## Minimal contract

Keep it close to what real System-1 engines can answer efficiently:

```ts
type SystemOneQuestion =
  | {
      type: 'choice'
      instructions: string
      criteria: Record<string, string>
    }
  | {
      type: 'noul'
      instructions: string
    }
  | {
      type: 'score'
      instructions: string
      criteria: string[] // ordered low → high rubric
    }

interface SystemOne {
  assess(
    state: Record<string, unknown>,
    questions: Record<string, SystemOneQuestion>,
  ): Promise<SystemOneAssessment | null>
}
```

The result preserves per-question probabilities/confidence rather than collapsing everything to booleans.

Do not add prompt templates, agents, retries, pipelines, registries, or host policies here.

## Laya adapter

The first adapter is Laya.

Requirements:

- support in-process Laya when installed;
- support an optional remote System-1 endpoint through one tiny shared transport adapter so hosts do not duplicate HTTP glue;
- lazy-load the in-process model only on first actual assessment;
- fail closed to null/unavailable rather than forcing host failure;
- expose raw calibrated answer probabilities/distributions and backend usage when available;
- record latency;
- do not hide model quality.

Laya's current local bundle is large (roughly 1.7 GB weights and about 2 GB RAM once loaded), so it must never become an eager or mandatory runtime cost for llm-utils consumers.

@receptron/laya should be an optional peer/dynamic import. A configured remote engine may therefore be preferable on lightweight hosts.

## Quality

A System-1 backend/config has a quality grade:

```text
low | medium | high
```

Quality does not change the raw model result. Hosts use it when deciding confidence thresholds and escalation.

A low-quality engine can still be valuable for cheap routing/pruning, but should not silently make consequential decisions.

## Batching

The main performance win is one shared-state assessment containing several related questions.

Good:

```text
ticket summary + compact graph facts
→ work kind?
→ scope?
→ atomic vs split?
→ needs product context?
→ needs code context?
→ reasoning depth?
```

Bad:

```text
six separate System-1 calls
```

Likewise candidate filtering should batch a bounded shortlist when feasible.

## Candidate relevance

System-1 is especially useful between deterministic retrieval and expensive reasoning:

```text
cheap graph/lexical/exact search
          ↓
  bounded candidate set
          ↓
   System-1 relevance
          ↓
 very small evidence set
          ↓
 reasoning model
```

The host must provide candidate labels/descriptions, not entire files.

Laya's current English checkpoint has a small state budget (roughly 512 tokens) and recommends fewer than about 20 options per choice question. Hosts must therefore shortlist deterministically first and use System-1 only on a bounded candidate set.

System-1 may shortlist candidates. It must not turn a relevance probability into canonical semantic truth.

## Failure semantics

Unavailable, timed-out, malformed, or low-confidence assessment is not an application error.

The caller receives unavailable/low-confidence evidence and follows its ordinary reasoning path.

System-1 is an optimization layer, never a correctness dependency.

## Existing ai-cli code

`ai-cli/src/laya.ts` was the proving implementation. Its generic local/remote/fallback machinery now lives here; ai-cli retains its domain-specific question set, answer interpretation, thresholds and safety policy.

Do not make ai-cli a dependency of llm-utils or AIWF.

## Experimental Google Decisions backend (opt-in)

A host already authorized to send specific data to Google may instantiate `GoogleDecisionSystemOne({apiKey})` for an independent typed-decision batch. Example user story: a literary service assesses the same synthetic submission for age classification, plausible prompt relation and legibility in one request. It receives exact named choices and calibrated probabilities, without generating prose or promoting a submission. The host keeps its own safety, privacy, thresholds and persistence rules.

Official [Gemini Decision 2](https://aistudio.google.com/docs/models/gemini-decision-2) and [Decisions API](https://aistudio.google.com/docs/decisions-api) document one shared-input prefill, up to 1,000 independent questions and zero output tokens. Current catalogue pricing lists free-tier eligibility and paid $0.10/million input tokens, not project quota or guaranteed free availability. Free and paid data-use policies differ. This adapter is not a default provider or automatic fallback and uses quality `low` until the host qualifies it on its own labeled data. It supports text and structured state as JSON text, maps the existing optional yes/no descriptions, choice and ordered score rubrics, preserves raw numeric probabilities, and refuses missing/mismatched answers, out-of-range/contradictory arithmetic, unknown options, malformed usage and oversized payloads. API credentials travel only in the fixed HTTPS request header; redirects are denied. Logs/metrics expose categorical failures, not provider messages or prompts. Media transport is outside this first text-only slice.

Provider-reported calibration is not independently measured here. Before replacing a generative or existing System-1 route, evaluate a held-out multilingual set with known ambiguous, artistic, unrelated and gibberish cases; report per-class precision/recall, costly false decisions, abstention, calibration and latency/cost, including model/version and eligibility. Retune thresholds instead of equating self-reported LLM confidence with Decisions confidence. No live key, production content or inference is used in the synthetic protocol tests.
