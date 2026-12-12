import { z } from 'zod';
import { extractJsonFromText, runAgentLoop } from '../agent/runner.js';
import { formatFileDiffForAgent } from '../diff/parser.js';
import type {
  AgentExecutionTrace,
  AgentTool,
  LLMProvider,
  PullRequestContext,
  ReviewFinding,
  ReviewInstructions,
  SpecialistRole,
} from '../types/index.js';

const RawFindingSchema = z.object({
  file: z.string(),
  line: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
  severity: z.enum(['critical', 'high', 'medium', 'low', 'info']),
  category: z.enum([
    'security',
    'architecture',
    'logic',
    'performance',
    'testing',
    'maintainability',
    'instruction-violation',
  ]),
  title: z.string().min(1),
  description: z.string().min(1),
  suggestion: z.string().optional(),
  suggestedCode: z.string().optional(),
  ruleId: z.string().optional(),
  confidence: z.number().min(0).max(1).default(0.85),
});

const SpecialistOutputSchema = z.object({
  findings: z.array(RawFindingSchema).default([]),
});

const SynthesisOutputSchema = z.object({
  summary: z.string(),
  walkthrough: z
    .array(
      z.object({
        file: z.string(),
        changeSummary: z.string(),
        riskLevel: z.enum(['high', 'medium', 'low']),
      })
    )
    .default([]),
  findings: z.array(RawFindingSchema).default([]),
});

interface SpecialistSpec {
  role: SpecialistRole;
  agentName: string;
  focusTitle: string;
  mission: string;
}

const SPECIALISTS: Record<SpecialistRole, SpecialistSpec> = {
  security: {
    role: 'security',
    agentName: 'Security & Secrets Agent',
    focusTitle: 'Security, Auth & Secret Hygiene',
    mission:
      'Detect hardcoded secrets, injection vectors (SQL/shell/XSS), broken auth/authorization checks, path traversal, and unsafe deserialization or execution sinks.',
  },
  architecture: {
    role: 'architecture',
    agentName: 'Architecture & Logic Agent',
    focusTitle: 'Architecture, Types, Error Handling & Instruction Compliance',
    mission:
      'Audit edge cases, race conditions, silent error swallowing, TypeScript strictness, N+1 performance pitfalls, and strict compliance with global & path-scoped review instructions.',
  },
  testing: {
    role: 'testing',
    agentName: 'Testing & Maintainability Agent',
    focusTitle: 'Test Coverage, Modularity & Production Readiness',
    mission:
      'Verify that modified logic has corresponding automated tests, check for leftover debug statements, overly complex functions, and unclear public contracts.',
  },
};

export async function runSpecialistAgent(params: {
  role: SpecialistRole;
  context: PullRequestContext;
  instructions: ReviewInstructions;
  tools: AgentTool[];
  provider: LLMProvider;
  maxIterations: number;
}): Promise<{ findings: ReviewFinding[]; trace: AgentExecutionTrace }> {
  const spec = SPECIALISTS[params.role];
  const formattedDiffs = params.context.files.map(formatFileDiffForAgent).join('\n\n');

  const systemPrompt = [
    `You are the ${spec.agentName} (${spec.focusTitle}).`,
    `Team Persona: ${params.instructions.persona}`,
    `Your Mission: ${spec.mission}`,
    '',
    'Workflow:',
    '1. Use available tools (`get_instruction_rules`, `read_file_snippet`, `search_symbol`, `list_related_tests`) whenever you need surrounding context, rule definitions, or test coverage verification.',
    '2. Cite exact file paths and 1-based new-file line numbers (`[L123]`) from the diff.',
    '3. Avoid false positives or style nitpicks. Only report concrete, actionable issues.',
    '4. Return ONLY valid JSON matching: {"findings": [{"file": string, "line": number, "severity": "critical"|"high"|"medium"|"low"|"info", "category": string, "title": string, "description": string, "suggestion": string, "suggestedCode"?: string, "ruleId"?: string, "confidence": number}]}',
  ].join('\n');

  const userPrompt = [
    `Pull Request: "${params.context.title}" by @${params.context.author}`,
    `Branches: ${params.context.headBranch} -> ${params.context.baseBranch}`,
    params.context.description ? `Description:\n${params.context.description}` : '',
    '',
    'Applicable Global Review Rules:',
    params.instructions.globalRules
      .map((r) => `- [${r.id} | ${r.severity} | ${r.category}] ${r.description}`)
      .join('\n'),
    '',
    'Changed Files & Line-Numbered Diffs:',
    formattedDiffs,
  ]
    .filter(Boolean)
    .join('\n');

  const { rawOutput, trace } = await runAgentLoop({
    agentName: spec.agentName,
    role: spec.role,
    systemPrompt,
    userPrompt,
    tools: params.tools,
    provider: params.provider,
    maxIterations: params.maxIterations,
  });

  const parsedJson = extractJsonFromText<unknown>(rawOutput);
  const validated = SpecialistOutputSchema.safeParse(parsedJson);

  const findings: ReviewFinding[] = validated.success
    ? validated.data.findings.map((item, idx) => ({
        ...item,
        id: `${params.role.toUpperCase()}-${idx + 1}`,
        agent: spec.agentName,
      }))
    : [];

  trace.findingsCount = findings.length;
  return { findings, trace };
}

