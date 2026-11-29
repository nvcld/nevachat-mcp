/**
 * Chatwoot conversation management tools
 */

import { z } from "zod";
import { getClient } from "../services/chatwoot-client.js";
import { handleApiError } from "../services/error-handler.js";
import { getConfig } from "../config.js";
import {
  UNTRUSTED_NOTICE,
  encodeUntrusted,
  maybeRedact,
  redactDeep,
  maskField,
  truncate,
} from "../services/sanitize.js";
import { ResponseFormat } from "../constants.js";
import {
  AccountIdSchema,
  PaginationSchema,
  ResponseFormatSchema,
} from "../schemas/common.js";

/** Chatwoot returns 25 conversations per page. */
const CONVERSATIONS_PAGE_SIZE = 25;

const MAX_ATTR_STRING_CHARS = 2000;
const MAX_NAME_CHARS = 200;
const TOO_LARGE_ERROR =
  "output exceeded CHATWOOT_MAX_OUTPUT_CHARS; page with before/next_before or raise the limit";

/**
 * Build the tool result. JSON output is never sliced: if it does not fit it is
 * replaced by a small valid object. Markdown is truncated as a safety net.
 * structuredContent is kept whenever the JSON form fits, and mirrors the text.
 */
function finish(markdown: string | null, output: Record<string, unknown>) {
  const max = getConfig().maxOutputChars;
  const withNotice = { notice: UNTRUSTED_NOTICE, ...output };
  const json = JSON.stringify(withNotice, null, 2);

  if (markdown === null) {
    if (json.length > max) {
      const fallback = { truncated: true, notice: UNTRUSTED_NOTICE, error: TOO_LARGE_ERROR };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(fallback, null, 2) }],
        structuredContent: fallback,
      };
    }
    return {
      content: [{ type: "text" as const, text: json }],
      structuredContent: withNotice,
    };
  }

  const { text, truncated } = truncate(markdown, max);
  const structured = truncated ? { ...withNotice, truncated: true } : withNotice;
  const fits = JSON.stringify(structured).length <= max;
  return {
    content: [{ type: "text" as const, text }],
    ...(fits ? { structuredContent: structured } : {}),
  };
}

function textResult(text: string) {
  const { text: capped } = truncate(text, getConfig().maxOutputChars);
  return { content: [{ type: "text" as const, text: capped }] };
}

