// Ormythia Discord bot: recruitment invite leaderboard + ticket wallet abuse scanner.
// Env (see deploy/README): DISCORD_TOKEN, ALERT_WEBHOOK_URL, optional AIRDROP_ADMIN_TOKEN, LEADERBOARD_CHANNEL,
// EVENT_START, EVENT_END, AIRDROP_SITE, DATA_DIR.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, ChannelType, Client, EmbedBuilder, Events, GatewayIntentBits, Guild, Invite, Message, PermissionFlagsBits, SlashCommandBuilder, TextChannel,
  type ChatInputCommandInteraction, type GuildMember, type PartialGuildMember,
} from "discord.js";
import { fetchQuote, fmtPct, fmtPrice, fmtUsd, milestone } from "./price.ts";
import { paidOnChain } from "./paid.ts";
import { bulkRecruits, type Live, compileClaims, isClaimThread, DAY_MS, emptyState, firstAlert, isTicketChannel, leaderboard, recordTicketWallet, suspiciousInviters, verdict, walletsIn, type Flag, type State } from "./rules.ts";

const env = (k: string, d?: string) => { const v = process.env[k] ?? d; if (v === undefined) throw new Error(`${k} is not set`); return v; };
const TOKEN = env("DISCORD_TOKEN");
// the one server this bot serves; set GUILD_ID to pin it, otherwise it is the first server the bot sees at startup
let HOME_GUILD: string | null = process.env.GUILD_ID || null;
const WEBHOOK = process.env.ALERT_WEBHOOK_URL;
const SITE = env("AIRDROP_SITE", "https://airdrop.ormythia.fun");
const ADMIN = process.env.AIRDROP_ADMIN_TOKEN;
const EV = { start: Date.parse(env("EVENT_START", "2026-12-07T00:00:00Z")), end: Date.parse(env("EVENT_END", "2026-12-18T00:00:00Z")) };
const DATA = env("DATA_DIR", new URL("../data/", import.meta.url).pathname);
const PRIZE = env("EVENT_PRIZE", "200,000 $ORM");
const AUTO_CLOSE = (process.env.AUTO_CLOSE ?? "on") !== "off"; // lock clear-cut invalid claim tickets
const CLAIM_AMOUNT = Number(env("CLAIM_AMOUNT", "1000"));
const PROMPT = () => new EmbedBuilder().setColor(0xe2b34a).setTitle(`💰 Claim ${CLAIM_AMOUNT.toLocaleString()} $ORM`)
  .setDescription(`Reply in this thread with your **Solana wallet address** to receive your ${CLAIM_AMOUNT.toLocaleString()} $ORM.\n\n• One claim per person — one wallet, one Discord account\n• Your Discord account must be at least 7 days old\n• Paid in batches by the team after review`);
mkdirSync(DATA, { recursive: true });
const FILE = `${DATA}/state.json`;
const PAID_FILE = `${DATA}/paid-scan.json`; // incremental payout scan (src/paid.ts)

// ── state ──
const state: State = existsSync(FILE) ? { ...emptyState(), ...JSON.parse(readFileSync(FILE, "utf8")) } : emptyState();
let dirty = false;
const save = () => { dirty = true; };
setInterval(() => {
  if (!dirty) return;
  dirty = false;
  writeFileSync(`${FILE}.tmp`, JSON.stringify(state));
  renameSync(`${FILE}.tmp`, FILE);
}, 2000);

// ── alerts (Discord webhook, never pings anyone) ──
async function alert(key: string, title: string, lines: string[]) {
  if (!firstAlert(state, key, Date.now())) return;
  save();
  console.log(`ALERT ${title}: ${lines.join(" | ")}`);
  if (!WEBHOOK) return;
  await fetch(WEBHOOK, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: `🚩 **${title}**\n${lines.join("\n")}`.slice(0, 1900), allowed_mentions: { parse: [] } }),
  }).catch((e) => console.error("webhook", e));
}
const short = (w: string) => `${w.slice(0, 4)}…${w.slice(-4)}`;