export async function runSynthesizerAgent(params: {
  context: PullRequestContext;
  instructions: ReviewInstructions;
  candidateFindings: ReviewFinding[];
  provider: LLMProvider;
}): Promise<{
  summary: string;
  walkthrough: Array<{ file: string; changeSummary: string; riskLevel: 'high' | 'medium' | 'low' }>;
  findings: ReviewFinding[];
  trace: AgentExecutionTrace;
}> {
  const startedAt = Date.now();
  const deduped = deduplicateFindings(params.candidateFindings);

  const systemPrompt = [
    'You are the Lead Review Synthesizer.',
    `Summary Guidelines: ${params.instructions.summaryGuidelines}`,
    'Given candidate findings from specialist agents and the list of changed files:',
    '1. Keep only accurate, high-signal findings (preserve ruleId, file, line, severity, suggestion).',
    '2. Write an executive summary tailored to the PR author.',
    '3. Produce a concise file-by-file walkthrough with riskLevel ("high" | "medium" | "low").',
    '4. Return ONLY valid JSON: {"summary": string, "walkthrough": [{"file": string, "changeSummary": string, "riskLevel": "high"|"medium"|"low"}], "findings": [...]}',
  ].join('\n');

  const payload = {
    prTitle: params.context.title,
    findings: deduped,
    files: params.context.files.map((f) => ({
      path: f.path,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      riskScore: f.riskScore,
    })),
  };

  try {
    const { rawOutput, trace } = await runAgentLoop({
      agentName: 'Lead Review Synthesizer',
      role: 'synthesizer',
      systemPrompt,
      userPrompt: JSON.stringify(payload, null, 2),
      tools: [],
      provider: params.provider,
      maxIterations: 1,
      temperature: 0.1,
    });

    const parsedJson = extractJsonFromText<unknown>(rawOutput);
    const validated = SynthesisOutputSchema.safeParse(parsedJson);

    if (validated.success) {
      const mergedFindings = validated.data.findings.map((f, idx) => ({
        ...f,
        id: `F-${String(idx + 1).padStart(2, '0')}`,
        agent: deduped[idx]?.agent ?? 'Lead Review Synthesizer',
      }));
      trace.findingsCount = mergedFindings.length;
      return {
        summary: validated.data.summary,
        walkthrough: validated.data.walkthrough,
        findings: mergedFindings,
        trace,
      };
    }

    return buildFallbackSynthesis(params.context, deduped, startedAt);
  } catch (err) {
    const fallback = buildFallbackSynthesis(params.context, deduped, startedAt);
    fallback.trace.status = 'failed';
    fallback.trace.error = err instanceof Error ? err.message : String(err);
    return fallback;
  }
}

function buildFallbackSynthesis(
  context: PullRequestContext,
  deduped: ReviewFinding[],
  startedAt: number
): {
  summary: string;
  walkthrough: Array<{ file: string; changeSummary: string; riskLevel: 'high' | 'medium' | 'low' }>;
  findings: ReviewFinding[];
  trace: AgentExecutionTrace;
} {
  const trace: AgentExecutionTrace = {
    agentName: 'Lead Review Synthesizer',
    role: 'synthesizer',
    iterations: 1,
    toolCalls: [],
    findingsCount: deduped.length,
    durationMs: Date.now() - startedAt,
    status: 'completed',
  };

  return {
    summary:
      deduped.length > 0
        ? `Multi-agent review flagged ${deduped.length} finding(s) across ${context.files.length} changed file(s).`
        : `Reviewed ${context.files.length} changed file(s); no instruction violations or blocking defects were detected.`,
    walkthrough: context.files.map((f) => ({
      file: f.path,
      changeSummary: `${f.status} (+${f.additions}/-${f.deletions})`,
      riskLevel: (f.riskScore >= 60 ? 'high' : f.riskScore >= 30 ? 'medium' : 'low') as
        | 'high'
        | 'medium'
        | 'low',
    })),
    findings: deduped,
    trace,
  };
}

export function deduplicateFindings(findings: ReviewFinding[]): ReviewFinding[] {
  const severityOrder: Record<ReviewFinding['severity'], number> = {
    critical: 5,
    high: 4,
    medium: 3,
    low: 2,
    info: 1,
  };

  const seen = new Map<string, ReviewFinding>();

  for (const finding of findings) {
    const key = `${finding.file}:${finding.line ?? 0}:${finding.title.toLowerCase().slice(0, 36)}`;
    const existing = seen.get(key);
    if (!existing || severityOrder[finding.severity] > severityOrder[existing.severity]) {
      seen.set(key, finding);
    }
  }

  return [...seen.values()].sort(
    (a, b) => severityOrder[b.severity] - severityOrder[a.severity]
  );
}
