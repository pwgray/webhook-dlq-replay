import crypto from "node:crypto";
import { Pool } from "pg";
import { SecretBox } from "../security/secret-box";

export const INGEST_PROVIDERS = ["stripe", "github", "shopify", "custom"] as const;
export type IngestProvider = (typeof INGEST_PROVIDERS)[number];

/** Slugs appear in the public ingest URL (/v1/ingest/:slug), so keep them URL-safe. */
export const SLUG_PATTERN = "^[a-z0-9][a-z0-9-]{1,62}$";

export interface IngestSourceDto {
  id: string;
  slug: string;
  provider: IngestProvider;
  active: boolean;
  allowUntimestampedSignatures: boolean;
  ingestPath: string;
  createdAt: string;
}

export interface CreatedIngestSourceDto extends IngestSourceDto {
  /** Returned once, on create. Configure the sender with it. */
  signingSecret: string;
}

export interface CreateIngestSourceInput {
  workspaceId: string;
  slug: string;
  provider: IngestProvider;
  signingSecret?: string;
  allowUntimestampedSignatures?: boolean;
}

export interface UpdateIngestSourceInput {
  workspaceId: string;
  id: string;
  signingSecret?: string;
  active?: boolean;
  allowUntimestampedSignatures?: boolean;
}

export class IngestSourceError extends Error {
  constructor(
    public readonly code: "SLUG_TAKEN" | "SIGNING_SECRET_REQUIRED" | "NOT_SUPPORTED_FOR_PROVIDER",
    message: string
  ) {
    super(message);
    this.name = "IngestSourceError";
  }
}

interface Row {
  id: string;
  slug: string;
  provider: IngestProvider | null;
  active: boolean;
  allow_untimestamped_signatures: boolean;
  created_at: Date;
}

const COLUMNS = `id::text, slug, provider, active, allow_untimestamped_signatures, created_at`;

export class IngestSourcesService {
  constructor(
    private readonly pool: Pool,
    private readonly secretBox: SecretBox = SecretBox.plaintext()
  ) {}

  async list(workspaceId: string): Promise<IngestSourceDto[]> {
    const res = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM ingest_sources WHERE workspace_id = $1 ORDER BY id ASC`,
      [workspaceId]
    );
    return res.rows.map((r) => this.toDto(r));
  }

  /**
   * Stripe, GitHub and Shopify issue the signing secret themselves, so it must be supplied.
   * For `custom` sources one is generated if not given.
   */
  async create(input: CreateIngestSourceInput): Promise<CreatedIngestSourceDto> {
    if (input.allowUntimestampedSignatures && input.provider !== "custom") {
      throw new IngestSourceError(
        "NOT_SUPPORTED_FOR_PROVIDER",
        "allowUntimestampedSignatures only applies to custom sources."
      );
    }
    let secret = input.signingSecret;
    if (!secret) {
      if (input.provider !== "custom") {
        throw new IngestSourceError(
          "SIGNING_SECRET_REQUIRED",
          `Copy the webhook signing secret from ${input.provider} and pass it as signingSecret.`
        );
      }
      secret = crypto.randomBytes(32).toString("hex");
    }

    try {
      const res = await this.pool.query<Row>(
        `
        INSERT INTO ingest_sources (workspace_id, slug, provider, signing_secret, allow_untimestamped_signatures)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING ${COLUMNS}
        `,
        [
          input.workspaceId,
          input.slug,
          input.provider,
          this.secretBox.seal(secret, "ingest_sources.signing_secret"),
          input.allowUntimestampedSignatures ?? false,
        ]
      );
      return { ...this.toDto(res.rows[0]), signingSecret: secret };
    } catch (err) {
      // Slugs are globally unique because they form the public ingest URL.
      if ((err as { code?: string }).code === "23505") {
        throw new IngestSourceError("SLUG_TAKEN", `The slug "${input.slug}" is already in use.`);
      }
      throw err;
    }
  }

  /** Rotates the secret, pauses/resumes, or toggles untimestamped signatures. Never returns the secret. */
  async update(input: UpdateIngestSourceInput): Promise<IngestSourceDto | null> {
    const sets: string[] = [];
    const params: unknown[] = [input.id, input.workspaceId];

    if (input.signingSecret !== undefined) {
      params.push(this.secretBox.seal(input.signingSecret, "ingest_sources.signing_secret"));
      sets.push(`signing_secret = $${params.length}`);
    }
    if (input.active !== undefined) {
      params.push(input.active);
      sets.push(`active = $${params.length}`);
    }
    if (input.allowUntimestampedSignatures !== undefined) {
      params.push(input.allowUntimestampedSignatures);
      // Only custom sources can opt in; the CASE keeps other providers at FALSE.
      sets.push(
        `allow_untimestamped_signatures = CASE WHEN provider = 'custom' THEN $${params.length}::boolean ELSE FALSE END`
      );
    }

    const res = sets.length
      ? await this.pool.query<Row>(
          `UPDATE ingest_sources SET ${sets.join(", ")}
           WHERE id = $1 AND workspace_id = $2 RETURNING ${COLUMNS}`,
          params
        )
      : await this.pool.query<Row>(
          `SELECT ${COLUMNS} FROM ingest_sources WHERE id = $1 AND workspace_id = $2`,
          params
        );
    return res.rows[0] ? this.toDto(res.rows[0]) : null;
  }

  private toDto(r: Row): IngestSourceDto {
    return {
      id: r.id,
      slug: r.slug,
      provider: r.provider ?? "custom",
      active: r.active,
      allowUntimestampedSignatures: r.allow_untimestamped_signatures,
      ingestPath: `/v1/ingest/${r.slug}`,
      createdAt: r.created_at.toISOString(),
    };
  }
}
