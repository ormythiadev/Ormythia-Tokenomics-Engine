import { useCallback, useEffect, useMemo, useState } from "react";
import { ConnectionProvider, WalletProvider, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletModalProvider, WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { AURAS, BODIES, RARITIES, SET_BONUS, SLOTS, STATS, THEMES, type RarityIndex, type ThemeIndex } from "../game/catalog.ts";
import { ownedEggs, type OwnedEgg } from "../game/chain.ts";
import { composeOrmythian, ormName, previewOrmythian, rollFromSeed, type Ormythian } from "../game/roll.ts";
import { Creature } from "../render/Creature.tsx";
import { RigEditor } from "./RigEditor.tsx";
import { Posters } from "./Poster.tsx";
import { ComposeSnaps, ExportCards, Promo, SampleSnaps } from "./Promo.tsx";

const RPC_URL = import.meta.env.VITE_SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const EGG_SHOP_URL = "https://ormythia.fun";

/** Art review sheet: /?sheet=<theme 0-4>[&aura=<0-9>] — every body × every rarity. */
function Sheet({ theme, aura }: { theme: ThemeIndex; aura: number | null }) {
  const [base, setBase] = useState<Ormythian | null>(null);
  useEffect(() => { previewOrmythian("sheet").then(setBase); }, []);
  if (!base) return null;
  return (
    <div className="sheet">
      {BODIES.map((b) => RARITIES.map((_, r) => (
        <div key={`${b.id}${r}`}>
          <Creature o={composeOrmythian(base, { body: b.id, aura, traits: SLOTS.map(() => ({ theme, rarity: r as RarityIndex })) })} interactive={false} />
        </div>
      )))}
    </div>
  );
}

/** /?samples — a page of random hatches (preview seeds), to see what ordinary rolls look like. */
function Samples() {
  const [list, setList] = useState<Ormythian[]>([]);
  useEffect(() => { Promise.all(Array.from({ length: 9 }, (_, i) => previewOrmythian(`sample-${i}-${location.hash}`))).then(setList); }, []);
  return (
    <div className="grid samples">
      {list.map((o) => (
        <div key={o.seedHex} className="card" style={{ ["--rc" as string]: RARITIES[o.topRarity].color }}>
          <Creature o={o} interactive={false} />
          <strong>{ormName(o)}</strong>
          <span className="small">{BODIES.find((b) => b.id === o.body)!.name} · {o.traits.map((t) => RARITIES[t.rarity].name[0]).join("")}</span>
        </div>
      ))}
    </div>
  );
}

export function App() {
  const q = new URLSearchParams(location.search);
  if (q.has("rig")) return <RigEditor />;
  if (q.has("poster")) return <Posters />;
  if (q.has("promo")) return <Promo />;
  if (q.has("samples")) return <Samples />;
  if (q.has("snap")) return <SampleSnaps />;
  if (q.has("compose")) return <ComposeSnaps />;
  if (q.has("export")) return <ExportCards />;
  if (q.has("sheet")) return <Sheet theme={Number(q.get("sheet")) as ThemeIndex} aura={q.has("aura") ? Number(q.get("aura")) : null} />;
  return (
    <ConnectionProvider endpoint={RPC_URL} config={{ commitment: "confirmed" }}>
      <WalletProvider wallets={[]} autoConnect>
        <WalletModalProvider>
          <Game />
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}

type Tab = "hatchery" | "collection" | "bestiary" | "odds";

function Game() {
  const [tab, setTab] = useState<Tab>("hatchery");
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const [eggs, setEggs] = useState<OwnedEgg[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [hatched, setHatched] = useState<number[]>([]);
  const [hatching, setHatching] = useState<{ o: Ormythian; label: string; onDone?: () => void } | null>(null);
  const [detail, setDetail] = useState<Ormythian | null>(null);
  const key = publicKey ? `ormythia:hatched:${publicKey.toBase58()}` : null;

  useEffect(() => {
    setEggs(null);
    setErr(null);
    setHatched(key ? JSON.parse(localStorage.getItem(key) ?? "[]") : []);
    if (!publicKey) return;
    ownedEggs(connection, publicKey).then(setEggs).catch((e) => setErr(String(e?.message ?? e)));
  }, [publicKey, connection, key]);

  const markHatched = useCallback(
    (n: number) => {
      if (!key) return;
      const next = [...new Set([...hatched, n])];
      setHatched(next);
      localStorage.setItem(key, JSON.stringify(next));
    },
    [hatched, key],
  );

  const owned = useMemo(() => (eggs ?? []).map((e) => ({ egg: e, o: rollFromSeed(e.seed) })), [eggs]);
  const collection = owned.filter((x) => hatched.includes(x.egg.number));

  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href={EGG_SHOP_URL}>Ormythia</a>
        <nav>
          {(["hatchery", "collection", "bestiary", "odds"] as Tab[]).map((t) => (
            <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
              {t === "hatchery" ? "Hatchery" : t === "collection" ? `Collection${collection.length ? ` (${collection.length})` : ""}` : t === "bestiary" ? "Bestiary" : "Odds"}
            </button>
          ))}
        </nav>
        <WalletMultiButton />
      </header>

      <main>
        {tab === "hatchery" && (
          <Hatchery
            connected={!!publicKey}
            eggs={owned}
            loading={!!publicKey && eggs === null && !err}
            err={err}
            hatched={hatched}
            onHatch={(x) => setHatching({ o: x.o, label: `Egg #${x.egg.number}`, onDone: () => markHatched(x.egg.number) })}
            onView={setDetail}
            onSimulate={async () => setHatching({ o: await previewOrmythian(`${Date.now()}-${Math.random()}`), label: "Preview egg" })}
          />
        )}
        {tab === "collection" && <Collection items={collection.map((x) => x.o)} onView={setDetail} connected={!!publicKey} />}
        {tab === "bestiary" && <Bestiary />}
        {tab === "odds" && <Odds />}
      </main>

      {hatching && (
        <HatchScene
          o={hatching.o}
          label={hatching.label}
          onClose={() => {
            hatching.onDone?.();
            setHatching(null);
          }}
        />
      )}
      {detail && <Detail o={detail} onClose={() => setDetail(null)} />}
      <footer>Rolls are seeded from each egg's on-chain purchase — nobody can choose or re-roll them.</footer>
    </div>
  );
}

// ───────────────────────── Hatchery ─────────────────────────
function Hatchery(props: {
  connected: boolean;
  eggs: { egg: OwnedEgg; o: Ormythian }[];
  loading: boolean;
  err: string | null;
  hatched: number[];
  onHatch: (x: { egg: OwnedEgg; o: Ormythian }) => void;
  onView: (o: Ormythian) => void;
  onSimulate: () => void;
}) {
  return (
    <section className="panel hatchery">
      <h1>The Hatchery</h1>
      <p className="muted">Every egg you bought in the egg shop is waiting here. Hatch it to meet your Ormythian — its body, color and traits were sealed the moment your purchase landed on-chain.</p>
      {!props.connected && <p className="callout">Connect the wallet you bought eggs with.</p>}
      {props.loading && <p className="callout">Finding your eggs on-chain…</p>}
      {props.err && <p className="callout error">Couldn't read your eggs: {props.err}</p>}
      {props.connected && !props.loading && !props.err && props.eggs.length === 0 && (
        <p className="callout">
          No eggs on this wallet yet. <a href={EGG_SHOP_URL}>Get eggs in the egg shop</a> (up to 4 per wallet).
        </p>
      )}
      <div className="egg-row">
        {props.eggs.map((x) => {
          const done = props.hatched.includes(x.egg.number);
          return (
            <div key={x.egg.number} className={`egg-slot ${done ? "done" : ""}`}>
              {done ? (
                <button className="mini" onClick={() => props.onView(x.o)}>
                  <Creature o={x.o} interactive={false} />
                  <span>{ormName(x.o)}</span>
                </button>
              ) : (
                <button className="egg-btn" onClick={() => props.onHatch(x)}>
                  <img src="/egg.webp" alt="" className="egg-idle" />
                  <span>Hatch egg #{x.egg.number}</span>
                </button>
              )}
            </div>
          );
        })}
      </div>
      <div className="sim">
        <button className="ghost" onClick={props.onSimulate}>Simulate a hatch</button>
        <span className="muted small">A random preview egg — not added to your collection.</span>
      </div>
    </section>
  );
}

// ───────────────────────── Hatch animation ─────────────────────────
function HatchScene({ o, label, onClose }: { o: Ormythian; label: string; onClose: () => void }) {
  const [stage, setStage] = useState<"shake" | "burst" | "reveal">("shake");
  useEffect(() => {
    const a = setTimeout(() => setStage("burst"), 2200);
    const b = setTimeout(() => setStage("reveal"), 3100);
    return () => {
      clearTimeout(a);
      clearTimeout(b);
    };
  }, []);
  const top = RARITIES[o.topRarity];
  return (
    <div className="overlay" onClick={stage === "reveal" ? onClose : undefined}>
      <div className={`hatch-scene stage-${stage}`} style={{ ["--rc" as string]: top.color }} onClick={(e) => e.stopPropagation()}>
        {stage !== "reveal" ? (
          <div className="hatch-egg">
            <div className="burst" />
            <img src="/egg.webp" alt="" />
            <p>{label} is hatching…</p>
          </div>
        ) : (
          <div className="hatch-reveal">
            <div className="rays" />
            <Creature o={o} />
            <h2>{ormName(o)}</h2>
            <p className="sub">
              {BODIES.find((b) => b.id === o.body)!.name} · <span style={{ color: top.color }}>{top.name}</span>
              {o.fullSet !== null && <span className="badge set"> {THEMES[o.fullSet].set} · +20% all</span>}
              {o.aura !== null && <span className="badge aura"> ✦ {AURAS[o.aura].name}</span>}
            </p>
            <TraitList o={o} />
            <button onClick={onClose}>Continue</button>
          </div>
        )}
      </div>
    </div>
  );
}

// ───────────────────────── Collection / detail ─────────────────────────
function Collection({ items, onView, connected }: { items: Ormythian[]; onView: (o: Ormythian) => void; connected: boolean }) {
  return (
    <section className="panel">
      <h1>Your Ormythians</h1>
      {items.length === 0 ? (
        <p className="muted">{connected ? "Nothing hatched yet — visit the Hatchery." : "Connect your wallet to see your Ormythians."}</p>
      ) : (
        <div className="grid">
          {items.map((o) => (
            <button key={o.seedHex} className="card" onClick={() => onView(o)} style={{ ["--rc" as string]: RARITIES[o.topRarity].color }}>
              <Creature o={o} interactive={false} />
              <strong>{ormName(o)}</strong>
              <span className="small">{BODIES.find((b) => b.id === o.body)!.name} · Power {o.power}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function TraitList({ o }: { o: Ormythian }) {
  return (
    <ul className="traits">
      {o.traits.map((t) => (
        <li key={t.slot}>
          <span className="slot">{SLOTS.find((s) => s.id === t.slot)!.name}</span>
          <span className="tname" style={{ color: RARITIES[t.rarity].color }}>{t.name}</span>
          <span className="rar" style={{ borderColor: RARITIES[t.rarity].color }}>{RARITIES[t.rarity].name}</span>
        </li>
      ))}
      {o.aura !== null && (
        <li>
          <span className="slot">Aura</span>
          <span className="tname aura-name">{AURAS[o.aura].name}</span>
          <span className="rar mythic">0.1%</span>
        </li>
      )}
    </ul>
  );
}

function Detail({ o, onClose }: { o: Ormythian; onClose: () => void }) {
  const max = Math.max(...STATS.map((s) => o.stats[s.id]), 40);
  const themeCounts = THEMES.map((_, i) => o.traits.filter((t) => t.theme === i).length);
  const best = themeCounts.indexOf(Math.max(...themeCounts));
  return (
    <div className="overlay" onClick={onClose}>
      <div className="detail" onClick={(e) => e.stopPropagation()} style={{ ["--rc" as string]: RARITIES[o.topRarity].color }}>
        <button className="close" onClick={onClose} aria-label="Close">×</button>
        <div className="detail-art"><Creature o={o} /></div>
        <div className="detail-info">
          <h2>{ormName(o)}</h2>
          <p className="sub">{BODIES.find((b) => b.id === o.body)!.name} · Power {o.power}</p>
          <TraitList o={o} />
          <div className="setline">
            {o.fullSet !== null ? (
              <span className="badge set">Full {THEMES[o.fullSet].set} — +{SET_BONUS * 100}% to all attributes</span>
            ) : (
              <span className="muted small">Set progress: {themeCounts[best]}/5 {THEMES[best].name} traits (all 5 = +{SET_BONUS * 100}% to all attributes)</span>
            )}
          </div>
          <div className="stats">
            {STATS.map((s) => (
              <div key={s.id} className="stat">
                <span>{s.short}</span>
                <div className="bar"><div style={{ width: `${(o.stats[s.id] / max) * 100}%` }} /></div>
                <b>{o.stats[s.id]}</b>
              </div>
            ))}
          </div>
          <details className="seed">
            <summary>Verify this roll</summary>
            <p className="small">Seed: <code>{o.seedHex}</code></p>
            <p className="small muted">seed = sha256("ormythia/egg/v1" ‖ wallet ‖ egg number ‖ purchase blockhash). The same seed always produces this exact Ormythian.</p>
          </details>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── Bestiary (trait explorer) ─────────────────────────
function Bestiary() {
  const [base, setBase] = useState<Ormythian | null>(null);
  const [body, setBody] = useState<(typeof BODIES)[number]["id"]>("griffin");
  const [traits, setTraits] = useState(SLOTS.map(() => ({ theme: 0 as ThemeIndex, rarity: 4 as RarityIndex })));
  const [aura, setAura] = useState<number | null>(null);
  useEffect(() => {
    previewOrmythian("bestiary").then(setBase);
  }, []);
  if (!base) return null;
  const o = composeOrmythian(base, { body, aura, traits });
  const recolor = async () => setBase(await previewOrmythian(`color-${Math.random()}`));
  return (
    <section className="panel bestiary">
      <h1>Bestiary</h1>
      <p className="muted">Explore every body, trait design and aura. Each trait has 5 designs per rarity — one per theme — and all five traits from one theme complete a set (+20% to all attributes).</p>
      <div className="bestiary-grid">
        <div className="bestiary-art">
          <Creature o={o} />
          <button className="ghost" onClick={recolor}>Random color</button>
        </div>
        <div className="controls">
          <label>Body
            <select value={body} onChange={(e) => setBody(e.target.value as typeof body)}>
              {BODIES.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </label>
          {SLOTS.map((s, i) => (
            <div key={s.id} className="ctl-row">
              <span>{s.name}</span>
              <select value={traits[i].theme} onChange={(e) => setTraits(traits.map((t, j) => (j === i ? { ...t, theme: Number(e.target.value) as ThemeIndex } : t)))}>
                {THEMES.map((t, k) => <option key={t.id} value={k}>{t.name}</option>)}
              </select>
              <select value={traits[i].rarity} onChange={(e) => setTraits(traits.map((t, j) => (j === i ? { ...t, rarity: Number(e.target.value) as RarityIndex } : t)))}>
                {RARITIES.map((r, k) => <option key={r.id} value={k}>{r.name}</option>)}
              </select>
            </div>
          ))}
          <label>Aura
            <select value={aura ?? ""} onChange={(e) => setAura(e.target.value === "" ? null : Number(e.target.value))}>
              <option value="">None</option>
              {AURAS.map((a, k) => <option key={a.id} value={k}>{a.name}</option>)}
            </select>
          </label>
          <div className="quick">
            {RARITIES.map((r, k) => (
              <button key={r.id} className="ghost small" style={{ borderColor: r.color, color: r.color }} onClick={() => setTraits(traits.map((t) => ({ ...t, rarity: k as RarityIndex })))}>All {r.name}</button>
            ))}
          </div>
          <TraitList o={o} />
        </div>
      </div>
    </section>
  );
}

// ───────────────────────── Odds ─────────────────────────
function Odds() {
  return (
    <section className="panel odds">
      <h1>How an Ormythian rolls</h1>
      <div className="odds-cols">
        <div>
          <h3>Body (equal odds)</h3>
          <ul>{BODIES.map((b) => <li key={b.id}>{b.name} <b>20%</b></li>)}</ul>
          <p className="small muted">Color is rolled freely across the whole color wheel.</p>
        </div>
        <div>
          <h3>Each trait's rarity</h3>
          <ul>{RARITIES.map((r) => <li key={r.id} style={{ color: r.color }}>{r.name} <b>{r.weight / 10}%</b></li>)}</ul>
          <p className="small muted">Wings, Horns, Eyes, Tail and Runes each roll separately, then pick one of 5 themed designs.</p>
        </div>
        <div>
          <h3>Sixth trait: Aura</h3>
          <p><b>0.1%</b> per hatch — one of 10 animated auras ({AURAS.map((a) => a.name).join(", ")}).</p>
          <h3>Full set</h3>
          <p>All five traits from the same theme ({THEMES.map((t) => t.set).join(", ")}) — about 1 in 625 hatches — gives <b>+20% to every attribute</b>.</p>
        </div>
      </div>
    </section>
  );
}
