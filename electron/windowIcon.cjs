'use strict';

const fs = require('node:fs');
const path = require('node:path');

function resolveMainWindowIconPath({
  platform = process.platform,
  baseDir = __dirname,
  existsSync = fs.existsSync,
} = {}) {
  if (platform === 'darwin') {
    return undefined;
  }
  const candidate = path.join(baseDir, 'icon.png');
  try {
    return existsSync(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

module.exports = {
  resolveMainWindowIconPath,
};