function errorResult(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

/** Error text for the LLM: status-based message only, never the upstream body. */
function upstreamError(response: unknown): string {
  return handleApiError({ response });
}

/** Thrown exceptions: expose only a generic message (may carry upstream details). */
function thrownError(error: unknown): string {
  const msg = error instanceof Error ? error.message : "";
  if (error instanceof Error && error.name === "RedirectRefusedError") {
    return "Error: Chatwoot responded with a redirect, which is refused (credentials are never forwarded). Check CHATWOOT_BASE_URL.";
  }
  if (msg.includes("ECONNREFUSED")) {
    return "Error: Cannot connect to Chatwoot server. Please check the base URL and network connection.";
  }
  if (msg.includes("ETIMEDOUT") || /abort|timeout/i.test(msg)) {
    return "Error: Request timed out. Please try again.";
  }
  return "Error: Request to Chatwoot failed. Please try again later.";
}

/** Cap every string (and key) in a JSON-like value. */
function capDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (typeof value === "string") return truncate(value, MAX_ATTR_STRING_CHARS).text;
  if (Array.isArray(value)) return value.map((v) => capDeep(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[truncate(k, MAX_NAME_CHARS).text] = capDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Redact (nested, incl. keys and numeric values) then cap string sizes. */
function redactAttributes(attrs: unknown, redact: boolean): Record<string, unknown> {
  if (!attrs || typeof attrs !== "object" || Array.isArray(attrs)) return {};
  return capDeep(redactDeep(attrs, redact)) as Record<string, unknown>;
}

/** Redact (when enabled) and cap a short free-text field such as a name or label. */
function safeName<T extends string | null | undefined>(value: T, redact: boolean): T {
  if (typeof value !== "string") return value;
  return truncate(maybeRedact(value, redact), MAX_NAME_CHARS).text as T;
}

function encodeValue(v: unknown): string {
  return typeof v === "string" ? encodeUntrusted(v) : encodeUntrusted(JSON.stringify(v));
}

function formatTime(ts: unknown): string {
  return typeof ts === "number" ? new Date(ts * 1000).toISOString() : "N/A";
}

/**
 * Schema for listing conversations
 */
export const ListConversationsSchema = AccountIdSchema.merge(PaginationSchema)
  .merge(ResponseFormatSchema)
  .extend({
    status: z
      .enum(["open", "resolved", "pending", "snoozed", "all"])
      .default("open")
      .describe("Filter conversations by status"),
    assignee_type: z
      .enum(["me", "unassigned", "all"])
      .optional()
      .describe("Filter by assignee type"),
    inbox_id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Filter conversations by inbox ID"),
  })
  .strict();

export type ListConversationsInput = z.infer<typeof ListConversationsSchema>;

/**
 * List conversations from Chatwoot
 */
export async function listConversations(params: ListConversationsInput) {
  try {
    const config = getConfig();
    const client = getClient();

    const { data, error, response } = await client.GET(
      "/api/v1/accounts/{account_id}/conversations",
      {
        params: {
          path: {
            account_id: params.account_id,
          },
          query: {
            page: params.page,
            status: params.status,
            assignee_type: params.assignee_type,
            inbox_id: params.inbox_id,
          } as any,
        },
      }
    );

    if (error || !data) {
      return errorResult(upstreamError(response));
    }

    const conversations = (data as any).data?.payload || [];
    const meta = (data as any).data?.meta || {};

    if (conversations.length === 0) {
      return textResult(`No ${params.status} conversations found.`);
    }

    const possiblyMore = conversations.length >= CONVERSATIONS_PAGE_SIZE;

    const output = {
      conversations: conversations.map((conv: any) => ({
        id: conv.id,
        inbox_id: conv.inbox_id,
        status: conv.status,
        contact: {
          id: conv.meta?.sender?.id,
          name: safeName(conv.meta?.sender?.name, config.redactPii),
          email: maskField(conv.meta?.sender?.email, "email", config.redactPii),
        },
        assignee: conv.meta?.assignee
          ? { id: conv.meta.assignee.id, name: safeName(conv.meta.assignee.name, config.redactPii) }
          : null,
        unread_count: conv.unread_count,
        last_activity_at: conv.last_activity_at,
        messages_count: conv.messages_count,
      })),
      meta: {
        current_page: meta.current_page,
        all_count: meta.all_count,
        mine_count: meta.mine_count,
        unassigned_count: meta.unassigned_count,
      },
      next_page: possiblyMore ? params.page + 1 : null,
    };

    let textContent: string | null;
    if (params.response_format === ResponseFormat.MARKDOWN) {
      const lines = [
        UNTRUSTED_NOTICE,
        "",
        `# Conversations (${params.status})`,
        "",
        `Total: ${meta.all_count || 0} | Page: ${params.page}`,
        "",
      ];

      for (const conv of output.conversations) {
        lines.push(`## Conversation #${conv.id}`);
        lines.push(`- **Status**: ${conv.status}`);
        lines.push(
          `- **Contact**: ${encodeUntrusted(conv.contact.name)} (${conv.contact.email ? encodeUntrusted(conv.contact.email) : "no email"})`
        );
        lines.push(
          `- **Assignee**: ${conv.assignee ? encodeUntrusted(conv.assignee.name) : "Unassigned"}`
        );
        lines.push(`- **Messages**: ${conv.messages_count}`);
        lines.push(`- **Unread**: ${conv.unread_count}`);
        lines.push(`- **Last Activity**: ${formatTime(conv.last_activity_at)}`);
        lines.push("");
      }

      if (possiblyMore) {
        lines.push(
          `More conversations are possibly available: request page ${params.page + 1} (heuristic: this page returned ${CONVERSATIONS_PAGE_SIZE} items).`
        );
      }

      textContent = lines.join("\n");
    } else {
      textContent = null;
    }

    return finish(textContent, output);
  } catch (error) {
    return errorResult(thrownError(error));
  }
}

/**
 * Schema for getting a single conversation
 */
export const GetConversationSchema = AccountIdSchema.extend({
  conversation_id: z
    .number()
    .int()
    .positive()
    .describe("The ID of the conversation"),
})
  .merge(ResponseFormatSchema)
  .strict();

export type GetConversationInput = z.infer<typeof GetConversationSchema>;

/**
 * Get a single conversation with full details
 */
export async function getConversation(params: GetConversationInput) {
  try {
    const config = getConfig();
    const client = getClient();

    const { data, error, response } = await client.GET(
      "/api/v1/accounts/{account_id}/conversations/{conversation_id}",
      {
        params: {
          path: {
            account_id: params.account_id,
            conversation_id: params.conversation_id,
          },
        },
      }
    );

    if (error || !data) {
      return errorResult(upstreamError(response));
    }

    const conv = data as any;
    const redact = config.redactPii;

    const output = {
      id: conv.id,
      inbox_id: conv.inbox_id,
      status: conv.status,
      contact: {
        id: conv.meta?.sender?.id,
        name: safeName(conv.meta?.sender?.name, redact),
        email: maskField(conv.meta?.sender?.email, "email", redact),
        phone_number: maskField(conv.meta?.sender?.phone_number, "phone", redact),
      },
      assignee: conv.meta?.assignee
        ? { id: conv.meta.assignee.id, name: safeName(conv.meta.assignee.name, redact) }
        : null,
      unread_count: conv.unread_count,
      last_activity_at: conv.last_activity_at,
      messages_count: conv.messages_count,
      labels: (Array.isArray(conv.labels) ? conv.labels : []).map((l: unknown) =>
        safeName(typeof l === "string" ? l : String(l), redact)
      ) as string[],
      custom_attributes: redactAttributes(conv.custom_attributes, redact),
    };

    let textContent: string | null;
    if (params.response_format === ResponseFormat.MARKDOWN) {
      const lines = [
        UNTRUSTED_NOTICE,
        "",
        `# Conversation #${output.id}`,
        "",
        `**Status**: ${output.status}`,
        `**Inbox ID**: ${output.inbox_id}`,
        "",
        `## Contact`,
        `- **Name**: ${encodeUntrusted(output.contact.name)}`,
        `- **Email**: ${output.contact.email ? encodeUntrusted(output.contact.email) : "N/A"}`,
        `- **Phone**: ${output.contact.phone_number ? encodeUntrusted(output.contact.phone_number) : "N/A"}`,
        "",
        `## Assignee`,
        output.assignee ? `- **Name**: ${encodeUntrusted(output.assignee.name)}` : "- Unassigned",
        "",
        `## Statistics`,
        `- **Messages**: ${output.messages_count}`,
        `- **Unread**: ${output.unread_count}`,
        `- **Last Activity**: ${formatTime(output.last_activity_at)}`,
        "",
      ];

      if (output.labels.length > 0) {
        lines.push(`## Labels`);
        lines.push(`- ${output.labels.map((l) => encodeUntrusted(l)).join(", ")}`);
        lines.push("");
      }

      const attrEntries = Object.entries(output.custom_attributes);
      if (attrEntries.length > 0) {
        lines.push(`## Custom Attributes`);
        for (const [k, v] of attrEntries) {
          lines.push(`- ${encodeUntrusted(k)}: ${encodeValue(v)}`);
        }
        lines.push("");
      }

      textContent = lines.join("\n");
    } else {
      textContent = null;
    }

    return finish(textContent, output);
  } catch (error) {
    return errorResult(thrownError(error));
  }
}
