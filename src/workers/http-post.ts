import http from "node:http";
import https from "node:https";
import { createGuardedLookup, type LookupLike } from "../security/ssrf-guard";

export interface GuardedPostOptions {
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  allowLoopback: boolean;
  /** Stop reading the response after this many bytes. */
  maxResponseBytes?: number;
  /** Injected DNS resolver, for tests. Defaults to the system resolver. */
  resolver?: LookupLike;
}

export interface GuardedPostResult {
  status: number;
  bodySnippet: string;
}

/**
 * POSTs a webhook without following redirects. Every address the connection uses is checked
 * by the SSRF guard at connect time, and only the first `maxResponseBytes` of the response
 * are read, so a hostile endpoint can't exhaust memory with a huge body.
 */
export function guardedPost(url: URL, opts: GuardedPostOptions): Promise<GuardedPostResult> {
  const maxBytes = opts.maxResponseBytes ?? 2048;
  const transport = url.protocol === "https:" ? https : http;
  const bodyBuf = Buffer.from(opts.body, "utf8");

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const req = transport.request(
      url,
      {
        method: "POST",
        headers: { ...opts.headers, "Content-Length": String(bodyBuf.length) },
        lookup: createGuardedLookup(opts.allowLoopback, opts.resolver),
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let received = 0;
        const done = () =>
          finish(() =>
            resolve({
              status: res.statusCode ?? 0,
              bodySnippet: Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8"),
            })
          );

        res.on("data", (chunk: Buffer) => {
          if (received >= maxBytes) return;
          chunks.push(chunk);
          received += chunk.length;
          if (received >= maxBytes) {
            done();
            res.destroy();
          }
        });
        res.on("end", done);
        res.on("close", done);
        res.on("error", (err) => finish(() => reject(err)));
      }
    );

    const timer = setTimeout(() => {
      const err = new Error(`Request timed out after ${opts.timeoutMs}ms`);
      finish(() => reject(err));
      req.destroy(err);
    }, opts.timeoutMs);

    req.on("error", (err) => finish(() => reject(err)));
    req.end(bodyBuf);
  });
}
