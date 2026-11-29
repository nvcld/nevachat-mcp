/**
 * Chatwoot message tools
 *
 * Customer-supplied text is untrusted: content is redacted (when enabled),
 * encoded so it cannot forge markdown structure, and output is size-bounded.
 */

import { z } from "zod";
import { getClient } from "../services/chatwoot-client.js";
import { ResponseFormat } from "../constants.js";
import { AccountIdSchema, ResponseFormatSchema } from "../schemas/common.js";
import { getConfig } from "../config.js";
import {
  UNTRUSTED_NOTICE,
  encodeUntrusted,
  maybeRedact,
  messageTypeName,
  truncate,
} from "../services/sanitize.js";

const MESSAGES_PATH =
  "/api/v1/accounts/{account_id}/conversations/{conversation_id}/messages" as const;

/** Hard safety bound on page requests (Chatwoot pages hold 20 messages). */
const MAX_PAGES = 500;

function errorResult(text: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text }],
  };
}

/** Map an upstream failure to a fixed message. Never includes response bodies. */
function statusMessage(status: number | undefined): string {
  switch (status) {
    case 400:
      return "Error: Bad request. Please check your input parameters.";
    case 401:
      return "Error: Authentication failed. Please check your credentials.";
    case 403:
      return "Error: Permission denied. You don't have access to this resource.";
    case 404:
      return "Error: Resource not found. Please check the IDs are correct.";
    case 422:
      return "Error: Validation failed. Please check your input data format.";
    case 429:
      return "Error: Rate limit exceeded. Please wait before making more requests.";
    case 500:
    case 502:
    case 503:
    case 504:
      return "Error: Chatwoot server error. Please try again later.";
    default:
      return status
        ? `Error: API request failed with status ${status}`
        : "Error: Request to Chatwoot failed.";
  }
}

const REDIRECT_MESSAGE =
  "Error: Chatwoot responded with a redirect, which is refused (credentials are never forwarded). Check CHATWOOT_BASE_URL.";

/**
 * Schema for listing messages in a conversation
 */
export const ListMessagesSchema = AccountIdSchema.extend({
  conversation_id: z
    .number()
    .int()
    .positive()
    .describe("The ID of the conversation"),
  before: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Only fetch messages older than this message ID. Use the next_before value from a previous call to continue paging."
    ),
})
  .merge(ResponseFormatSchema)
  .strict();

export type ListMessagesInput = z.infer<typeof ListMessagesSchema>;

interface SafeMessage {
  id: number;
  content: string | null;
  message_type: string;
  created_at: number;
  sender: { id: number | null; name: string | null; type: string | null } | null;
  attachments: { file_type: string }[];
  private: boolean;
}

/** Chatwoot pages hold 20 messages; a shorter page means history is exhausted. */
const PAGE_SIZE = 20;
const MAX_SENDER_NAME_CHARS = 200;
const TOO_LARGE_ERROR =
  "output exceeded CHATWOOT_MAX_OUTPUT_CHARS; page with before/next_before or raise the limit";

function toSafeMessage(msg: any, redact: boolean, contentCap: number): SafeMessage {
  return {
    id: msg.id,
    content:
      typeof msg.content === "string"
        ? truncate(maybeRedact(msg.content, redact), contentCap).text
        : null,
    message_type: messageTypeName(msg.message_type),
    created_at: typeof msg.created_at === "number" ? msg.created_at : 0,
    sender: msg.sender
      ? {
          id: typeof msg.sender.id === "number" ? msg.sender.id : null,
          name:
            typeof msg.sender.name === "string"
              ? truncate(maybeRedact(msg.sender.name, redact), MAX_SENDER_NAME_CHARS).text
              : null,
          type: typeof msg.sender.type === "string" ? msg.sender.type : null,
        }
      : null,
    attachments: Array.isArray(msg.attachments)
      ? msg.attachments.map((a: any) => ({
          file_type: typeof a?.file_type === "string" ? a.file_type : "unknown",
        }))
      : [],
    private: Boolean(msg.private),
  };
}

