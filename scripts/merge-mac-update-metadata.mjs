import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import yaml from 'js-yaml';

function parseMacUpdateYaml(text) {
  try {
    const doc = yaml.load(text, { schema: yaml.JSON_SCHEMA });
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new Error('Expected a metadata mapping.');
    }
    return doc;
  } catch (cause) {
    throw new Error('Invalid YAML in macOS update metadata.', { cause });
  }
}

function extensionRank(url) {
  const lower = url.toLowerCase();
  if (lower.endsWith('.zip')) return 0;
  if (lower.endsWith('.dmg')) return 1;
  return 2;
}

function archRank(url) {
  if (/(?:^|[-_.])arm64(?:[-_.]|$)/i.test(url)) return 0;
  if (/(?:^|[-_.])x64(?:[-_.]|$)/i.test(url)) return 1;
  return 2;
}

function matchesArchZip(url, arch) {
  if (!url.toLowerCase().endsWith('.zip')) {
    return false;
  }
  const pattern =
    arch === 'arm64'
      ? /(?:^|[-_.])arm64(?:[-_.]|$)/i
      : /(?:^|[-_.])x64(?:[-_.]|$)/i;
  return pattern.test(url);
}

function compareLex(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function validateFileEntry(entry, sourceLabel) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`Invalid file entry in ${sourceLabel}: expected an object.`);
  }
  if (typeof entry.url !== 'string' || entry.url.trim() === '') {
    throw new Error(`Invalid file entry in ${sourceLabel}: missing non-empty "url".`);
  }
  if (typeof entry.sha512 !== 'string' || entry.sha512.trim() === '') {
    throw new Error(
      `Invalid file entry "${entry.url}" in ${sourceLabel}: missing non-empty "sha512".`,
    );
  }
  if (typeof entry.size !== 'number' || !Number.isFinite(entry.size) || entry.size <= 0) {
    throw new Error(
      `Invalid file entry "${entry.url}" in ${sourceLabel}: "size" must be a positive number.`,
    );
  }
  const normalized = {
    url: entry.url.trim(),
    sha512: entry.sha512.trim(),
    size: entry.size,
  };
  if (entry.blockMapSize !== undefined) {
    if (
      typeof entry.blockMapSize !== 'number' ||
      !Number.isFinite(entry.blockMapSize) ||
      entry.blockMapSize <= 0
    ) {
      throw new Error(
        `Invalid file entry "${normalized.url}" in ${sourceLabel}: "blockMapSize" must be a positive number.`,
      );
    }
    normalized.blockMapSize = entry.blockMapSize;
  }
  if (typeof entry.isAdminRightsRequired === 'boolean') {
    normalized.isAdminRightsRequired = entry.isAdminRightsRequired;
  }
  return normalized;
}

