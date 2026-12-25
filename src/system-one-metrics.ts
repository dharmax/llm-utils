/** Responsibility: Record shared System-1 backend metrics without changing host policy. */
import {childMetricsContext, emitMetric} from './metrics.ts'
import type {SystemOneAssessOptions,SystemOneQuality,SystemOneQuestion} from './system-one.ts'

export function recordSystemOneMetric(
  options: SystemOneAssessOptions,
  backendId: string,
  quality: SystemOneQuality,
  questions: Readonly<Record<string, SystemOneQuestion>>,
  latencyMs: number,
  success: boolean,
  available: boolean,
  error?: string,
): void {
  const metrics = options.metrics ? childMetricsContext(options.metrics) : undefined
  emitMetric(options.metricsSink, {
    kind: 'system1',
    timestamp: new Date().toISOString(),
    backendId,
    quality,
    questionCount: Object.keys(questions).length,
    questionTypes: [...new Set(Object.values(questions).map(question => question.type))],
    available,
    latencyMs,
    success,
    error,
    traceId: metrics?.traceId,
    spanId: metrics?.spanId,
    parentSpanId: metrics?.parentSpanId,
    taskClass: metrics?.taskClass,
    tags: metrics?.tags,
  })
}
