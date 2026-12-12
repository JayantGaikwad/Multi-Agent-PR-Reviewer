import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatReportAsMarkdown, PRReviewOrchestrator } from '../src/workflow/orchestrator.js';

const VULNERABLE_DIFF = `diff --git a/src/api/orders.ts b/src/api/orders.ts
new file mode 100644
index 0000000..4444444
--- /dev/null
+++ b/src/api/orders.ts
@@ -0,0 +1,11 @@
+const ADMIN_TOKEN = 'hardcoded-prod-token-99999';
+
+export async function getOrder(req: any, db: any) {
+  try {
+    return await db.query(\`SELECT * FROM orders WHERE id = '\${req.params.id}'\`);
+  } catch (e) {}
+}
`;

const CLEAN_DIFF = `diff --git a/src/utils/math.ts b/src/utils/math.ts
new file mode 100644
index 0000000..5555555
--- /dev/null
+++ b/src/utils/math.ts
@@ -0,0 +1,4 @@
+export function addNumbers(a: number, b: number): number {
+  return a + b;
+}
diff --git a/tests/math.test.ts b/tests/math.test.ts
new file mode 100644
index 0000000..6666666
--- /dev/null
+++ b/tests/math.test.ts
@@ -0,0 +1,3 @@
+export function testAdd() {
+  return 1 + 2 === 3;
+}
`;

describe('PRReviewOrchestrator (multi-agent workflow)', () => {
  const workspaceRoot = resolve(process.cwd());
  const orchestrator = new PRReviewOrchestrator();

  it('runs specialist agents with tool calls, blocks high/critical violations, and renders markdown', async () => {
    const report = await orchestrator.run({
      workspaceRoot,
      diffText: VULNERABLE_DIFF,
      configOverrides: { provider: 'mock', failOnSeverity: 'high' },
    });

    expect(report.gatePassed).toBe(false);
    expect(report.verdict).toBe('REQUEST_CHANGES');
    expect(report.findings.some((f) => f.severity === 'critical')).toBe(true);
    expect(report.findings.some((f) => f.ruleId === 'RULE-ARCH-01')).toBe(true);
    expect(report.traces.length).toBe(4); // 3 specialists + 1 synthesizer
    expect(report.traces.some((t) => t.toolCalls.length > 0)).toBe(true);

    const markdown = formatReportAsMarkdown(report);
    expect(markdown).toContain('PR Sentinel — Agentic Code Review');
    expect(markdown).toContain('REQUEST CHANGES');
    expect(markdown).toContain('Agent Execution Telemetry');
  });

  it('approves clean PRs when autoApproveWhenClean is enabled', async () => {
    const report = await orchestrator.run({
      workspaceRoot,
      diffText: CLEAN_DIFF,
      configOverrides: {
        provider: 'mock',
        failOnSeverity: 'high',
        autoApproveWhenClean: true,
      },
    });

    expect(report.gatePassed).toBe(true);
    expect(report.verdict).toBe('APPROVE');
    expect(report.findings).toHaveLength(0);
  });
});