// ── airdrop-site audit (blocked / linked wallets), cached 10 min ──
let audit: { at: number; blocked: Set<string>; linked: Map<string, string[]> } | null = null;
async function auditInfo() {
  if (!ADMIN) return null;
  if (audit && Date.now() - audit.at < 600_000) return audit;
  try {
    const r = await fetch(`${SITE}/api/airdrop/wallets`, { headers: { authorization: `Bearer ${ADMIN}` }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return audit;
    const j: any = await r.json();
    audit = { at: Date.now(), blocked: new Set(j.blocked ?? []), linked: new Map((j.wallets ?? []).map((w: any) => [w.wallet, w.linkedWallets ?? []])) };
  } catch { /* keep the old cache */ }
  return audit;
}

// ── invites ──
const inviteUses = new Map<string, Map<string, { uses: number; inviter: string | null }>>(); // guild → code → uses
async function snapshotInvites(g: Guild) {
  const m = new Map<string, { uses: number; inviter: string | null }>();
  const invites = await g.invites.fetch().catch(() => null);
  invites?.forEach((i: Invite) => m.set(i.code, { uses: i.uses ?? 0, inviter: i.inviter?.id ?? null }));
  inviteUses.set(g.id, m);
  return m;
}

async function onJoin(member: GuildMember) {
  const before = inviteUses.get(member.guild.id) ?? new Map();
  const after = await snapshotInvites(member.guild);
  let inviter: string | null = null;
  for (const [code, v] of after) if (v.uses > (before.get(code)?.uses ?? 0)) { inviter = v.inviter; break; }
  if (!inviter) for (const [code, v] of before) if (!after.has(code) && v.uses + 1 >= 1) { inviter = v.inviter; break; } // single-use invite consumed
  state.joins[member.id] = { member: member.id, inviter, joinedAt: member.joinedTimestamp ?? Date.now(), accountCreatedAt: member.user.createdTimestamp };
  save();
  const j = state.joins[member.id];
  const v = verdict(j, state, EV);
  const why: Record<string, string> = {
    "too-new": `account ${Math.floor((j.joinedAt - j.accountCreatedAt) / DAY_MS)} day(s) old (needs 7+)`, alt: "flagged alt", self: "own invite",
    "outside-window": "outside the event dates", "unknown-inviter": "invite link not tracked (vanity/expired)", left: "left",
  };
  await invitesChannel?.send({
    content: `👋 <@${member.id}> joined${inviter ? ` — invited by <@${inviter}>` : ""} · ${v === "valid" ? "✅ counts for the Recruitment Event" : `❌ not counted (${why[v]})`}`,
    allowedMentions: { parse: [] },
  }).catch((e) => console.error("invites channel", e.message));
  if (v === "too-new" && inviter)
    await alert(`newacct:${member.id}`, "Recruitment: brand-new account joined (not counted)", [
      `<@${member.id}> — account ${Math.floor((j.joinedAt - j.accountCreatedAt) / DAY_MS)} day(s) old, invited by <@${inviter}>`,
    ]);
  // real time: a join can complete a batch of bulk-made accounts → block that batch's claims right away
  const { bulk } = bulkRecruits(state, EV);
  if (bulk.has(member.id)) await blockBulkClaims(bulk).catch((e) => console.error("bulk block", e.message));
  for (const s of suspiciousInviters(state, EV))
    await alert(`farm:${s.inviter}:${s.tooNew + s.left}`, "Recruitment: possible invite farming", [
      `<@${s.inviter}> — ${s.tooNew} brand-new account(s), ${s.left} recruit(s) already left. Use /invites to review, /flag-alt to exclude alts.`,
    ]);
}

function onLeave(member: GuildMember | PartialGuildMember) {
  const j = state.joins[member.id];
  if (j && j.leftAt === undefined) {
    j.leftAt = Date.now();
    save();
    if (j.inviter && j.joinedAt >= EV.start)
      invitesChannel?.send({ content: `📤 <@${member.id}> left — no longer counts for <@${j.inviter}>`, allowedMentions: { parse: [] } }).catch(() => {});
  }
}

// ── channels by name (ignores case, emoji and symbols: "$orm-price-feed" == "💰orm-price-feed") ──
const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
function channelNamed(g: Guild, want: string | undefined): TextChannel | null {
  if (!want) return null;
  const ch = g.channels.cache.find((c) => c.type === ChannelType.GuildText && (c.id === want || norm(c.name) === norm(want)));
  return (ch as TextChannel) ?? null;
}
const PRICE_CH = env("PRICE_CHANNEL", "$orm-price-feed");
const INVITES_CH = env("INVITES_CHANNEL", "invites");
const LEADERBOARD_CH = env("LEADERBOARD_CHANNEL", "events");
let invitesChannel: TextChannel | null = null;
let lastFetch = 0;
/** Re-find any channel not found yet (e.g. after the bot is given a role that can see it). */
function resolveChannels() {
  const g = client.guilds.cache.first();
  if (g && (!lbChannel || !invitesChannel || !priceChannel) && Date.now() - lastFetch > 240_000) { lastFetch = Date.now(); g.channels.fetch().catch(() => null); }
  if (!g) return;
  lbChannel ??= channelNamed(g, LEADERBOARD_CH);
  priceChannel ??= channelNamed(g, PRICE_CH);
  invitesChannel ??= channelNamed(g, INVITES_CH);
}

// ── staff can't win: owner, moderator-level permissions, or a staff-like role name ──
const STAFF_ROLE = new RegExp(env("STAFF_ROLE_PATTERN", "staff|mod|admin|team|founder|dev|owner|support|helper"), "i");
function staffIds(): Set<string> {
  const g = client.guilds.cache.first();
  const out = new Set<string>();
  if (!g) return out;
  out.add(g.ownerId);
  for (const m of g.members.cache.values()) {
    if (m.user.bot) continue;
    const p = m.permissions;
    if (p.has(PermissionFlagsBits.Administrator) || p.has(PermissionFlagsBits.ManageGuild) || p.has(PermissionFlagsBits.ManageMessages) || p.has(PermissionFlagsBits.KickMembers)
      || m.roles.cache.some((r) => STAFF_ROLE.test(r.name))) out.add(m.id);
  }
  return out;
}

// ── leaderboard ──
let lbChannel: TextChannel | null = null;
const findLeaderboardChannel = (g: Guild) => channelNamed(g, LEADERBOARD_CH);

// ── live verification: every count is checked against the server's real member list, fetched from Discord ──
let lastFullFetch = 0;
let liveMemo: { at: number; members: Set<string>; names: Map<string, string> } | null = null;
async function liveMembers(force = false) {
  const g = client.guilds.cache.get(HOME_GUILD ?? "") ?? client.guilds.cache.first();
  if (!g) return null;
  if (!force && liveMemo && Date.now() - liveMemo.at < 2 * 60_000) return liveMemo;
  // full list over the gateway (at most every 10 min — Discord rate-limits it); in between, the member cache,
  // which Discord keeps current through join/leave events
  let all = g.members.cache;
  if (force || !lastFullFetch || Date.now() - lastFullFetch > 10 * 60_000) {
    const fetched = await g.members.fetch().catch((e) => (console.error("member fetch", e.message), null));
    if (fetched) { all = fetched; lastFullFetch = Date.now(); }
    else if (!lastFullFetch) return null; // never verified yet → don't rank on unverified data
  }
  const members = new Set<string>(), names = new Map<string, string>();
  for (const m of all.values()) if (!m.user.bot) { members.add(m.id); names.set(m.id, m.displayName); }
  // anyone the bot missed leaving (restart, outage) is marked as left now
  let changed = false;
  for (const j of Object.values(state.joins)) if (j.leftAt === undefined && !members.has(j.member)) { j.leftAt = Date.now(); changed = true; }
  if (changed) save();
  liveMemo = { at: Date.now(), members, names };
  return liveMemo;
}
async function liveFacts(): Promise<Live & { names: Map<string, string> }> {
  const lm = await liveMembers();
  if (!lm) throw new Error("member list not verified yet — leaderboard left unchanged");
  const { bulk, byInviter } = bulkRecruits(state, EV);
  for (const [inv, ms] of byInviter)
    await alert(`bulk:${inv}:${ms.length}`, "Recruitment: batch of bulk-made accounts (not counted)", [
      `<@${inv}> — ${ms.length} recruit(s) whose Discord accounts were all created within days of each other: ${ms.slice(0, 15).map((m) => `<@${m}>`).join(" ")}${ms.length > 15 ? " …" : ""}`,
      "They don't count toward the leaderboard. /flag-alt anyone you're sure about.",
    ]);
  await blockBulkClaims(bulk).catch((e) => console.error("bulk block", e.message));
  return { members: lm.members, bulk, names: lm.names };
}

/** Bulk-made accounts are out of every payout: their claims are closed and their wallets go on the airdrop
 *  site's block list (the daily airdrop and the batch sender both refuse blocked wallets). */
async function blockBulkClaims(bulk: Set<string>) {
  const hit = Object.values(state.claims).filter((c) => bulk.has(c.user) && !state.blockedSynced?.includes(c.wallet));
  if (!hit.length) return;
  const done: string[] = [];
  for (const c of hit) {
    if (c.status !== "paid") c.status = "closed";
    if (ADMIN) {
      const r = await fetch(`${SITE}/api/airdrop/wallets`, { method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify({ wallet: c.wallet, blocked: true }), signal: AbortSignal.timeout(15_000) }).catch(() => null);
      if (!r?.ok) continue; // retried next refresh
    }
    done.push(c.wallet);
  }
  state.blockedSynced = [...(state.blockedSynced ?? []), ...done];
  audit = null; // refresh the cached block list
  save();
  if (done.length) await alert(`bulkblock:${state.blockedSynced.length}`, "Bulk-made accounts blocked from all payouts", [
    `${done.length} claim wallet(s) from bulk-made accounts were closed and added to the airdrop block list (daily airdrop + batch sender).`,
    "If one is a mistake, it can be unblocked through the airdrop admin API.",
  ]);
}
const esc = (t: string) => t.replace(/([*_`~|>\\])/g, "\\$1").slice(0, 32);

async function leaderboardEmbed(final = false) {
  const live = await liveFacts();
  const rows = leaderboard(state, EV, 10, staffIds(), live);
  const medal = (i: number) => ["🥇", "🥈", "🥉"][i] ?? `**${i + 1}.**`;
  const left = EV.end - Date.now();
  const e = new EmbedBuilder()
    .setColor(0xe2b34a)
    .setTitle(final ? "🏆 Recruitment Event — FINAL RESULTS" : "🏆 Recruitment Event — Top 10 Inviters")
    .setDescription(
      (rows.length ? rows.map((r, i) => `${medal(i)} **${esc(live.names.get(r.inviter) ?? "member")}** (<@${r.inviter}>) — **${r.valid}** invite${r.valid === 1 ? "" : "s"}${r.notCounted ? ` *(+${r.notCounted} not counted)*` : ""}`).join("\n") : "*No valid invites yet — be the first!*") +
      `\n\n🎁 **Top 10 win ${PRIZE} each** — enough for a pair of eggs.` +
      (final ? "\n\nCongratulations! Prizes are sent after a final review for alts." : `\n⏳ Ends <t:${Math.floor(EV.end / 1000)}:F> (<t:${Math.floor(EV.end / 1000)}:R>)`),
    )
    .setFooter({ text: "Counted: members verified in the server right now, accounts 7+ days old, not alts or bulk-made accounts. Staff & team can't win. Updates every 5 min." });
  if (!final && left <= 0) e.setFooter({ text: "Event ended — final results being posted." });
  return e;
}

async function refreshLeaderboard() {
  resolveChannels();
  if (!lbChannel) return;
  const final = Date.now() >= EV.end;
  if (final && state.finalPosted) return;
  const embed = await leaderboardEmbed(final);
  if (final) {
    await lbChannel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    state.finalPosted = true;
    save();
    await alert("final", "Recruitment event ended", leaderboard(state, EV, 10, staffIds(), await liveFacts()).map((r, i) => `${i + 1}. <@${r.inviter}> — ${r.valid}`));
    return;
  }
  try {
    if (state.leaderboardMessageId) {
      const msg = await lbChannel.messages.fetch(state.leaderboardMessageId);
      await msg.edit({ embeds: [embed], allowedMentions: { parse: [] } });
      return;
    }
  } catch { /* message deleted — post a new one */ }
  const msg = await lbChannel.send({ embeds: [embed], allowedMentions: { parse: [] } });
  state.leaderboardMessageId = msg.id;
  save();
}

// ── auto-close: post the reason and lock the ticket (nothing is deleted; /reopen-ticket undoes it) ──
async function closeTicket(m: Message, reason: string) {
  if (!AUTO_CLOSE) return;
  const ch: any = m.channel;
  const key = `closed:${ch.id}`;
  if (state.alerted[key]) return;
  try {
    await ch.send({
      embeds: [new EmbedBuilder().setColor(0xc0392b).setTitle("This $ORM claim was closed")
        .setDescription(`${reason}\n\nOne claim per person. If you think this is a mistake, contact a moderator — they can reopen it.`)],
      allowedMentions: { parse: [] },
    });
    if (ch.isThread?.()) { await ch.setLocked(true); await ch.setArchived(true); }
    else await ch.permissionOverwrites.edit(m.author.id, { SendMessages: false });
    state.alerted[key] = Date.now();
    const c = state.claims[m.author.id];
    if (c && c.thread === ch.id) c.status = "closed";
    save();
    await alert(`closedalert:${ch.id}`, "Ticket auto-closed", [`<@${m.author.id}> — ${reason}`, m.url]);
  } catch (e) {
    await alert(`closefail:${ch.id}`, "Ticket should be closed but the bot lacks permission", [`<@${m.author.id}> — ${reason}`, m.url, `(${(e as Error).message})`]);
  }
}

// ── $ORM live price feed: one embed in the tracker channel, edited every minute ──
const MINT = env("ORM_MINT", "KE2Yu2gjNPRh5637F1KicXZZD8wm49a38CYtKErVSNN");
let priceChannel: TextChannel | null = null;
const findPriceChannel = (g: Guild) => channelNamed(g, PRICE_CH);
async function refreshPrice() {
  resolveChannels();
  if (!priceChannel) return;
  const q = await fetchQuote(MINT).catch(() => null);
  if (!q) return; // keep the last good message rather than showing an error
  const ms = milestone(q.marketCap);
  const up = (q.change.h24 ?? 0) >= 0;
  const e = new EmbedBuilder()
    .setColor(up ? 0x5fd07a : 0xe57373)
    .setTitle(`$ORM  ${fmtPrice(q.priceUsd)}`)
    .setURL(q.url)
    .setDescription(`**${fmtPrice(q.priceSol, "")} SOL** · ${q.dex === "pumpfun" ? "Pump.fun bonding curve" : q.dex}`)
    .addFields(
      { name: "1h", value: fmtPct(q.change.h1), inline: true },
      { name: "6h", value: fmtPct(q.change.h6), inline: true },
      { name: "24h", value: fmtPct(q.change.h24), inline: true },
      { name: "Market cap", value: fmtUsd(q.marketCap), inline: true },
      { name: "24h volume", value: fmtUsd(q.volume24h), inline: true },
      { name: "24h trades", value: `🟢 ${q.buys24h} buys · 🔴 ${q.sells24h} sells`, inline: true },
      ...(q.liquidityUsd ? [{ name: "Liquidity", value: fmtUsd(q.liquidityUsd), inline: true }] : []),
      ms.next
        ? { name: `Next milestone: ${fmtUsd(ms.next.mc)} MC — ${ms.next.label}`, value: `\`${ms.bar}\` ${ms.pct.toFixed(1)}%` }
        : { name: "Milestones", value: "All Alpha milestones reached! 🎉" },
      { name: "Links", value: `[Chart](${q.url}) · [Pump.fun](https://pump.fun/coin/${MINT}) · [Eggs](https://ormythia.fun) · [Daily airdrop](https://airdrop.ormythia.fun)` },
    )
    .setFooter({ text: `Contract ${MINT} · updates every minute` })
    .setTimestamp(new Date());
  try {
    if (state.priceMessageId) {
      const msg = await priceChannel.messages.fetch(state.priceMessageId);
      await msg.edit({ embeds: [e] });
      return;
    }
  } catch { /* deleted — post again */ }
  const msg = await priceChannel.send({ embeds: [e] });
  state.priceMessageId = msg.id;
  save();
}

// ── one-click claims: a button → a wallet pop-up → instant check, private reply (no tickets) ──
const CLAIM_CH = env("CLAIM_CHANNEL", "1k-orm-requests");
const claimPanel = () => ({
  embeds: [new EmbedBuilder().setColor(0xe2b34a).setTitle(`💰 Claim ${CLAIM_AMOUNT.toLocaleString()} $ORM`)
    .setDescription(`Click the button and paste your **Solana wallet address** — that's it.\n\n• One claim per person: one wallet, one Discord account\n• Your Discord account must be at least 7 days old\n• Claims are checked automatically and paid in batches by the team`)
    .setFooter({ text: "Only you see your reply. Never share your seed phrase — we only need your public address." })],
  components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId("orm_claim").setStyle(ButtonStyle.Success).setLabel(`Claim ${CLAIM_AMOUNT.toLocaleString()} $ORM`).setEmoji("💰"))],
});