function renderMessageMarkdown(msg: SafeMessage): string {
  const timestamp = new Date(msg.created_at * 1000).toISOString();
  const sender = msg.sender
    ? `${encodeUntrusted(msg.sender.name ?? "Unknown")} (${encodeUntrusted(msg.sender.type ?? "")})`
    : "Unknown";
  const lines = [
    `## Message #${msg.id}`,
    `**From**: ${sender}`,
    `**Time**: ${timestamp}`,
    `**Type**: ${msg.message_type}${msg.private ? " (Private)" : ""}`,
    "",
    `> ${msg.content ? encodeUntrusted(msg.content) : "(no content)"}`,
    "",
  ];
  if (msg.attachments.length > 0) {
    const kinds = msg.attachments.map((a) => a.file_type).join(", ");
    lines.push(`**Attachments**: ${msg.attachments.length} file(s) (${kinds})`, "");
  }
  return lines.join("\n");
}

interface RenderInput {
  conversationId: number;
  messages: SafeMessage[];
  truncated: boolean;
  nextBefore: number | null;
  markdown: boolean;
}

function render(input: RenderInput) {
  const output: Record<string, any> = {
    notice: UNTRUSTED_NOTICE,
    conversation_id: input.conversationId,
    messages: input.messages,
    fetched_count: input.messages.length,
    truncated: input.truncated,
    next_before: input.nextBefore,
  };
  if (!input.markdown) {
    return { output, text: JSON.stringify(output, null, 2) };
  }
  const lines = [
    UNTRUSTED_NOTICE,
    "",
    `# Messages in Conversation #${input.conversationId}`,
    "",
    `Messages returned: ${input.messages.length} (oldest first)`,
  ];
  if (input.truncated && input.nextBefore !== null) {
    lines.push(
      `Output truncated. Older messages exist: call again with before=${input.nextBefore} to continue.`
    );
  }
  lines.push("");
  for (const m of input.messages) lines.push(renderMessageMarkdown(m));
  return { output, text: lines.join("\n") };
}

/**
 * List messages in a conversation (full history, paged via `before`)
 */
