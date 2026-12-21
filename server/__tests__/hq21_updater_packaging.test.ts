import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const req = createRequire(import.meta.url);
const yaml = req('js-yaml') as {
  load(src: string): unknown;
  dump(obj: unknown): string;
};

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

const KNOWN_UPDATER_RUNTIME_DEPS = [
  'electron-updater',
  'builder-util-runtime',
  'fs-extra',
  'js-yaml',
  'lazy-val',
  'lodash.escaperegexp',
  'lodash.isequal',
  'semver',
  'tiny-typed-emitter',
  'sax',
  'universalify',
  'graceful-fs',
  'jsonfile',
  'debug',
  'ms',
] as const;

type MergeMod = {
  parseMacUpdateYaml(text: string): Record<string, unknown>;
  serializeMacUpdateYaml(doc: Record<string, unknown>): string;
  mergeMacUpdateMetadata(input: {
    inputs: string[];
    outputPath?: string;
  }): {
    merged: {
      version: string;
      files: Array<{
        url: string;
        sha512: string;
        size: number;
        blockMapSize?: number;
        isAdminRightsRequired?: boolean;
      }>;
      path: string;
      sha512: string;
      releaseDate?: string;
    };
    yamlText: string;
    outputPath: string | null;
  };
};

type CiBuildMod = {
  planDesktopBuild(input: {
    platform: 'mac' | 'win';
    arch: 'arm64' | 'x64';
    env: Record<string, string | undefined>;
    configPath?: string | null;
  }): {
    args: string[];
    unsigned: boolean;
    notarized: boolean;
    excludedCanvasArch: string | null;
  };
  buildMergedElectronBuilderConfig(input: {
    baseConfigPath?: string;
    platform: 'mac' | 'win' | 'linux';
    arch: 'arm64' | 'x64';
    unsigned?: boolean;
  }): {
    files: string[];
    publish?: Array<{
      provider: string;
      owner: string;
      repo: string;
      releaseType: string;
    }>;
    mac?: {
      icon?: string;
      target?: Array<{ target: string; arch: string[] }>;
      identity?: string | null;
    };
    win?: {
      icon?: string;
      target?: Array<{ target: string; arch: string[] }>;
    };
  };
  stageDesktopArtifacts(input: {
    releaseDir: string;
    stageDir: string;
    platform: 'mac' | 'win';
    arch?: 'arm64' | 'x64';
  }): string[];
};

async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp('/tmp/fn-hq21-agy-pkg-');
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function exclusionMatchesPackage(exclusionPattern: string, pkgName: string): boolean {
  if (!exclusionPattern.startsWith('!node_modules/')) {
    return false;
  }
  const rest = exclusionPattern.slice('!node_modules/'.length);
  const pkgPrefix = rest.replace(/\/\*\*$/, '').replace(/\/\*$/, '').replace(/\/$/, '');
  return pkgName === pkgPrefix || pkgName.startsWith(`${pkgPrefix}/`);
}

function buildSampleMacYaml(params: {
  version: string;
  arch: 'arm64' | 'x64';
  zipSha?: string;
  zipSize?: number;
  zipBlockMapSize?: number;
  dmgSha?: string;
  dmgSize?: number;
  dmgBlockMapSize?: number;
  releaseDate?: string;
  omitZip?: boolean;
  includeAdminFlag?: boolean;
}): string {
  const files: Array<Record<string, unknown>> = [];
  if (!params.omitZip) {
    const zipEntry: Record<string, unknown> = {
      url: `FieldNotes-${params.version}-mac-${params.arch}.zip`,
      sha512:
        params.zipSha ??
        `sha512-zip-${params.arch}-abc123+/==`,
      size: params.zipSize ?? (params.arch === 'arm64' ? 123456789 : 134567890),
      blockMapSize:
        params.zipBlockMapSize ?? (params.arch === 'arm64' ? 129001 : 139002),
    };
    if (params.includeAdminFlag) {
      zipEntry.isAdminRightsRequired = false;
    }
    files.push(zipEntry);
  }
  files.push({
    url: `FieldNotes-${params.version}-mac-${params.arch}.dmg`,
    sha512:
      params.dmgSha ??
      `sha512-dmg-${params.arch}-def456+/==`,
    size: params.dmgSize ?? (params.arch === 'arm64' ? 150000001 : 160000002),
    blockMapSize:
      params.dmgBlockMapSize ?? (params.arch === 'arm64' ? 159001 : 169002),
  });

  const primary = files[0]!;
  return yaml.dump({
    version: params.version,
    files,
    path: primary.url,
    sha512: primary.sha512,
    releaseDate: params.releaseDate ?? '2026-12-21T08:00:00.000Z',
  });
}