async function onClaimButton(i: any) {
  const c = state.claims[i.user.id];
  if (c) return i.reply({ content: c.status === "closed" ? "Your claim was closed — contact a moderator if this is a mistake." : `You already claimed with \`${short(c.wallet)}\` (${c.status === "compiled" ? "queued for payment" : "pending review"}). One claim per person.`, flags: 64 });
  const modal = new ModalBuilder().setCustomId("orm_claim_modal").setTitle(`Claim ${CLAIM_AMOUNT.toLocaleString()} $ORM`).addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder().setCustomId("wallet").setLabel("Your Solana wallet address").setStyle(TextInputStyle.Short).setMinLength(32).setMaxLength(44).setRequired(true).setPlaceholder("e.g. 7xKX…9fQ (public address only)")),
  );
  return i.showModal(modal);
}

// on-chain payouts, refreshed in the background every 5 minutes (a claim reply can't wait for the ~30s scan)
let paidMemo: Map<string, number> | null = null;
const refreshPaid = () => paidOnChain(MINT, PAID_FILE).then((m) => { paidMemo = m; }, (e) => console.error("paid scan", e));
setInterval(refreshPaid, 5 * 60_000);
refreshPaid();

/** The one set of claim rules, shared by the claim button and the ticket import. Records the claim and alerts on problems. */
async function evaluateClaim(userId: string, accountCreatedAt: number, w: string, src: { thread: string; link: string; label: string }) {
  const now = Date.now();
  const existing = state.claims[userId];
  if (existing) return { ok: false as const, reason: existing.wallet === w ? "already claimed" : `already claimed with ${short(existing.wallet)}`, recorded: false };
  const record = (status: "pending" | "closed") => { state.claims[userId] = { user: userId, wallet: w, thread: src.thread, link: src.link, at: now, accountCreatedAt, status }; save(); };
  const where = src.link ? ` · ${src.link}` : "";
  if (state.alts.includes(userId)) { record("closed"); await alert(`claimalt:${userId}`, "Claim refused: flagged alt", [`<@${userId}> — \`${short(w)}\` (${src.label})${where}`]); return { ok: false as const, reason: "flagged alt", recorded: true }; }
  const ageDays = Math.floor((now - accountCreatedAt) / DAY_MS);
  if (now - accountCreatedAt < 7 * DAY_MS) { record("closed"); await alert(`claimnew:${userId}`, "Claim refused: brand-new Discord account", [`<@${userId}> — account ${ageDays} day(s) old, wallet \`${short(w)}\` (${src.label})${where}`]); return { ok: false as const, reason: `account ${ageDays} day(s) old`, recorded: true }; }
  const other = Object.values(state.claims).find((c) => c.wallet === w && c.user !== userId);
  const flags = recordTicketWallet(state, userId, w, src.link || src.label, now, accountCreatedAt);
  if (other) { record("closed"); await alert(`claimshared:${w}`, "Claim refused: wallet already claimed by another member", [`<@${userId}> tried \`${short(w)}\`, first claimed by <@${other.user}> (${src.label})${where}`]); return { ok: false as const, reason: "wallet already claimed by another member", recorded: true }; }
  if (bulkRecruits(state, EV).bulk.has(userId)) {
    record("closed");
    await blockBulkClaims(bulkRecruits(state, EV).bulk).catch((e) => console.error("bulk block", e.message));
    return { ok: false as const, reason: "flagged alt", recorded: true };
  }
  const pc = paidMemo;
  if (pc?.has(w)) { record("closed"); await alert(`claimpaid:${w}`, "Claim refused: wallet was already paid", [`<@${userId}> — \`${short(w)}\` already received ${pc.get(w)!.toLocaleString()} $ORM (${src.label})${where}`]); return { ok: false as const, reason: "wallet already paid", recorded: true }; }
  const a = await auditInfo();
  if (a?.blocked.has(w)) { record("closed"); await alert(`claimblocked:${w}`, "Claim refused: wallet blocked by the airdrop audit", [`<@${userId}> — \`${short(w)}\` (${src.label})${where}`]); return { ok: false as const, reason: "wallet blocked by anti-farming audit", recorded: true }; }
  record("pending");
  if ((a?.linked.get(w)?.length ?? 0) > 0) await alert(`claimlinked:${w}`, "Claim needs review: wallet linked to other wallets", [`<@${userId}> — \`${short(w)}\` (shows under "Needs review" in /compile-claims)${where}`]);
  for (const f of flags) if (f.kind === "multi-wallet") await alert(`multi:${f.user}:${f.wallets.length}`, "Claim: member has used several wallets", [`<@${f.user}> — ${f.wallets.map(short).join(", ")}`]);
  return { ok: true as const, reason: "", recorded: true };
}

