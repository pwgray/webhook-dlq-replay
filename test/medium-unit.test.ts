/** Unit tests (no database) for the review's medium-severity fixes. */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import { parseTimestampedSignature, verifyWebhookSignature } from "../src/api/ingest-verify";
import { eventTypeContainsPattern } from "../src/api/filters";
import { SecretBox, SecretDecryptionError } from "../src/security/secret-box";

const BODY = Buffer.from('{"id":"evt_1","type":"invoice.paid"}');
const now = () => Math.floor(Date.now() / 1000);
const sign = (secret: string, t: number, body = BODY) =>
  crypto.createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex");

describe("Stripe signatures during secret rotation (fix: only the last v1 was checked)", () => {
  const OLD = "whsec_old_secret";
  const NEW = "whsec_new_secret";

  it("parses every v1 in the header", () => {
    assert.deepEqual(parseTimestampedSignature("t=1,v1=aa,v0=zz,v1=bb"), { timestamp: 1, v1: ["aa", "bb"] });
    assert.equal(parseTimestampedSignature("v1=aa"), null);
    assert.equal(parseTimestampedSignature("t=1"), null);
  });

  it("accepts when the matching signature is first of several (it was rejected before)", () => {
    const t = now();
    const header = `t=${t},v1=${sign(NEW, t)},v1=${sign(OLD, t)}`;
    assert.equal(verifyWebhookSignature("stripe", NEW, BODY, { "stripe-signature": header }), true);
  });

  it("accepts when the matching signature is last", () => {
    const t = now();
    const header = `t=${t},v1=${sign(OLD, t)},v1=${sign(NEW, t)}`;
    assert.equal(verifyWebhookSignature("stripe", NEW, BODY, { "stripe-signature": header }), true);
  });

  it("rejects when no signature matches, or the timestamp is stale", () => {
    const t = now();
    const wrong = `t=${t},v1=${sign(OLD, t)},v1=${sign("other", t)}`;
    assert.equal(verifyWebhookSignature("stripe", NEW, BODY, { "stripe-signature": wrong }), false);

    const stale = now() - 3600;
    const old = `t=${stale},v1=${sign(NEW, stale)}`;
    assert.equal(verifyWebhookSignature("stripe", NEW, BODY, { "stripe-signature": old }), false);
  });
});

describe("custom-provider signatures (fix: untimestamped signatures were replayable)", () => {
  const SECRET = "custom_secret_value";
  const bare = `sha256=${crypto.createHmac("sha256", SECRET).update(BODY).digest("hex")}`;

  it("rejects a bare sha256= signature by default", () => {
    assert.equal(verifyWebhookSignature("custom", SECRET, BODY, { "x-webhook-signature-256": bare }), false);
  });

  it("accepts it only when the source opts in", () => {
    assert.equal(
      verifyWebhookSignature("custom", SECRET, BODY, { "x-webhook-signature-256": bare }, {
        allowUntimestampedCustom: true,
      }),
      true
    );
  });

  it("accepts a fresh timestamped signature and rejects a replayed old one", () => {
    const t = now();
    const fresh = `t=${t},v1=${sign(SECRET, t)}`;
    assert.equal(verifyWebhookSignature("custom", SECRET, BODY, { "x-webhook-signature-256": fresh }), true);

    const old = now() - 3600;
    const replayed = `t=${old},v1=${sign(SECRET, old)}`;
    assert.equal(verifyWebhookSignature("custom", SECRET, BODY, { "x-webhook-signature-256": replayed }), false);
  });
});

describe("event-type filter pattern", () => {
  it("wraps the text for a substring match", () => {
    assert.equal(eventTypeContainsPattern("invoice"), "%invoice%");
  });

  it("escapes LIKE wildcards so they match literally", () => {
    assert.equal(eventTypeContainsPattern("100%_off\\x"), "%100\\%\\_off\\\\x%");
  });
});