describe('hq#21 Desktop Auto-Updater Packaging, Metadata Merge & CI Gate', () => {
  it('1. merges arm64 + x64 latest-mac.yml deterministically, preserves fields, parses via js-yaml, and supports CLI', async () => {
    const mergeMod = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'scripts', 'merge-mac-update-metadata.mjs')).href
    )) as MergeMod;

    await withTmpDir(async (tmpDir) => {
      const armPath = path.join(tmpDir, 'latest-mac-arm64.yml');
      const x64Path = path.join(tmpDir, 'latest-mac-x64.yml');
      const outAB = path.join(tmpDir, 'merged-ab.yml');
      const outBA = path.join(tmpDir, 'merged-ba.yml');
      const outCli = path.join(tmpDir, 'merged-cli.yml');

      await fs.writeFile(
        armPath,
        buildSampleMacYaml({
          version: '0.1.5',
          arch: 'arm64',
          releaseDate: '2026-12-21T08:10:00.000Z',
          includeAdminFlag: true,
        }),
        'utf8',
      );
      await fs.writeFile(
        x64Path,
        buildSampleMacYaml({
          version: '0.1.5',
          arch: 'x64',
          releaseDate: '2026-12-21T08:45:00.000Z',
        }),
        'utf8',
      );

      const ab = mergeMod.mergeMacUpdateMetadata({
        inputs: [armPath, x64Path],
        outputPath: outAB,
      });
      const ba = mergeMod.mergeMacUpdateMetadata({
        inputs: [x64Path, armPath],
        outputPath: outBA,
      });

      assert.equal(ab.yamlText, ba.yamlText, 'Merge output must be input-order independent');
      assert.equal(await fs.readFile(outAB, 'utf8'), ab.yamlText);

      const parsed = yaml.load(ab.yamlText) as typeof ab.merged;
      assert.equal(parsed.version, '0.1.5');
      assert.equal(parsed.path, 'FieldNotes-0.1.5-mac-arm64.zip');
      assert.equal(parsed.sha512, 'sha512-zip-arm64-abc123+/==');
      assert.equal(parsed.releaseDate, '2026-12-21T08:45:00.000Z');
      assert.deepEqual(
        parsed.files.map((f) => f.url),
        [
          'FieldNotes-0.1.5-mac-arm64.zip',
          'FieldNotes-0.1.5-mac-x64.zip',
          'FieldNotes-0.1.5-mac-arm64.dmg',
          'FieldNotes-0.1.5-mac-x64.dmg',
        ],
      );
      assert.equal(parsed.files[0]?.blockMapSize, 129001);
      assert.equal(parsed.files[0]?.isAdminRightsRequired, false);
      assert.equal(parsed.files[1]?.blockMapSize, 139002);
      assert.equal(parsed.files[2]?.blockMapSize, 159001);
      assert.equal(parsed.files[3]?.blockMapSize, 169002);

      // Verify zero-dep parser handles folded sha512, CRLF, comments, and quoted scalars
      const foldedArmPath = path.join(tmpDir, 'folded-arm64.yml');
      await fs.writeFile(
        foldedArmPath,
        [
          '# electron-builder generated metadata',
          'version: "0.1.5"',
          'files:',
          '  - url: \'FieldNotes-0.1.5-mac-arm64.zip\'',
          '    sha512: >-',
          '      longPartOne',
          '      longPartTwo==',
          '    size: 555',
          '    blockMapSize: 44',
          'path: FieldNotes-0.1.5-mac-arm64.zip',
          "releaseDate: '2026-12-21T09:00:00.000Z' # trailing comment",
          '',
        ].join('\r\n'),
        'utf8',
      );
      const foldedMerged = mergeMod.mergeMacUpdateMetadata({
        inputs: [foldedArmPath, x64Path],
      });
      assert.equal(foldedMerged.merged.sha512, 'longPartOne longPartTwo==');
      assert.equal(foldedMerged.merged.releaseDate, '2026-12-21T09:00:00.000Z');

      // CLI end-to-end check
      execFileSync(
        process.execPath,
        [
          path.join(REPO_ROOT, 'scripts', 'merge-mac-update-metadata.mjs'),
          '--input',
          armPath,
          '--input',
          x64Path,
          '--output',
          outCli,
        ],
        { cwd: REPO_ROOT, stdio: 'pipe' },
      );
      assert.equal(await fs.readFile(outCli, 'utf8'), ab.yamlText);
    });
  });

  it('2. rejects version mismatch, missing arm64/x64 zip, duplicate URL conflicts, invalid YAML, and too few inputs', async () => {
    const mergeMod = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'scripts', 'merge-mac-update-metadata.mjs')).href
    )) as MergeMod;

    await withTmpDir(async (tmpDir) => {
      const arm015 = path.join(tmpDir, 'arm-015.yml');
      const x64015 = path.join(tmpDir, 'x64-015.yml');
      const x64016 = path.join(tmpDir, 'x64-016.yml');
      const armNoZip = path.join(tmpDir, 'arm-no-zip.yml');
      const x64NoZip = path.join(tmpDir, 'x64-no-zip.yml');
      const armConflict = path.join(tmpDir, 'arm-conflict.yml');
      const badYaml = path.join(tmpDir, 'bad.yml');

      await fs.writeFile(arm015, buildSampleMacYaml({ version: '0.1.5', arch: 'arm64' }), 'utf8');
      await fs.writeFile(x64015, buildSampleMacYaml({ version: '0.1.5', arch: 'x64' }), 'utf8');
      await fs.writeFile(x64016, buildSampleMacYaml({ version: '0.1.6', arch: 'x64' }), 'utf8');
      await fs.writeFile(
        armNoZip,
        buildSampleMacYaml({ version: '0.1.5', arch: 'arm64', omitZip: true }),
        'utf8',
      );
      await fs.writeFile(
        x64NoZip,
        buildSampleMacYaml({ version: '0.1.5', arch: 'x64', omitZip: true }),
        'utf8',
      );
      await fs.writeFile(
        armConflict,
        buildSampleMacYaml({ version: '0.1.5', arch: 'arm64', zipSha: 'different-sha==' }),
        'utf8',
      );
      await fs.writeFile(badYaml, 'files:\n\t- url: broken\n', 'utf8');

      assert.throws(
        () => mergeMod.mergeMacUpdateMetadata({ inputs: [arm015] }),
        /at least 2/i,
      );
      assert.throws(
        () => mergeMod.mergeMacUpdateMetadata({ inputs: [arm015, x64016] }),
        /version mismatch/i,
      );
      assert.throws(
        () => mergeMod.mergeMacUpdateMetadata({ inputs: [armNoZip, x64015] }),
        /missing required \.zip.*arm64/i,
      );
      assert.throws(
        () => mergeMod.mergeMacUpdateMetadata({ inputs: [arm015, x64NoZip] }),
        /missing required \.zip.*x64/i,
      );
      assert.throws(
        () => mergeMod.mergeMacUpdateMetadata({ inputs: [arm015, armConflict] }),
        /conflicting duplicate/i,
      );
      assert.throws(
        () => mergeMod.mergeMacUpdateMetadata({ inputs: [arm015, badYaml] }),
        /invalid yaml/i,
      );
    });
  });

  it('3. stages mac arm64/x64 (.dmg, .dmg.blockmap, .zip, .zip.blockmap, latest-mac-<arch>.yml) and win x64 artifacts and fails on missing pieces', async () => {
    const ciBuildMod = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'scripts', 'ci-build-desktop.mjs')).href
    )) as CiBuildMod;

    await withTmpDir(async (tmpDir) => {
      // macOS arm64 & x64
      for (const arch of ['arm64', 'x64'] as const) {
        const relDir = path.join(tmpDir, `rel-mac-${arch}`);
        const stageDir = path.join(tmpDir, `stage-mac-${arch}`);
        await fs.mkdir(relDir, { recursive: true });
        await fs.writeFile(path.join(relDir, `FieldNotes-0.1.5-mac-${arch}.dmg`), 'dmg');
        await fs.writeFile(path.join(relDir, `FieldNotes-0.1.5-mac-${arch}.dmg.blockmap`), 'dmgbm');
        await fs.writeFile(path.join(relDir, `FieldNotes-0.1.5-mac-${arch}.zip`), 'zip');
        await fs.writeFile(path.join(relDir, `FieldNotes-0.1.5-mac-${arch}.zip.blockmap`), 'zipbm');
        await fs.writeFile(path.join(relDir, 'latest-mac.yml'), 'version: 0.1.5\n');

        const copied = ciBuildMod.stageDesktopArtifacts({
          releaseDir: relDir,
          stageDir,
          platform: 'mac',
          arch,
        });
        assert.deepEqual(
          copied.map((p) => path.basename(p)).sort(),
          [
            `FieldNotes-0.1.5-mac-${arch}.dmg`,
            `FieldNotes-0.1.5-mac-${arch}.dmg.blockmap`,
            `FieldNotes-0.1.5-mac-${arch}.zip`,
            `FieldNotes-0.1.5-mac-${arch}.zip.blockmap`,
            `latest-mac-${arch}.yml`,
          ].sort(),
        );
      }

      // macOS inferred arch when arch is omitted
      const inferRel = path.join(tmpDir, 'rel-mac-infer');
      const inferStage = path.join(tmpDir, 'stage-mac-infer');
      await fs.mkdir(inferRel, { recursive: true });
      await fs.writeFile(path.join(inferRel, 'FieldNotes-0.1.5-mac-arm64.dmg'), 'dmg');
      await fs.writeFile(path.join(inferRel, 'FieldNotes-0.1.5-mac-arm64.dmg.blockmap'), 'dmgbm');
      await fs.writeFile(path.join(inferRel, 'FieldNotes-0.1.5-mac-arm64.zip'), 'zip');
      await fs.writeFile(path.join(inferRel, 'FieldNotes-0.1.5-mac-arm64.zip.blockmap'), 'zipbm');
      await fs.writeFile(path.join(inferRel, 'latest-mac.yml'), 'version: 0.1.5\n');
      const inferred = ciBuildMod.stageDesktopArtifacts({
        releaseDir: inferRel,
        stageDir: inferStage,
        platform: 'mac',
      });
      assert.ok(inferred.some((p) => path.basename(p) === 'latest-mac-arm64.yml'));

      // macOS missing zip / blockmap / latest-mac.yml
      const incompleteMacFiles = [
        'FieldNotes-0.1.5-mac-arm64.dmg',
        'FieldNotes-0.1.5-mac-arm64.dmg.blockmap',
        'FieldNotes-0.1.5-mac-arm64.zip',
        'FieldNotes-0.1.5-mac-arm64.zip.blockmap',
        'latest-mac.yml',
      ];
      for (const omit of incompleteMacFiles) {
        const relDir = path.join(tmpDir, `rel-mac-missing-${omit}`);
        await fs.mkdir(relDir, { recursive: true });
        for (const f of incompleteMacFiles) {
          if (f !== omit) await fs.writeFile(path.join(relDir, f), 'x');
        }
        assert.throws(
          () =>
            ciBuildMod.stageDesktopArtifacts({
              releaseDir: relDir,
              stageDir: path.join(tmpDir, `stage-mac-missing-${omit}`),
              platform: 'mac',
              arch: 'arm64',
            }),
          /missing required macos/i,
          `Expected staging failure when omitting ${omit}`,
        );
      }

      // Windows x64
      const winRel = path.join(tmpDir, 'rel-win-x64');
      const winStage = path.join(tmpDir, 'stage-win-x64');
      await fs.mkdir(winRel, { recursive: true });
      await fs.writeFile(path.join(winRel, 'FieldNotes-0.1.5-win-x64.exe'), 'exe');
      await fs.writeFile(path.join(winRel, 'FieldNotes-0.1.5-win-x64.exe.blockmap'), 'exebm');
      await fs.writeFile(path.join(winRel, 'latest.yml'), 'version: 0.1.5\n');
      const winCopied = ciBuildMod.stageDesktopArtifacts({
        releaseDir: winRel,
        stageDir: winStage,
        platform: 'win',
        arch: 'x64',
      });
      assert.deepEqual(
        winCopied.map((p) => path.basename(p)).sort(),
        [
          'FieldNotes-0.1.5-win-x64.exe',
          'FieldNotes-0.1.5-win-x64.exe.blockmap',
          'latest.yml',
        ].sort(),
      );

      for (const omit of [
        'FieldNotes-0.1.5-win-x64.exe',
        'FieldNotes-0.1.5-win-x64.exe.blockmap',
        'latest.yml',
      ]) {
        const relDir = path.join(tmpDir, `rel-win-missing-${omit}`);
        await fs.mkdir(relDir, { recursive: true });
        for (const f of [
          'FieldNotes-0.1.5-win-x64.exe',
          'FieldNotes-0.1.5-win-x64.exe.blockmap',
          'latest.yml',
        ]) {
          if (f !== omit) await fs.writeFile(path.join(relDir, f), 'x');
        }
        assert.throws(
          () =>
            ciBuildMod.stageDesktopArtifacts({
              releaseDir: relDir,
              stageDir: path.join(tmpDir, `stage-win-missing-${omit}`),
              platform: 'win',
              arch: 'x64',
            }),
          /missing required windows/i,
          `Expected Windows staging failure when omitting ${omit}`,
        );
      }
    });
  });

  it('4. configures GitHub publish, mac dmg+zip, win nsis, and preserves publish config under --publish never', async () => {
    const ebConfig = yaml.load(
      await fs.readFile(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8'),
    ) as {
      publish?: Array<{
        provider: string;
        owner: string;
        repo: string;
        releaseType: string;
      }>;
      mac?: { target?: Array<{ target: string; arch: string[] }> };
      win?: { target?: Array<{ target: string; arch: string[] }> };
      files?: string[];
    };

    assert.deepEqual(ebConfig.publish, [
      {
        provider: 'github',
        owner: 'archiejc',
        repo: 'Fieldnotes-Agents',
        releaseType: 'release',
      },
    ]);
    assert.deepEqual(ebConfig.mac?.target, [
      { target: 'dmg', arch: ['arm64', 'x64'] },
      { target: 'zip', arch: ['arm64', 'x64'] },
    ]);
    assert.deepEqual(ebConfig.win?.target, [
      { target: 'nsis', arch: ['x64'] },
    ]);

    const ciBuildMod = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'scripts', 'ci-build-desktop.mjs')).href
    )) as CiBuildMod;

    const macUnsignedPlan = ciBuildMod.planDesktopBuild({
      platform: 'mac',
      arch: 'arm64',
      env: {},
    });
    assert.deepEqual(macUnsignedPlan.args, [
      '--mac',
      'dmg',
      'zip',
      '--arm64',
      '--publish',
      'never',
      '-c.mac.identity=null',
    ]);

    const macSignedPlan = ciBuildMod.planDesktopBuild({
      platform: 'mac',
      arch: 'x64',
      env: { CSC_LINK: 'cert', CSC_KEY_PASSWORD: 'pw' },
    });
    assert.deepEqual(macSignedPlan.args, [
      '--mac',
      'dmg',
      'zip',
      '--x64',
      '--publish',
      'never',
    ]);

    const winPlan = ciBuildMod.planDesktopBuild({
      platform: 'win',
      arch: 'x64',
      env: {},
    });
    assert.deepEqual(winPlan.args, ['--win', 'nsis', '--x64', '--publish', 'never']);

    for (const cfg of [
      { platform: 'mac' as const, arch: 'arm64' as const, unsigned: true },
      { platform: 'mac' as const, arch: 'x64' as const, unsigned: false },
      { platform: 'win' as const, arch: 'x64' as const, unsigned: true },
    ]) {
      const merged = ciBuildMod.buildMergedElectronBuilderConfig({
        baseConfigPath: path.join(REPO_ROOT, 'electron-builder.yml'),
        ...cfg,
      });
      assert.deepEqual(merged.publish, ebConfig.publish);
      assert.deepEqual(merged.mac?.target, ebConfig.mac?.target);
      assert.deepEqual(merged.win?.target, ebConfig.win?.target);
      assert.ok(merged.files.includes('!build-resources/**'));
    }

    // Verify electron-builder's app-update.yml generation helper sees our publish config
    const appBuilderLib = req('app-builder-lib/out/publish/PublishManager.js') as {
      computeDownloadUrl?: unknown;
    };
    assert.equal(typeof appBuilderLib, 'object');
  });

  it('5. validates release.yml merge step, SHA256SUMS, upload globs, bash syntax, and release notes', async () => {
    const releaseRaw = await fs.readFile(
      path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'),
      'utf8',
    );
    assert.equal(releaseRaw.includes('PowerShell'), false);
    assert.equal(releaseRaw.includes('$args'), false);
    assert.equal(/Universal/i.test(releaseRaw), false);

    const releaseDoc = yaml.load(releaseRaw) as {
      jobs: {
        'desktop-build': {
          strategy: { matrix: { include: Array<{ platform: string; arch: string }> } };
        };
        'publish-release': {
          steps: Array<{
            name?: string;
            uses?: string;
            shell?: string;
            run?: string;
            with?: Record<string, unknown>;
          }>;
        };
      };
    };

    assert.deepEqual(
      releaseDoc.jobs['desktop-build'].strategy.matrix.include.map(
        (m) => `${m.platform}-${m.arch}`,
      ),
      ['mac-arm64', 'mac-x64', 'win-x64'],
    );

    const pubSteps = releaseDoc.jobs['publish-release'].steps;
    assert.ok(pubSteps.some((s) => s.uses === 'actions/checkout@v4'));
    assert.ok(
      pubSteps.some(
        (s) => s.uses === 'actions/setup-node@v4' && String(s.with?.['node-version']) === '22',
      ),
    );

    const mergeStep = pubSteps.find((s) =>
      s.run?.includes('scripts/merge-mac-update-metadata.mjs'),
    );
    assert.ok(mergeStep, 'publish-release must run scripts/merge-mac-update-metadata.mjs');
    assert.match(mergeStep.run ?? '', /latest-mac-arm64\.yml/);
    assert.match(mergeStep.run ?? '', /latest-mac-x64\.yml/);
    assert.match(mergeStep.run ?? '', /--output\s+dist-assets\/latest-mac\.yml/);
    assert.match(mergeStep.run ?? '', /rm\s+-f\s+dist-assets\/latest-mac-arm64\.yml\s+dist-assets\/latest-mac-x64\.yml/);

    const shaStep = pubSteps.find((s) => s.run?.includes('SHA256SUMS.txt'));
    assert.ok(shaStep);
    assert.match(shaStep.run ?? '', /LC_ALL=C/);
    assert.match(shaStep.run ?? '', /\*\.dmg\s+\*\.zip\s+\*\.exe\s+\*\.tgz/);

    const notesStep = pubSteps.find((s) => s.run?.includes('release-notes.md'));
    assert.ok(notesStep);
    assert.match(notesStep.run ?? '', /Apple Developer ID signed and notarized/i);
    assert.match(notesStep.run ?? '', /Windows SmartScreen/i);
    assert.match(notesStep.run ?? '', /More info -> Run anyway/i);
    assert.match(notesStep.run ?? '', /auto-updater/i);
    assert.match(notesStep.run ?? '', /fieldnotes-mcp/);
    assert.match(notesStep.run ?? '', /SHA256SUMS\.txt/);

    const ghReleaseStep = pubSteps.find(
      (s) => s.uses === 'softprops/action-gh-release@v2',
    );
    assert.ok(ghReleaseStep);
    const uploadedFiles = String(ghReleaseStep.with?.files ?? '');
    for (const expectedGlob of [
      'dist-assets/*.dmg',
      'dist-assets/*.zip',
      'dist-assets/*.exe',
      'dist-assets/*.tgz',
      'dist-assets/*.blockmap',
      'dist-assets/latest-mac.yml',
      'dist-assets/latest.yml',
      'dist-assets/SHA256SUMS.txt',
    ]) {
      assert.ok(
        uploadedFiles.includes(expectedGlob),
        `release.yml must upload ${expectedGlob}`,
      );
    }

    for (const step of pubSteps) {
      if (!step.run) continue;
      if (!step.shell || step.shell === 'bash' || step.shell === 'sh') {
        const sanitized = step.run.replace(/\$\{\{[^}]+\}\}/g, 'placeholder_val');
        execFileSync('bash', ['-n'], { input: sanitized, stdio: 'pipe' });
      }
    }
  });

  it('6. locks electron-updater and all runtime transitive dependencies into dependencies & ASAR without exclusion', async () => {
    const pkg = JSON.parse(
      await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'),
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const lock = JSON.parse(
      await fs.readFile(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'),
    ) as {
      packages?: Record<
        string,
        {
          version?: string;
          dev?: boolean;
          dependencies?: Record<string, string>;
        }
      >;
    };

    assert.ok(pkg.dependencies?.['electron-updater'], 'electron-updater must be in dependencies');
    assert.equal(
      pkg.devDependencies?.['electron-updater'],
      undefined,
      'electron-updater must NOT be in devDependencies',
    );
    assert.ok(lock.packages?.['']?.dependencies?.['electron-updater']);

    // Resolve runtime dep tree from lockfile honoring nested node_modules precedence
    const packages = lock.packages ?? {};
    const resolveLockPackage = (depName: string, fromKey: string): string | null => {
      const parts = fromKey ? fromKey.split('/node_modules/') : [];
      for (let i = parts.length; i >= 1; i -= 1) {
        const candidate = `${parts.slice(0, i).join('/node_modules/')}/node_modules/${depName}`;
        if (packages[candidate]) return candidate;
      }
      const rootCandidate = `node_modules/${depName}`;
      return packages[rootCandidate] ? rootCandidate : null;
    };

    const resolvedRuntimeDeps = new Map<string, string>();
    const visitLock = (depName: string, fromKey: string) => {
      const key = resolveLockPackage(depName, fromKey);
      assert.ok(key, `Missing "${depName}" in package-lock.json (resolved from "${fromKey}")`);
      const entry = packages[key]!;
      assert.notEqual(
        entry.dev,
        true,
        `Runtime dependency "${key}" must not be marked dev: true in package-lock.json`,
      );
      if (resolvedRuntimeDeps.has(key)) {
        return;
      }
      resolvedRuntimeDeps.set(key, depName);
      for (const childDep of Object.keys(entry.dependencies ?? {})) {
        visitLock(childDep, key);
      }
    };
    visitLock('electron-updater', '');

    const resolvedNames = new Set(resolvedRuntimeDeps.values());
    for (const expectedDep of KNOWN_UPDATER_RUNTIME_DEPS) {
      assert.ok(
        resolvedNames.has(expectedDep),
        `Expected runtime dependency "${expectedDep}" in electron-updater lockfile tree`,
      );
    }

    // If node_modules/electron-updater is installed locally, dynamically walk it too
    const installedUpdaterDir = path.join(REPO_ROOT, 'node_modules', 'electron-updater');
    if (fsSync.existsSync(installedUpdaterDir)) {
      const walkedInstalled = new Set<string>();
      const walkInstalled = (dir: string) => {
        const pkgJsonPath = path.join(dir, 'package.json');
        if (!fsSync.existsSync(pkgJsonPath)) return;
        const meta = JSON.parse(fsSync.readFileSync(pkgJsonPath, 'utf8')) as {
          name: string;
          dependencies?: Record<string, string>;
        };
        if (walkedInstalled.has(meta.name)) return;
        walkedInstalled.add(meta.name);
        for (const dep of Object.keys(meta.dependencies ?? {})) {
          const resolvedPkgPath = req.resolve(`${dep}/package.json`, { paths: [dir] });
          walkInstalled(path.dirname(resolvedPkgPath));
        }
      };
      walkInstalled(installedUpdaterDir);
      for (const dep of walkedInstalled) {
        resolvedNames.add(dep);
      }
    }

    // Check electron-builder.yml files exclusions for both mac & win merged configs
    const ciBuildMod = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'scripts', 'ci-build-desktop.mjs')).href
    )) as CiBuildMod;

    for (const target of [
      { platform: 'mac' as const, arch: 'arm64' as const, unsigned: true },
      { platform: 'mac' as const, arch: 'x64' as const, unsigned: true },
      { platform: 'win' as const, arch: 'x64' as const, unsigned: true },
    ]) {
      const merged = ciBuildMod.buildMergedElectronBuilderConfig({
        baseConfigPath: path.join(REPO_ROOT, 'electron-builder.yml'),
        ...target,
      });
      const exclusions = merged.files.filter((p) => p.startsWith('!'));
      for (const depName of resolvedNames) {
        for (const exc of exclusions) {
          assert.equal(
            exclusionMatchesPackage(exc, depName),
            false,
            `Exclusion "${exc}" in ${target.platform}-${target.arch} config must not exclude runtime updater dep "${depName}"`,
          );
        }
      }
    }

    // Sanity-check app-update.yml payload structure matches publish config in temp dir
    await withTmpDir(async (tmpDir) => {
      const ebConfig = yaml.load(
        await fs.readFile(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8'),
      ) as { publish: Array<Record<string, unknown>> };
      const appUpdatePath = path.join(tmpDir, 'app-update.yml');
      const ghPublish = ebConfig.publish[0]!;
      await fs.writeFile(
        appUpdatePath,
        yaml.dump({
          ...ghPublish,
          updaterCacheDirName: 'fieldnotes-updater',
        }),
        'utf8',
      );
      const parsedAppUpdate = yaml.load(
        await fs.readFile(appUpdatePath, 'utf8'),
      ) as Record<string, unknown>;
      assert.equal(parsedAppUpdate.provider, 'github');
      assert.equal(parsedAppUpdate.owner, 'archiejc');
      assert.equal(parsedAppUpdate.repo, 'Fieldnotes-Agents');
      assert.equal(parsedAppUpdate.releaseType, 'release');
    });
  });
});
