import { NextResponse, type NextRequest } from "next/server";
import { resolveExternalWorkspaceUser } from "@/server/services/workspace/resolve-external-auth";
import { toWorkspaceGraphs } from "@/server/services/workspace/external-workspace";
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

  const workspaces = await readCachedWorkspacesBySource(source);
  return NextResponse.json({ workspaces: toWorkspaceGraphs(workspaces) });
}
