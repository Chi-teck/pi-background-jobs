/*
 * Sandbox helpers, linked into the sandbox's ~/.pi/agent/extensions by the launcher, sandbox/pi.sh:
 * - a fake model, faux/faux-1: a prompt such as {"tool": "job_start", "args": {...}} makes it call
 *   that tool; anything else gets a short text answer. It needs no key and answers the same way
 *   every time.
 * - /sandbox-reload: the same as /reload, for RPC mode, which has no /reload.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type JsonObject,
} from "@earendil-works/pi-ai";

type Msg = { role: string; content: string | Array<{ type: string; text?: string }> };

/**
 * A prompt that makes the fake model call `tool` with `args`.
 */
type ToolPrompt = { tool: string; args: JsonObject };

/**
 * The text of `message`: its text blocks, joined.
 */
function toText(message: Readonly<Msg>): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  return message.content.map((block) => block.text ?? "").join("");
}

/**
 * Adds the fake model and /sandbox-reload.
 */
export default function (pi: ExtensionAPI): void {
  const faux = fauxProvider();
  /**
   * The fake model's answer to the last message in `context`.
   */
  const reply = (context: { readonly messages: readonly Msg[] }): AssistantMessage => {
    const lastMessage = context.messages.filter((message) => message.role !== "system").at(-1);
    const text = lastMessage ? toText(lastMessage) : "";
    if (lastMessage?.role === "user" && text.startsWith("{")) {
      const { tool, args } = JSON.parse(text) as ToolPrompt;
      return fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
    }
    return fauxAssistantMessage(`faux saw ${lastMessage?.role}: ${text.slice(0, 60)}`);
  };
  faux.setResponses(Array.from({ length: 1_000 }, () => reply));
  pi.registerProvider(faux.provider);

  pi.registerCommand("sandbox-reload", {
    description: "Reload extensions, as /reload does",
    handler: async (_args, ctx) => {
      // The TUI clears every status at the start of a reload, but RPC mode sends no event for
      // it: this notice tells an RPC client to clear its status line.
      ctx.ui.notify("sandbox-reload: reloading extensions", "info");
      await ctx.reload();
    },
  });
}
