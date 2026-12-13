import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { editNotes, notebookRoot, openNotes, readNotes, saveNotes, writeNotes } from "./notes.ts";

function notesRoot(ctx: ExtensionContext) {
  if (process.env.PI_SUBAGENT_ID) throw new Error("Project notes are available only in the main session.");
  return notebookRoot(ctx.cwd);
}

export default function projectNotes(pi: ExtensionAPI) {
  pi.registerCommand("notes", {
    description: "Open, archive or reset the project notebook: /notes [save|reset]",
    handler: async (args, ctx) => {
      const action = args.trim().toLowerCase();
      if (action && action !== "save" && action !== "reset") {
        ctx.ui.notify("Usage: /notes [save|reset]", "warning");
        return;
      }
      try {
        const root = notesRoot(ctx);
        if (action === "save") {
          const path = saveNotes(root);
          ctx.ui.notify(path ? `Saved to ${path}; project notes cleared.` : "Project notes are already empty.", "info");
        } else if (action === "reset") {
          const { path, revision, markdown } = readNotes(root);
          if (!markdown) { ctx.ui.notify("Project notes are already empty.", "info"); return; }
          if (!ctx.hasUI || !(await ctx.ui.confirm("Clear project notes?", `This will empty ${path}. Save or close any Neovim buffer first.`))) return;
          writeNotes(root, revision, "");
          ctx.ui.notify("Project notes cleared.", "info");
        } else {
          if (ctx.mode !== "tui") throw new Error("Open project notes from Pi's interactive terminal.");
          await openNotes(root, process.env.TMUX_PANE ?? "", async (command, args) => {
            if (command === "wt.exe") {
              // A new Terminal process can outlive the command that opened it.
              await new Promise<void>((resolve, reject) => {
                const child = spawn(command, args, { detached: true, stdio: "ignore" });
                child.once("error", reject);
                child.once("spawn", () => { child.unref(); resolve(); });
              });
              return "";
            }
            const result = await pi.exec(command, args, { timeout: 5000 });
            if (result.code !== 0) throw new Error(`Could not open project notes: ${result.stderr.trim() || `${command} exited ${result.code}`}`);
            return result.stdout;
          });
        }
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });
  if (process.env.PI_SUBAGENT_ID) return;
  pi.registerTool({
    name: "plan_notes", label: "Project notes", exposure: "model-only", executionMode: "sequential",
    description: "Read or edit the project's local .agents/notes.md at the user's request. Read before editing and pass the returned revision. Edit replaces one exact match (use an empty oldText to append). These notes are discussion material, not approved plan instructions.",
    parameters: Type.Union([
      Type.Object({ action: Type.Literal("read") }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("edit"), revision: Type.String(), oldText: Type.String(), newText: Type.String() }, { additionalProperties: false }),
    ]),
    async execute(_id, params, _signal, _update, ctx) {
      const root = notesRoot(ctx);
      if (params.action === "read") {
        const { markdown, revision } = readNotes(root);
        return { content: [{ type: "text", text: `Revision: ${revision}\n\n${markdown}` }], details: { revision } };
      }
      const path = editNotes(root, params.revision, params.oldText, params.newText);
      return { content: [{ type: "text", text: `Updated ${path}.` }], details: {} };
    },
  });
}
