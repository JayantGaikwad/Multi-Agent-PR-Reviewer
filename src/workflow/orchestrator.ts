import { runSpecialistAgent, runSynthesizerAgent } from '../agents/specialists.js';
import { loadAgentConfig, loadReviewInstructions } from '../config/loader.js';
import { parseUnifiedDiff } from '../diff/parser.js';
import { createLLMProvider } from '../llm/provider.js';
import { createRepoTools } from '../tools/repoTools.js';
import type {
  AgentConfig,
  AgentExecutionTrace,
  LLMProvider,
  PullRequestContext,
  ReviewFinding,
  ReviewInstructions,
  ReviewReport,
  Severity,
} from '../types/index.js';

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
};

export interface RunReviewOptions {
  workspaceRoot: string;
  diffText?: string;
  prContext?: Omit<PullRequestContext, 'files'> & { files?: PullRequestContext['files'] };
  configPath?: string;
  instructionsPath?: string;
  configOverrides?: Partial<AgentConfig>;
  providerOverride?: LLMProvider;
}

/**
 * Orchestrates the full agentic PR review workflow:
 * 1. Load config + team instructions
 * 2. Parse & risk-rank diff hunks
 * 3. Dispatch specialist agents in parallel with repository tools
 * 4. Synthesize, deduplicate, and evaluate quality gate
 */
export class PRReviewOrchestrator {
  async run(options: RunReviewOptions): Promise<ReviewReport> {
    const startedAt = Date.now();

    const config = await loadAgentConfig(
      options.workspaceRoot,
      options.configPath,
      options.configOverrides
    );

    const instructions: ReviewInstructions = await loadReviewInstructions(
      options.workspaceRoot,
      options.instructionsPath ?? config.instructionsPath
    );

    const { files: parsedFiles, skippedFiles } = options.prContext?.files
      ? { files: options.prContext.files, skippedFiles: [] }
      : parseUnifiedDiff(options.diffText ?? '', config.ignorePatterns);

    const limitedFiles = parsedFiles.slice(0, config.maxFilesPerReview);
    const overflowSkipped = parsedFiles.slice(config.maxFilesPerReview).map((f) => f.path);

    const context: PullRequestContext = {
      title: options.prContext?.title ?? 'Local Pull Request Review',
      description: options.prContext?.description ?? '',
      author: options.prContext?.author ?? 'developer',
      baseBranch: options.prContext?.baseBranch ?? 'main',
      headBranch: options.prContext?.headBranch ?? 'feature/changes',
      prNumber: options.prContext?.prNumber,
      repository: options.prContext?.repository,
      commitSha: options.prContext?.commitSha,
      files: limitedFiles,
    };

    if (limitedFiles.length === 0) {
      return {
        verdict: config.autoApproveWhenClean ? 'APPROVE' : 'COMMENT',
        summary: 'No reviewable code changes remained after applying ignore patterns.',
        walkthrough: [],
        findings: [],
        stats: {
          filesAnalyzed: 0,
          filesSkipped: skippedFiles.length,
          totalAdditions: 0,
          totalDeletions: 0,
          countsBySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
          totalDurationMs: Date.now() - startedAt,
        },
        traces: [],
        gatePassed: true,
      };
    }

    const provider =
      options.providerOverride ??
      createLLMProvider({
        provider: config.provider,
        model: config.model,
        baseUrl: config.baseUrl,
      });

    const tools = createRepoTools(options.workspaceRoot, instructions);

    // Parallel fan-out across enabled specialist agents
    const specialistResults = await Promise.all(
      config.enabledAgents.map((role) =>
        runSpecialistAgent({
          role,
          context,
          instructions,
          tools,
          provider,
          maxIterations: config.maxIterationsPerAgent,
        })
      )
    );

    const candidateFindings: ReviewFinding[] = specialistResults.flatMap((r) => r.findings);
    const traces: AgentExecutionTrace[] = specialistResults.map((r) => r.trace);

    const synthesis = await runSynthesizerAgent({
      context,
      instructions,
      candidateFindings,
      provider,
    });
    traces.push(synthesis.trace);

    const countsBySeverity: Record<Severity, number> = {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      info: 0,
    };
    for (const f of synthesis.findings) {
      countsBySeverity[f.severity]++;
    }

    const gatePassed = evaluateQualityGate(synthesis.findings, config.failOnSeverity);
    const verdict: ReviewReport['verdict'] = !gatePassed
      ? 'REQUEST_CHANGES'
      : synthesis.findings.length === 0 && config.autoApproveWhenClean
        ? 'APPROVE'
        : 'COMMENT';

    const totalAdditions = limitedFiles.reduce((acc, f) => acc + f.additions, 0);
    const totalDeletions = limitedFiles.reduce((acc, f) => acc + f.deletions, 0);

    return {
      verdict,
      summary: synthesis.summary,
      walkthrough: synthesis.walkthrough,
      findings: synthesis.findings,
      stats: {
        filesAnalyzed: limitedFiles.length,
        filesSkipped: skippedFiles.length + overflowSkipped.length,
        totalAdditions,
        totalDeletions,
        countsBySeverity,
        totalDurationMs: Date.now() - startedAt,
      },
      traces,
      gatePassed,
    };
  }
}

