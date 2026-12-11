import type { IncomingMessage } from "node:http";

function ipv4Parts(address: string): number[] | undefined {
  const parts = address.split(".").map(Number);
  return parts.length === 4 &&
    parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
    ? parts
    : undefined;
}

/**
 * Whether a peer address is the host itself or a device on the Owner's tailnet: loopback, the
 * tailnet's IPv4 range 100.64.0.0/10 or its IPv6 range fd7a:115c:a1e0::/48. Anything else, such
 * as the home network or the internet, is not.
 */
export function isHostOrTailnetAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  const plain = address.toLowerCase().replace(/^::ffff:/, "");
  if (plain === "::1") return true;
  if (plain.startsWith("fd7a:115c:a1e0:")) return true;
  const parts = ipv4Parts(plain);
  if (parts === undefined) return false;
  const [first = 0, second = 0] = parts;
  return first === 127 || (first === 100 && second >= 64 && second <= 127);
}

/**
 * Whether a request came from the host or the tailnet. `tailscale serve` hands requests to the
 * daemon from loopback, and marks one that came in through Funnel (the public internet) with the
 * `Tailscale-Funnel-Request` header, which is refused here.
 */
export function isHostOrTailnetRequest(req: IncomingMessage): boolean {
  if (req.headers["tailscale-funnel-request"] !== undefined) return false;
  return isHostOrTailnetAddress(req.socket.remoteAddress);
}
