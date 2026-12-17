import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const req = createRequire(import.meta.url);
const yaml = req('js-yaml') as { load(src: string): unknown };
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

const EXPECTED_ICON_SHA256: Record<string, string> = {
  'build-resources/icon.icns':
    'ab9e707559961c9ed5adef6cb95de43e3ee0cab683bfe66d823ab0101545e5e3',
  'build-resources/icon.ico':
    '3d4d7df2ded2081742919e4c105573901b6a8a9a2fe89bcd9bf2ae86282be1c4',
  'build-resources/icon.png':
    '7d68313467469a54103d89451086e40e720027d91d55da716fecadb401d34f0d',
  'electron/icon.png':
    '7d68313467469a54103d89451086e40e720027d91d55da716fecadb401d34f0d',
  'build-resources/icon.svg':
    '0bd9ff92d3c772115116921dacd7ca0ab12fec99ea49c4426c16aecac3808b41',
  'public/icon-micro.svg':
    '19d0aceacf9a2b0de6da6d79615796965175dfa5c7d8150964d80631421f273d',
};

function parseHexToRgb(hex: string): { r: number; g: number; b: number } {
  const raw = hex.slice(1);
  if (raw.length === 3 || raw.length === 4) {
    return {
      r: parseInt(raw[0]! + raw[0]!, 16),
      g: parseInt(raw[1]! + raw[1]!, 16),
      b: parseInt(raw[2]! + raw[2]!, 16),
    };
  }
  return {
    r: parseInt(raw.slice(0, 2), 16),
    g: parseInt(raw.slice(2, 4), 16),
    b: parseInt(raw.slice(4, 6), 16),
  };
}

function rgbToHsl(r: number, g: number, b: number): { hue: number; saturation: number; lightness: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;
  const lightness = (max + min) / 2;

  if (delta === 0) {
    return { hue: 0, saturation: 0, lightness };
  }

  const saturation =
    lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);

  let hueSegment: number;
  if (max === rn) {
    hueSegment = (gn - bn) / delta + (gn < bn ? 6 : 0);
  } else if (max === gn) {
    hueSegment = (bn - rn) / delta + 2;
  } else {
    hueSegment = (rn - gn) / delta + 4;
  }

  return {
    hue: hueSegment * 60,
    saturation,
    lightness,
  };
}

function isPurpleHslHex(hex: string): boolean {
  const { r, g, b } = parseHexToRgb(hex);
  const { hue, saturation } = rgbToHsl(r, g, b);
  return hue >= 255 && hue <= 330 && saturation > 0.15;
}

