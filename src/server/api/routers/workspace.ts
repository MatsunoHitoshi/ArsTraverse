import { z } from "zod";
import {
  createTRPCRouter,
  protectedProcedure,
  publicProcedure,
} from "@/server/api/trpc";
import {
  type GraphNode,
  type GraphRelationship,
  type TopicSpace,
  WorkspaceStatus,
  type Prisma,
} from "@prisma/client";
import OpenAI from "openai";
import { env } from "@/env";
import { formGraphDataForFrontend } from "@/app/_utils/kg/frontend-properties";
import { PUBLIC_USER_SELECT } from "@/server/lib/user-select";
import {
  convertFromDatabase,
  type StoryWithRelations,
} from "@/server/lib/meta-graph-converter";
import { getDefaultEmptyWorkspaceContent } from "@/app/_constants/workspace-default-content";
import jaMessages from "../../../../messages/ja.json";
import enMessages from "../../../../messages/en.json";
import { SearchPublishedNodesInputSchema } from "@/server/api/schemas/scan";
import { searchPublishedNodes } from "@/server/services/workspace/search-published-nodes.service";
import { getTrpcMessage } from "@/server/lib/i18n/messages";
import {
  getNodeRelatedInfoHeader,
  getTextCompletionBasicPrompt,
  getTextCompletionDeepPrompt,
  getTextCompletionFallbackPrompt,
  getTextCompletionWithGraphFallbackPrompt,
  getTextCompletionWithGraphPrompt,
} from "@/server/lib/i18n/prompts/workspace";
import { recordWritingHistoryIfNeeded } from "@/server/services/workspace/writing-history";
import { readLiveGraphFromCuratorialContext } from "@/server/services/workspace/workspace-graph-history";
import {
  listWritingHistory as listWritingHistoryRecords,
  restoreWritingHistory as restoreWritingHistoryRecord,
  upsertWorkspaceBySource,
  workspaceReadModelData,
} from "@/server/services/workspace/external-workspace";
import { revalidateExternalWorkspace } from "@/server/services/workspace/workspace-cache";
import {
  activityCountsAgainstBaseline,
  EMPTY_ACTIVITY_COUNTS,
  parseActivityBaseline,
} from "@/server/services/workspace/activity-read-model";

export const TiptapContentSchema = z.object({
  type: z.string(),
  content: z.array(z.any()).optional(),
});

const CuratorialContextSchema = z
  .object({
    stance: z.string().optional(),
    extractionRules: z
      .union([z.record(z.string(), z.unknown()), z.array(z.unknown())])
      .optional(),
    negativeArchive: z.array(z.string()).optional(),
  })
  .catchall(z.unknown());

const CreateWorkspaceSchema = z.object({
  name: z.string().min(1, "ワークスペース名は必須です"),
  description: z.string().optional(),
  referencedTopicSpaceIds: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
});

const GetWorkspaceSchema = z.object({
  id: z.string(),
});

const UpdateWorkspaceSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  content: TiptapContentSchema.optional(),
  status: z.enum(WorkspaceStatus).optional(),
  referencedTopicSpaceIds: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  curatorialContext: CuratorialContextSchema.optional(),
});

const AddCollaboratorSchema = z.object({
  workspaceId: z.string(),
  userId: z.string(),
});

const RemoveCollaboratorSchema = z.object({
  workspaceId: z.string(),
  userId: z.string(),
});

const TextCompletionSchema = z.object({
  workspaceId: z.string(),
  baseText: z.string(),
  searchEntities: z.array(z.string()).optional(),
  isDeepMode: z.boolean(),
});

// 部分グラフを直接受け取って補完を行うAPI用のスキーマ
const GraphNodeFrontendSchema = z.object({
  id: z.string(),
  name: z.string(),
  label: z.string(),
  properties: z.record(z.string(), z.any()),
  topicSpaceId: z.string().optional(),
});

const GraphRelationshipFrontendSchema = z.object({
  id: z.string().optional().default(""),
  type: z.string().default("related"),
  properties: z.record(z.string(), z.any()).optional().default({}),
  sourceId: z.string(),
  targetId: z.string(),
  topicSpaceId: z.string().optional(),
});

const GraphDocumentFrontendSchema = z.object({
  nodes: z.array(GraphNodeFrontendSchema),
  relationships: z.array(GraphRelationshipFrontendSchema),
});

const TextCompletionWithGraphSchema = z.object({
  workspaceId: z.string(),
  baseText: z.string(),
  subgraph: GraphDocumentFrontendSchema,
});

