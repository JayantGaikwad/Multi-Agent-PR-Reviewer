#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_INSTRUCTIONS_MARKDOWN,
  loadAgentConfig,
  loadReviewInstructions,
} from './config/loader.js';
import {
  fetchGitHubPRContext,
  parseRepositorySlug,
  postGitHubPRReview,
} from './github/client.js';
import { formatReportAsMarkdown, PRReviewOrchestrator } from './workflow/orchestrator.js';
import type { AgentConfig } from './types/index.js';

const execFileAsync = promisify(execFile);

const SAMPLE_DEMO_DIFF = `diff --git a/src/api/authController.ts b/src/api/authController.ts
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/src/api/authController.ts
@@ -0,0 +1,22 @@
+import { db } from '../db/client.js';
+
+const FALLBACK_JWT_SECRET = 'super-secret-dev-jwt-key-12345';
+
+export async function loginHandler(req: any, res: any) {
+  const email = req.body.email;
+  const user = await db.query(\`SELECT * FROM users WHERE email = '\${email}'\`);
+  try {
+    if (!user) {
+      console.log('Login missed for', email);
+      return res.status(401).json({ error: 'Unauthorized' });
+    }
+    return res.json({ token: FALLBACK_JWT_SECRET, user });
+  } catch (err) {}
+}
`;

const DEFAULT_CONFIG_YAML = `version: 1
provider: openai
model: gpt-4o-mini
maxIterationsPerAgent: 6
maxFilesPerReview: 25
failOnSeverity: high
autoApproveWhenClean: false
instructionsPath: .github/pr-review-instructions.md
enabledAgents:
  - security
  - architecture
  - testing
ignorePatterns:
  - "**/package-lock.json"
  - "**/pnpm-lock.yaml"
  - "**/yarn.lock"
  - "**/*.min.js"
  - "**/*.map"
  - "dist/**"
  - "coverage/**"
github:
  postInlineComments: true
  maxInlineComments: 20
  collapseLowSeverity: true
`;

interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean>;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const [, , ...rest] = argv;
  const command = rest[0] && !rest[0].startsWith('--') ? rest[0] : 'review';
  const startIdx = command === rest[0] ? 1 : 0;
  const flags: Record<string, string | boolean> = {};

  for (let i = startIdx; i < rest.length; i++) {
    const token = rest[i]!;
    if (!token.startsWith('--')) continue;
    const eqIndex = token.indexOf('=');
    if (eqIndex !== -1) {
      flags[token.slice(2, eqIndex)] = token.slice(eqIndex + 1);
      continue;
    }
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }

  return { command, flags };
}

function printHelp(): void {
  console.log(`
PR Sentinel — Instruction-Driven Multi-Agent PR Reviewer

Usage:
  pr-sentinel review [options]     Run multi-agent PR review
  pr-sentinel init                 Scaffold .pr-agent.yml and .github/pr-review-instructions.md
  pr-sentinel validate             Validate config and parsed review instructions
  pr-sentinel help                 Show this help message

Review Options:
  --demo                           Run offline multi-agent demo on sample vulnerable diff
  --staged                         Review git staged changes (git diff --cached)
  --base <branch>                  Review diff against base branch (default: main)
  --diff-file <path>               Review a saved unified .diff/.patch file
  --pr <number>                    Fetch and review a GitHub Pull Request
  --repo <owner/repo>              GitHub repository slug (or GITHUB_REPOSITORY env)
  --post                           Post review + inline comments back to GitHub PR
  --provider <name>                openai | gemini | anthropic | mock
  --model <name>                   Model override
  --config <path>                  Path to .pr-agent.yml
  --instructions <path>            Path to review instructions markdown
  --format <markdown|json>         Output format (default: markdown)
  --no-fail                        Always exit 0 even when quality gate fails
`);
}

async function getLocalGitDiff(workspaceRoot: string, staged: boolean, base: string): Promise<string> {
  const gitArgs = staged ? ['diff', '--cached'] : ['diff', `${base}...HEAD`];
  const { stdout } = await execFileAsync('git', gitArgs, {
    cwd: workspaceRoot,
    maxBuffer: 15 * 1024 * 1024,
  });
  return stdout;
}

async function runInit(workspaceRoot: string): Promise<void> {
  const cfgPath = resolve(workspaceRoot, '.pr-agent.yml');
  const instPath = resolve(workspaceRoot, '.github/pr-review-instructions.md');

  if (!existsSync(cfgPath)) {
    await writeFile(cfgPath, DEFAULT_CONFIG_YAML, 'utf8');
    console.log(`Created ${cfgPath}`);
  } else {
    console.log(`Skipped existing ${cfgPath}`);
  }

  if (!existsSync(instPath)) {
    await mkdir(dirname(instPath), { recursive: true });
    await writeFile(instPath, DEFAULT_INSTRUCTIONS_MARKDOWN, 'utf8');
    console.log(`Created ${instPath}`);
  } else {
    console.log(`Skipped existing ${instPath}`);
  }
}