function writeFileAtomically(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

export function mergeMacUpdateMetadata({ inputs, outputPath } = {}) {
  if (!Array.isArray(inputs) || inputs.length < 2) {
    throw new Error(
      `mergeMacUpdateMetadata requires at least 2 input metadata files (got ${Array.isArray(inputs) ? inputs.length : 0}).`,
    );
  }

  let sharedVersion = null;
  let latestReleaseDate = '';
  const filesByUrl = new Map();

  for (const inputPath of inputs) {
    if (typeof inputPath !== 'string' || inputPath.trim() === '') {
      throw new Error('Each input metadata path must be a non-empty string.');
    }
    const raw = fs.readFileSync(inputPath, 'utf8');
    const doc = parseMacUpdateYaml(raw);

    if (typeof doc.version !== 'string' || doc.version.trim() === '') {
      throw new Error(`Input "${inputPath}" is missing a valid non-empty "version".`);
    }
    const version = doc.version.trim();
    if (sharedVersion === null) {
      sharedVersion = version;
    } else if (sharedVersion !== version) {
      throw new Error(
        `Version mismatch across macOS update metadata inputs: expected "${sharedVersion}", got "${version}" in "${inputPath}".`,
      );
    }

    if (!Array.isArray(doc.files) || doc.files.length === 0) {
      throw new Error(`Input "${inputPath}" is missing a non-empty "files" list.`);
    }

    if (doc.releaseDate !== undefined && doc.releaseDate !== null && doc.releaseDate !== '') {
      if (typeof doc.releaseDate !== 'string') {
        throw new Error(`Input "${inputPath}" has a non-string "releaseDate".`);
      }
      const dateStr = doc.releaseDate.trim();
      if (latestReleaseDate === '' || compareLex(dateStr, latestReleaseDate) > 0) {
        latestReleaseDate = dateStr;
      }
    }

    for (const rawEntry of doc.files) {
      const entry = validateFileEntry(rawEntry, inputPath);
      const lowerUrl = entry.url.toLowerCase();
      if (!lowerUrl.endsWith('.zip') && !lowerUrl.endsWith('.dmg')) {
        continue;
      }
      const existing = filesByUrl.get(entry.url);
      if (existing) {
        if (
          existing.sha512 !== entry.sha512 ||
          existing.size !== entry.size ||
          existing.blockMapSize !== entry.blockMapSize
        ) {
          throw new Error(
            `Conflicting duplicate metadata entry for "${entry.url}" (from "${inputPath}"): sha512, size, or blockMapSize differs.`,
          );
        }
        if (
          existing.isAdminRightsRequired === undefined &&
          entry.isAdminRightsRequired !== undefined
        ) {
          existing.isAdminRightsRequired = entry.isAdminRightsRequired;
        }
      } else {
        filesByUrl.set(entry.url, entry);
      }
    }
  }

  const files = Array.from(filesByUrl.values()).sort((a, b) => {
    const extDiff = extensionRank(a.url) - extensionRank(b.url);
    if (extDiff !== 0) return extDiff;
    const archDiff = archRank(a.url) - archRank(b.url);
    if (archDiff !== 0) return archDiff;
    return compareLex(a.url, b.url);
  });

  const hasArm64Zip = files.some((entry) => matchesArchZip(entry.url, 'arm64'));
  const hasX64Zip = files.some((entry) => matchesArchZip(entry.url, 'x64'));
  if (!hasArm64Zip || !hasX64Zip) {
    const missingArches = [];
    if (!hasArm64Zip) missingArches.push('arm64');
    if (!hasX64Zip) missingArches.push('x64');
    throw new Error(
      `Merged macOS update metadata is missing required .zip entry for architecture(s): ${missingArches.join(', ')}.`,
    );
  }

  const firstZip = files.find((entry) => entry.url.toLowerCase().endsWith('.zip'));
  const merged = {
    version: sharedVersion,
    files,
    path: firstZip.url,
    sha512: firstZip.sha512,
  };
  if (latestReleaseDate !== '') {
    merged.releaseDate = latestReleaseDate;
  }

  const yamlText = yaml.dump(merged, { lineWidth: -1, noRefs: true });
  if (outputPath !== undefined && outputPath !== null && String(outputPath).trim() !== '') {
    writeFileAtomically(path.resolve(String(outputPath)), yamlText);
  }

  return {
    merged,
    yamlText,
    outputPath: outputPath ? path.resolve(String(outputPath)) : null,
  };
}

function parseCliArgs(argv) {
  const inputs = [];
  let outputPath = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--input=')) {
      const value = arg.slice('--input='.length).trim();
      if (value) inputs.push(value);
    } else if (arg === '--input' && argv[i + 1]) {
      inputs.push(argv[i + 1].trim());
      i += 1;
    } else if (arg.startsWith('--output=')) {
      outputPath = arg.slice('--output='.length).trim();
    } else if (arg === '--output' && argv[i + 1]) {
      outputPath = argv[i + 1].trim();
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (inputs.length < 2) {
    throw new Error(
      'Usage: node scripts/merge-mac-update-metadata.mjs --input <arm64.yml> --input <x64.yml> --output <latest-mac.yml>',
    );
  }
  if (!outputPath) {
    throw new Error('--output <path> is required.');
  }
  return { inputs, outputPath };
}

export function runCli(argv = process.argv.slice(2)) {
  const { inputs, outputPath } = parseCliArgs(argv);
  const result = mergeMacUpdateMetadata({ inputs, outputPath });
  process.stdout.write(
    `[merge-mac-update-metadata] Merged ${inputs.length} input(s) -> ${result.outputPath} (version=${result.merged.version}, files=${result.merged.files.length})\n`,
  );
  return result;
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  try {
    runCli();
  } catch (err) {
    process.stderr.write(
      `[merge-mac-update-metadata] Failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  }
}
