import { NextResponse } from "next/server";
export const dynamic = "force-dynamic";
export const GET = () => NextResponse.json({ build: process.env.VERCEL_DEPLOYMENT_ID ?? "dev" }, { headers: { "cache-control": "no-store" } });
