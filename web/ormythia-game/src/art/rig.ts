// How illustrated layers fit together. Everything is in "stage units": a 1000 × 1000 square.
// The body image is drawn BODY_H tall, centered, standing on the ground line. Each trait slot has an
// anchor on each body (fractions of the body image) plus a scale (× body height) and rotation, and every
// part image has a pivot (fractions of the part image) — the point that sits exactly on the anchor.
import manifestJson from "./manifest.json";
import rigJson from "./rig.json";
import type { BodyId, SlotId } from "../game/catalog.ts";

export const STAGE = 1000;
export const BODY_H = 640; // every body is drawn this tall; parts scale with body height
export const GROUND_Y = 900;
export const BODY_CX = 520;

export interface Placement { x: number; y: number; s: number; r: number } // x, y: fractions of the body image
export interface BodyRig {
  anchors: Record<SlotId, Placement>;
  farWing: { dx: number; dy: number; s: number }; // offsets as fractions of body height
  farHorn: { dx: number; dy: number; s: number };
  /** the far eye, when the head is turned enough to show both eyes */
  eye2?: { x: number; y: number; s: number };
}
export interface RigFile {
  parts: Record<string, { pivot: [number, number] }>;
  bodies: Partial<Record<BodyId, BodyRig>>;
}
export type Manifest = Record<string, { w: number; h: number; tint?: boolean; v: number }>;

export const manifest = manifestJson as unknown as Manifest;
export const rigFile = rigJson as unknown as RigFile;

export const DEFAULT_BODY_RIG: BodyRig = {
  anchors: {
    wings: { x: 0.45, y: 0.4, s: 0.62, r: 0 },
    horns: { x: 0.68, y: 0.06, s: 0.2, r: 0 },
    eyes: { x: 0.72, y: 0.15, s: 0.05, r: 0 },
    tail: { x: 0.06, y: 0.48, s: 0.55, r: 0 },
    runes: { x: 0.32, y: 0.58, s: 0.26, r: 0 },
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
  const w = e ? (BODY_H * e.w) / e.h : BODY_H;
  return { left: BODY_CX - w / 2, top: GROUND_Y - BODY_H, w, h: BODY_H };
}

/** Where a part image goes: its box in stage units and the pivot as a CSS transform-origin. */
export function partBox(m: Manifest, rig: RigFile, partAsset: string, slot: SlotId, body: { left: number; top: number; w: number; h: number }, p: Placement, extra = { dx: 0, dy: 0, s: 1 }) {
  const e = m[partAsset];
  const pv = partPivot(rig, partAsset, slot);
  const w = p.s * extra.s * body.h;
  const h = e ? (w * e.h) / e.w : w;
  const ax = body.left + p.x * body.w + extra.dx * body.h;
  const ay = body.top + p.y * body.h + extra.dy * body.h;
  return { left: ax - pv[0] * w, top: ay - pv[1] * h, w, h, origin: `${pv[0] * 100}% ${pv[1] * 100}%`, anchor: [ax, ay] as [number, number] };
}

export const pct = (v: number) => `${(v / STAGE) * 100}%`;
