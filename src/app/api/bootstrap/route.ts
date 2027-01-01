import { NextResponse } from "next/server";
import { requireSession, unauthorizedResponse } from "@/lib/session";
import { getServerBootstrap } from "@/lib/server-bootstrap";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();

    const payload = await getServerBootstrap(session.userId!, session.blueskyDid);
    if (!payload) {
      session.destroy();
      return unauthorizedResponse();
    }

    return NextResponse.json(payload, {
      headers: { "Cache-Control": "no-store, private" },
    });
  } catch (error) {
    console.error("[api/bootstrap] error:", error);
    return NextResponse.json({ error: "Failed to load bootstrap data" }, { status: 500 });
  }
}