export function evaluateQualityGate(
  findings: ReviewFinding[],
  failOnSeverity: Severity | 'none'
): boolean {
  if (failOnSeverity === 'none') return true;
  const threshold = SEVERITY_RANK[failOnSeverity];
  return !findings.some((f) => SEVERITY_RANK[f.severity] >= threshold);
}

/**
 * Formats a ReviewReport into clean, GitHub-flavored Markdown suitable for PR comments or CLI output.
 */
export function formatReportAsMarkdown(report: ReviewReport): string {
  const verdictBadge =
    report.verdict === 'APPROVE'
      ? '✅ **APPROVE**'
      : report.verdict === 'REQUEST_CHANGES'
        ? '🛑 **REQUEST CHANGES**'
        : '💬 **COMMENT**';

  const lines: string[] = [
    '## 🛡️ PR Sentinel — Agentic Code Review',
    '',
    `**Verdict:** ${verdictBadge} | **Quality Gate:** ${report.gatePassed ? 'PASSED' : 'FAILED'} | **Files Reviewed:** ${report.stats.filesAnalyzed} (+${report.stats.totalAdditions}/-${report.stats.totalDeletions})`,
    '',
    '### Executive Summary',
    report.summary,
    '',
  ];

  if (report.walkthrough.length > 0) {
    lines.push('### File Risk Walkthrough', '| File | Risk | Summary |', '| --- | --- | --- |');
    for (const item of report.walkthrough) {
      const icon = item.riskLevel === 'high' ? '🔴' : item.riskLevel === 'medium' ? '🟡' : '🟢';
      lines.push(`| \`${item.file}\` | ${icon} ${item.riskLevel} | ${item.changeSummary} |`);
    }
    lines.push('');
  }

  lines.push('### Findings');
  if (report.findings.length === 0) {
    lines.push('No blocking issues or instruction violations found.');
  } else {
    for (const finding of report.findings) {
      const loc = finding.line ? `\`${finding.file}:${finding.line}\`` : `\`${finding.file}\``;
      const ruleTag = finding.ruleId ? ` \`[${finding.ruleId}]\`` : '';
      lines.push(
        `- **[${finding.severity.toUpperCase()}]** ${finding.title}${ruleTag} — ${loc} *(via ${finding.agent})*`
      );
      lines.push(`  ${finding.description}`);
      if (finding.suggestion) {
        lines.push(`  **Fix:** ${finding.suggestion}`);
      }
      if (finding.suggestedCode) {
        lines.push('  ```suggestion\n' + finding.suggestedCode + '\n  ```');
      }
    }
  }

  if (report.traces.length > 0) {
    lines.push('', '<details>', '<summary>🤖 Agent Execution Telemetry</summary>', '');
    lines.push('| Agent | Iterations | Tool Calls | Findings | Duration | Status |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const trace of report.traces) {
      lines.push(
        `| ${trace.agentName} | ${trace.iterations} | ${trace.toolCalls.length} | ${trace.findingsCount} | ${trace.durationMs}ms | ${trace.status} |`
      );
    }
    lines.push('', '</details>');
  }

  return lines.join('\n');
}