async function onClaimModal(i: any) {
  const raw = String(i.fields.getTextInputValue("wallet") ?? "").trim();
  const w = walletsIn(raw)[0];
  const say = (content: string) => i.reply({ content, flags: 64, allowedMentions: { parse: [] } });
  if (!w || w !== raw) return say("That doesn't look like a Solana wallet address. Copy the public address from your wallet (Phantom, Solflare…) and try again.");
  const r = await evaluateClaim(i.user.id, i.user.createdTimestamp, w, { thread: "", link: "", label: "claim button" });
  if (r.ok) return say(`✅ Claim recorded: **${CLAIM_AMOUNT.toLocaleString()} $ORM** to \`${short(w)}\`. The team pays claims in batches — you'll see it in your wallet once your batch is sent.`);
  const msg: Record<string, string> = {
    "flagged alt": "Sorry, this account isn't eligible to claim.",
    "wallet already claimed by another member": "This wallet has already been used for a claim by another member. One claim per person.",
    "wallet blocked by anti-farming audit": "This wallet isn't eligible (flagged by the anti-farming checks).",
    "wallet already paid": "This wallet has already received its $ORM. One claim per person.",
  };
  return say(msg[r.reason] ?? (r.reason.startsWith("account") ? `Discord accounts must be at least 7 days old to claim (yours: ${r.reason.replace("account ", "")}).` : `You've ${r.reason}. One claim per person.`));
}

