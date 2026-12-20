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
    if (raw.byteLength === 0) throw new Error('Master key buffer must not be empty.');
    return raw.byteLength === 32 ? Buffer.from(raw) : crypto.createHash('sha256').update(raw).digest();
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) throw new Error('Master key string must not be empty.');
    return /^[0-9a-f]{64}$/i.test(trimmed)
      ? Buffer.from(trimmed, 'hex')
      : crypto.createHash('sha256').update(trimmed, 'utf8').digest();
  }
  throw new TypeError('Master key must be a non-empty string or Buffer.');
}

/** Precedence: explicit `options.masterKey` -> `FIELDNOTES_MASTER_KEY` -> `0o600` `.secret.key` file. */
export function resolveMasterKey(options?: SecretCryptoOptions): Buffer {
  if (options?.masterKey !== undefined) return deriveKeyBuffer(options.masterKey);
  const envSource = options?.env ?? process.env;
  const envMaster = envSource.FIELDNOTES_MASTER_KEY?.trim();
  if (envMaster) return deriveKeyBuffer(envMaster);

  const defaultPath = path.join(resolveDefaultRuntimeDataDir(process.cwd(), envSource), '.secret.key');
  const resolvedPath = path.resolve(
    options?.secretKeyPath?.trim() || envSource.FIELDNOTES_SECRET_KEY_PATH?.trim() || defaultPath,
  );
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });

  if (!fs.existsSync(resolvedPath)) {
    try {
      fs.writeFileSync(resolvedPath, `${crypto.randomBytes(32).toString('hex')}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw err;
    }
    fs.chmodSync(resolvedPath, 0o600);
  }

  let fileContent = fs.readFileSync(resolvedPath, 'utf8').trim();
  if (!fileContent) {
    fileContent = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(resolvedPath, `${fileContent}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(resolvedPath, 0o600);
  }
  return deriveKeyBuffer(fileContent);
}

/** Encrypts plaintext using AES-256-GCM into `v1:<24-hex-iv>:<32-hex-tag>:<hex-ciphertext>`. */
export function encryptSecret(plaintext: string, options?: SecretCryptoOptions): string {
  if (typeof plaintext !== 'string') throw new TypeError('Secret plaintext must be a string.');
  const key = resolveMasterKey(options);
  const iv = crypto.randomBytes(IV_BYTE_LENGTH);
  const cipher = crypto.createCipheriv(AES_ALGORITHM, key, iv, { authTagLength: AUTH_TAG_BYTE_LENGTH });
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `v1:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted.toString('hex')}`;
}

/** Decrypts and authenticates a `v1:<ivHex>:<tagHex>:<cipherHex>` AES-256-GCM envelope. */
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
  const decipher = crypto.createDecipheriv(AES_ALGORITHM, resolveMasterKey(options), Buffer.from(ivHex, 'hex'), {
    authTagLength: AUTH_TAG_BYTE_LENGTH,
  });
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(cipherHex, 'hex')), decipher.final()]).toString('utf8');
}

export function maskApiKey(secret: string | null | undefined): string | null {
  const trimmed = secret?.trim() ?? '';
  if (!trimmed) return null;
  if (trimmed.length <= 4) return '••••••••';
  if (trimmed.length <= 8) return `••••••${trimmed.slice(-2)}`;
  return `••••${trimmed.slice(-4)}`;
}

export const maskSecret = maskApiKey;

/** Extracts JSON from direct output, markdown fences, or balanced `{...}`/`[...]` inside prose. */
export function extractJsonPayload(rawText: string): unknown {
  const trimmed = (rawText ?? '').trim();
  if (!trimmed) throw new Error('Model returned empty structured output.');
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to fence / balanced scan.
  }

  const fenceRegex = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    const inner = (match[1] ?? '').trim();
    if (!inner) continue;
    try {
      return JSON.parse(inner);
    } catch {
      // Try next fence.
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
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === '{') stack.push('}');
      else if (c === '[') stack.push(']');
      else if (c === '}' || c === ']') {
        if (c !== stack[stack.length - 1]) break;
        stack.pop();
        if (stack.length === 0) {
          try {
            return JSON.parse(trimmed.slice(start, i + 1));
          } catch {
            break;
          }
        }
      }
    }
  }

  throw new Error(`Failed to parse structured JSON output: ${trimmed.slice(0, 240)}`);
}
