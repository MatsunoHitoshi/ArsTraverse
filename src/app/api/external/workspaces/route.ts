import { NextResponse, type NextRequest } from "next/server";
import type { WorkspaceStatus } from "@prisma/client";
import { db } from "@/server/db";
import { resolveExternalWorkspaceUser } from "@/server/services/workspace/resolve-external-auth";
import {
  deleteWorkspaceBySource,
  getWorkspaceBySourceKey,
  upsertWorkspaceBySource,
  WorkspaceWriteConflictError,
} from "@/server/services/workspace/external-workspace";
import {
  readCachedWorkspacesBySource,
  revalidateExternalWorkspace,
} from "@/server/services/workspace/workspace-cache";

export async function GET(request: NextRequest) {
  const auth = await resolveExternalWorkspaceUser(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.message }, { status: auth.status });
  }

  const source = request.nextUrl.searchParams.get("source")?.trim();
  const sourceKey = request.nextUrl.searchParams.get("sourceKey")?.trim();
  if (!source) {
    return NextResponse.json(
      { error: "source query is required" },
      { status: 400 },
    );
  }

  if (sourceKey) {
    const workspace = await getWorkspaceBySourceKey({
      db,
      source,
      sourceKey,
      userId: auth.userId,
    });
    if (!workspace) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    return NextResponse.json({ workspace });
  }

  const workspaces = await readCachedWorkspacesBySource(source);
  return NextResponse.json({ workspaces });
}

export async function PUT(request: NextRequest) {
  const auth = await resolveExternalWorkspaceUser(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.message }, { status: auth.status });
  }

  const body = (await request.json()) as {
    source?: string;
    sourceKey?: string;
    name?: string;
    description?: string | null;
    content?: unknown;
    curatorialContext?: unknown;
    status?: WorkspaceStatus;
    changeDescription?: string;
    recordHistory?: boolean;
    forceHistory?: boolean;
    expectedUpdatedAt?: string;
    response?: string;
  };

  const source = body.source?.trim();
  const sourceKey = body.sourceKey?.trim();
  if (!source || !sourceKey) {
    return NextResponse.json(
      { error: "source and sourceKey are required" },
      { status: 400 },
    );
  }

  try {
    const workspace = await upsertWorkspaceBySource({
      db,
      userId: auth.userId,
      source,
      sourceKey,
      name: body.name,
      description: body.description,
      content: body.content,
      curatorialContext: body.curatorialContext,
      status: body.status,
      changeDescription: body.changeDescription,
      recordHistory: body.recordHistory,
      forceHistory: body.forceHistory,
      expectedUpdatedAt: body.expectedUpdatedAt,
      responseMode: body.response === "ack" ? "ack" : "full",
    });
    revalidateExternalWorkspace(source);
    if (body.response === "ack") {
      return NextResponse.json({
        workspace: {
          id: workspace.id,
          source: workspace.source,
          sourceKey: workspace.sourceKey,
          updatedAt: workspace.updatedAt,
        },
      });
    }
    return NextResponse.json({ workspace });
  } catch (error) {
    if (error instanceof WorkspaceWriteConflictError) {
      return NextResponse.json(
        { error: error.message, workspace: error.workspace },
        { status: 409 },
      );
    }
    const message =
      error instanceof Error ? error.message : "Failed to upsert workspace";
    const status = message.includes("expectedUpdatedAt")
      ? 400
      : message.includes("access denied")
        ? 403
        : 500;
    return NextResponse.json({ error: message }, { status });
  }
}

export async function DELETE(request: NextRequest) {
  const auth = await resolveExternalWorkspaceUser(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.message }, { status: auth.status });
  }

  const source = request.nextUrl.searchParams.get("source")?.trim();
  const sourceKey = request.nextUrl.searchParams.get("sourceKey")?.trim();
  if (!source || !sourceKey) {
    return NextResponse.json(
      { error: "source and sourceKey are required" },
      { status: 400 },
    );
  }

  try {
    const result = await deleteWorkspaceBySource({
      db,
      source,
      sourceKey,
      userId: auth.userId,
    });
    if (!result.deleted) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    revalidateExternalWorkspace(source);
    return NextResponse.json({ ok: true });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to delete workspace";
    const status = message.includes("access denied") ? 403 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
