import { isIP } from "node:net";
import type { Request } from "express";

/**
 * Peers allowed to tell us the visitor's IP: this machine and private networks.
 * In production the only such peer is `cloudflared` (the API port is bound to
 * 127.0.0.1 and reached through the Cloudflare Tunnel), so the header can't be
 * forged from the internet.
 */
function isTrustedProxy(address: string | undefined): boolean {
  if (!address) return false;
  const ip = address.startsWith("::ffff:") ? address.slice(7) : address;
  if (ip === "::1" || ip.startsWith("127.")) return true;
  if (ip.startsWith("10.") || ip.startsWith("192.168.")) return true;
  const [first, second] = ip.split(".").map(Number);
  if (first === 172 && second !== undefined && second >= 16 && second <= 31) {
    return true;
  }
  return /^f[cd][0-9a-f]{2}:/i.test(ip); // IPv6 unique-local
}

/**
 * The visitor's IP. Behind the Cloudflare Tunnel every request arrives from
 * `cloudflared`, so `req.ip` would be the same for everyone; Cloudflare puts
 * the real address in `CF-Connecting-IP`. Used by login rate limits, sessions
 * and the audit trail.
 */
export function clientIp(req: Request): string | null {
  const peer = req.socket?.remoteAddress;
  const header = req.headers["cf-connecting-ip"];
  if (typeof header === "string" && isTrustedProxy(peer)) {
    const candidate = header.trim();
    if (isIP(candidate)) return candidate;
  }
  return req.ip ?? peer ?? null;
}
