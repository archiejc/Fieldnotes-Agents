import { runHarnessBudgetGate } from '../server/harness/harnessBudgetGate';

async function main(): Promise<void> {
  const report = await runHarnessBudgetGate();

  console.log(
    [
      '[check:harness-budget]',
      `rules+index=${report.metrics.repoRulesAndIndexChars}/${report.metrics.codexCap}`,
      `sidekick=${report.metrics.sidekickSystemPromptChars}/${report.metrics.codexCap}`,
      `agy_total=${report.metrics.combinedAgyAlwaysOnChars}/${report.metrics.agyCap}`,
      `skills=${report.metrics.skillMdCount}`,
      `files=${report.metrics.scannedFileCount}`,
      `underscore_files=${report.metrics.scannedUnderscoreFileCount}`,
      `xp_fp=${report.metrics.experienceFingerprint?.slice(0, 12) ?? 'none'}`,
    ].join(' '),
  );

  if (!report.ok) {
    console.error(`[check:harness-budget] FAILED (${report.findings.length} finding(s)):`);
    for (const finding of report.findings) {
      const loc = finding.file
        ? `${finding.file}${finding.line ? `:${finding.line}` : ''}`
        : 'global';
      console.error(`  - [${finding.category}] ${loc}: ${finding.message}`);
    }
    process.exit(1);
  }

  console.log('[check:harness-budget] PASS (0 findings)');
}

main().catch((err) => {
  console.error('[check:harness-budget] Unexpected error:', err);
  process.exit(1);
});
