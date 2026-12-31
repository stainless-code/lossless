import type {
  ModelAnswer,
  ModelHost,
  Reader,
  ReaderReply,
} from "lossless-core";

interface Provider {
  url: string;
  key: string;
  model: string;
}
interface Choice {
  finish_reason: string;
  message: {
    content?: string | null;
    tool_calls?: {
      id: string;
      function: { name: string; arguments: string };
    }[];
  };
}

async function chat(
  { url, key, model }: Provider,
  body: object,
): Promise<Choice> {
  const response = await fetch(`${url}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ model, ...body }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok)
    throw new Error(`${response.status} ${await response.text()}`);
  const { choices } = (await response.json()) as {
    choices: Choice[];
  };
  if (!choices[0]) throw new Error("The provider sent no answer");
  return choices[0];
}

/** Writes the summaries. */
export function openaiHost(provider: Provider): ModelHost<string> {
  const refTo = (model: string) => ({
    key: `openai/${model}`,
    reasoning: false,
    model,
  });
  return {
    notices: { kind: "none" },
    session: () => refTo(provider.model),
    find: ({ provider: name, id }) =>
      name === "openai" ? refTo(id) : undefined,
    complete: async (
      { model },
      { prompt, maxTokens },
    ): Promise<ModelAnswer> => {
      try {
        const { finish_reason: stop, message } = await chat(
          { ...provider, model },
          {
            messages: [{ role: "user", content: prompt }],
            max_completion_tokens: maxTokens,
          },
        );
        if (stop === "length") {
          return {
            outcome: "failed",
            reason: "cut off",
            capped: true,
            stop,
            usage: undefined,
          };
        }
        return {
          outcome: "answer",
          text: message.content ?? "",
          stop,
          usage: undefined,
        };
      } catch (error) {
        const reason = String(error);
        return {
          outcome: "failed",
          reason,
          capped: false,
          unanswered:
            error instanceof Error && error.name === "TimeoutError",
          stop: "error",
          usage: undefined,
        };
      }
    },
  };
}

/** Reads old messages and answers a question about them. */
export function openaiReader(provider: Provider): Reader {
  return {
    begin: ({ systemPrompt, brief, tools }) => {
      const messages: object[] = [
        { role: "system", content: systemPrompt },
        { role: "user", content: brief },
      ];
      return {
        next: async (results): Promise<ReaderReply> => {
          for (const { call, text } of results) {
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: text,
            });
          }
          const { message } = await chat(provider, {
            messages,
            tools: tools.map((tool) => ({
              type: "function",
              function: tool,
            })),
          });
          messages.push({ role: "assistant", ...message });
          const text = message.content ?? "";
          if (!message.tool_calls?.length)
            return { outcome: "answered", text, usage: undefined };
          const calls = message.tool_calls.map((call) => ({
            id: call.id,
            name: call.function.name,
            arguments: JSON.parse(
              call.function.arguments,
            ) as Record<string, unknown>,
          }));
          return {
            outcome: "reads",
            calls,
            text,
            usage: undefined,
          };
        },
      };
    },
  };
}
