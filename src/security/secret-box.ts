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

/**
 * Encrypts signing secrets at rest with AES-256-GCM.
 *
 * Stored format: `enc:v1:<base64(iv | authTag | ciphertext)>`. Values without the prefix are
 * treated as legacy plaintext and returned as-is, so existing rows keep working until
 * `npm run encrypt-secrets` converts them.
 */
export class SecretBox {
  private constructor(private readonly key: Buffer | null) {}

  /** A box that stores new secrets in plaintext (development and tests only). */
  static plaintext(): SecretBox {
    return new SecretBox(null);
  }

  /** `base64Key` must decode to exactly 32 bytes (e.g. `openssl rand -base64 32`). */
  static fromBase64Key(base64Key: string): SecretBox {
    const key = Buffer.from(base64Key.trim(), "base64");
    if (key.length !== 32) {
      throw new Error("SECRETS_ENCRYPTION_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32).");
    }
    return new SecretBox(key);
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): SecretBox {
    const raw = env.SECRETS_ENCRYPTION_KEY;
    return raw ? SecretBox.fromBase64Key(raw) : SecretBox.plaintext();
  }

  get encrypts(): boolean {
    return this.key !== null;
  }

  static isSealed(stored: string): boolean {
    return stored.startsWith(PREFIX);
  }

  seal(plaintext: string, purpose: SecretPurpose): string {
    if (!this.key) return plaintext;
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(purpose, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
  }

  open(stored: string, purpose: SecretPurpose): string {
    if (!SecretBox.isSealed(stored)) return stored; // legacy plaintext
    if (!this.key) {
      throw new SecretDecryptionError(
        "Found an encrypted secret but SECRETS_ENCRYPTION_KEY is not set."
      );
    }
    const packed = Buffer.from(stored.slice(PREFIX.length), "base64");
    if (packed.length < IV_BYTES + TAG_BYTES) {
      throw new SecretDecryptionError("Encrypted secret is truncated.");
    }
    const iv = packed.subarray(0, IV_BYTES);
    const tag = packed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ciphertext = packed.subarray(IV_BYTES + TAG_BYTES);
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, iv);
      decipher.setAAD(Buffer.from(purpose, "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    } catch {
      throw new SecretDecryptionError(
        "Could not decrypt secret: wrong SECRETS_ENCRYPTION_KEY, or the value was altered."
      );
    }
  }
}
