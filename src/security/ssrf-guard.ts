import dnsCallback, { type LookupAddress } from "node:dns";
import dns from "node:dns/promises";
import net from "node:net";

export class DestinationUrlError extends Error {
  constructor(
    public readonly code:
      | "INVALID_TARGET_URL"
      | "UNSUPPORTED_URL_PROTOCOL"
      | "BLOCKED_DESTINATION_HOST",
    message: string
  ) {
    super(message);
    this.name = "DestinationUrlError";
  }
}

export function isBlockedIpAddress(ip: string, allowLoopback = false): boolean {
  const normalized = ip.replace(/^::ffff:/i, "").toLowerCase();
  const family = net.isIP(normalized);
  if (family === 0) return true;

  if (family === 4) {
    const octets = normalized.split(".").map((part) => Number(part));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = octets;

    if (a === 127) return !allowLoopback;
    if (a === 0) return true;
    if (a === 10) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }

  if (normalized === "::1") return !allowLoopback;
  if (normalized === "::" || normalized.startsWith("fe80:") || normalized.startsWith("fec0:")) {
    return true;
  }
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) {
    return true;
  }
  if (normalized.startsWith("ff")) {
    return true;
  }

  return false;
}

export async function assertSafeDestinationUrl(
  rawUrl: string,
  options: { allowHttp?: boolean; allowLoopback?: boolean; resolveHostnames?: boolean } = {}
): Promise<URL> {
  const allowHttp = options.allowHttp ?? false;
  const allowLoopback = options.allowLoopback ?? false;
  const resolveHostnames = options.resolveHostnames ?? true;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new DestinationUrlError("INVALID_TARGET_URL", "Destination URL is malformed.");
  }

  if (parsed.username || parsed.password) {
    throw new DestinationUrlError(
      "INVALID_TARGET_URL",
      "Destination URL must not embed credentials."
    );
  }

  const allowedProtocols = allowHttp ? ["https:", "http:"] : ["https:"];
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new DestinationUrlError(
      "UNSUPPORTED_URL_PROTOCOL",
      `Protocol ${parsed.protocol} is not allowed for destinations.`
    );
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!hostname || hostname.toLowerCase() === "localhost") {
    if (!allowLoopback) {
      throw new DestinationUrlError(
        "BLOCKED_DESTINATION_HOST",
        "Destination host is blocked."
      );
    }
    return parsed;
  }

  if (net.isIP(hostname) !== 0) {
    if (isBlockedIpAddress(hostname, allowLoopback)) {
      throw new DestinationUrlError(
        "BLOCKED_DESTINATION_HOST",
        "Destination IP address is in a blocked or private range."
      );
    }
    return parsed;
  }

  // At send time the caller connects through createGuardedLookup(), which checks the
  // addresses actually used for the connection, so a pre-flight lookup adds nothing.
  if (!resolveHostnames) {
    return parsed;
  }

  let resolved: Array<{ address: string }>;
  try {
    resolved = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new DestinationUrlError(
      "INVALID_TARGET_URL",
      "Destination hostname could not be resolved."
    );
  }

  if (resolved.length === 0) {
    throw new DestinationUrlError(
      "INVALID_TARGET_URL",
      "Destination hostname returned no addresses."
    );
  }

  for (const record of resolved) {
    if (isBlockedIpAddress(record.address, allowLoopback)) {
      throw new DestinationUrlError(
        "BLOCKED_DESTINATION_HOST",
        "Destination resolves to a blocked or private IP address."
      );
    }
  }

  return parsed;
}

export type LookupLike = (
  hostname: string,
  options: { all: true; family?: number },
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void
) => void;

/**
 * A `lookup` function for http/https/net that rejects blocked addresses at connect time.
 *
 * Checking a hostname with one DNS lookup and then connecting with a second lookup leaves a
 * DNS-rebinding gap: the name can resolve to a public IP for the check and to a private or
 * metadata IP (e.g. 169.254.169.254) for the connection. Validating inside the lookup that
 * the socket itself uses closes that gap, because the checked address is the one connected to.
 */
export function createGuardedLookup(
  allowLoopback: boolean,
  resolver: LookupLike = (hostname, options, callback) => {
    dnsCallback.lookup(hostname, options, callback);
  }
): net.LookupFunction {
  return ((hostname: string, options: dnsCallback.LookupOptions, callback: Function) => {
    resolver(hostname, { all: true, family: options.family as number | undefined }, (err, addresses) => {
      if (err) return callback(err);
      if (!addresses || addresses.length === 0) {
        return callback(
          new DestinationUrlError("INVALID_TARGET_URL", "Destination hostname returned no addresses.")
        );
      }
      if (addresses.some((a) => isBlockedIpAddress(a.address, allowLoopback))) {
        return callback(
          new DestinationUrlError(
            "BLOCKED_DESTINATION_HOST",
            "Destination resolves to a blocked or private IP address."
          )
        );
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  }) as net.LookupFunction;
}