/** Discord account creation time, from the user id (snowflake) — no API call needed. */
const createdAt = (id: string) => Number((BigInt(id) >> 22n) + 1420070400000n);

/** Imports claims from BuildMyDc "New Application" cards (Created by + Wallet Address) in claim threads. Silent: posts nothing in threads. */
async function importTicketClaims(g: Guild) {
  const parents = g.channels.cache.filter((c) => c.type === ChannelType.GuildText && norm(c.name).includes(norm(CLAIM_CH)));
  const threads: any[] = [...(await g.channels.fetchActiveThreads()).threads.values()];
  for (const p of parents.values()) {
    let before: string | undefined;
    for (let page = 0; page < 10; page++) {
      const arch = await (p as TextChannel).threads.fetchArchived({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
      if (!arch?.threads.size) break;
      threads.push(...arch.threads.values());
      if (!arch.hasMore) break;
      before = arch.threads.last()?.id;
    }
  }
  const out = { threads: 0, imported: 0, refused: [] as string[], skipped: 0, noCard: 0 };
  for (const t of threads) {
    if (!claimThread(t)) continue;
    out.threads++;
    const msgs = await t.messages.fetch({ limit: 50 }).catch(() => null);
    const card = msgs && [...msgs.values()].map((m: Message) => m.embeds.find((e) => e.fields.some((f) => /wallet/i.test(f.name)))).find(Boolean);
    const userId = card?.fields.find((f: { name: string; value: string }) => /created by|user|member/i.test(f.name))?.value.match(/\d{17,20}/)?.[0];
    const w = card ? walletsIn(card.fields.find((f: { name: string; value: string }) => /wallet/i.test(f.name))!.value)[0] : undefined;
    if (!card || !userId || !w) { out.noCard++; continue; }
    const link = `https://discord.com/channels/${g.id}/${t.id}`;
    if (!(await g.members.fetch(userId).catch(() => null))) { out.refused.push(`<@${userId}> \`${short(w)}\` — not in the server`); continue; }
    const r = await evaluateClaim(userId, createdAt(userId), w, { thread: t.id, link, label: "ticket import" });
    if (r.ok) out.imported++;
    else if (!r.recorded) out.skipped++;
    else out.refused.push(`<@${userId}> \`${short(w)}\` — ${r.reason}`);
  }
  return out;
}

async function postClaimPanel(g: Guild) {
  const ch = channelNamed(g, CLAIM_CH);
  if (!ch) return null;
  const pinned = await ch.messages.fetch({ limit: 20 }).catch(() => null);
  const mine = pinned?.find((m) => m.author.id === client.user?.id && m.components.length > 0);
  if (mine) await mine.edit(claimPanel());
  else await ch.send(claimPanel());
  return ch;
}

// ── ticket scanner ──
function ticketLike(m: Message) {
  const ch: any = m.channel;
  return isTicketChannel(ch.name ?? "") || (ch.isThread?.() && (isTicketChannel(ch.parent?.name ?? "") || isClaimThread(ch.name ?? "", ch.parent?.name ?? "")));
}
const claimThread = (ch: any) => !!ch?.isThread?.() && isClaimThread(ch.name ?? "", ch.parent?.name ?? "");

/** Ask a claim thread for the wallet (once per thread). */
async function promptThread(t: any) {
  if (state.prompted.includes(t.id) || Object.values(state.claims).some((c) => c.thread === t.id)) return false;
  await t.send({ embeds: [PROMPT()], allowedMentions: { parse: [] } });
  state.prompted.push(t.id);
  save();
  return true;
}
async function scanMessage(m: Message, live = true) {
  if (m.author.bot || !m.guild || !ticketLike(m)) return;
  const wallets = walletsIn(m.content);
  if (!wallets.length) return;
  const a = await auditInfo();
  if (live && state.alts.includes(m.author.id)) return closeTicket(m, "This account is flagged as an alt.");
  for (const w of wallets) {
    const flags: Flag[] = recordTicketWallet(state, m.author.id, w, m.url, m.createdTimestamp, m.author.createdTimestamp);
    save();
    for (const f of flags) {
      if (f.kind === "wallet-shared") {
        await alert(`shared:${w}:${f.users.length}`, "Ticket: same wallet used by different members", [`wallet \`${short(w)}\` posted by ${f.users.map((u) => `<@${u}>`).join(", ")}`, m.url]);
        if (live && f.users[0] !== m.author.id) await closeTicket(m, `This wallet (\`${short(w)}\`) was already submitted by another member.`);
      }
      if (f.kind === "multi-wallet")
        await alert(`multi:${f.user}:${f.wallets.length}`, "Ticket: one member posted several wallets", [`<@${f.user}> — ${f.wallets.map(short).map((x) => `\`${x}\``).join(", ")}`, m.url]);
      if (f.kind === "new-account" && live) {
        await alert(`newticket:${f.user}`, "Ticket: brand-new Discord account", [`<@${f.user}> — account ${f.ageDays} day(s) old, wallet \`${short(w)}\``, m.url]);
        await closeTicket(m, `Discord accounts must be at least 7 days old to claim (this one is ${f.ageDays} day(s) old).`);
      }
    }
    if (a?.blocked.has(w)) {
      await alert(`blocked:${w}`, "Ticket: wallet is BLOCKED by the airdrop audit", [`<@${m.author.id}> — \`${short(w)}\``, m.url]);
      if (live) await closeTicket(m, "This wallet is not eligible (flagged by the anti-farming audit).");
    }
    const linked = a?.linked.get(w) ?? [];
    if (linked.length) await alert(`linked:${w}`, "Ticket: wallet linked to other wallets (shared network/device)", [`<@${m.author.id}> — \`${short(w)}\` linked to ${linked.length} other wallet(s)`, m.url]);
  }
  // claim threads: record the member's claim (first wallet) and confirm, unless the ticket was just closed
  const ch: any = m.channel;
  if (!live || !claimThread(ch) || state.alerted[`closed:${ch.id}`]) return;
  const existing = state.claims[m.author.id];
  if (existing && existing.wallet !== wallets[0]) {
    await m.reply({ content: `You already registered \`${short(existing.wallet)}\` for your claim — one wallet per person. Ask a moderator if it needs changing.`, allowedMentions: { parse: [] } });
    return;
  }
  if (!existing) {
    state.claims[m.author.id] = { user: m.author.id, wallet: wallets[0], thread: ch.id, link: m.url, at: m.createdTimestamp, accountCreatedAt: m.author.createdTimestamp, status: "pending" };
    save();
    await m.reply({ content: `✅ Wallet \`${short(wallets[0])}\` recorded for your ${CLAIM_AMOUNT.toLocaleString()} $ORM claim. The team pays claims in batches after review.`, allowedMentions: { parse: [] } });
  }
}