describe('hq#14 Ribbon-F Icon Integration & v0.1.1 Release Gate', () => {
  it('1. bumps package.json and package-lock.json to 0.1.1 and keeps build-resources out of npm files', async () => {
    const pkg = JSON.parse(
      await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'),
    ) as {
      version?: string;
      files?: string[];
    };
    const lock = JSON.parse(
      await fs.readFile(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'),
    ) as {
      version?: string;
      packages?: Record<string, { version?: string }>;
    };

    assert.match(pkg.version ?? '', /^\d+\.\d+\.\d+$/);
    const [maj, min, pat] = (pkg.version ?? '0.0.0').split('.').map(Number);
    assert.ok(
      maj > 0 || min > 1 || (min === 1 && pat >= 1),
      `Expected package.json version >= 0.1.1, got ${pkg.version}`,
    );
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.packages?.['']?.version, pkg.version);

    const pkgFiles = pkg.files ?? [];
    assert.ok(pkgFiles.includes('dist'));
    assert.ok(pkgFiles.includes('electron'));
    assert.equal(
      pkgFiles.some((entry) => entry === 'build-resources' || entry.startsWith('build-resources/')),
      false,
      'package.json files whitelist must exclude build-resources',
    );
  });

  it('2. configures platform icons and !build-resources/** in electron-builder.yml and preserves them in merged CI config', async () => {
    const ebConfig = yaml.load(
      await fs.readFile(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8'),
    ) as {
      files?: string[];
      mac?: { icon?: string };
      win?: { icon?: string };
      linux?: { icon?: string };
    };

    assert.equal(ebConfig.mac?.icon, 'build-resources/icon.icns');
    assert.equal(ebConfig.win?.icon, 'build-resources/icon.ico');
    assert.equal(ebConfig.linux?.icon, 'build-resources/icon.png');
    assert.ok(ebConfig.files?.includes('!build-resources/**'));

    const ciBuildMod = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'scripts', 'ci-build-desktop.mjs')).href
    )) as {
      buildMergedElectronBuilderConfig(input: {
        baseConfigPath?: string;
        platform: 'mac' | 'win' | 'linux';
        arch: 'arm64' | 'x64';
        unsigned?: boolean;
      }): {
        files: string[];
        mac?: { icon?: string };
        win?: { icon?: string };
        linux?: { icon?: string };
      };
    };

    for (const caseCfg of [
      { platform: 'mac' as const, arch: 'arm64' as const, unsigned: true },
      { platform: 'mac' as const, arch: 'x64' as const, unsigned: false },
      { platform: 'win' as const, arch: 'x64' as const, unsigned: true },
      { platform: 'linux' as const, arch: 'x64' as const, unsigned: true },
    ]) {
      const merged = ciBuildMod.buildMergedElectronBuilderConfig({
        baseConfigPath: path.join(REPO_ROOT, 'electron-builder.yml'),
        ...caseCfg,
      });
      assert.equal(merged.mac?.icon, 'build-resources/icon.icns');
      assert.equal(merged.win?.icon, 'build-resources/icon.ico');
      assert.equal(merged.linux?.icon, 'build-resources/icon.png');
      assert.ok(merged.files.includes('!build-resources/**'));
    }
  });

  it('3. verifies all 6 icon assets exist, match expected SHA-256 digests, and pass binary magic header checks', async () => {
    for (const [relPath, expectedDigest] of Object.entries(EXPECTED_ICON_SHA256)) {
      const buf = await fs.readFile(path.join(REPO_ROOT, relPath));
      const actualDigest = crypto.createHash('sha256').update(buf).digest('hex');
      assert.equal(actualDigest, expectedDigest, `SHA-256 mismatch for ${relPath}`);
    }

    const icnsBuf = await fs.readFile(path.join(REPO_ROOT, 'build-resources', 'icon.icns'));
    assert.equal(icnsBuf.subarray(0, 4).toString('ascii'), 'icns');
    assert.equal(icnsBuf.subarray(0, 4).toString('hex'), '69636e73');
    assert.equal(icnsBuf.length, 329318);
    assert.equal(icnsBuf.readUInt32BE(4), icnsBuf.length);

    const icoBuf = await fs.readFile(path.join(REPO_ROOT, 'build-resources', 'icon.ico'));
    assert.equal(icoBuf.subarray(0, 4).toString('hex'), '00000100');
    assert.ok(icoBuf.readUInt16LE(4) >= 1, 'ICO image count must be >= 1');

    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const buildPngBuf = await fs.readFile(path.join(REPO_ROOT, 'build-resources', 'icon.png'));
    const electronPngBuf = await fs.readFile(path.join(REPO_ROOT, 'electron', 'icon.png'));
    assert.equal(buildPngBuf.subarray(0, 8).equals(pngSignature), true);
    assert.equal(electronPngBuf.subarray(0, 8).equals(pngSignature), true);
    assert.equal(Buffer.compare(buildPngBuf, electronPngBuf), 0);
  });

  it('4. verifies icon SVGs are pure vector, script/raster-free, and contain zero purple HSL colors', async () => {
    assert.equal(isPurpleHslHex('#8B5CF6'), true);
    assert.equal(isPurpleHslHex('#1A4BE0'), false);

    for (const relPath of ['build-resources/icon.svg', 'public/icon-micro.svg']) {
      const svg = await fs.readFile(path.join(REPO_ROOT, relPath), 'utf8');
      assert.match(svg, /<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
      assert.equal(/<image\b/i.test(svg), false, `${relPath} must not contain <image>`);
      assert.equal(/data:image\//i.test(svg), false, `${relPath} must not embed raster data URIs`);
      assert.equal(/<script\b/i.test(svg), false, `${relPath} must not contain <script>`);

      const withoutStdXmlns = svg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '');
      assert.equal(
        /https?:\/\//i.test(withoutStdXmlns),
        false,
        `${relPath} must not reference external URLs`,
      );

      const hexColors =
        svg.match(/#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b/g) ?? [];
      assert.ok(hexColors.length > 0, `${relPath} must contain vector hex colors`);
      for (const hex of hexColors) {
        assert.equal(
          isPurpleHslHex(hex),
          false,
          `Forbidden purple/violet HSL color ${hex} in ${relPath}`,
        );
      }
    }
  });

  it('5. unifies index.html favicons on /icon-micro.svg with clean LF endings and zero inline SVG data URI', async () => {
    const html = await fs.readFile(path.join(REPO_ROOT, 'index.html'), 'utf8');
    assert.equal(html.includes('\r'), false, 'index.html must use clean LF endings');

    const headMatch = html.match(/<head>([\s\S]*?)<\/head>/i);
    assert.ok(headMatch, 'index.html must contain <head>...</head>');
    const headHtml = headMatch[1]!;

    assert.match(
      headHtml,
      /<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="\/icon-micro\.svg"\s*\/?>/i,
    );
    assert.match(
      headHtml,
      /<link\s+rel="shortcut icon"\s+type="image\/svg\+xml"\s+href="\/icon-micro\.svg"\s*\/?>/i,
    );
    assert.match(
      headHtml,
      /<link\s+rel="apple-touch-icon"\s+href="\/icon-micro\.svg"\s*\/?>/i,
    );
    assert.equal(/data:image\/svg\+xml/i.test(headHtml), false);
    assert.equal(/%23111318/i.test(headHtml), false);
  });

  it('6. resolves main BrowserWindow icon path cross-platform and wires it in electron/main.cjs', async () => {
    const windowIconMod = req(path.join(REPO_ROOT, 'electron', 'windowIcon.cjs')) as {
      resolveMainWindowIconPath(opts?: {
        platform?: string;
        baseDir?: string;
        existsSync?: (p: string) => boolean;
      }): string | undefined;
    };

    const electronDir = path.join(REPO_ROOT, 'electron');
    const expectedElectronIcon = path.join(electronDir, 'icon.png');

    assert.equal(
      windowIconMod.resolveMainWindowIconPath({
        platform: 'darwin',
        baseDir: electronDir,
      }),
      undefined,
    );
    assert.equal(
      windowIconMod.resolveMainWindowIconPath({
        platform: 'win32',
        baseDir: electronDir,
      }),
      expectedElectronIcon,
    );
    assert.equal(
      windowIconMod.resolveMainWindowIconPath({
        platform: 'linux',
        baseDir: electronDir,
      }),
      expectedElectronIcon,
    );
    assert.equal(
      windowIconMod.resolveMainWindowIconPath({
        platform: 'linux',
        baseDir: '/tmp/non-existent-fieldnotes-dir',
        existsSync: () => false,
      }),
      undefined,
    );
    assert.equal(
      windowIconMod.resolveMainWindowIconPath({
        platform: 'win32',
        baseDir: electronDir,
        existsSync: () => {
          throw new Error('fs failure');
        },
      }),
      undefined,
    );

    const mainCjsSrc = await fs.readFile(path.join(REPO_ROOT, 'electron', 'main.cjs'), 'utf8');
    assert.match(mainCjsSrc, /require\(\s*['"]\.\/windowIcon\.cjs['"]\s*\)/);
    assert.match(
      mainCjsSrc,
      /function createMainWindow\([\s\S]*resolveMainWindowIconPath\(\)[\s\S]*new BrowserWindow\(/,
    );
  });
});
