import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDefaultRuntimeDataDir } from '../listenOptions';

export interface SecretCryptoOptions {
  masterKey?: string | Buffer;
  secretKeyPath?: string;
  env?: Record<string, string | undefined>;
}

const AES_ALGORITHM = 'aes-256-gcm';
const IV_BYTE_LENGTH = 12;
const AUTH_TAG_BYTE_LENGTH = 16;

function deriveKeyBuffer(raw: string | Buffer): Buffer {
  if (Buffer.isBuffer(raw)) {
    if (raw.byteLength === 0) {
      throw new Error('Master key buffer must not be empty.');
    }
    if (raw.byteLength === 32) {
      return Buffer.from(raw);
    }
    return crypto.createHash('sha256').update(raw).digest();
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error('Master key string must not be empty.');
    }
    if (/^[0-9a-f]{64}$/i.test(trimmed)) {
      return Buffer.from(trimmed, 'hex');
    }
    return crypto.createHash('sha256').update(trimmed, 'utf8').digest();
  }

  throw new TypeError('Master key must be a non-empty string or Buffer.');
}

/**
 * Resolves the 32-byte AES-256 master key using strict precedence:
 * 1. Explicit `options.masterKey` (string or Buffer)
 * 2. `FIELDNOTES_MASTER_KEY` in `options.env ?? process.env`
 * 3. Auto-provisioned `0o600` local key file at `options.secretKeyPath`
 *    (or `FIELDNOTES_SECRET_KEY_PATH`, defaulting to `<runtimeDataDir>/.secret.key`).
 */
export function resolveMasterKey(options?: SecretCryptoOptions): Buffer {
  if (options?.masterKey !== undefined) {
    return deriveKeyBuffer(options.masterKey);
  }

  const envSource = options?.env ?? process.env;
  const envMaster = envSource.FIELDNOTES_MASTER_KEY?.trim();
  if (envMaster) {
    return deriveKeyBuffer(envMaster);
  }

  const defaultSecretKeyPath = path.join(
    resolveDefaultRuntimeDataDir(process.cwd(), envSource),
    '.secret.key',
  );
  const configuredKeyPath =
    options?.secretKeyPath?.trim() ||
    envSource.FIELDNOTES_SECRET_KEY_PATH?.trim() ||
    defaultSecretKeyPath;
  const resolvedPath = path.resolve(configuredKeyPath);

  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });

  if (!fs.existsSync(resolvedPath)) {
    const generatedHex = crypto.randomBytes(32).toString('hex');
    try {
      fs.writeFileSync(resolvedPath, `${generatedHex}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }
    }
    fs.chmodSync(resolvedPath, 0o600);
  }

  let fileContent = fs.readFileSync(resolvedPath, 'utf8').trim();
  if (!fileContent) {
    fileContent = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(resolvedPath, `${fileContent}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.chmodSync(resolvedPath, 0o600);
  }

  return deriveKeyBuffer(fileContent);
}

/**
 * Encrypts a secret string using authentic `aes-256-gcm` (`randomBytes(12)` IV + 16-byte auth tag)
 * into a canonical hex envelope: `v1:<24-hex-iv>:<32-hex-tag>:<even-hex-ciphertext>`.
 */
export function encryptSecret(plaintext: string, options?: SecretCryptoOptions): string {
  if (typeof plaintext !== 'string') {
    throw new TypeError('Secret plaintext must be a string.');
  }

  const key = resolveMasterKey(options);
  const iv = crypto.randomBytes(IV_BYTE_LENGTH);
  const cipher = crypto.createCipheriv(AES_ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_BYTE_LENGTH,
  });

  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `v1:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts and authenticates a canonical `v1:<ivHex>:<tagHex>:<cipherHex>` AES-256-GCM envelope.
 * Any modification to version, IV, auth tag, or ciphertext deterministically throws.
 */
export function decryptSecret(ciphertextPayload: string, options?: SecretCryptoOptions): string {
  if (typeof ciphertextPayload !== 'string' || !ciphertextPayload) {
    throw new Error('Invalid encrypted secret format: payload must be a non-empty string.');
  }

  const parts = ciphertextPayload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted secret format: expected v1 envelope.');
  }

  const [, ivHex, tagHex, cipherHex] = parts;
  if (
    !ivHex ||
    !tagHex ||
    cipherHex === undefined ||
    !/^[0-9a-f]{24}$/i.test(ivHex) ||
    !/^[0-9a-f]{32}$/i.test(tagHex) ||
    !/^([0-9a-f]{2})*$/i.test(cipherHex)
  ) {
    throw new Error('Invalid encrypted secret format: malformed hex components.');
  }

  const key = resolveMasterKey(options);
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(tagHex, 'hex');
  const cipherBuf = Buffer.from(cipherHex, 'hex');

  const decipher = crypto.createDecipheriv(AES_ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_BYTE_LENGTH,
  });
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Masks an API key or credential string for UI display without leaking short secrets.
 * - `null | undefined | ''` -> `null`
 * - `<= 4` chars -> `'••••••••'`
 * - `5..8` chars -> `'••••••' + last 2 chars`
 * - `>= 9` chars -> `'••••' + last 4 chars`
 */
export function maskApiKey(secret: string | null | undefined): string | null {
  if (secret === null || secret === undefined) {
    return null;
  }
  const trimmed = secret.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length <= 4) {
    return '••••••••';
  }
  if (trimmed.length <= 8) {
    return `••••••${trimmed.slice(-2)}`;
  }
  return `••••${trimmed.slice(-4)}`;
}

export const maskSecret = maskApiKey;

/**
 * Extracts a JSON value from model text output, handling:
 * 1. Direct JSON strings
 * 2. Markdown ```` ```json ... ``` ```` code blocks
 * 3. String-aware balanced `{...}` or `[...]` extraction inside prose wrappers
 */
export function extractJsonPayload(rawText: string): unknown {
  const trimmed = (rawText ?? '').trim();
  if (!trimmed) {
    throw new Error('Model returned empty structured output.');
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to fence / balanced extraction
  }

  const fenceRegex = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRegex.exec(trimmed)) !== null) {
    const inner = (fenceMatch[1] ?? '').trim();
    if (!inner) continue;
    try {
      return JSON.parse(inner);
    } catch {
      // Try next fence
    }
  }

  for (let start = 0; start < trimmed.length; start++) {
    const ch = trimmed[start];
    if (ch !== '{' && ch !== '[') continue;

    const stack: string[] = [ch === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;

    for (let i = start + 1; i < trimmed.length; i++) {
      const c = trimmed[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
        continue;
      }

      if (c === '"') {
        inString = true;
        continue;
      }
      if (c === '{') {
        stack.push('}');
      } else if (c === '[') {
        stack.push(']');
      } else if (c === '}' || c === ']') {
        const expected = stack[stack.length - 1];
        if (c === expected) {
          stack.pop();
          if (stack.length === 0) {
            const candidate = trimmed.slice(start, i + 1);
            try {
              return JSON.parse(candidate);
            } catch {
              break;
            }
          }
        } else {
          break;
        }
      }
    }
  }

  throw new Error(`Failed to parse structured JSON output: ${trimmed.slice(0, 240)}`);
}
