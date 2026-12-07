// Sandbox helpers, linked into the sandbox's ~/.pi/agent/extensions by the launcher, sandbox/pi.sh:
// - a fake model, faux/faux-1: a prompt such as {"tool": "job_start", "args": {...}} makes it call
//   that tool; anything else gets a short text answer. It needs no key and answers the same way
//   every time.
// - /sandbox-reload: the same as /reload, for RPC mode, which has no /reload.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

type Msg = { role: string; content: string | Array<{ type: string; text?: string }> };

function textOf(message: Msg): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map((block) => block.text ?? "").join("");
}

export default function (pi: ExtensionAPI) {
	const faux = fauxProvider();
	const step = (context: { messages: Msg[] }) => {
		const last = context.messages.filter((m) => m.role !== "system").at(-1);
		const text = last ? textOf(last) : "";
		if (last?.role === "user" && text.startsWith("{")) {
			const { tool, args } = JSON.parse(text);
			return fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
		}
		return fauxAssistantMessage(`faux saw ${last?.role}: ${text.slice(0, 60)}`);
	};
	faux.setResponses(Array.from({ length: 1000 }, () => step));
	pi.registerProvider(faux.provider);

	pi.registerCommand("sandbox-reload", {
		description: "Reload extensions, as /reload does",
		handler: async (_args, ctx) => {
			// The TUI clears every status at the start of a reload, but RPC mode sends no event for
			// it; rpc.mjs clears its status line at this notice instead.
			ctx.ui.notify("sandbox-reload: reloading extensions", "info");
			await ctx.reload();
		},
	});
}
