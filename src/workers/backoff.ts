export interface BackoffOptions {
  baseDelaySec: number;
  attemptNumber: number;
  maxDelaySec?: number;
}

export function computeNextRetryAt(opts: BackoffOptions): Date {
  const maxDelaySec = opts.maxDelaySec ?? 3600;
  const exponentialSec = Math.min(
    maxDelaySec,
    opts.baseDelaySec * Math.pow(2, Math.max(0, opts.attemptNumber - 1))
  );

  const minDelaySec = Math.max(1, exponentialSec * 0.2);
  const jitteredSec = minDelaySec + Math.random() * (exponentialSec - minDelaySec);

  return new Date(Date.now() + Math.round(jitteredSec * 1000));
}

export function isTransientHttpStatus(status: number | null): boolean {
  if (status === null) return true;
  if (status === 408 || status === 429) return true;
  if (status >= 500 && status <= 599) return true;
  return false;
}
