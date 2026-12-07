// Test-only extension: pi's fake model as provider "faux", model "faux-1". A prompt such as
// {"tool": "bash", "args": {"command": "ls"}} makes it call that tool with those arguments; it answers
// anything else with "faux saw <role>: <the first 60 characters of the last message>".
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Message = { role: string; content: string | { type: string; text?: string }[] };

const textOf = (message: Message) =>
	typeof message.content === "string" ? message.content : message.content.map((block) => block.text ?? "").join("");

export default function (pi: ExtensionAPI) {
	const faux = fauxProvider();
	const reply = (context: { messages: Message[] }) => {
		// Skip pi's system messages (prompt and tool changes), which can come after the message to answer.
		const last = context.messages.filter((message) => message.role !== "system").at(-1);
		const text = last ? textOf(last) : "";
		if (last?.role === "user" && text.startsWith("{")) {
			const { tool, args } = JSON.parse(text);
			return fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
		}
		return fauxAssistantMessage(`faux saw ${last?.role}: ${text.slice(0, 60)}`);
	};
	faux.setResponses(Array.from({ length: 1000 }, () => reply));
	pi.registerProvider(faux.provider);
}
