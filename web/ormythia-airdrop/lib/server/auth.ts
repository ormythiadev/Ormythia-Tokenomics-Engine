// Server only. Session cookies, constant-time secret checks, and caller identity.
import "server-only";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const RPC_COOKIE = "ormy_rpc";
export const DEVICE_COOKIE = "ormy_device";
const SESSION_TTL_SECS = 30 * 60;

export function safeEqual(got: string, want: string): boolean {
  const a = createHmac("sha256", "ormy-compare").update(got).digest();
  const b = createHmac("sha256", "ormy-compare").update(want).digest();
  return timingSafeEqual(a, b) && got.length === want.length;
}

function sessionSecret(): string {
  const secret = process.env.RPC_SESSION_SECRET;
  if (!secret || secret.length < 32) throw new Error("RPC_SESSION_SECRET is not set");
  return secret;
}

export function signSession(now = Math.floor(Date.now() / 1000)): string {
  const exp = now + SESSION_TTL_SECS;
  const nonce = randomBytes(16).toString("base64url");
  const body = `${exp}.${nonce}`;
  const mac = createHmac("sha256", sessionSecret()).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function sessionValid(token: string | undefined, now = Math.floor(Date.now() / 1000)): boolean {
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [exp, nonce, mac] = parts;
  if (!/^\d+$/.test(exp) || Number(exp) < now || !nonce || !mac) return false;
  const expect = createHmac("sha256", sessionSecret()).update(`${exp}.${nonce}`).digest("base64url");
  return safeEqual(mac, expect);
}

export function cookieValue(req: Request, name: string): string | undefined {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return undefined;
}

export function cookieHeader(name: string, value: string, maxAge: number): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

export function clientIp(req: Request): string {
  // Vercel sets x-real-ip. X-Forwarded-For is caller-controlled and is ignored.
  return (req.headers.get("x-real-ip") ?? "").trim();
}

export function bearer(req: Request): string {
  return (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
}
