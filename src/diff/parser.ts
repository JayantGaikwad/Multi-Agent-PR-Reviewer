import type { DiffHunk, DiffLine, FileDiff } from '../types/index.js';
import { isIgnoredPath } from '../config/loader.js';

const HIGH_RISK_PATH_PATTERNS = [
  /auth/i,
  /security/i,
  /secret/i,
  /token/i,
  /crypto/i,
  /sql|query|repository|db/i,
  /payment|billing/i,
  /middleware|permission|rbac/i,
  /\.github\/workflows/i,
];

/**
 * Parses a unified git diff string into structured FileDiff records with hunks and risk scoring.
 */
export function parseUnifiedDiff(diffText: string, ignorePatterns: string[] = []): {
  files: FileDiff[];
  skippedFiles: string[];
} {
  if (!diffText.trim()) {
    return { files: [], skippedFiles: [] };
  }

  const rawChunks = splitIntoFileChunks(diffText);
  const files: FileDiff[] = [];
  const skippedFiles: string[] = [];

  for (const chunk of rawChunks) {
    const parsed = parseSingleFileChunk(chunk);
    if (!parsed) continue;

    if (isIgnoredPath(parsed.path, ignorePatterns)) {
      skippedFiles.push(parsed.path);
      continue;
    }

    const { score, reasons } = computeRiskScore(parsed);
    parsed.riskScore = score;
    parsed.riskReasons = reasons;
    files.push(parsed);
  }

  files.sort((a, b) => b.riskScore - a.riskScore);
  return { files, skippedFiles };
}

function splitIntoFileChunks(diffText: string): string[] {
  const lines = diffText.split(/\r?\n/);
  const chunks: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (line.startsWith('diff --git ') && current.length > 0) {
      chunks.push(current.join('\n'));
      current = [line];
    } else {
      current.push(line);
    }
  }

  if (current.length > 0) {
    chunks.push(current.join('\n'));
  }

  return chunks;
}

function parseSingleFileChunk(chunk: string): FileDiff | null {
  const lines = chunk.split(/\r?\n/);
  let oldPath: string | undefined;
  let newPath: string | undefined;
  let status: FileDiff['status'] = 'modified';
  let additions = 0;
  let deletions = 0;
  const hunks: DiffHunk[] = [];

  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (match) {
        oldPath = match[1];
        newPath = match[2];
      }
      continue;
    }

    if (line.startsWith('new file mode')) {
      status = 'added';
      continue;
    }
    if (line.startsWith('deleted file mode')) {
      status = 'deleted';
      continue;
    }
    if (line.startsWith('rename from ')) {
      status = 'renamed';
      oldPath = line.slice('rename from '.length).trim();
      continue;
    }
    if (line.startsWith('rename to ')) {
      status = 'renamed';
      newPath = line.slice('rename to '.length).trim();
      continue;
    }
    if (line.startsWith('--- ')) {
      const raw = line.slice(4).trim();
      if (raw !== '/dev/null' && raw.startsWith('a/')) {
        oldPath = raw.slice(2);
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const raw = line.slice(4).trim();
      if (raw !== '/dev/null' && raw.startsWith('b/')) {
        newPath = raw.slice(2);
      }
      continue;
    }

    const hunkHeaderMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (hunkHeaderMatch) {
      if (currentHunk) {
        hunks.push(currentHunk);
      }
      const oldStart = Number.parseInt(hunkHeaderMatch[1]!, 10);
      const oldCount = hunkHeaderMatch[2] ? Number.parseInt(hunkHeaderMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkHeaderMatch[3]!, 10);
      const newCount = hunkHeaderMatch[4] ? Number.parseInt(hunkHeaderMatch[4], 10) : 1;
      oldLine = oldStart;
      newLine = newStart;

      currentHunk = {
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
      };
      continue;
    }

    if (!currentHunk) continue;

    if (line.startsWith('+')) {
      additions++;
      const diffLine: DiffLine = {
        type: 'add',
        content: line.slice(1),
        newLineNumber: newLine++,
      };
      currentHunk.lines.push(diffLine);
    } else if (line.startsWith('-')) {
      deletions++;
      const diffLine: DiffLine = {
        type: 'del',
        content: line.slice(1),
        oldLineNumber: oldLine++,
      };
      currentHunk.lines.push(diffLine);
    } else if (line.startsWith(' ') || line === '') {
      const diffLine: DiffLine = {
        type: 'context',
        content: line.startsWith(' ') ? line.slice(1) : line,
        oldLineNumber: oldLine++,
        newLineNumber: newLine++,
      };
      currentHunk.lines.push(diffLine);
    }
  }

  if (currentHunk) {
    hunks.push(currentHunk);
  }

  const resolvedPath = newPath ?? oldPath;
  if (!resolvedPath) return null;

  return {
    path: resolvedPath,
    oldPath: oldPath && oldPath !== resolvedPath ? oldPath : undefined,
    status,
    additions,
    deletions,
    hunks,
    rawPatch: chunk,
    riskScore: 0,
    riskReasons: [],
  };
}

function computeRiskScore(file: FileDiff): { score: number; reasons: string[] } {
  let score = Math.min(40, Math.round((file.additions + file.deletions) / 5));
  const reasons: string[] = [];

  for (const pattern of HIGH_RISK_PATH_PATTERNS) {
    if (pattern.test(file.path)) {
      score += 25;
      reasons.push(`Sensitive path matches ${pattern.source}`);
      break;
    }
  }

  const addedText = file.hunks
    .flatMap((h) => h.lines)
    .filter((l) => l.type === 'add')
    .map((l) => l.content)
    .join('\n');

  if (/\b(eval|exec|execSync|spawn|innerHTML|dangerouslySetInnerHTML)\b/.test(addedText)) {
    score += 30;
    reasons.push('Contains high-risk execution or DOM injection sink');
  }
  if (/(password|secret|api_?key|token)\s*[:=]\s*['"`][^'"`]{6,}/i.test(addedText)) {
    score += 35;
    reasons.push('Potential hardcoded credential pattern');
  }
  if (/\bany\b/.test(addedText) && /\.(ts|tsx)$/.test(file.path)) {
    score += 10;
    reasons.push('Introduces TypeScript any usage');
  }
  if (file.additions > 120) {
    score += 15;
    reasons.push(`Large diff (${file.additions} additions)`);
  }

  return { score: Math.min(100, score), reasons };
}

/**
 * Formats a FileDiff with explicit new-file line numbers so LLM agents cite accurate lines.
 */
export function formatFileDiffForAgent(file: FileDiff): string {
  const header = `### File: ${file.path} (${file.status}, +${file.additions}/-${file.deletions}, risk=${file.riskScore}/100)`;
  const reasons =
    file.riskReasons.length > 0 ? `Risk Signals: ${file.riskReasons.join('; ')}` : '';

  const hunkBlocks = file.hunks.map((hunk) => {
    const renderedLines = hunk.lines.map((line) => {
      if (line.type === 'add') {
        return `+ [L${line.newLineNumber}] ${line.content}`;
      }
      if (line.type === 'del') {
        return `- [old L${line.oldLineNumber}] ${line.content}`;
      }
      return `  [L${line.newLineNumber}] ${line.content}`;
    });
    return `${hunk.header}\n${renderedLines.join('\n')}`;
  });

  return [header, reasons, ...hunkBlocks].filter(Boolean).join('\n');
}
