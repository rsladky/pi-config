import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** A single-line, history-only inline suggestion; never changes the submitted text until accepted. */
export class HistoryGhostEditor extends CustomEditor {
  private recent: string[] = [];
  private readonly dim: (text: string) => string;

  constructor(tui: ConstructorParameters<typeof CustomEditor>[0], theme: ConstructorParameters<typeof CustomEditor>[1], keys: ConstructorParameters<typeof CustomEditor>[2], dim: (text: string) => string) {
    super(tui, theme, keys, { embedWorkingStatus: true });
    this.dim = dim;
  }

  override addToHistory(text: string): void {
    super.addToHistory(text);
    const value = text.trim();
    if (!value) return;
    this.recent = [value, ...this.recent.filter((old) => old !== value)].slice(0, 100);
  }

  private suggestion(): string {
    const text = this.getText();
    const cursor = this.getCursor();
    if (!text || text.includes("\n") || cursor.line !== 0 || cursor.col !== text.length || (this.isShowingAutocomplete() && !text.startsWith("/"))) return "";
    const match = this.recent.find((item) => item.startsWith(text) && item.length > text.length && !item.includes("\n"));
    return match?.slice(text.length) ?? "";
  }

  override handleInput(data: string): void {
    const suffix = this.suggestion();
    if (suffix && matchesKey(data, "right")) {
      this.insertTextAtCursor(suffix);
      return;
    }
    super.handleInput(data);
  }

  override render(width: number): string[] {
    const lines = [...super.render(width)];
    const suffix = this.suggestion();
    if (!suffix || lines.length < 3) return lines;
    const start = this.getPaddingX() + visibleWidth(this.getText()) + 1; // One cell for the cursor.
    if (start >= width) return lines;
    const ghost = truncateToWidth(suffix, width - start);
    if (!ghost) return lines;
    const available = width - start;
    if (!lines[1].endsWith(" ".repeat(available))) return lines;
    lines[1] = lines[1].slice(0, -available) + this.dim(ghost) + " ".repeat(available - visibleWidth(ghost));
    return lines;
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (ctx.ui.getEditorComponent()) {
      ctx.ui.notify("Historique ghost : un autre editeur personnalise est deja actif", "warning");
      return;
    }
    const history = ctx.sessionManager.getBranch().flatMap((entry) => {
      if (entry.type !== "message" || entry.message.role !== "user") return [];
      const text = entry.message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
      return text ? [text] : [];
    });
    ctx.ui.setEditorComponent((tui, theme, keys) => {
      const editor = new HistoryGhostEditor(tui, theme, keys, (text) => ctx.ui.theme.fg("dim", text));
      for (const text of history) editor.addToHistory(text);
      return editor;
    });
  });
}
