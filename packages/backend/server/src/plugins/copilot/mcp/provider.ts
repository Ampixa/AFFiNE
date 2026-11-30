import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { McpAccessMode } from '@prisma/client';
import z from 'zod/v3';

import {
  DocReader,
  DocWriter,
  FolderService,
  KanbanService,
} from '../../../core/doc';
import { DocMentionError } from '../../../core/doc/doc-mentions';
import { FolderError, foldersDocId } from '../../../core/doc/folders';
import { KanbanError } from '../../../core/doc/kanban-document';
import { PermissionAccess } from '../../../core/permission';
import {
  createSchema,
  patchSchema,
  taskRevisionSchema,
  WorkspaceTasksService,
} from '../../../core/workspaces/tasks';
import { DocumentRetrievalService } from '../retrieval/document';
import { toToolJsonSchema } from '../tools/json-schema';
import { McpAttachmentService } from './attachment';
import {
  ATTACHMENT_MIMES,
  attachmentInputSchema,
  attachmentSizeLimit,
  AttachmentUploadError,
} from './attachment-input';

type McpTextContent = {
  type: 'text';
  text: string;
};

export type WorkspaceMcpToolResult = {
  content: McpTextContent[];
  isError?: boolean;
};

export type WorkspaceMcpToolDefinition = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (
    args: Record<string, unknown>,
    options: { signal: AbortSignal }
  ) => Promise<WorkspaceMcpToolResult>;
};

export type WorkspaceMcpServer = {
  name: string;
  version: string;
  tools: WorkspaceMcpToolDefinition[];
};

type ToolExecutorInput<T extends z.ZodTypeAny> = {
  name: string;
  title: string;
  description: string;
  parser: T;
  inputSchema: Record<string, unknown>;
  execute: (
    args: z.infer<T>,
    options: { signal: AbortSignal }
  ) => Promise<WorkspaceMcpToolResult>;
};

function toolText(text: string): WorkspaceMcpToolResult {
  return {
    content: [{ type: 'text', text }],
  };
}

function toolError(message: string): WorkspaceMcpToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