// ── slash commands (server managers only) ──
const commands = [
  new SlashCommandBuilder().setName("leaderboard").setDescription("Refresh the recruitment leaderboard now"),
  new SlashCommandBuilder().setName("invites").setDescription("Show who a member invited and which count").addUserOption((o) => o.setName("member").setDescription("Inviter").setRequired(true)),
  new SlashCommandBuilder().setName("flag-alt").setDescription("Mark a member as an alt (their joins and invites never count)").addUserOption((o) => o.setName("member").setDescription("Member").setRequired(true)),
  new SlashCommandBuilder().setName("unflag-alt").setDescription("Remove an alt flag").addUserOption((o) => o.setName("member").setDescription("Member").setRequired(true)),
  new SlashCommandBuilder().setName("wallet-check").setDescription("Who posted this wallet in tickets, and is it flagged?").addStringOption((o) => o.setName("wallet").setDescription("Solana address").setRequired(true)),
  new SlashCommandBuilder().setName("reopen-ticket").setDescription("Reopen a ticket the bot closed (run inside it)").addUserOption((o) => o.setName("member").setDescription("The ticket's member").setRequired(true)),
  new SlashCommandBuilder().setName("import-ticket-claims").setDescription("Add wallets from the old claim tickets' application cards to the claims list (silent)"),
  new SlashCommandBuilder().setName("post-claim-panel").setDescription("Post (or refresh) the one-click Claim $ORM button in the claims channel"),
  new SlashCommandBuilder().setName("prompt-claims").setDescription("Ask every open claim thread without a wallet to post one"),
  new SlashCommandBuilder().setName("compile-claims").setDescription("Build the payout CSV (wallet, amount) for the batch sender")
    .addIntegerOption((o) => o.setName("amount").setDescription("$ORM per wallet (default 1000)").setMinValue(1))
    .addBooleanOption((o) => o.setName("include_compiled").setDescription("Also include claims already exported before (re-export)")),
  new SlashCommandBuilder().setName("scan-tickets").setDescription("Scan existing ticket channels/threads for wallets (last 100 messages each)"),
].map((c) => c.setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild).setDMPermission(false).toJSON());

