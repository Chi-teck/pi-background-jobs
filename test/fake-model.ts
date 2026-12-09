/*
 * Test-only extension: pi's fake model as provider "faux", model "faux-1". A prompt such as
 * {"tool": "bash", "args": {"command": "ls"}} makes it call that tool with those arguments; it answers
 * anything else with "faux saw <role>: <the first 60 characters of the last message>".
 */
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type FauxProviderHandle,
  type JsonObject,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Message = { role: string; content: string | { type: string; text?: string }[] };

/**
 * A prompt that makes the fake model call `tool` with `args`.
 */
type ToolPrompt = { tool: string; args: JsonObject };

/**
 * The text of `message`: its text blocks, joined.
 */
const toText = (message: Readonly<Message>): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.map((block) => block.text ?? "").join("");

/**
 * The fake model's provider. A program that hosts pi through its SDK passes `getModel()` to the session.
 */
export function createFakeProvider(): FauxProviderHandle {
  const faux = fauxProvider();
  /**
   * The fake model's answer to the last message in `context`.
   */
  const reply = (context: { readonly messages: readonly Message[] }): AssistantMessage => {
    // Skip pi's system messages (prompt and tool changes), which can come after the message to answer.
    const lastMessage = context.messages.filter((message) => message.role !== "system").at(-1);
    const text = lastMessage ? toText(lastMessage) : "";
    if (lastMessage?.role === "user" && text.startsWith("{")) {
      const { tool, args } = JSON.parse(text) as ToolPrompt;
      return fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
    }
    return fauxAssistantMessage(`faux saw ${lastMessage?.role}: ${text.slice(0, 60)}`);
  };
  faux.setResponses(Array.from({ length: 1_000 }, () => reply));
  return faux;
}

/**
 * Adds the fake model.
 */
export default function (pi: ExtensionAPI): void {
  pi.registerProvider(createFakeProvider().provider);
}
