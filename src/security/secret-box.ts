import crypto from "node:crypto";

const PREFIX = "enc:v1:";
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** What a sealed value is for. Bound into the ciphertext so values can't be moved between columns. */
export type SecretPurpose = "ingest_sources.signing_secret" | "destinations.hmac_secret";

export class SecretDecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretDecryptionError";
  }
}

interface EncryptionKey {
  /** Short fingerprint stored with each value so the right key can be found on read. */
  id: string;
  bytes: Buffer;
}

function parseKey(base64Key: string, envName: string): EncryptionKey {
  const bytes = Buffer.from(base64Key.trim(), "base64");
  if (bytes.length !== 32) {
    throw new Error(`${envName} must be 32 bytes, base64-encoded (openssl rand -base64 32).`);
  }
  const id = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 8);
  return { id, bytes };
}

/**
 * Encrypts signing secrets at rest with AES-256-GCM.
 *
 * Stored format: `enc:v1:<keyId>:<base64(iv | authTag | ciphertext)>`, where keyId is a short
 * fingerprint of the key. Values without the prefix are legacy plaintext and returned as-is.
 *
 * Key rotation: new values are always sealed with the current key; values sealed with any
 * previous key can still be read. `npm run encrypt-secrets` re-seals everything with the
 * current key, after which the previous keys can be removed.
 */
export class SecretBox {
  private readonly byId: Map<string, EncryptionKey>;

  private constructor(
    private readonly current: EncryptionKey | null,
    previous: EncryptionKey[] = []
  ) {
    this.byId = new Map([...previous, ...(current ? [current] : [])].map((k) => [k.id, k]));
  }

  /** A box that stores new secrets in plaintext (development and tests only). */
  static plaintext(): SecretBox {
    return new SecretBox(null);
  }

  /** Keys must decode to exactly 32 bytes (e.g. `openssl rand -base64 32`). */
  static fromBase64Keys(currentKey: string, previousKeys: string[] = []): SecretBox {
    return new SecretBox(
      parseKey(currentKey, "SECRETS_ENCRYPTION_KEY"),
      previousKeys.map((k) => parseKey(k, "SECRETS_ENCRYPTION_PREVIOUS_KEYS"))
    );
  }

  static fromBase64Key(currentKey: string): SecretBox {
    return SecretBox.fromBase64Keys(currentKey);
  }

  /**
   * SECRETS_ENCRYPTION_KEY: the key new values are sealed with.
   * SECRETS_ENCRYPTION_PREVIOUS_KEYS: comma-separated older keys, used only to read values
   * that haven't been re-sealed yet during a rotation.
   */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): SecretBox {
    const current = env.SECRETS_ENCRYPTION_KEY?.trim();
    const previous = (env.SECRETS_ENCRYPTION_PREVIOUS_KEYS ?? "")
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean);
    if (!current) {
      if (previous.length > 0) {
        throw new Error("SECRETS_ENCRYPTION_PREVIOUS_KEYS is set but SECRETS_ENCRYPTION_KEY is not.");
      }
      return SecretBox.plaintext();
    }
    return SecretBox.fromBase64Keys(current, previous);
  }

  get encrypts(): boolean {
    return this.current !== null;
  }

  /** Fingerprint of the current key, or null when not encrypting. */
  get currentKeyId(): string | null {
    return this.current?.id ?? null;
  }

  static isSealed(stored: string): boolean {
    return stored.startsWith(PREFIX);
  }

  /** True when a stored value is plaintext or sealed with a key other than the current one. */
  needsReseal(stored: string): boolean {
    if (!this.current) return false;
    return !stored.startsWith(`${PREFIX}${this.current.id}:`);
  }

  seal(plaintext: string, purpose: SecretPurpose): string {
    if (!this.current) return plaintext;
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.current.bytes, iv);
    cipher.setAAD(Buffer.from(purpose, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const packed = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
    return `${PREFIX}${this.current.id}:${packed}`;
  }

  open(stored: string, purpose: SecretPurpose): string {
    if (!SecretBox.isSealed(stored)) return stored; // legacy plaintext

    const rest = stored.slice(PREFIX.length);
    const sep = rest.indexOf(":");
    if (sep < 0) throw new SecretDecryptionError("Encrypted secret is malformed.");
    const keyId = rest.slice(0, sep);
    const key = this.byId.get(keyId);
    if (!key) {
      throw new SecretDecryptionError(
        `Secret was encrypted with key ${keyId}, which is not in SECRETS_ENCRYPTION_KEY or SECRETS_ENCRYPTION_PREVIOUS_KEYS.`
      );
    }

    const packed = Buffer.from(rest.slice(sep + 1), "base64");
    if (packed.length < IV_BYTES + TAG_BYTES) {
      throw new SecretDecryptionError("Encrypted secret is truncated.");
    }
    const iv = packed.subarray(0, IV_BYTES);
    const tag = packed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ciphertext = packed.subarray(IV_BYTES + TAG_BYTES);
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", key.bytes, iv);
      decipher.setAAD(Buffer.from(purpose, "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    } catch {
      throw new SecretDecryptionError(`Could not decrypt secret with key ${keyId}: the value was altered.`);
    }
  }
}