async function onCommand(i: ChatInputCommandInteraction) {
  const reply = (content: string) => i.reply({ content: content.slice(0, 1900), flags: 64, allowedMentions: { parse: [] } });
  switch (i.commandName) {
    case "leaderboard": await refreshLeaderboard(); return reply(lbChannel ? `Leaderboard refreshed in <#${lbChannel.id}>.` : "No invite-leaderboard channel found.");
    case "invites": {
      const u = i.options.getUser("member", true);
      const live = await liveFacts();
      const mine = Object.values(state.joins).filter((j) => j.inviter === u.id);
      if (!mine.length) return reply(`<@${u.id}> hasn't invited anyone (since the bot started tracking).`);
      return reply(`<@${u.id}> invited ${mine.length}:\n` + mine.map((j) => `• <@${j.member}> — ${verdict(j, state, EV, live)}`).join("\n"));
    }
    case "flag-alt": case "unflag-alt": {
      const u = i.options.getUser("member", true);
      state.alts = i.commandName === "flag-alt" ? [...new Set([...state.alts, u.id])] : state.alts.filter((x) => x !== u.id);
      save();
      await refreshLeaderboard();
      return reply(`${i.commandName === "flag-alt" ? "Flagged" : "Unflagged"} <@${u.id}>${i.commandName === "flag-alt" ? " — their joins and invites no longer count." : "."}`);
    }
    case "wallet-check": {
      const w = i.options.getString("wallet", true).trim();
      const rec = state.wallets[w];
      const a = await auditInfo();
      return reply([
        `Wallet \`${w}\``,
        rec ? `Posted in tickets by ${rec.users.map((u) => `<@${u}>`).join(", ")}${rec.links[0] ? `\nFirst: ${rec.links[0]}` : ""}` : "Not seen in tickets.",
        a ? (a.blocked.has(w) ? "⛔ Blocked by the airdrop audit." : (a.linked.get(w)?.length ? `⚠️ Linked to ${a.linked.get(w)!.length} other wallet(s) on the airdrop site.` : "Airdrop audit: no flags.")) : "Airdrop audit: not configured.",
      ].join("\n"));
    }
    case "reopen-ticket": {
      const u = i.options.getUser("member", true);
      const ch: any = i.channel;
      if (ch?.isThread?.()) { await ch.setArchived(false); await ch.setLocked(false); }
      else await ch?.permissionOverwrites?.edit(u.id, { SendMessages: null });
      delete state.alerted[`closed:${ch?.id}`];
      save();
      return reply(`Reopened for <@${u.id}>.`);
    }
    case "import-ticket-claims": {
      await i.deferReply({ flags: 64 });
      const r = await importTicketClaims(i.guild!);
      return i.editReply({ content: [
        `Checked ${r.threads} claim ticket(s): **${r.imported} imported** as pending claims, ${r.refused.length} refused, ${r.skipped} already claimed, ${r.noCard} without an application card.`,
        r.refused.length ? `\nRefused:\n${r.refused.slice(0, 20).join("\n")}${r.refused.length > 20 ? `\n…and ${r.refused.length - 20} more` : ""}` : "",
        "\nRun /compile-claims to build the payout CSV.",
      ].join("\n").slice(0, 1900), allowedMentions: { parse: [] } });
    }
    case "post-claim-panel": {
      const ch = await postClaimPanel(i.guild!);
      return reply(ch ? `Claim button posted in <#${ch.id}>.` : `Couldn't find the claims channel (${CLAIM_CH}).`);
    }
    case "prompt-claims": {
      await i.deferReply({ flags: 64 });
      const threads = await i.guild!.channels.fetchActiveThreads();
      let n = 0;
      for (const t of threads.threads.values()) if (claimThread(t) && (await promptThread(t).catch(() => false))) n++;
      return i.editReply(`Asked ${n} open claim thread(s) for a wallet.`);
    }
    case "compile-claims": {
      await i.deferReply({ flags: 64 });
      const amount = i.options.getInteger("amount") ?? CLAIM_AMOUNT;
      const includeCompiled = i.options.getBoolean("include_compiled") ?? false;
      const a = await auditInfo();
      let paid: Map<string, number>;
      try { paid = await paidOnChain(MINT, PAID_FILE); paidMemo = paid; } catch (e) { return i.editReply(`⚠️ Couldn't read past payouts on-chain (${String((e as Error).message).slice(0, 80)}), so no list was built — nobody gets paid twice. Try again in a minute.`); }
      const lm = await liveMembers(true);
      if (!lm) return i.editReply("⚠️ Couldn't load the server's member list, so no list was built. Try again in a minute.");
      const r = compileClaims(state, amount, { blocked: a?.blocked ?? new Set(), linked: a?.linked ?? new Map(), staff: staffIds(), paid, members: lm.members, bulk: bulkRecruits(state, EV).bulk, includeCompiled });
      for (const c of r.nowPaid) { c.status = "paid"; c.paidAt = Date.now(); }
      if (!includeCompiled) for (const c of r.pay) { c.status = "compiled"; c.compiledAt = Date.now(); }
      save();
      const files = r.pay.length ? [new AttachmentBuilder(Buffer.from(r.csv), { name: `orm-claims-${new Date().toISOString().slice(0, 10)}.csv` })] : [];
      const review = r.review.slice(0, 25).map((x) => `• <@${x.claim.user}> \`${short(x.claim.wallet)}\` — ${x.problems.join(", ")} (${x.claim.link})`).join("\n");
      return i.editReply({
        content: [
          `Checked on-chain: ${paid.size} wallet(s) already received $ORM from the payout wallet — never listed again${r.nowPaid.length ? ` (${r.nowPaid.length} claim(s) marked paid now)` : ""}.`,
          `**${r.pay.length} wallet(s) × ${amount.toLocaleString()} $ORM = ${r.total.toLocaleString()} $ORM**${r.pay.length ? " — upload the CSV at https://airdrop.ormythia.fun/batch" : " — nothing new to pay."}`,
          includeCompiled ? "(re-export: claims were not re-marked)" : r.pay.length ? "These claims are now marked as exported, so they won't appear in the next compile." : "",
          r.review.length ? `\n**Needs review (not included): ${r.review.length}**\n${review}${r.review.length > 25 ? `\n…and ${r.review.length - 25} more` : ""}` : "",
        ].filter(Boolean).join("\n").slice(0, 1900),
        files, allowedMentions: { parse: [] },
      });
    }
    case "scan-tickets": {
      await i.deferReply({ flags: 64 });
      let channels = 0, found = 0;
      const g = i.guild!;
      const targets: any[] = [...g.channels.cache.filter((c: any) => c.isTextBased?.() && isTicketChannel(c.name ?? "")).values()];
      const threads = await g.channels.fetchActiveThreads().catch(() => null);
      threads?.threads.forEach((t) => { if (isTicketChannel(t.name) || isTicketChannel(t.parent?.name ?? "")) targets.push(t); });
      for (const ch of targets) {
        const msgs = await ch.messages?.fetch({ limit: 100 }).catch(() => null);
        if (!msgs) continue;
        channels++;
        for (const m of [...msgs.values()].reverse()) { const before = Object.keys(state.wallets).length; await scanMessage(m, false); found += Object.keys(state.wallets).length - before; }
      }
      return i.editReply(`Scanned ${channels} ticket channel(s)/thread(s); ${found} new wallet(s) recorded. Flags went to the alert webhook.`);
    }
  }
}

// ── wiring ──
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildInvites, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });

