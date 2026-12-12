import { describe, expect, it } from 'vitest';
import { formatFileDiffForAgent, parseUnifiedDiff } from '../src/diff/parser.js';

const SAMPLE_DIFF = `diff --git a/package-lock.json b/package-lock.json
index 1111111..2222222 100644
--- a/package-lock.json
+++ b/package-lock.json
@@ -1,3 +1,4 @@
 {
+  "lockfileVersion": 3
 }
diff --git a/src/api/auth.ts b/src/api/auth.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/api/auth.ts
@@ -0,0 +1,5 @@
+export function verifyToken(raw: any) {
+  const apiKey = "sk-live-secret-12345678";
+  return eval(raw);
+}
`;

describe('parseUnifiedDiff', () => {
  it('parses hunks, skips ignored lockfiles, and ranks high-risk files first', () => {
    const result = parseUnifiedDiff(SAMPLE_DIFF, ['**/package-lock.json']);

    expect(result.skippedFiles).toEqual(['package-lock.json']);
    expect(result.files).toHaveLength(1);

    const authFile = result.files[0]!;
    expect(authFile.path).toBe('src/api/auth.ts');
    expect(authFile.status).toBe('added');
    expect(authFile.additions).toBe(4);
    expect(authFile.riskScore).toBeGreaterThanOrEqual(60);
    expect(authFile.riskReasons.length).toBeGreaterThan(0);

    const formatted = formatFileDiffForAgent(authFile);
    expect(formatted).toContain('+ [L1] export function verifyToken(raw: any)');
    expect(formatted).toContain('+ [L2]   const apiKey = "sk-live-secret-12345678";');
  });

  it('handles empty diff gracefully', () => {
    const result = parseUnifiedDiff('   \n  ');
    expect(result.files).toEqual([]);
    expect(result.skippedFiles).toEqual([]);
  });
});
