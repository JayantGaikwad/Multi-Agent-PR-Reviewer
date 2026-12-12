import { parseUnifiedDiff } from '../diff/parser.js';
import { formatReportAsMarkdown } from '../workflow/orchestrator.js';
import type { AgentConfig, PullRequestContext, ReviewReport } from '../types/index.js';

export interface GitHubPRRef {
  owner: string;
  repo: string;
  prNumber: number;
  token: string;
  apiBaseUrl?: string;
}

interface GitHubPRResponse {
  title: string;
  body: string | null;
  user: { login: string } | null;
  base: { ref: string };
  head: { ref: string; sha: string };
}

interface GitHubPRFileResponse {
  filename: string;
  previous_filename?: string;
  status: 'added' | 'modified' | 'removed' | 'renamed';
  additions: number;
  deletions: number;
  patch?: string;
}

export function parseRepositorySlug(slug: string): { owner: string; repo: string } {
  const parts = slug.split('/').map((s) => s.trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid GitHub repository slug "${slug}". Expected "owner/repo".`);
  }
  return { owner: parts[0], repo: parts[1] };
}

export async function fetchGitHubPRContext(
  ref: GitHubPRRef,
  ignorePatterns: string[] = []
): Promise<PullRequestContext> {
  const baseUrl = (ref.apiBaseUrl ?? 'https://api.github.com').replace(/\/$/, '');
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${ref.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'pr-sentinel-agent',
  };

  const prRes = await fetch(
    `${baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/${ref.prNumber}`,
    { headers }
  );
  if (!prRes.ok) {
    throw new Error(`Failed to fetch PR #${ref.prNumber}: ${prRes.status} ${await prRes.text()}`);
  }
  const prData = (await prRes.json()) as GitHubPRResponse;

  const filesRes = await fetch(
    `${baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/${ref.prNumber}/files?per_page=100`,
    { headers }
  );
  if (!filesRes.ok) {
    throw new Error(
      `Failed to fetch PR #${ref.prNumber} files: ${filesRes.status} ${await filesRes.text()}`
    );
  }
  const filesData = (await filesRes.json()) as GitHubPRFileResponse[];

  // Reconstruct unified diff chunks so the exact same parser + risk scorer handles GitHub PRs
  const syntheticUnifiedDiff = filesData
    .filter((f) => Boolean(f.patch))
    .map((f) => {
      const oldName = f.previous_filename ?? f.filename;
      const modeLine =
        f.status === 'added'
          ? 'new file mode 100644\n'
          : f.status === 'removed'
            ? 'deleted file mode 100644\n'
            : '';
      return `diff --git a/${oldName} b/${f.filename}\n${modeLine}--- a/${oldName}\n+++ b/${f.filename}\n${f.patch}`;
    })
    .join('\n');

  const { files } = parseUnifiedDiff(syntheticUnifiedDiff, ignorePatterns);

  return {
    title: prData.title,
    description: prData.body ?? '',
    author: prData.user?.login ?? 'unknown',
    baseBranch: prData.base.ref,
    headBranch: prData.head.ref,
    prNumber: ref.prNumber,
    repository: `${ref.owner}/${ref.repo}`,
    commitSha: prData.head.sha,
    files,
  };
}

export async function postGitHubPRReview(params: {
  ref: GitHubPRRef;
  report: ReviewReport;
  commitSha?: string;
  config: AgentConfig;
}): Promise<{ reviewId: number; inlineCommentsPosted: number }> {
  const baseUrl = (params.ref.apiBaseUrl ?? 'https://api.github.com').replace(/\/$/, '');
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${params.ref.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
    'User-Agent': 'pr-sentinel-agent',
  };

  const inlineComments = params.config.github.postInlineComments
    ? params.report.findings
        .filter((f) => typeof f.line === 'number' && f.line > 0)
        .slice(0, params.config.github.maxInlineComments)
        .map((f) => ({
          path: f.file,
          line: f.line!,
          side: 'RIGHT' as const,
          body: [
            `**[${f.severity.toUpperCase()}] ${f.title}**${f.ruleId ? ` (\`${f.ruleId}\`)` : ''}`,
            '',
            f.description,
            f.suggestion ? `\n**Suggested Fix:** ${f.suggestion}` : '',
            f.suggestedCode ? `\n\`\`\`suggestion\n${f.suggestedCode}\n\`\`\`` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        }))
    : [];

  const body: Record<string, unknown> = {
    event: params.report.verdict,
    body: formatReportAsMarkdown(params.report),
  };

  if (params.commitSha) {
    body.commit_id = params.commitSha;
  }
  if (inlineComments.length > 0) {
    body.comments = inlineComments;
  }

  const res = await fetch(
    `${baseUrl}/repos/${params.ref.owner}/${params.ref.repo}/pulls/${params.ref.prNumber}/reviews`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }
  );

  if (!res.ok) {
    throw new Error(`Failed to post GitHub PR review: ${res.status} ${await res.text()}`);
  }

  const data = (await res.json()) as { id: number };
  return {
    reviewId: data.id,
    inlineCommentsPosted: inlineComments.length,
  };
}
