export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export type ReviewCategory =
  | 'security'
  | 'architecture'
  | 'logic'
  | 'performance'
  | 'testing'
  | 'maintainability'
  | 'instruction-violation';

export type SpecialistRole = 'security' | 'architecture' | 'testing';

export interface DiffLine {
  type: 'add' | 'del' | 'context';
  content: string;
  oldLineNumber?: number;
  newLineNumber?: number;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  oldPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  rawPatch: string;
  riskScore: number;
  riskReasons: string[];
}

export interface PathRule {
  pattern: string;
  instructions: string[];
  requiredChecks?: string[];
  severityOverride?: Severity;
}

export interface ReviewRule {
  id: string;
  title: string;
  description: string;
  severity: Severity;
  category: ReviewCategory;
  appliesTo?: string[];
}

export interface ReviewInstructions {
  persona: string;
  summaryGuidelines: string;
  globalRules: ReviewRule[];
  pathRules: PathRule[];
  rawMarkdown: string;
}

export interface AgentConfig {
  version: number;
  provider: 'openai' | 'gemini' | 'anthropic' | 'mock';
  model: string;
  baseUrl?: string;
  maxIterationsPerAgent: number;
  maxFilesPerReview: number;
  failOnSeverity: Severity | 'none';
  autoApproveWhenClean: boolean;
  ignorePatterns: string[];
  enabledAgents: SpecialistRole[];
  instructionsPath: string;
  github: {
    postInlineComments: boolean;
    maxInlineComments: number;
    collapseLowSeverity: boolean;
  };
}

export interface PullRequestContext {
  title: string;
  description: string;
  author: string;
  baseBranch: string;
  headBranch: string;
  prNumber?: number;
  repository?: string;
  commitSha?: string;
  files: FileDiff[];
}

export interface ReviewFinding {
  id: string;
  file: string;
  line?: number;
  endLine?: number;
  severity: Severity;
  category: ReviewCategory;
  title: string;
  description: string;
  suggestion?: string;
  suggestedCode?: string;
  ruleId?: string;
  agent: string;
  confidence: number;
}

export interface ToolCallRecord {
  toolName: string;
  arguments: Record<string, unknown>;
  resultSummary: string;
  durationMs: number;
}

export interface AgentExecutionTrace {
  agentName: string;
  role: string;
  iterations: number;
  toolCalls: ToolCallRecord[];
  findingsCount: number;
  durationMs: number;
  status: 'completed' | 'failed';
  error?: string;
}

export interface ReviewReport {
  verdict: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';
  summary: string;
  walkthrough: Array<{
    file: string;
    changeSummary: string;
    riskLevel: 'high' | 'medium' | 'low';
  }>;
  findings: ReviewFinding[];
  stats: {
    filesAnalyzed: number;
    filesSkipped: number;
    totalAdditions: number;
    totalDeletions: number;
    countsBySeverity: Record<Severity, number>;
    totalDurationMs: number;
  };
  traces: AgentExecutionTrace[];
  gatePassed: boolean;
}

export interface ToolParameterSchema {
  type: 'object';
  properties: Record<
    string,
    {
      type: string;
      description: string;
      enum?: string[];
    }
  >;
  required?: string[];
}

export interface AgentTool {
  name: string;
  description: string;
  parameters: ToolParameterSchema;
  execute: (args: Record<string, unknown>) => Promise<string>;
}

export interface LLMToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: LLMToolCall[];
}

export interface LLMCompletionResponse {
  content: string;
  toolCalls: LLMToolCall[];
  finishReason: 'stop' | 'tool_calls' | 'length';
}

export interface LLMProvider {
  readonly name: string;
  complete(params: {
    messages: LLMMessage[];
    tools?: AgentTool[];
    temperature?: number;
    jsonMode?: boolean;
  }): Promise<LLMCompletionResponse>;
}
