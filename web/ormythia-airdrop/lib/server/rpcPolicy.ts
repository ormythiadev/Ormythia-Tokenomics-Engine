// What /api/rpc lets through. Origin is only a CSRF hint. A browser call also needs the
// HttpOnly session cookie issued by /api/rpc/session. The Discord bot needs its IP allow-list
// and RPC_BOT_SECRET. Rate limits live in Upstash, not in this process.
import { ORM_MINT } from "../airdropDay";

const SITE = /^https:\/\/(airdrop\.ormythia\.fun|ormythia-airdrop[a-z0-9-]*\.vercel\.app)$|^http:\/\/localhost(:\d+)?$/;
const HISTORY = ["getSignaturesForAddress", "getTransaction"];
const PAGE = new Set([
  ...HISTORY, "getTokenAccountBalance", "getTokenAccountsByOwner", "getRecentPrioritizationFees", "getLatestBlockhash",
  "getBlockHeight", "simulateTransaction", "sendTransaction", "getSignatureStatuses",
]);
const SERVER = new Set(HISTORY);

export interface Refusal { status: number; error: string }

export interface Caller {
  origin: string;
  ip: string;
  trustedIps?: string;
  sessionOk: boolean;
  botSecretOk: boolean;
}

/** null = the method and caller are allowed. Rate limiting is applied by the route. */
export function refuse(body: any, who: Caller): Refusal | null {
  const trustedIp = !!who.ip && (who.trustedIps ?? "").split(",").map((s) => s.trim()).includes(who.ip);
  const bot = trustedIp && who.botSecretOk && !who.origin;
  const page = who.sessionOk && SITE.test(who.origin);
  if (!bot && !page) return { status: 403, error: "forbidden caller" };
  if (!body || typeof body !== "object" || Array.isArray(body)) return { status: 400, error: "one request at a time" };
  if (!(bot ? SERVER : PAGE).has(body.method)) return { status: 403, error: "method not allowed" };
  if (body.method === "getTokenAccountsByOwner" && body.params?.[1]?.mint !== ORM_MINT) return { status: 403, error: "only $ORM accounts" };
  return null;
}