export async function listMessages(params: ListMessagesInput) {
  try {
    const config = getConfig();
    const client = getClient();

    const seen = new Map<number, any>();
    let cursor: number | undefined = params.before;
    let capped = false;

    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, error, response } = await client.GET(MESSAGES_PATH, {
        params: {
          path: {
            account_id: params.account_id,
            conversation_id: params.conversation_id,
          },
          query: cursor !== undefined ? ({ before: cursor } as any) : undefined,
        } as any,
      });

      if (error || !data) {
        return errorResult(statusMessage(response?.status));
      }

      const raw = (data as any).payload ?? data;
      const batch: any[] = Array.isArray(raw) ? raw : [];

      let added = 0;
      let minId = cursor;
      for (const msg of batch) {
        if (typeof msg?.id !== "number") continue;
        if (!seen.has(msg.id)) {
          seen.set(msg.id, msg);
          added++;
        }
        if (minId === undefined || msg.id < minId) minId = msg.id;
      }

      // No new messages, or the cursor did not move: stop (no-progress guard)
      if (added === 0 || minId === undefined || minId === cursor) break;
      cursor = minId;

      if (seen.size >= config.maxMessages) {
        // Only report truncation if older messages really exist.
        if (batch.length < PAGE_SIZE) break;
        const peek = await client.GET(MESSAGES_PATH, {
          params: {
            path: {
              account_id: params.account_id,
              conversation_id: params.conversation_id,
            },
            query: { before: cursor } as any,
          } as any,
        });
        if (peek.error || !peek.data) {
          capped = true; // unknown: assume older messages exist
          break;
        }
        const peekRaw = (peek.data as any).payload ?? peek.data;
        const older = Array.isArray(peekRaw)
          ? peekRaw.some((m: any) => typeof m?.id === "number" && !seen.has(m.id))
          : false;
        capped = older;
        break;
      }
    }

    // Chronological, oldest first
    let ordered = [...seen.values()].sort(
      (a, b) => (a.created_at ?? 0) - (b.created_at ?? 0) || a.id - b.id
    );

    let truncated = false;
    if (ordered.length > config.maxMessages) {
      ordered = ordered.slice(ordered.length - config.maxMessages);
      truncated = true;
    } else if (capped) {
      truncated = true;
    }

    if (ordered.length === 0) {
      const output = {
        notice: UNTRUSTED_NOTICE,
        conversation_id: params.conversation_id,
        messages: [],
        fetched_count: 0,
        truncated: false,
        next_before: null,
      };
      return {
        content: [
          {
            type: "text" as const,
            text: `No messages found in conversation #${params.conversation_id}`,
          },
        ],
        structuredContent: output,
      };
    }

    const markdown = params.response_format === ResponseFormat.MARKDOWN;
    const contentCap = Math.min(8000, Math.floor(config.maxOutputChars / 4));
    let messages = ordered.map((m) => toSafeMessage(m, config.redactPii, contentCap));
    // Resume point = MINIMUM id returned (created_at order may disagree with id order)
    const minId = (list: SafeMessage[]) => Math.min(...list.map((m) => m.id));
    let nextBefore: number | null = truncated ? minId(messages) : null;

    const doRender = () =>
      render({
        conversationId: params.conversation_id,
        messages,
        truncated,
        nextBefore,
        markdown,
      });
    let rendered = doRender();

    // Enforce output cap by dropping the oldest messages
    while (rendered.text.length > config.maxOutputChars && messages.length > 1) {
      // Drop in proportion to the overshoot to avoid quadratic re-rendering
      const ratio = config.maxOutputChars / rendered.text.length;
      const keep = Math.max(1, Math.min(messages.length - 1, Math.floor(messages.length * ratio)));
      messages = messages.slice(messages.length - keep);
      truncated = true;
      nextBefore = minId(messages);
      rendered = doRender();
    }

    if (!markdown) {
      if (rendered.text.length > config.maxOutputChars) {
        // Never slice JSON: return a small, valid object instead.
        const fallback = {
          truncated: true,
          notice: UNTRUSTED_NOTICE,
          error: TOO_LARGE_ERROR,
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(fallback, null, 2) }],
          structuredContent: fallback,
        };
      }
      return {
        content: [{ type: "text" as const, text: rendered.text }],
        structuredContent: rendered.output,
      };
    }

    // Markdown safety net
    const finalText = truncate(rendered.text, config.maxOutputChars);
    if (finalText.truncated) rendered.output.truncated = true;

    return {
      content: [{ type: "text" as const, text: finalText.text }],
      structuredContent: rendered.output,
    };
  } catch (error) {
    if (error instanceof Error && error.name === "RedirectRefusedError") {
      return errorResult(REDIRECT_MESSAGE);
    }
    return errorResult(
      error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")
        ? "Error: Request to Chatwoot timed out."
        : "Error: Request to Chatwoot failed."
    );
  }
}

/**
 * Schema for creating a message. Only private internal notes are supported:
 * message_type and private are intentionally not accepted from callers.
 */
export const CreateMessageSchema = AccountIdSchema.extend({
  conversation_id: z
    .number()
    .int()
    .positive()
    .describe("The ID of the conversation"),
  content: z
    .string()
    .min(1)
    .max(10000)
    .describe("The internal note text (private, never visible to the customer)"),
}).strict();

export type CreateMessageInput = z.infer<typeof CreateMessageSchema>;

/**
 * Create a private internal note in a conversation
 */
export async function createMessage(params: CreateMessageInput) {
  try {
    const client = getClient();

    const { data, error, response } = await client.POST(MESSAGES_PATH, {
      params: {
        path: {
          account_id: params.account_id,
          conversation_id: params.conversation_id,
        },
      },
      body: {
        content: params.content,
        message_type: "outgoing",
        private: true,
      } as any,
    });

    if (error || !data) {
      return errorResult(statusMessage(response?.status));
    }

    const message = data as any;
    const output = {
      id: message.id,
      message_type: "outgoing",
      created_at: message.created_at,
      conversation_id: params.conversation_id,
      private: true,
    };

    return {
      content: [
        {
          type: "text" as const,
          text: `Private note #${output.id} created in conversation #${params.conversation_id}`,
        },
      ],
      structuredContent: output,
    };
  } catch {
    return errorResult("Error: Request to Chatwoot failed.");
  }
}
