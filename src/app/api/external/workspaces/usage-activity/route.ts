import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/server/db";
import { resolveExternalWorkspaceUser } from "@/server/services/workspace/resolve-external-auth";
import { listWritingUsageActivity } from "@/server/services/workspace/external-workspace";

export async function GET(request: NextRequest) {
  const auth = await resolveExternalWorkspaceUser(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.message }, { status: auth.status });
  }

  const requestedSource = request.nextUrl.searchParams.get("source")?.trim();
  const source = requestedSource ? requestedSource : "sos-research";
  const sinceRaw = request.nextUrl.searchParams.get("since")?.trim();
  const since = sinceRaw ? new Date(sinceRaw) : null;
  if (sinceRaw && !Number.isFinite(since?.getTime())) {
    return NextResponse.json({ error: "since is invalid" }, { status: 400 });
  }
  try {
    const activity = await listWritingUsageActivity({
      db,
      userId: auth.userId,
      source,
      since,
    });
    return NextResponse.json(activity);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to load usage activity";
    const status = message.includes("access denied") ? 403 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