describe("SecretBox (fix: secrets stored in plain text)", () => {
  const key = crypto.randomBytes(32).toString("base64");
  const box = SecretBox.fromBase64Key(key);

  it("round-trips, and never stores the plaintext", () => {
    const sealed = box.seal("whsec_super_secret", "destinations.hmac_secret");
    assert.match(sealed, /^enc:v1:[0-9a-f]{8}:/);
    assert.equal(sealed.includes("whsec_super_secret"), false);
    assert.equal(box.open(sealed, "destinations.hmac_secret"), "whsec_super_secret");
  });

  it("uses a fresh IV, so equal secrets encrypt differently", () => {
    assert.notEqual(box.seal("same", "destinations.hmac_secret"), box.seal("same", "destinations.hmac_secret"));
  });

  it("rejects tampering, the wrong key, and use in the wrong column", () => {
    const sealed = box.seal("whsec_super_secret", "destinations.hmac_secret");
    const head = sealed.slice(0, sealed.lastIndexOf(":") + 1);
    const bytes = Buffer.from(sealed.slice(head.length), "base64");
    bytes[bytes.length - 1] ^= 1;
    const tampered = head + bytes.toString("base64");

    assert.throws(() => box.open(tampered, "destinations.hmac_secret"), SecretDecryptionError);
    const otherKey = SecretBox.fromBase64Key(crypto.randomBytes(32).toString("base64"));
    assert.throws(() => otherKey.open(sealed, "destinations.hmac_secret"), SecretDecryptionError);
    assert.throws(() => box.open(sealed, "ingest_sources.signing_secret"), SecretDecryptionError);
    assert.throws(() => SecretBox.plaintext().open(sealed, "destinations.hmac_secret"), SecretDecryptionError);
  });

  it("passes legacy plaintext through unchanged", () => {
    assert.equal(box.open("legacy_plain_secret", "destinations.hmac_secret"), "legacy_plain_secret");
  });

  it("refuses a key that isn't 32 bytes", () => {
    assert.throws(() => SecretBox.fromBase64Key(Buffer.alloc(16).toString("base64")), /32 bytes/);
  });

  it("is required in production", async () => {
    const { loadConfig } = await import("../src/server");
    const saved = { ...process.env };
    try {
      process.env.DATABASE_URL = "postgres://x";
      process.env.NODE_ENV = "production";
      delete process.env.SECRETS_ENCRYPTION_KEY;
      assert.throws(() => loadConfig(), /MISSING_SECRETS_ENCRYPTION_KEY/);
      process.env.SECRETS_ENCRYPTION_KEY = key;
      assert.equal(loadConfig().secretBox.encrypts, true);
    } finally {
      process.env = saved;
    }
  });
});

describe("SecretBox key rotation", () => {
  const oldKey = crypto.randomBytes(32).toString("base64");
  const newKey = crypto.randomBytes(32).toString("base64");
  const before = SecretBox.fromBase64Key(oldKey);
  const during = SecretBox.fromBase64Keys(newKey, [oldKey]);
  const afterRotation = SecretBox.fromBase64Key(newKey);

  it("reads values sealed with a previous key, and seals new ones with the current key", () => {
    const oldSealed = before.seal("whsec_rotate_me", "destinations.hmac_secret");
    assert.equal(during.open(oldSealed, "destinations.hmac_secret"), "whsec_rotate_me");

    const newSealed = during.seal("whsec_rotate_me", "destinations.hmac_secret");
    assert.ok(newSealed.startsWith(`enc:v1:${during.currentKeyId}:`));
    assert.equal(afterRotation.open(newSealed, "destinations.hmac_secret"), "whsec_rotate_me");
  });

  it("flags plaintext and old-key values for re-sealing, but not current-key values", () => {
    assert.equal(during.needsReseal("plain"), true);
    assert.equal(during.needsReseal(before.seal("x", "destinations.hmac_secret")), true);
    assert.equal(during.needsReseal(during.seal("x", "destinations.hmac_secret")), false);
    assert.equal(SecretBox.plaintext().needsReseal("plain"), false);
  });

  it("names the missing key when a value's key was dropped too early", () => {
    const oldSealed = before.seal("x", "destinations.hmac_secret");
    assert.throws(
      () => afterRotation.open(oldSealed, "destinations.hmac_secret"),
      (err: unknown) => err instanceof SecretDecryptionError && err.message.includes(before.currentKeyId!)
    );
  });

  it("reads SECRETS_ENCRYPTION_PREVIOUS_KEYS as a comma-separated list", () => {
    const third = crypto.randomBytes(32).toString("base64");
    const box = SecretBox.fromEnv({
      SECRETS_ENCRYPTION_KEY: newKey,
      SECRETS_ENCRYPTION_PREVIOUS_KEYS: ` ${oldKey} , ${third} `,
    });
    const fromThird = SecretBox.fromBase64Key(third).seal("y", "ingest_sources.signing_secret");
    assert.equal(box.open(fromThird, "ingest_sources.signing_secret"), "y");
    assert.equal(box.currentKeyId, afterRotation.currentKeyId);
  });

  it("rejects previous keys without a current key, and malformed previous keys", () => {
    assert.throws(() => SecretBox.fromEnv({ SECRETS_ENCRYPTION_PREVIOUS_KEYS: oldKey }), /SECRETS_ENCRYPTION_KEY is not/);
    assert.throws(
      () => SecretBox.fromEnv({ SECRETS_ENCRYPTION_KEY: newKey, SECRETS_ENCRYPTION_PREVIOUS_KEYS: "short" }),
      /PREVIOUS_KEYS must be 32 bytes/
    );
  });
});