// const EntityInformationCompletionSchema = z.object({
//   workspaceId: z.string(),
//   entityName: z.string(),
// });

export const workspaceRouter = createTRPCRouter({
  create: protectedProcedure
    .input(CreateWorkspaceSchema)
    .mutation(async ({ ctx, input }) => {
      const { name, description, referencedTopicSpaceIds, tags } = input;

      // ワークスペースを作成
      const workspace = await ctx.db.workspace.create({
        data: {
          name: name.trim(),
          description: description?.trim(),
          status: WorkspaceStatus.DRAFT,
          user: {
            connect: { id: ctx.session.user.id },
          },
          referencedTopicSpaces: referencedTopicSpaceIds
            ? {
                connect: referencedTopicSpaceIds.map((id) => ({ id })),
              }
            : undefined,
        },
        include: {
          referencedTopicSpaces: {
            include: {
              graphNodes: {
                where: { deletedAt: null },
              },
              graphRelationships: {
                where: { deletedAt: null },
              },
            },
          },
          tags: true,
          user: {
            select: PUBLIC_USER_SELECT,
          },
          collaborators: {
            select: PUBLIC_USER_SELECT,
          },
        },
      });

      return workspace;
    }),

  createEmpty: protectedProcedure
    .input(z.object({}))
    .mutation(async ({ ctx, input }) => {
      const emptyWorkspace = await ctx.db.workspace.create({
        data: {
          name:
            ctx.locale === "en"
              ? enMessages.workspace.defaultName
              : jaMessages.workspace.defaultName,
          description: "",
          status: WorkspaceStatus.DRAFT,
          content: getDefaultEmptyWorkspaceContent(ctx.locale),
          user: {
            connect: { id: ctx.session.user.id },
          },
        },
        include: {
          referencedTopicSpaces: {
            include: {
              graphNodes: {
                where: { deletedAt: null },
              },
              graphRelationships: {
                where: { deletedAt: null },
              },
            },
          },
          tags: true,
          user: {
            select: PUBLIC_USER_SELECT,
          },
          collaborators: {
            select: PUBLIC_USER_SELECT,
          },
        },
      });

      return emptyWorkspace;
    }),

  getById: protectedProcedure
    .input(GetWorkspaceSchema)
    .query(async ({ ctx, input }) => {
      const { id } = input;

      // ワークスペースのデータを取得
      const workspace = await ctx.db.workspace.findFirst({
        where: {
          id,
          isDeleted: false,
          OR: [
            { userId: ctx.session.user.id },
            { collaborators: { some: { id: ctx.session.user.id } } },
          ],
        },
        include: {
          referencedTopicSpaces: {
            include: {
              graphNodes: {
                where: { deletedAt: null },
              },
              graphRelationships: {
                where: { deletedAt: null },
              },
            },
          },
          tags: true,
          user: {
            select: PUBLIC_USER_SELECT,
          },
          collaborators: {
            select: PUBLIC_USER_SELECT,
          },
          writingHistory: {
            orderBy: { createdAt: "desc" },
            take: 50,
            include: {
              changedBy: {
                select: PUBLIC_USER_SELECT,
              },
            },
          },
        },
      });

      if (!workspace) {
        throw new Error(getTrpcMessage(ctx.locale, "workspace.notFoundOrDenied"));
      }

      // グラフデータの形式に変換
      const graphDocument = {
        nodes: workspace.referencedTopicSpaces.flatMap(
          (topicSpace: TopicSpace & { graphNodes: GraphNode[] }) =>
            topicSpace.graphNodes.map((node: GraphNode) => ({
              id: node.id,
              name: node.name,
              label: node.label,
              properties: node.properties,
              topicSpaceId: node.topicSpaceId,
              documentGraphId: node.documentGraphId,
            })),
        ),
        relationships: workspace.referencedTopicSpaces.flatMap(
          (
            topicSpace: TopicSpace & {
              graphRelationships: GraphRelationship[];
            },
          ) =>
            topicSpace.graphRelationships.map((rel: GraphRelationship) => ({
              id: rel.id,
              type: rel.type,
              properties: rel.properties,
              sourceId: rel.fromNodeId,
              targetId: rel.toNodeId,
              topicSpaceId: rel.topicSpaceId,
              documentGraphId: rel.documentGraphId,
            })),
        ),
      };

      return {
        ...workspace,
        graphDocument,
      };
    }),

  getListBySession: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id;
    return ctx.db.workspace.findMany({
      where: {
        isDeleted: false,
        OR: [{ userId }, { collaborators: { some: { id: userId } } }],
      },
    });
  }),

  update: protectedProcedure
    .input(UpdateWorkspaceSchema)
    .mutation(async ({ ctx, input }) => {
      const { id, ...updateData } = input;

      // ワークスペースの存在確認とアクセス権限チェック
      const existingWorkspace = await ctx.db.workspace.findFirst({
        where: {
          id,
          isDeleted: false,
          OR: [
            { userId: ctx.session.user.id },
            { collaborators: { some: { id: ctx.session.user.id } } },
          ],
        },
      });

      if (!existingWorkspace) {
        throw new Error("Workspace not found or access denied");
      }

      const nextContent = updateData.content ?? existingWorkspace.content;
      const nextContext =
        updateData.curatorialContext ?? existingWorkspace.curatorialContext;
      const nextName = updateData.name ?? existingWorkspace.name;
      const touched =
        updateData.content != null || updateData.curatorialContext != null;
      const baseline = parseActivityBaseline(existingWorkspace.activityBaseline);
      const recorded = touched
        ? await recordWritingHistoryIfNeeded({
            db: ctx.db,
            workspaceId: id,
            previousContent: existingWorkspace.content,
            currentContent: nextContent,
            previousGraph: readLiveGraphFromCuratorialContext(
              existingWorkspace.curatorialContext,
            ),
            currentGraph: readLiveGraphFromCuratorialContext(nextContext),
            changedById: ctx.session.user.id,
            baseline,
          })
        : { recorded: false as const, nextBaseline: baseline };

      const pending = recorded.recorded
        ? EMPTY_ACTIVITY_COUNTS
        : touched && baseline
          ? activityCountsAgainstBaseline(
              baseline,
              nextContent,
              readLiveGraphFromCuratorialContext(nextContext),
            )
          : null;
      const writeBaseline = recorded.recorded
        ? recorded.nextBaseline
        : pending
          ? baseline
          : null;

      // ワークスペースを更新
      const { referencedTopicSpaceIds, tags, ...dataToUpdate } = updateData;
      const updatedWorkspace = await ctx.db.workspace.update({
        where: { id },
        data: {
          ...dataToUpdate,
          curatorialContext:
            dataToUpdate.curatorialContext as Prisma.InputJsonValue,
          referencedTopicSpaces: referencedTopicSpaceIds
            ? {
                set: referencedTopicSpaceIds.map((topicSpaceId) => ({
                  id: topicSpaceId,
                })),
              }
            : undefined,
          ...workspaceReadModelData({
            name: nextName,
            content: nextContent,
            curatorialContext: nextContext,
            sourceKey: existingWorkspace.sourceKey,
            baseline: writeBaseline,
            pending,
          }),
        },
        include: {
          referencedTopicSpaces: true,
          tags: true,
          user: {
            select: PUBLIC_USER_SELECT,
          },
          collaborators: {
            select: PUBLIC_USER_SELECT,
          },
        },
      });

      revalidateExternalWorkspace(existingWorkspace.source);
      return updatedWorkspace;
    }),

  getWritingHistory: protectedProcedure
    .input(
      z.object({
        workspaceId: z.string(),
        take: z.number().int().min(1).max(100).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      return listWritingHistoryRecords({
        db: ctx.db,
        workspaceId: input.workspaceId,
        userId: ctx.session.user.id,
        take: input.take,
      });
    }),

  restoreWritingHistory: protectedProcedure
    .input(
      z.object({
        workspaceId: z.string(),
        historyId: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const restored = await restoreWritingHistoryRecord({
        db: ctx.db,
        workspaceId: input.workspaceId,
        historyId: input.historyId,
        userId: ctx.session.user.id,
      });
      revalidateExternalWorkspace(restored.source);
      return restored;
    }),

  upsertBySource: protectedProcedure
    .input(
      z.object({
        source: z.string().min(1),
        sourceKey: z.string().min(1),
        name: z.string().optional(),
        description: z.string().nullable().optional(),
        content: TiptapContentSchema.optional(),
        curatorialContext: CuratorialContextSchema.optional(),
        status: z.enum(WorkspaceStatus).optional(),
        changeDescription: z.string().optional(),
        recordHistory: z.boolean().optional(),
        forceHistory: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const workspace = await upsertWorkspaceBySource({
        db: ctx.db,
        userId: ctx.session.user.id,
        source: input.source,
        sourceKey: input.sourceKey,
        name: input.name,
        description: input.description,
        content: input.content,
        curatorialContext: input.curatorialContext,
        status: input.status,
        changeDescription: input.changeDescription,
        recordHistory: input.recordHistory,
        forceHistory: input.forceHistory,
      });
      revalidateExternalWorkspace(input.source);
      return workspace;
    }),

  addCollaborator: protectedProcedure
    .input(AddCollaboratorSchema)
    .mutation(async ({ ctx, input }) => {
      const { workspaceId, userId } = input;

      // ワークスペースの所有者のみが共同編集者を追加できる
      const workspace = await ctx.db.workspace.findFirst({
        where: {
          id: workspaceId,
          userId: ctx.session.user.id,
          isDeleted: false,
        },
      });

      if (!workspace) {
        throw new Error(getTrpcMessage(ctx.locale, "workspace.notFoundOrDenied"));
      }

      // 共同編集者を追加
      const updatedWorkspace = await ctx.db.workspace.update({
        where: { id: workspaceId },
        data: {
          collaborators: {
            connect: { id: userId },
          },
        },
        include: {
          collaborators: {
            select: PUBLIC_USER_SELECT,
          },
        },
      });

      return updatedWorkspace;
    }),

  removeCollaborator: protectedProcedure
    .input(RemoveCollaboratorSchema)
    .mutation(async ({ ctx, input }) => {
      const { workspaceId, userId } = input;

      // ワークスペースの所有者のみが共同編集者を削除できる
      const workspace = await ctx.db.workspace.findFirst({
        where: {
          id: workspaceId,
          userId: ctx.session.user.id,
          isDeleted: false,
        },
      });

      if (!workspace) {
        throw new Error(getTrpcMessage(ctx.locale, "workspace.notFoundOrDenied"));
      }

      // 共同編集者を削除
      const updatedWorkspace = await ctx.db.workspace.update({
        where: { id: workspaceId },
        data: {
          collaborators: {
            disconnect: { id: userId },
          },
        },
        include: {
          collaborators: {
            select: PUBLIC_USER_SELECT,
          },
        },
      });

      return updatedWorkspace;
    }),

  getMyWorkspaces: protectedProcedure.query(async ({ ctx }) => {
    // ユーザーが所有または共同編集しているワークスペースを取得
    const workspaces = await ctx.db.workspace.findMany({
      where: {
        isDeleted: false,
        OR: [
          { userId: ctx.session.user.id },
          { collaborators: { some: { id: ctx.session.user.id } } },
        ],
      },
      include: {
        tags: true,
        user: {
          select: PUBLIC_USER_SELECT,
        },
        collaborators: {
          select: PUBLIC_USER_SELECT,
        },
        _count: {
          select: {
            writingHistory: true,
          },
        },
      },
      orderBy: { updatedAt: "desc" },
    });

    return workspaces;
  }),

  delete: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { id } = input;

      // ワークスペースの所有者のみが削除できる
      const workspace = await ctx.db.workspace.findFirst({
        where: {
          id,
          userId: ctx.session.user.id,
          isDeleted: false,
        },
      });

      if (!workspace) {
        throw new Error(getTrpcMessage(ctx.locale, "workspace.notFoundOrDenied"));
      }

      // 論理削除
      const deletedWorkspace = await ctx.db.workspace.update({
        where: { id },
        data: { isDeleted: true },
      });

      revalidateExternalWorkspace(workspace.source);
      return deletedWorkspace;
    }),

  textCompletion: protectedProcedure
    .input(TextCompletionSchema)
    .mutation(async ({ ctx, input }) => {
      const { workspaceId, baseText, searchEntities, isDeepMode } = input;

      console.log("workspaceId: ", workspaceId);
      console.log("baseText: ", baseText);
      console.log("searchEntities: ", searchEntities);
      console.log("isDeepMode: ", isDeepMode);

      const workspace = await ctx.db.workspace.findFirst({
        where: {
          id: workspaceId,
          isDeleted: false,
          OR: [
            { userId: ctx.session.user.id },
            { collaborators: { some: { id: ctx.session.user.id } } },
          ],
        },
        include: {
          referencedTopicSpaces: {
            include: {
              graphNodes: true,
              graphRelationships: true,
            },
          },
        },
      });

      if (!workspace) {
        throw new Error(getTrpcMessage(ctx.locale, "workspace.notFoundOrDenied"));
      }

      console.log("isDeepMode: ", isDeepMode);

      const topicSpaceTools = isDeepMode
        ? workspace.referencedTopicSpaces.map((topicSpace) => ({
            type: "mcp" as const,
            server_label: `context-search-${topicSpace.id}`,
            server_url: `${env.NEXT_PUBLIC_BASE_URL}/api/topic-spaces/${topicSpace.id}/mcp`,
            require_approval: "never" as const,
          }))
        : [];

      // const topicSpaceTools = [
      //   {
      //     type: "mcp" as const,
      //     server_label: `context-search-${workspace.referencedTopicSpaces[0]?.name}`,
      //     server_url: `https://arstraverse.caric.jp/api/topic-spaces/cm8los72z00065adrgtn7b4tk/mcp`,
      //     require_approval: "never" as const,
      //   },
      // ];

      console.log("topicSpaceTools: ", topicSpaceTools);

      const openai = new OpenAI();

      const baseContexts = workspace.referencedTopicSpaces[0]?.graphNodes
        .filter((node) => searchEntities?.includes(node.name))
        .map((baseNode) => {
          const neighborRelationships =
            workspace.referencedTopicSpaces[0]?.graphRelationships.filter(
              (relationship) =>
                relationship.fromNodeId === baseNode.id ||
                relationship.toNodeId === baseNode.id,
            );
          const neighborNodes =
            workspace.referencedTopicSpaces[0]?.graphNodes.filter((node) =>
              neighborRelationships?.some(
                (relationship) =>
                  relationship.fromNodeId === node.id ||
                  relationship.toNodeId === node.id,
              ),
            );
          return (
            getNodeRelatedInfoHeader(ctx.locale, {
              id: baseNode.id,
              name: baseNode.name,
              label: baseNode.label,
            }) +
            neighborNodes
              ?.map((node) => {
                return ` - [${
                  neighborRelationships?.find(
                    (relationship) =>
                      relationship.fromNodeId === node.id ||
                      relationship.toNodeId === node.id,
                  )?.type
                }] -> (ID: ${node.id}, name: ${node.name}, label: ${node.label})\n`;
              })
              .join("\n\n")
          );
        })
        .join("\n");

      console.log("baseContexts: ", baseContexts);

      let response;
      try {
        response = await openai.responses.create({
          model: "gpt-6-luna",
          tools: topicSpaceTools,
          input: isDeepMode
            ? getTextCompletionDeepPrompt(ctx.locale, {
                topicSpaceId: workspace.referencedTopicSpaces[0]?.id,
                hasTools: topicSpaceTools.length > 0,
                searchEntities,
                baseText,
              })
            : getTextCompletionBasicPrompt(ctx.locale, {
                baseText,
                baseContexts: baseContexts ?? "",
              }),
        });
      } catch (error) {
        console.error(
          "MCP tool error, falling back to basic completion:",
          error,
        );
        // MCPツールが失敗した場合は基本的なテキスト補完にフォールバック
        response = await openai.responses.create({
          model: "gpt-6-luna",
          input: getTextCompletionFallbackPrompt(ctx.locale, baseText),
        });
      }

      console.log("response: ", response.output_text);

      const suggestion = response.output_text ?? "";
      const withoutBaseText = suggestion.startsWith(baseText)
        ? suggestion.slice(baseText.length)
        : suggestion;
      return withoutBaseText;
    }),

  // 部分グラフを直接受け取り、コンテキストとして利用して補完を行う
  textCompletionWithGraph: protectedProcedure
    .input(TextCompletionWithGraphSchema)
    .mutation(async ({ ctx, input }) => {
      const { workspaceId, baseText, subgraph } = input;

      const workspace = await ctx.db.workspace.findFirst({
        where: {
          id: workspaceId,
          isDeleted: false,
          OR: [
            { userId: ctx.session.user.id },
            { collaborators: { some: { id: ctx.session.user.id } } },
          ],
        },
        select: { id: true },
      });

      if (!workspace) {
        throw new Error(getTrpcMessage(ctx.locale, "workspace.notFoundOrDenied"));
      }

      const openai = new OpenAI();

      // subgraph から簡潔なコンテキストテキストを生成
      const nodeMap = new Map(subgraph.nodes.map((n) => [n.id, n]));
      const contextLines: string[] = [];
      for (const rel of subgraph.relationships) {
        const source = nodeMap.get(rel.sourceId);
        const target = nodeMap.get(rel.targetId);
        if (source && target) {
          contextLines.push(
            `(${source.label}:${source.name}) -[${rel.type}]-> (${target.label}:${target.name})`,
          );
        }
      }
      if (contextLines.length === 0) {
        // ノードのみの場合も簡単に列挙
        for (const n of subgraph.nodes) {
          contextLines.push(`(${n.label}:${n.name})`);
        }
      }
      const graphContextText = contextLines.join("\n");

      let response;
      try {
        response = await openai.responses.create({
          model: "gpt-6-luna",
          input: getTextCompletionWithGraphPrompt(ctx.locale, {
            baseText,
            graphContextText,
          }),
        });
      } catch (error) {
        // フォールバック
        response = await openai.responses.create({
          model: "gpt-6-luna",
          input: getTextCompletionWithGraphFallbackPrompt(ctx.locale, {
            baseText,
            graphContextText,
          }),
        });
      }

      const suggestion = response.output_text ?? "";
      const withoutBaseText = suggestion.startsWith(baseText)
        ? suggestion.slice(baseText.length)
        : suggestion;
      return withoutBaseText;
    }),

  // ワークスペース関連エッジの注釈一覧取得
  getWorkspaceEdgeAnnotations: protectedProcedure
    .input(
      z.object({
        edgeId: z.string(),
        workspaceId: z.string(),
      }),
    )
    .query(async ({ ctx, input }) => {
      // ワークスペースの参照トピックスペースを取得
      const workspace = await ctx.db.workspace.findUnique({
        where: { id: input.workspaceId },
        include: {
          referencedTopicSpaces: true,
        },
      });

      if (!workspace) {
        throw new Error(getTrpcMessage(ctx.locale, "workspace.notFound"));
      }

      // エッジが参照トピックスペースに属するかチェック
      const edge = await ctx.db.graphRelationship.findFirst({
        where: {
          id: input.edgeId,
          topicSpaceId: {
            in: workspace.referencedTopicSpaces.map((ts) => ts.id),
          },
        },
      });

      if (!edge) {
        throw new Error(
          getTrpcMessage(ctx.locale, "workspace.edgeNotReferenced"),
        );
      }

      // 注釈を取得
      const annotations = await ctx.db.annotation.findMany({
        where: {
          targetRelationshipId: input.edgeId,
          isDeleted: false,
        },
        include: {
          author: {
            select: {
              id: true,
              name: true,
              image: true,
            },
          },
          childAnnotations: {
            where: { isDeleted: false },
            include: {
              author: {
                select: {
                  id: true,
                  name: true,
                  image: true,
                },
              },
            },
            orderBy: { createdAt: "asc" },
          },
          histories: {
            orderBy: { createdAt: "desc" },
            take: 5,
          },
        },
        orderBy: [
          { childAnnotations: { _count: "desc" } },
          { createdAt: "desc" },
        ],
      });

      return annotations;
    }),

  // extractGraphFromWorkspace: protectedProcedure
  //   .input(z.object({ workspaceId: z.string() }))
  //   .mutation(async ({ ctx, input }) => {
  //     const { workspaceId } = input;

  //     // ワークスペースの存在確認とアクセス権限チェック
  //     const workspace = await ctx.db.workspace.findFirst({
  //       where: {
  //         id: workspaceId,
  //         isDeleted: false,
  //         OR: [
  //           { userId: ctx.session.user.id },
  //           { collaborators: { some: { id: ctx.session.user.id } } },
  //         ],
  //       },
  //       include: {
  //         referencedTopicSpaces: true,
  //       },
  //     });

  //     if (!workspace) {
  //       throw new Error("Workspace not found or access denied");
  //     }

  //     if (!workspace.content) {
  //       throw new Error("Workspace content is empty");
  //     }

  //     // TipTapコンテンツをテキストに変換
  //     const textContent = convertJsonToText(workspace.content);

  //     if (!textContent.trim()) {
  //       throw new Error("Workspace content is empty after conversion");
  //     }

  //     try {
  //       // テキストをBlobに変換してSupabaseにアップロード
  //       const textBlob = new Blob([textContent], {
  //         type: "text/plain; charset=utf-8",
  //       });

  //       const fileUrl = await storageUtils.uploadFromBlob(
  //         textBlob,
  //         BUCKETS.PATH_TO_INPUT_TXT,
  //       );

  //       if (!fileUrl) {
  //         throw new Error("ファイルのアップロードに失敗しました");
  //       }

  //       // グラフ抽出を実行
  //       const localFilePath = await writeLocalFileFromUrl(
  //         fileUrl,
  //         `workspace_${workspaceId}.txt`,
  //       );

  //       const schema = {
  //         allowedNodes: [],
  //         allowedRelationships: [],
  //       };

  //       const extractor: Extractor = new LangChainExtractor();
  //       const nodesAndRelationships = await extractor.extract({
  //         localFilePath,
  //         isPlaneTextMode: true,
  //         schema,
  //         additionalPrompt: "",
  //       });

  //       if (!nodesAndRelationships) {
  //         throw new Error("グラフ抽出に失敗しました");
  //       }

  //       // データを正規化
  //       const normalizedNodesAndRelationships = {
  //         ...nodesAndRelationships,
  //         nodes: nodesAndRelationships.nodes.map((n) => ({
  //           id: n.id,
  //           name: n.name,
  //           label: n.label,
  //           properties: n.properties ?? {},
  //           documentGraphId: null,
  //           topicSpaceId: null,
  //           createdAt: null,
  //           updatedAt: null,
  //           deletedAt: null,
  //         })),
  //         relationships: nodesAndRelationships.relationships.map((r) => ({
  //           id: r.id,
  //           type: r.type,
  //           properties: r.properties ?? {},
  //           fromNodeId: r.sourceId,
  //           toNodeId: r.targetId,
  //           documentGraphId: null,
  //           topicSpaceId: null,
  //           createdAt: null,
  //           updatedAt: null,
  //           deletedAt: null,
  //         })),
  //       };

  //       // データの曖昧性解消
  //       const disambiguatedNodesAndRelationships = dataDisambiguation(
  //         normalizedNodesAndRelationships,
  //       );
  //       const translatedGraphDocument = await completeTranslateProperties(
  //         disambiguatedNodesAndRelationships,
  //       );

  //       // フロントエンド用の形式に変換
  //       const graphDocument = formGraphDataForFrontend(
  //         disambiguatedNodesAndRelationships,
  //       );

  //       // SourceDocumentを作成
  //       const sourceDocument = await ctx.db.sourceDocument.create({
  //         data: {
  //           name: workspace.name,
  //           url: fileUrl,
  //           documentType: DocumentType.INPUT_TXT,
  //           user: { connect: { id: ctx.session.user.id } },
  //         },
  //       });

  //       // DocumentGraphを作成
  //       const documentGraph = await ctx.db.documentGraph.create({
  //         data: {
  //           user: { connect: { id: ctx.session.user.id } },
  //           sourceDocument: { connect: { id: sourceDocument.id } },
  //           dataJson: {},
  //         },
  //       });

  //       // GraphNodeとGraphRelationshipを作成
  //       await ctx.db.graphNode.createMany({
  //         data: translatedGraphDocument.nodes.map(
  //           (node: NodeTypeForFrontend) => ({
  //             id: node.id,
  //             name: node.name,
  //             label: node.label,
  //             properties: node.properties ?? {},
  //             documentGraphId: documentGraph.id,
  //           }),
  //         ),
  //       });

  //       await ctx.db.graphRelationship.createMany({
  //         data: translatedGraphDocument.relationships.map(
  //           (relationship: RelationshipTypeForFrontend) => ({
  //             id: relationship.id,
  //             fromNodeId: relationship.sourceId,
  //             toNodeId: relationship.targetId,
  //             type: relationship.type,
  //             properties: relationship.properties ?? {},
  //             documentGraphId: documentGraph.id,
  //           }),
  //         ),
  //       });

  //       // 参照しているTopicSpaceに関連付け
  //       if (workspace.referencedTopicSpaces) {
  //         const topicSpaces = await ctx.db.topicSpace.findMany({
  //           where: {
  //             id: {
  //               in: workspace.referencedTopicSpaces.map((ts) => ts.id),
  //             },
  //           },
  //         });

  //         if (topicSpaces.length > 0) {
  //           await ctx.db.sourceDocument.update({
  //             where: { id: sourceDocument.id },
  //             data: {
  //               topicSpaces: {
  //                 connect: topicSpaces.map((ts) => ({ id: ts.id })),
  //               },
  //             },
  //           });
  //         }
  //       }

  //       return {
  //         sourceDocument,
  //         documentGraph: {
  //           ...documentGraph,
  //           dataJson: graphDocument,
  //         },
  //       };
  //     } catch (error) {
  //       console.error("グラフ抽出エラー:", error);
  //       throw new Error(
  //         `グラフ抽出に失敗しました: ${error instanceof Error ? error.message : "Unknown error"}`,
  //       );
  //     }
  //   }),

  publish: protectedProcedure
    .input(z.object({ workspaceId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { workspaceId } = input;

      // ワークスペースの存在確認とアクセス権限チェック
      const workspace = await ctx.db.workspace.findFirst({
        where: {
          id: workspaceId,
          isDeleted: false,
          OR: [
            { userId: ctx.session.user.id },
            { collaborators: { some: { id: ctx.session.user.id } } },
          ],
        },
      });

      if (!workspace) {
        throw new Error(getTrpcMessage(ctx.locale, "workspace.notFoundOrDenied"));
      }

      // Workspace.statusをPUBLISHEDに更新
      const updatedWorkspace = await ctx.db.workspace.update({
        where: { id: workspaceId },
        data: {
          status: WorkspaceStatus.PUBLISHED,
        },
        include: {
          referencedTopicSpaces: {
            include: {
              graphNodes: {
                where: { deletedAt: null },
              },
              graphRelationships: {
                where: { deletedAt: null },
              },
            },
          },
          tags: true,
          user: {
            select: PUBLIC_USER_SELECT,
          },
          collaborators: {
            select: PUBLIC_USER_SELECT,
          },
        },
      });

      revalidateExternalWorkspace(workspace.source);
      return updatedWorkspace;
    }),

  getPublishedById: publicProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const { id } = input;

      // status=PUBLISHEDかつisDeleted=falseのWorkspaceのみ取得
      const workspace = await ctx.db.workspace.findFirst({
        where: {
          id,
          status: WorkspaceStatus.PUBLISHED,
          isDeleted: false,
        },
        include: {
          referencedTopicSpaces: {
            include: {
              graphNodes: {
                where: { deletedAt: null },
              },
              graphRelationships: {
                where: { deletedAt: null },
              },
            },
          },
          tags: true,
          user: {
            select: PUBLIC_USER_SELECT,
          },
        },
      });

      if (!workspace) {
        throw new Error(getTrpcMessage(ctx.locale, "workspace.publishedNotFound"));
      }

      // グラフデータの形式に変換（topic-space.tsと同じ方法を使用）
      const allNodes: GraphNode[] = workspace.referencedTopicSpaces.flatMap(
        (topicSpace: TopicSpace & { graphNodes: GraphNode[] }) =>
          topicSpace.graphNodes,
      );
      const allRelationships: GraphRelationship[] =
        workspace.referencedTopicSpaces.flatMap(
          (
            topicSpace: TopicSpace & {
              graphRelationships: GraphRelationship[];
            },
          ) => topicSpace.graphRelationships,
        );

      const graphDocument = formGraphDataForFrontend({
        nodes: allNodes,
        relationships: allRelationships,
      });

      return {
        ...workspace,
        graphDocument,
      };
    }),

  getPublishedWithStory: publicProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const { id } = input;

      const workspace = await ctx.db.workspace.findFirst({
        where: {
          id,
          status: WorkspaceStatus.PUBLISHED,
          isDeleted: false,
        },
        include: {
          referencedTopicSpaces: {
            include: {
              graphNodes: {
                where: { deletedAt: null },
              },
              graphRelationships: {
                where: { deletedAt: null },
              },
            },
          },
          tags: true,
          user: {
            select: PUBLIC_USER_SELECT,
          },
          story: {
            include: {
              referencedTopicSpace: true,
              metaNodes: {
                include: {
                  memberNodes: true,
                  summary: true,
                  storyContent: true,
                },
              },
              metaEdges: {
                include: {
                  fromMetaNode: true,
                  toMetaNode: true,
                },
              },
            },
          },
        },
      });

      if (!workspace) {
        throw new Error(getTrpcMessage(ctx.locale, "workspace.publishedNotFound"));
      }

      const allNodes: GraphNode[] = workspace.referencedTopicSpaces.flatMap(
        (topicSpace: TopicSpace & { graphNodes: GraphNode[] }) =>
          topicSpace.graphNodes,
      );
      const allRelationships: GraphRelationship[] =
        workspace.referencedTopicSpaces.flatMap(
          (
            topicSpace: TopicSpace & {
              graphRelationships: GraphRelationship[];
            },
          ) => topicSpace.graphRelationships,
        );

      const graphDocument = formGraphDataForFrontend({
        nodes: allNodes,
        relationships: allRelationships,
      });

      let metaGraphData = null;
      const story = workspace.story;
      if (story && !story.deletedAt) {
        metaGraphData = convertFromDatabase(story as StoryWithRelations);
      }

      return {
        ...workspace,
        graphDocument,
        metaGraphData,
      };
    }),

  searchPublishedNodes: protectedProcedure
    .input(SearchPublishedNodesInputSchema)
    .query(async ({ ctx, input }) => {
      return searchPublishedNodes(ctx, input);
    }),
});
