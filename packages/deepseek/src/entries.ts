/** What a session event stores in the sidecar. The map is pure: the same event gives
 * the same entry, whether it arrives live, after a restart, or in a forked session. */

import type { ContentBlock, Message } from "@deepseek-ai/dsh-llm";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import type { IngestibleEntry, LcmRole } from "lossless-core";

/** Tool names by call id. The answer to a call names only the call. */
export type ToolNames = Map<string, string>;

/** The entry for one event, or undefined when the event says nothing that recall
 * could need. Its id is the message id of the harness: that id is unique, survives a
 * restart, and stays the same in every session that inherits the message, while two
 * sessions of one family use the same sequence number for different messages.
 *
 * Only messages that joined the conversation at its end are stored. An event that
 * replaces earlier ones (a checkpoint, a shortened tool result) repeats what the
 * sidecar already holds in full. */
export function entryOf(event: SessionEvent, toolNames: ToolNames): IngestibleEntry | undefined {
  const message = appendedMessage(event);
  if (message === undefined) return undefined;
  if (message.role === "assistant") {
    for (const block of message.content) {
      if (block.type === "tool-call") toolNames.set(block.id, block.name);
    }
  }
  const text = textOf(message, toolNames);
  if (text.trim().length === 0) return undefined;
  return { entryId: message.id, role: roleOf(message), text, timestamp: event.time };
}

/** The message an event adds. The system prompt is not part of the conversation: the
 * harness sends it anew with every request and never compacts it. */
function appendedMessage(event: SessionEvent): Message | undefined {
  switch (event.type) {
    case "user/message":
      return event.surfaceOp === "append" ? event.data : undefined;
    case "assistant/message":
    case "developer/message":
    case "tool/result":
      return event.surfaceOp === "append" ? event.data.message : undefined;
    default:
      return undefined;
  }
}

/** The harness puts its own notes (instructions, reminders, a word from another
 * agent) into user messages. Only what a person wrote counts as the user. */
function roleOf(message: Message): LcmRole {
  switch (message.role) {
    case "assistant":
      return "assistant";
    case "tool":
      return "toolResult";
    case "user":
      return message.source.kind === "user" ? "user" : "custom";
    case "system":
    case "developer":
      return "custom";
  }
}

/** Reasoning stays out, as in the other adapters: it is not part of the answer. */
function textOf(message: Message, toolNames: ToolNames): string {
  const body = message.content
    .map(blockText)
    .filter((text) => text !== undefined)
    .join("\n");
  if (message.role !== "tool") return body;
  // The opening line names the tool for the engine and for a filter by tool.
  const name = toolNames.get(message.toolCallId) ?? "unknown";
  return `[tool:${name}]${message.isError === true ? " failed" : ""}\n${body}`;
}

/** Images and files are named, not stored. The harness keeps their bytes. */
function blockText(block: ContentBlock): string | undefined {
  switch (block.type) {
    case "text":
      return block.text;
    case "tool-call":
      return `tool-call: ${block.name} ${block.arguments}`;
    case "image": {
      const { name, mediaType, bytes, width, height, attachmentId } = block.attachment;
      const label = name === undefined ? "" : ` ${name}`;
      return `[image${label}: ${mediaType}, ${width}x${height}, ${bytes} bytes, ${attachmentId}]`;
    }
    case "file": {
      const { name, bytes, attachmentId } = block.attachment;
      return `[file ${name}: ${bytes} bytes, ${attachmentId}]`;
    }
    case "tool-addition":
      return `[tool added: ${block.toolName}]`;
    case "tool-removal":
      return `[tool removed: ${block.toolName}]`;
    case "reasoning":
      return undefined;
    default:
      // Another plugin can add kinds of content. The row says that there was one.
      return `[${(block as { readonly type: string }).type}]`;
  }
}