async function runValidate(workspaceRoot: string, flags: Record<string, string | boolean>): Promise<void> {
  const config = await loadAgentConfig(
    workspaceRoot,
    typeof flags.config === 'string' ? flags.config : undefined
  );
  const instructions = await loadReviewInstructions(
    workspaceRoot,
    typeof flags.instructions === 'string' ? flags.instructions : config.instructionsPath
  );

  console.log('Configuration valid:');
  console.log(`  Provider: ${config.provider} (${config.model})`);
  console.log(`  Enabled Agents: ${config.enabledAgents.join(', ')}`);
  console.log(`  Quality Gate: failOnSeverity=${config.failOnSeverity}`);
  console.log(`  Global Rules Loaded: ${instructions.globalRules.length}`);
  console.log(`  Path-Scoped Rules Loaded: ${instructions.pathRules.length}`);
}

async function main(): Promise<void> {
  const { command, flags } = parseCliArgs(process.argv);
  const workspaceRoot = resolve(
    typeof flags.workspace === 'string' ? flags.workspace : process.cwd()
  );

  if (command === 'help' || flags.help) {
    printHelp();
    return;
  }

  if (command === 'init') {
    await runInit(workspaceRoot);
    return;
  }

  if (command === 'validate') {
    await runValidate(workspaceRoot, flags);
    return;
  }

  const format = flags.format === 'json' ? 'json' : 'markdown';
  const overrides: Partial<AgentConfig> = {};
  if (typeof flags.provider === 'string') {
    overrides.provider = flags.provider as AgentConfig['provider'];
  }
  if (typeof flags.model === 'string') {
    overrides.model = flags.model;
  }
  if (flags.demo) {
    overrides.provider = 'mock';
  }

  const orchestrator = new PRReviewOrchestrator();
  const configPath = typeof flags.config === 'string' ? flags.config : undefined;
  const instructionsPath = typeof flags.instructions === 'string' ? flags.instructions : undefined;

  let report;

  if (flags.pr) {
    const prNumber = Number(flags.pr);
    const token = process.env.GITHUB_TOKEN;
    const repoSlug =
      typeof flags.repo === 'string' ? flags.repo : (process.env.GITHUB_REPOSITORY ?? '');
    if (!token || !repoSlug) {
      throw new Error('GITHUB_TOKEN and --repo <owner/repo> (or GITHUB_REPOSITORY) are required.');
    }
    const { owner, repo } = parseRepositorySlug(repoSlug);
    const config = await loadAgentConfig(workspaceRoot, configPath, overrides);
    const prContext = await fetchGitHubPRContext(
      { owner, repo, prNumber, token },
      config.ignorePatterns
    );
    report = await orchestrator.run({
      workspaceRoot,
      prContext,
      configPath,
      instructionsPath,
      configOverrides: overrides,
    });

    if (flags.post) {
      const posted = await postGitHubPRReview({
        ref: { owner, repo, prNumber, token },
        report,
        commitSha: prContext.commitSha,
        config,
      });
      console.error(
        `Posted GitHub PR review #${posted.reviewId} (${posted.inlineCommentsPosted} inline comments).`
      );
    }
  } else {
    let diffText: string;
    let prTitle = 'Local Pull Request Review';

    if (flags.demo) {
      diffText = SAMPLE_DEMO_DIFF;
      prTitle = 'feat(auth): add login endpoint (demo)';
    } else if (typeof flags['diff-file'] === 'string') {
      diffText = await readFile(resolve(workspaceRoot, flags['diff-file']), 'utf8');
      prTitle = `Diff review: ${flags['diff-file']}`;
    } else {
      const staged = Boolean(flags.staged);
      const base = typeof flags.base === 'string' ? flags.base : 'main';
      diffText = await getLocalGitDiff(workspaceRoot, staged, base);
      prTitle = staged ? 'Staged Changes Review' : `Branch Diff vs ${base}`;
    }

    report = await orchestrator.run({
      workspaceRoot,
      diffText,
      prContext: {
        title: prTitle,
        description: '',
        author: process.env.USER ?? process.env.USERNAME ?? 'developer',
        baseBranch: typeof flags.base === 'string' ? flags.base : 'main',
        headBranch: 'HEAD',
      },
      configPath,
      instructionsPath,
      configOverrides: overrides,
    });
  }

  if (format === 'json') {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReportAsMarkdown(report));
  }

  if (!report.gatePassed && !flags['no-fail']) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