function toInputError(error: z.ZodError) {
  const details = error.issues
    .map(issue => {
      const path = issue.path.join('.');
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join('; ');
  return toolError(`Invalid arguments: ${details || 'Invalid input'}`);
}

function abortIfNeeded(
  signal: AbortSignal
): WorkspaceMcpToolResult | undefined {
  if (signal.aborted) return toolError('Request aborted.');
  return;
}

function defineTool<T extends z.ZodTypeAny>(
  config: ToolExecutorInput<T>
): WorkspaceMcpToolDefinition {
  return {
    name: config.name,
    title: config.title,
    description: config.description,
    inputSchema: config.inputSchema,
    execute: async (args, options) => {
      const aborted = abortIfNeeded(options.signal);
      if (aborted) return aborted;

      const parsed = config.parser.safeParse(args ?? {});
      if (!parsed.success) return toInputError(parsed.error);
      return await config.execute(parsed.data, options);
    },
  };
}

@Injectable()
export class WorkspaceMcpProvider {
  @Inject(McpAttachmentService)
  private readonly attachments!: McpAttachmentService;

  constructor(
    private readonly ac: PermissionAccess,
    private readonly reader: DocReader,
    private readonly writer: DocWriter,
    private readonly retrieval: DocumentRetrievalService,
    private readonly kanban: KanbanService,
    private readonly tasks: WorkspaceTasksService,
    private readonly folders: FolderService
  ) {}

  async for(
    userId: string,
    workspaceId: string,
    accessMode: McpAccessMode = McpAccessMode.READ_ONLY,
    credentialId?: string
  ): Promise<WorkspaceMcpServer> {
    await this.ac.user(userId).workspace(workspaceId).assert('Workspace.Read');

    const readDocument = defineTool({
      name: 'read_document',
      title: 'Read Document',
      description: 'Read a document with given ID',
      parser: z.object({ docId: z.string() }),
      inputSchema: {
        type: 'object',
        properties: {
          docId: { type: 'string' },
        },
        required: ['docId'],
        additionalProperties: false,
      },
      execute: async ({ docId }, options) => {
        const notFoundError = toolError(`Doc with id ${docId} not found.`);

        const accessible = await this.ac
          .user(userId)
          .workspace(workspaceId)
          .doc(docId)
          .can('Doc.Read');
        if (!accessible) return notFoundError;

        const abortedAfterPermission = abortIfNeeded(options.signal);
        if (abortedAfterPermission) return abortedAfterPermission;

        const content = await this.reader.getDocMarkdown(
          workspaceId,
          docId,
          false
        );
        if (!content) return notFoundError;

        const abortedAfterRead = abortIfNeeded(options.signal);
        if (abortedAfterRead) return abortedAfterRead;

        return toolText(content.markdown);
      },
    });

    const docSearch = defineTool({
      name: 'doc_search',
      title: 'Document Search',
      description:
        'Search persisted workspace documents and return bounded passages with Page or canvas locators. Retrieval strategy is selected by the server and never includes files, blobs, attachments, or the web.',
      parser: z.object({
        query: z.string().trim().min(1).max(2000),
        doc_ids: z.array(z.string().min(1).max(128)).max(50).optional(),
        limit: z.number().int().min(1).max(20).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          doc_ids: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 50,
          },
          limit: { type: 'integer', minimum: 1, maximum: 20 },
        },
        required: ['query'],
        additionalProperties: false,
      },
      execute: async ({ query, doc_ids, limit }, options) => {
        let result;
        try {
          result = await this.retrieval.search(
            { user: userId, workspace: workspaceId },
            query,
            doc_ids,
            limit ?? 10,
            options.signal
          );
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === 'SEARCH_UNAVAILABLE'
          ) {
            return toolError(
              'SEARCH_UNAVAILABLE: Workspace search has no available search backend. ' +
                'Ask the server administrator to enable or restore the keyword indexer ' +
                'or embedding service. This is not an empty search result. ' +
                'Documents with known IDs can still be read with read_document.'
            );
          }
          throw error;
        }
        return toolText(
          JSON.stringify({
            retrieval_mode: result.retrievalMode,
            degraded_reason: result.degradedReason,
            coverage: result.coverage,
            hits: result.hits.map(hit => ({
              doc_id: hit.docId,
              title: hit.title,
              excerpt: hit.excerpt,
              visibility: hit.visibility,
              block_id: hit.blockId,
              element_id: hit.elementId,
              frame_id: hit.frameId,
            })),
          })
        );
      },
    });

    const kanbanId = z.string().min(1).max(128);
    const boardArgs = { docId: kanbanId, blockId: kanbanId, viewId: kanbanId };
    const boardProperties = {
      docId: { type: 'string', minLength: 1, maxLength: 128 },
      blockId: { type: 'string', minLength: 1, maxLength: 128 },
      viewId: { type: 'string', minLength: 1, maxLength: 128 },
    };
    const columnProperty = {
      type: ['string', 'null'],
      minLength: 1,
      maxLength: 128,
      description:
        'Status option ID returned by read_kanban_board; null means Ungrouped. Never pass a column name.',
    };
    const executeKanban = async <T extends object>(
      docId: string,
      write: boolean,
      signal: AbortSignal,
      action: () => Promise<T>
    ): Promise<WorkspaceMcpToolResult> => {
      if (
        write &&
        (accessMode !== McpAccessMode.READ_WRITE || !env.mcpWriteEnabled)
      ) {
        return toolError('Kanban writes are disabled.');
      }
      const accessible = await this.ac
        .user(userId)
        .workspace(workspaceId)
        .doc(docId)
        .can(write ? 'Doc.Update' : 'Doc.Read');
      if (!accessible) return toolError(`Doc with id ${docId} not found.`);
      const aborted = abortIfNeeded(signal);
      if (aborted) return aborted;
      try {
        const result = await action();
        return toolText(JSON.stringify({ docId, ...result }));
      } catch (error) {
        // Document contents and infrastructure errors must not leak through MCP.
        if (signal.aborted)
          return toolError(
            'Request aborted. Check the board before retrying a write.'
          );
        return toolError(
          error instanceof KanbanError
            ? error.message
            : 'KANBAN_UNAVAILABLE: The board could not be read or saved. Retry later; reuse requestId for create retries.'
        );
      }
    };
    const listKanbanBoards = defineTool({
      name: 'list_kanban_boards',
      title: 'List Kanban Boards',
      description:
        'Discover database Kanban views in a known document, including blockId/viewId and support status. Use doc_search or a document link to obtain docId first.',
      parser: z.object({ docId: kanbanId }).strict(),
      inputSchema: {
        type: 'object',
        properties: { docId: boardProperties.docId },
        required: ['docId'],
        additionalProperties: false,
      },
      execute: async ({ docId }, { signal }) =>
        executeKanban(docId, false, signal, () =>
          this.kanban.read(workspaceId, docId, signal, board =>
            board.listBoards()
          )
        ),
    });
    const readKanbanBoard = defineTool({
      name: 'read_kanban_board',
      title: 'Read Kanban Board',
      description:
        'Read single-select Kanban columns and paginated tasks with stable IDs. Returns all database rows in source order, not the view filter or manual card order. Read before creating or moving tasks.',
      parser: z
        .object({
          ...boardArgs,
          offset: z.number().int().min(0).max(1000000).default(0),
          limit: z.number().int().min(1).max(100).default(50),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          ...boardProperties,
          offset: { type: 'integer', minimum: 0, maximum: 1000000, default: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        },
        required: ['docId', 'blockId', 'viewId'],
        additionalProperties: false,
      },
      execute: async ({ docId, blockId, viewId, offset, limit }, { signal }) =>
        executeKanban(docId, false, signal, () =>
          this.kanban.read(workspaceId, docId, signal, board =>
            board.readBoard(blockId, viewId, offset, limit)
          )
        ),
    });

    const folderError = (error: unknown, signal: AbortSignal) =>
      toolError(
        signal.aborted
          ? 'Request aborted. Check list_folders before retrying.'
          : error instanceof FolderError
            ? error.message
            : 'FOLDERS_UNAVAILABLE: Folders could not be read or saved. Retry later.'
      );
    const listFolderTool = defineTool({
      name: 'list_folders',
      title: 'List Folders',
      description:
        'List the workspace sidebar folders (Organize section) with their id, name, parentId and the ids of docs filed in each. Use a folder id with add_document_to_folder.',
      parser: z.object({}).strict(),
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      execute: async (_args, { signal }) => {
        const accessible = await this.ac
          .user(userId)
          .workspace(workspaceId)
          .doc(foldersDocId(workspaceId))
          .can('Doc.Read');
        if (!accessible) return toolError('Folders are not accessible.');
        try {
          const folders = await this.folders.list(workspaceId, signal);
          const workspace = this.ac.user(userId).workspace(workspaceId);
          const ids = [...new Set(folders.flatMap(folder => folder.docIds))];
          const readable = new Set<string>();
          // Bound each permission query, and never return private doc identifiers.
          for (let offset = 0; offset < ids.length; offset += 100) {
            signal.throwIfAborted();
            const permitted = await workspace.docs(
              ids.slice(offset, offset + 100).map(docId => ({ docId })),
              'Doc.Read'
            );
            for (const { docId } of permitted) readable.add(docId);
          }
          if (!(await workspace.doc(foldersDocId(workspaceId)).can('Doc.Read')))
            return toolError('Folders are not accessible.');
          signal.throwIfAborted();
          return toolText(
            JSON.stringify({
              folders: folders.map(folder => ({
                ...folder,
                docIds: folder.docIds.filter(id => readable.has(id)),
              })),
            })
          );
        } catch (error) {
          return folderError(error, signal);
        }
      },
    });

    const tools = [
      readDocument,
      docSearch,
      listKanbanBoards,
      readKanbanBoard,
      listFolderTool,
    ];

    if (accessMode === McpAccessMode.READ_WRITE && env.mcpWriteEnabled) {
      if (credentialId) {
        const limit = attachmentSizeLimit();
        const parser = attachmentInputSchema(limit);
        tools.push(
          defineTool({
            name: 'upload_attachment',
            title: 'Upload Attachment',
            description: `Upload a file as a native attachment block in an editable document. Allowed MIME types: ${ATTACHMENT_MIMES.join(', ')}. Maximum ${limit} decoded bytes (default 10 MiB; server ceiling 25 MiB), plus workspace quotas and 20 attempts/hour/credential. Send canonical contentBase64 with matching file extension. Reuse requestId and identical arguments on retries. afterBlockId is optional; otherwise append to the last page note. Downloads require workspace membership AND source document read access, even if the document is published. No URL or local-path fetching.`,
            parser,
            inputSchema: toToolJsonSchema(parser),
            execute: async (args, { signal }) => {
              try {
                return toolText(
                  JSON.stringify(
                    await this.attachments.upload(
                      userId,
                      workspaceId,
                      credentialId,
                      args,
                      signal
                    )
                  )
                );
              } catch (error) {
                return toolError(
                  error instanceof AttachmentUploadError
                    ? error.message
                    : 'UPLOAD_UNAVAILABLE: Upload could not be confirmed. Check the document and retry with the same requestId.'
                );
              }
            },
          })
        );
      }
      const createDocument = defineTool({
        name: 'create_document',
        title: 'Create Document',
        description:
          'Create a new document in the workspace with the given title and markdown content. Returns the ID of the created document. Supports Markdown pipe tables with a header and separator row; these become editable simple tables, not database views. Does not insert databases or images. For tasks on an existing Kanban board, use create_kanban_task. Links written as [text](/workspace/<workspaceId>/<docId>) become @ mentions of that doc, which nests it under this doc in the sidebar; keep the ones read_document returns to keep sub-docs.',
        parser: z.object({
          title: z.string().min(1),
          content: z.string(),
        }),
        inputSchema: {
          type: 'object',
          properties: {
            title: {
              type: 'string',
              description: 'The title of the new document',
            },
            content: {
              type: 'string',
              description: 'The markdown content for the document body',
            },
          },
          required: ['title', 'content'],
          additionalProperties: false,
        },
        execute: async ({ title, content }, options) => {
          try {
            await this.ac
              .user(userId)
              .workspace(workspaceId)
              .assert('Workspace.CreateDoc');

            const abortedAfterPermission = abortIfNeeded(options.signal);
            if (abortedAfterPermission) return abortedAfterPermission;

            const sanitizedTitle = title.replace(/[\r\n]+/g, ' ').trim();
            if (!sanitizedTitle) throw new Error('Title cannot be empty');
            const strippedContent = content.replace(
              /^[ \t]{0,3}#\s+[^\n]*#*\s*\n*/,
              ''
            );
            const result = await this.writer.createDoc(
              workspaceId,
              sanitizedTitle,
              strippedContent,
              userId
            );

            return toolText(
              JSON.stringify({
                success: true,
                docId: result.docId,
                message: `Document "${title}" created successfully`,
              })
            );
          } catch (error) {
            return toolError(
              `Failed to create document: ${error instanceof Error ? error.message : 'Unknown error'}`
            );
          }
        },
      });

      const updateDocument = defineTool({
        name: 'update_document',
        title: 'Update Document',
        description:
          'Update an existing document with new markdown content (body only). Uses structural diffing to apply minimal changes, preserving document history and enabling real-time collaboration. Supports editable simple tables written as Markdown pipe tables with a header and separator row. This does NOT update the document title, databases, or images. Use create_kanban_task or move_kanban_task for Kanban cards. Links written as [text](/workspace/<workspaceId>/<docId>) become @ mentions of that doc, which nests it under this doc in the sidebar; keep the ones read_document returns to keep sub-docs.',
        parser: z.object({
          docId: z.string(),
          content: z.string(),
        }),
        inputSchema: {
          type: 'object',
          properties: {
            docId: {
              type: 'string',
              description: 'The ID of the document to update',
            },
            content: {
              type: 'string',
              description:
                'The complete new markdown content for the document body (do NOT include a title H1)',
            },
          },
          required: ['docId', 'content'],
          additionalProperties: false,
        },
        execute: async ({ docId, content }, options) => {
          const notFoundError = toolError(`Doc with id ${docId} not found.`);

          const accessible = await this.ac
            .user(userId)
            .workspace(workspaceId)
            .doc(docId)
            .can('Doc.Update');
          if (!accessible) return notFoundError;

          const abortedBeforeWrite = abortIfNeeded(options.signal);
          if (abortedBeforeWrite) return abortedBeforeWrite;

          try {
            await this.writer.updateDoc(workspaceId, docId, content, userId);
            return toolText(
              JSON.stringify({
                success: true,
                docId,
                message: 'Document updated successfully',
              })
            );
          } catch (error) {
            return toolError(
              `Failed to update document: ${error instanceof Error ? error.message : 'Unknown error'}`
            );
          }
        },
      });

      const updateDocumentMeta = defineTool({
        name: 'update_document_meta',
        title: 'Update Document Metadata',
        description: 'Update document metadata (currently title only).',
        parser: z.object({
          docId: z.string(),
          title: z.string().min(1),
        }),
        inputSchema: {
          type: 'object',
          properties: {
            docId: {
              type: 'string',
              description: 'The ID of the document to update',
            },
            title: {
              type: 'string',
              description: 'The new document title',
            },
          },
          required: ['docId', 'title'],
          additionalProperties: false,
        },
        execute: async ({ docId, title }, options) => {
          const notFoundError = toolError(`Doc with id ${docId} not found.`);

          const accessible = await this.ac
            .user(userId)
            .workspace(workspaceId)
            .doc(docId)
            .can('Doc.Update');
          if (!accessible) return notFoundError;

          const abortedAfterPermission = abortIfNeeded(options.signal);
          if (abortedAfterPermission) return abortedAfterPermission;

          try {
            const sanitizedTitle = title.replace(/[\r\n]+/g, ' ').trim();
            if (!sanitizedTitle) throw new Error('Title cannot be empty');

            await this.writer.updateDocMeta(
              workspaceId,
              docId,
              { title: sanitizedTitle },
              userId
            );

            return toolText(
              JSON.stringify({
                success: true,
                docId,
                message: 'Document title updated successfully',
              })
            );
          } catch (error) {
            return toolError(
              `Failed to update document metadata: ${error instanceof Error ? error.message : 'Unknown error'}`
            );
          }
        },
      });

      const createKanbanTask = defineTool({
        name: 'create_kanban_task',
        title: 'Create Kanban Task',
        description:
          'Create a plain-text card in an existing, unfiltered single-select Kanban view. Use columnId from read_kanban_board. Generate a requestId once and reuse it for retries to avoid duplicate tasks; use a new ID for each new task.',
        parser: z
          .object({
            ...boardArgs,
            title: z.string().trim().min(1).max(1000),
            columnId: kanbanId.nullable(),
            requestId: z
              .string()
              .min(8)
              .max(128)
              .regex(/^[a-zA-Z0-9_-]+$/),
          })
          .strict(),
        inputSchema: {
          type: 'object',
          properties: {
            ...boardProperties,
            title: { type: 'string', minLength: 1, maxLength: 1000 },
            columnId: columnProperty,
            requestId: {
              type: 'string',
              minLength: 8,
              maxLength: 128,
              pattern: '^[a-zA-Z0-9_-]+$',
            },
          },
          required: [
            'docId',
            'blockId',
            'viewId',
            'title',
            'columnId',
            'requestId',
          ],
          additionalProperties: false,
        },
        execute: async (
          { docId, blockId, viewId, title, columnId, requestId },
          { signal }
        ) =>
          executeKanban(docId, true, signal, () =>
            this.kanban.write(workspaceId, docId, userId, signal, board =>
              board.createTask(
                blockId,
                viewId,
                title,
                columnId,
                requestId,
                userId
              )
            )
          ),
      });
      const moveKanbanTask = defineTool({
        name: 'move_kanban_task',
        title: 'Move Kanban Task',
        description:
          'Move an existing card to a returned columnId (or null for Ungrouped) in an unfiltered single-select Kanban view. Changes only its status and edit metadata; preserves title, other properties, and view ordering. Moving to its current column is a no-op.',
        parser: z
          .object({
            ...boardArgs,
            taskId: kanbanId,
            columnId: kanbanId.nullable(),
          })
          .strict(),
        inputSchema: {
          type: 'object',
          properties: {
            ...boardProperties,
            taskId: boardProperties.blockId,
            columnId: columnProperty,
          },
          required: ['docId', 'blockId', 'viewId', 'taskId', 'columnId'],
          additionalProperties: false,
        },
        execute: async (
          { docId, blockId, viewId, taskId, columnId },
          { signal }
        ) =>
          executeKanban(docId, true, signal, () =>
            this.kanban.write(workspaceId, docId, userId, signal, board =>
              board.moveTask(blockId, viewId, taskId, columnId, userId)
            )
          ),
      });
      const addDocumentToFolder = defineTool({
        name: 'add_document_to_folder',
        title: 'Add Document To Folder',
        description:
          'File an existing document into a sidebar folder (appended last). Use folderId from list_folders. Adding a doc already in that folder is a no-op. Does not remove it from other folders.',
        parser: z
          .object({
            docId: z.string().min(1).max(128),
            folderId: z.string().min(1).max(128),
          })
          .strict(),
        inputSchema: {
          type: 'object',
          properties: {
            docId: { type: 'string', minLength: 1, maxLength: 128 },
            folderId: { type: 'string', minLength: 1, maxLength: 128 },
          },
          required: ['docId', 'folderId'],
          additionalProperties: false,
        },
        execute: async ({ docId, folderId }, { signal }) => {
          const workspace = this.ac.user(userId).workspace(workspaceId);
          // Same check the sync gateway applies to browser edits of the folders doc.
          const [canFile, canSeeDoc] = await Promise.all([
            workspace.doc(foldersDocId(workspaceId)).can('Doc.Update'),
            workspace.doc(docId).can('Doc.Read'),
          ]);
          if (!canSeeDoc) return toolError(`Doc with id ${docId} not found.`);
          if (!canFile) return toolError('Folders are not editable.');
          const aborted = abortIfNeeded(signal);
          if (aborted) return aborted;
          try {
            const authorize = async () => {
              if (!env.mcpWriteEnabled)
                throw new FolderError(
                  'WRITE_DISABLED: Document writes are disabled.'
                );
              if (docId === workspaceId || docId.startsWith('db$'))
                throw new FolderError(
                  'DOCUMENT_NOT_FOUND: Document not found.'
                );
              await workspace
                .doc(foldersDocId(workspaceId))
                .assert('Doc.Update');
              await workspace.doc(docId).assert('Doc.Read');
            };
            const result = await this.folders.addDoc(
              workspaceId,
              folderId,
              docId,
              userId,
              signal,
              authorize
            );
            return toolText(JSON.stringify({ docId, folderId, ...result }));
          } catch (error) {
            return folderError(error, signal);
          }
        },
      });
      const addChildDocument = defineTool({
        name: 'add_child_document',
        title: 'Add Child Document',
        description:
          'Nest an existing document under another one in the sidebar by appending an @ mention of the child at the end of the parent body. Adding a child the parent already mentions is a no-op.',
        parser: z
          .object({
            parentDocId: z.string().min(1).max(128),
            childDocId: z.string().min(1).max(128),
          })
          .strict()
          .refine(args => args.parentDocId !== args.childDocId, {
            message: 'A document cannot be its own child',
          }),
        inputSchema: {
          type: 'object',
          properties: {
            parentDocId: { type: 'string', minLength: 1, maxLength: 128 },
            childDocId: { type: 'string', minLength: 1, maxLength: 128 },
          },
          required: ['parentDocId', 'childDocId'],
          additionalProperties: false,
        },
        execute: async ({ parentDocId, childDocId }, { signal }) => {
          const workspace = this.ac.user(userId).workspace(workspaceId);
          const [canEdit, canSee] = await Promise.all([
            workspace.doc(parentDocId).can('Doc.Update'),
            workspace.doc(childDocId).can('Doc.Read'),
          ]);
          if (!canEdit)
            return toolError(`Doc with id ${parentDocId} not found.`);
          if (!canSee) return toolError(`Doc with id ${childDocId} not found.`);
          const aborted = abortIfNeeded(signal);
          if (aborted) return aborted;
          try {
            const authorize = async () => {
              if (!env.mcpWriteEnabled)
                throw new DocMentionError(
                  'WRITE_DISABLED: Document writes are disabled.'
                );
              if (
                [parentDocId, childDocId].some(
                  id => id === workspaceId || id.startsWith('db$')
                )
              )
                throw new DocMentionError(
                  'DOCUMENT_NOT_FOUND: Document not found.'
                );
              await workspace.doc(parentDocId).assert('Doc.Update');
              await workspace.doc(childDocId).assert('Doc.Read');
            };
            const result = await this.writer.addDocMention(
              workspaceId,
              parentDocId,
              childDocId,
              userId,
              signal,
              authorize
            );
            return toolText(
              JSON.stringify({ parentDocId, childDocId, ...result })
            );
          } catch (error) {
            const aborted = abortIfNeeded(signal);
            if (aborted) return aborted;
            return toolError(
              error instanceof DocMentionError ||
                error instanceof NotFoundException
                ? error.message
                : 'DOCUMENT_UNAVAILABLE: The parent document could not be updated. Retry later.'
            );
          }
        },
      });
      tools.push(
        createDocument,
        updateDocument,
        updateDocumentMeta,
        createKanbanTask,
        moveKanbanTask,
        addDocumentToFolder,
        addChildDocument
      );
    }

    if (this.tasks) {
      const service = this.tasks;
      const id = z.string().min(1).max(128);
      const add = <S extends z.ZodTypeAny>(
        name: string,
        description: string,
        parser: S,
        run: (args: z.infer<S>) => Promise<unknown>
      ) => {
        tools.push(
          defineTool({
            name,
            title: name.replaceAll('_', ' '),
            description,
            parser,
            inputSchema: toToolJsonSchema(parser),
            execute: async args => {
              try {
                return toolText(JSON.stringify(await run(args)));
              } catch {
                return toolError(
                  'Task operation failed. Verify access, input and current revision. Do not retry an uncertain mutation without reading the task.'
                );
              }
            },
          })
        );
      };
      add(
        'list_task_members',
        'List active member identifiers and display names for task assignment; excludes emails.',
        z.object({}).strict(),
        () => service.members(userId, workspaceId)
      );
      add(
        'list_tasks',
        'List accessible workspace tasks; follow nextCursor. Does not read document contents.',
        z
          .object({
            cursor: z.string().optional(),
            limit: z.number().int().min(1).max(100).optional(),
          })
          .strict(),
        args =>
          service.list(
            userId,
            workspaceId,
            args.cursor,
            String(args.limit ?? 50)
          )
      );
      add(
        'read_task',
        'Read task details, activity, comments and only permitted document links.',
        z.object({ taskId: id }).strict(),
        args => service.get(userId, workspaceId, args.taskId)
      );
      add(
        'list_task_comments',
        'Read paginated task conversation. No document previews are fetched.',
        z.object({ taskId: id, cursor: z.string().optional() }).strict(),
        args => service.comments(userId, workspaceId, args.taskId, args.cursor)
      );
      if (accessMode === McpAccessMode.READ_WRITE) {
        add(
          'create_task',
          'Create a task. Members create self-assigned tasks with default priority and no deadline; admins may assign others. Do not retry an ambiguous create; inspect list first.',
          createSchema,
          args => service.create(userId, workspaceId, args)
        );
        add(
          'update_task',
          'Update task fields using expectedUpdatedAt from read_task. Members may update own progress and optional structure or archive tasks they created; only admins may restore or set ownership, deadlines, priority and title. Moving to doing/done with unresolved prerequisites requires acknowledgeOpenBlockers:true after reviewing read_task warnings.',
          patchSchema.extend({ taskId: id }),
          ({ taskId, ...patch }) =>
            service.update(userId, workspaceId, taskId, patch)
        );
        add(
          'set_task_dependencies',
          'Replace the prerequisites of a task you can edit. Read first and pass expectedUpdatedAt. New dependencies must be accessible tasks in this workspace; cycles are refused. Inaccessible existing prerequisites cannot be silently removed by replacing the visible list.',
          z
            .object({
              taskId: id,
              blockedByIds: z.array(id).max(50),
              expectedUpdatedAt: z.number().int(),
            })
            .strict(),
          ({ taskId, ...patch }) =>
            service.update(userId, workspaceId, taskId, patch)
        );
        add(
          'archive_task',
          'Reversibly archive a task you created, or any permitted task as an admin. Keeps comments, history and linked documents. Pass expectedUpdatedAt from read_task. Archived tasks remain in list_tasks with archived=true.',
          taskRevisionSchema.extend({ taskId: id }),
          ({ taskId, ...revision }) =>
            service.archive(userId, workspaceId, taskId, revision)
        );
        add(
          'restore_task',
          'Restore an archived task. Workspace admins only. Pass expectedUpdatedAt from read_task; existing documents, comments and history are retained.',
          taskRevisionSchema.extend({ taskId: id }),
          ({ taskId, ...revision }) =>
            service.archive(userId, workspaceId, taskId, revision, true)
        );
        add(
          'link_task_document',
          'Link or unlink an accessible context document on your assigned task; admins may manage others. Document read access required. Linking never grants access.',
          z
            .object({
              taskId: id,
              docId: id,
              remove: z.boolean().default(false),
            })
            .strict(),
          args =>
            service.link(
              userId,
              workspaceId,
              args.taskId,
              args.docId,
              args.remove
            )
        );
        add(
          'add_task_comment',
          'Post a plain-text comment, with optional HTTP(S) links. All task readers can comment. Do not retry an ambiguous submission without checking comments.',
          z
            .object({ taskId: id, body: z.string().trim().min(1).max(10000) })
            .strict(),
          args =>
            service.comment(userId, workspaceId, args.taskId, {
              body: args.body,
            })
        );
        add(
          'edit_task_comment',
          'Edit your own comment with expectedUpdatedAt from list_task_comments; cannot edit other authors.',
          z
            .object({
              taskId: id,
              commentId: id,
              body: z.string().trim().min(1).max(10000),
              expectedUpdatedAt: z.number().int(),
            })
            .strict(),
          args =>
            service.comment(
              userId,
              workspaceId,
              args.taskId,
              { body: args.body, expectedUpdatedAt: args.expectedUpdatedAt },
              args.commentId
            )
        );
      }
    }

    return {
      name: `AFFiNE MCP Server for Workspace ${workspaceId}`,
      version: '1.1.0',
      tools,
    };
  }
}
