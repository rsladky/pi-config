import { readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export default function phoneAlerts(pi: ExtensionAPI) {
	const topic = readFileSync(new URL("../phone-alerts-topic.txt", import.meta.url), "utf8").trim();
	if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) throw new Error("Invalid ntfy topic in phone-alerts-topic.txt");

	type Alert = "Tâche terminée" | "Pi attend ton intervention" | "Tâche interrompue" | "La tâche s’est terminée en erreur" | "Notification de test";
	let running = false;
	let failed = false;

	async function send(body: Alert, ctx: ExtensionContext) {
		try {
			const response = await fetch(`https://ntfy.sh/${topic}`, {
				method: "POST",
				headers: { Title: "Pi", "Content-Type": "text/plain; charset=utf-8" },
				body,
				redirect: "error",
				signal: AbortSignal.timeout(5_000),
			});
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			await response.body?.cancel();
			return true;
		} catch {
			ctx.ui.notify("Alerte Pi : envoi à ntfy.sh impossible.", "warning");
			return false;
		}
	}

	pi.on("agent_start", (_event, ctx) => {
		running = ctx.mode === "tui";
		failed = false;
	});
	pi.on("ui_prompt_start", (_event, ctx) => {
		if (running) void send("Pi attend ton intervention", ctx);
	});
	pi.on("agent_before_settle", (event) => {
		failed = event.outcome === "error";
	});
	pi.on("agent_settled", (event, ctx) => {
		if (!running) return;
		running = false;
		void send(event.aborted ? "Tâche interrompue" : failed ? "La tâche s’est terminée en erreur" : "Tâche terminée", ctx);
	});

	pi.registerCommand("phone-alert-test", {
		description: "Envoyer une notification de test à ntfy",
		async handler(_args, ctx) {
			if (await send("Notification de test", ctx)) ctx.ui.notify("Notification de test acceptée par ntfy.sh.", "info");
		},
	});
}