async function setupGuild(g: Guild) {
  await snapshotInvites(g);
  await g.commands.set(commands).catch((e) => console.error("commands", e.message));
  // anyone who left while the bot was offline
  const members = await g.members.fetch().catch(() => null);
  if (members) lastFullFetch = Date.now(); // counts as the verified full member list
  if (members) for (const j of Object.values(state.joins)) if (j.leftAt === undefined && !members.has(j.member)) j.leftAt = Date.now();
  lbChannel ??= findLeaderboardChannel(g);
  priceChannel ??= findPriceChannel(g);
  invitesChannel ??= channelNamed(g, INVITES_CH);
  save();
}

client.on(Events.GuildCreate, async (g) => {
  if (HOME_GUILD && g.id !== HOME_GUILD) { console.log(`left foreign server ${g.id}`); await g.leave().catch(() => {}); return; }
  console.log(`joined server ${g.name}`);
  await setupGuild(g);
  { const st = staffIds(); const raw = leaderboard(state, EV, 3); console.log(`staff excluded from rankings: ${st.size}; current top raw inviters: ${raw.map((r) => `${r.inviter.slice(-4)}=${r.valid}${st.has(r.inviter) ? " (staff)" : ""}`).join(", ") || "none"}`); }
  console.log(`channels — leaderboard: ${lbChannel ? "#" + lbChannel.name : `MISSING (${LEADERBOARD_CH})`}, price: ${priceChannel ? "#" + priceChannel.name : `MISSING (${PRICE_CH})`}, invites: ${invitesChannel ? "#" + invitesChannel.name : `MISSING (${INVITES_CH})`}`);
  await refreshLeaderboard().catch((e) => console.error("leaderboard", e.message));
  await refreshPrice().catch((e) => console.error("price", e.message));
});

client.once(Events.ClientReady, async (c) => {
  console.log(`logged in as ${c.user.tag} in ${c.guilds.cache.size} server(s)`);
  HOME_GUILD ??= c.guilds.cache.first()?.id ?? null;
  for (const g of c.guilds.cache.values()) if (g.id !== HOME_GUILD) { console.log(`left foreign server ${g.id}`); await g.leave().catch(() => {}); }
  for (const g of c.guilds.cache.filter((g) => g.id === HOME_GUILD).values()) {
    await setupGuild(g);
    const ch = await postClaimPanel(g).catch((e) => (console.error("claim panel", e.message), null));
    console.log(ch ? `claim button live in #${ch.name}` : `claims channel not found (${CLAIM_CH})`);
    if (process.env.IMPORT_TICKETS_ON_START !== "off") {
      const r = await importTicketClaims(g).catch((e) => (console.error("import", e.message), null));
      if (r) console.log(`ticket import: ${r.threads} threads, ${r.imported} imported, ${r.refused.length} refused, ${r.skipped} already claimed, ${r.noCard} without a card${r.refused.length ? " | refused: " + r.refused.map((x) => x.replace(/<@(\d+)>/, (_m, id) => id.slice(-4))).join("; ") : ""}`);
    }
  }
  { const st = staffIds(); const raw = leaderboard(state, EV, 3); console.log(`staff excluded from rankings: ${st.size}; current top raw inviters: ${raw.map((r) => `${r.inviter.slice(-4)}=${r.valid}${st.has(r.inviter) ? " (staff)" : ""}`).join(", ") || "none"}`); }
  console.log(`channels — leaderboard: ${lbChannel ? "#" + lbChannel.name : `MISSING (${LEADERBOARD_CH})`}, price: ${priceChannel ? "#" + priceChannel.name : `MISSING (${PRICE_CH})`}, invites: ${invitesChannel ? "#" + invitesChannel.name : `MISSING (${INVITES_CH})`}`);
  await refreshLeaderboard().catch((e) => console.error("leaderboard", e.message));
  setInterval(() => refreshLeaderboard().catch((e) => console.error("leaderboard", e.message)), 5 * 60_000);
  await refreshPrice().catch((e) => console.error("price", e.message));
  setInterval(() => refreshPrice().catch((e) => console.error("price", e.message)), 60_000);
});
client.on(Events.InviteCreate, (i) => { const m = inviteUses.get(i.guild!.id); m?.set(i.code, { uses: i.uses ?? 0, inviter: i.inviter?.id ?? null }); });
client.on(Events.InviteDelete, (i) => { setTimeout(() => inviteUses.get(i.guild!.id)?.delete(i.code), 3000); });
client.on(Events.GuildMemberAdd, (m) => { onJoin(m).catch((e) => console.error("join", e)); });
client.on(Events.GuildMemberRemove, onLeave);
client.on(Events.GuildMemberUpdate, (_o, n) => {
  if (n.id !== client.user?.id) return; // the bot's own roles changed: re-fetch real channel names, then post
  setTimeout(async () => {
    await n.guild.channels.fetch().catch(() => null);
    resolveChannels();
    console.log(`roles changed — leaderboard: ${lbChannel?.name ?? "missing"}, invites: ${invitesChannel?.name ?? "missing"}, price: ${priceChannel?.name ?? "missing"}`);
    await refreshLeaderboard().catch(() => {});
  }, 3000);
});
client.on(Events.ChannelUpdate, () => resolveChannels());
client.on(Events.ThreadCreate, (t, isNew) => {
  if (isNew && claimThread(t) && process.env.PROMPT_TICKETS === "on") setTimeout(() => promptThread(t).catch((e) => console.error("prompt", e.message)), 4000);
});
client.on(Events.MessageCreate, (m) => { scanMessage(m).catch((e) => console.error("scan", e)); });
client.on(Events.InteractionCreate, (i) => {
  // only act on interactions from inside the home server, from a real member — never DMs, other servers or bots
  if (!i.inGuild() || (HOME_GUILD && i.guildId !== HOME_GUILD) || i.user.bot) {
    if (i.isRepliable()) i.reply({ content: "This only works inside the Ormythia server.", flags: 64 }).catch(() => {});
    return;
  }
  if (i.isChatInputCommand()) onCommand(i).catch((e) => console.error("command", e));
  else if (i.isButton() && i.customId === "orm_claim") onClaimButton(i).catch((e) => console.error("claim button", e));
  else if (i.isModalSubmit() && i.customId === "orm_claim_modal") onClaimModal(i).catch((e) => console.error("claim modal", e));
});

client.login(TOKEN);
