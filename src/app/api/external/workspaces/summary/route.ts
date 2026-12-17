import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/server/db";
import { resolveExternalWorkspaceUser } from "@/server/services/workspace/resolve-external-auth";
import {
  listWorkspaceSummaries,
  summarizeWorkspace,
} from "@/server/services/workspace/external-workspace";
import { readCachedWorkspacesBySource } from "@/server/services/workspace/workspace-cache";

export async function GET(request: NextRequest) {
  const auth = await resolveExternalWorkspaceUser(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.message }, { status: auth.status });
  }

  const source = request.nextUrl.searchParams.get("source")?.trim();
  if (!source) {
    return NextResponse.json(
      { error: "source query is required" },
      { status: 400 },
    );
  }

  const listed = await listWorkspaceSummaries({
    db,
    source,
    userId: auth.userId,
  });
  if (listed.ready) {
    return NextResponse.json({ workspaces: listed.workspaces, ready: true });
  }

  const full = await readCachedWorkspacesBySource(source);
  return NextResponse.json({
    workspaces: full.map(summarizeWorkspace),
    ready: false,
  });
}
