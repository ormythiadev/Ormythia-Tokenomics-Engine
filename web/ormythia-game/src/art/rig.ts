// How illustrated layers fit together. Everything is in "stage units": a 1000 × 1000 square.
// The body image is drawn BODY_W wide, centered, standing on the ground line. Each trait slot has an
// anchor on each body (fractions of the body image) plus a scale (× body width) and rotation, and every
// part image has a pivot (fractions of the part image) — the point that sits exactly on the anchor.
import manifestJson from "./manifest.json";
import rigJson from "./rig.json";
import type { BodyId, SlotId } from "../game/catalog.ts";

export const STAGE = 1000;
export const BODY_W = 560;
export const GROUND_Y = 900;
export const BODY_CX = 520;

export interface Placement { x: number; y: number; s: number; r: number } // x, y: fractions of the body image
export interface BodyRig {
  anchors: Record<SlotId, Placement>;
  farWing: { dx: number; dy: number; s: number }; // offsets as fractions of body width
  farHorn: { dx: number; dy: number; s: number };
}
export interface RigFile {
  parts: Record<string, { pivot: [number, number] }>;
  bodies: Partial<Record<BodyId, BodyRig>>;
}
export type Manifest = Record<string, { w: number; h: number; tint?: boolean; v: number }>;

export const manifest = manifestJson as Manifest;
export const rigFile = rigJson as RigFile;

export const DEFAULT_BODY_RIG: BodyRig = {
  anchors: {
    wings: { x: 0.55, y: 0.3, s: 0.78, r: 0 },
    horns: { x: 0.8, y: 0.08, s: 0.22, r: 0 },
    eyes: { x: 0.86, y: 0.2, s: 0.07, r: 0 },
    tail: { x: 0.1, y: 0.42, s: 0.62, r: 0 },
    runes: { x: 0.42, y: 0.52, s: 0.3, r: 0 },
  },
  farWing: { dx: -0.06, dy: -0.025, s: 0.86 },
  farHorn: { dx: -0.06, dy: 0.012, s: 0.86 },
};

export const bodyRig = (rig: RigFile, b: BodyId): BodyRig => {
  const r = rig.bodies[b];
  return r ? { ...DEFAULT_BODY_RIG, ...r, anchors: { ...DEFAULT_BODY_RIG.anchors, ...r.anchors } } : DEFAULT_BODY_RIG;
};

const DEFAULT_PIVOT: Record<string, [number, number]> = { wings: [0.92, 0.92], horns: [0.9, 0.92], tail: [0.97, 0.5], eyes: [0.5, 0.5], runes: [0.5, 0.5] };
export const partPivot = (rig: RigFile, id: string, slot: SlotId): [number, number] => rig.parts[id]?.pivot ?? DEFAULT_PIVOT[slot];

/** The body image box in stage units. */
export function bodyBox(m: Manifest, bodyAsset: string) {
  const e = m[bodyAsset];
  const h = e ? (BODY_W * e.h) / e.w : BODY_W * 0.8;
  return { left: BODY_CX - BODY_W / 2, top: GROUND_Y - h, w: BODY_W, h };
}

/** Where a part image goes: its box in stage units and the pivot as a CSS transform-origin. */
export function partBox(m: Manifest, rig: RigFile, partAsset: string, slot: SlotId, body: { left: number; top: number; w: number; h: number }, p: Placement, extra = { dx: 0, dy: 0, s: 1 }) {
  const e = m[partAsset];
  const pv = partPivot(rig, partAsset, slot);
  const w = p.s * extra.s * body.w;
  const h = e ? (w * e.h) / e.w : w;
  const ax = body.left + (p.x + extra.dx) * body.w;
  const ay = body.top + p.y * body.h + extra.dy * body.w;
  return { left: ax - pv[0] * w, top: ay - pv[1] * h, w, h, origin: `${pv[0] * 100}% ${pv[1] * 100}%`, anchor: [ax, ay] as [number, number] };
}

export const pct = (v: number) => `${(v / STAGE) * 100}%`;
