import {
  redactSensitiveDiagnosticText,
  runHarnessBudgetGate,
} from '../server/harness/harnessBudgetGate';

async function main(): Promise<void> {
  const report = await runHarnessBudgetGate({
    ...(process.env.HARNESS_BUDGET_REPO_ROOT
      ? { repoRoot: process.env.HARNESS_BUDGET_REPO_ROOT }
      : {}),
  });

  const m = report.metrics;
  console.log(
    [
      '[check:harness-budget]',
      `repo_rules+index=${m.repoRulesAndIndexChars}/${m.codexCap}(target<=${m.codexTargetCap})`,
      `sidekick_prompt=${m.sidekickSystemPromptChars}/${m.codexCap}`,
      `tool_catalog=${m.toolSchemaCatalogChars}`,
      `on_demand_cap=${m.onDemandExperienceCapChars}(cards=${m.totalOnDemandExperienceCardsChars})`,
      `agy_combined=${m.combinedAgyAlwaysOnChars}/${m.agyCap}`,
      `skills=${m.skillMdCount}`,
      `files=${m.scannedFileCount}`,
      `underscore_files=${m.scannedUnderscoreFileCount}`,
      `xp_fp=${m.experienceFingerprint?.slice(0, 12) ?? 'none'}`,
    ].join(' '),
  );

  if (!report.ok) {
    console.error(`[check:harness-budget] FAILED (${report.findings.length} finding(s)):`);
    for (const finding of report.findings) {
      const rawLoc = finding.file
        ? `${finding.file}${finding.line ? `:${finding.line}` : ''}${finding.column ? `:${finding.column}` : ''}`
        : 'global';
      const loc = redactSensitiveDiagnosticText(rawLoc);
      const safeMsg = redactSensitiveDiagnosticText(finding.message);
      const safeSnippet = finding.snippet
        ? ` | ${redactSensitiveDiagnosticText(finding.snippet)}`
        : '';
      console.error(`  - [${finding.category}] ${loc}: ${safeMsg}${safeSnippet}`);
    }
    process.exit(1);
  }

  console.log('[check:harness-budget] PASS (0 findings)');
}

main().catch((err) => {
  const safeErr = redactSensitiveDiagnosticText(
    err instanceof Error ? err.message : String(err),
  );
  console.error(`[check:harness-budget] Unexpected error: ${safeErr}`);
  process.exit(1);
});
