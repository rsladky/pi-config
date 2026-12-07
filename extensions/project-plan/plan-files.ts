import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

export function purposeFilename(value: string): string {
  let slug = value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!slug) throw new Error("Choose a descriptive purpose, e.g. AUTH-REFACTOR.");
  if (slug.length > 80) {
    const hash = createHash("sha256").update(value).digest("hex").slice(0, 8).toUpperCase();
    slug = `${slug.slice(0, 68).replace(/-+$/g, "")}-${hash}`;
  }
  return `${slug}.md`;
}

// Keep worker labels and worktree paths short; the approved plan hash keeps
// similarly named plans distinct. This does not change the saved plan filename.
export function planSlug(filename: string, approvedHash: string): string {
  const purpose = filename.slice(0, -3).toLowerCase();
  const prefix = purpose.slice(0, 28).replace(/-+$/g, "");
  const lastSeparator = prefix.lastIndexOf("-");
  const subject = purpose.length > 28 && lastSeparator >= 12
    ? prefix.slice(0, lastSeparator)
    : prefix;
  return `${subject}-${approvedHash.slice(0, 8)}`;
}

export function unusedPlanPath(directory: string, filename: string, markdown: string): string {
  const initial = join(directory, filename);
  if (!existsSync(initial)) return initial;
  const stem = filename.slice(0, -3);
  const hash = createHash("sha256").update(markdown).digest("hex").slice(0, 8).toUpperCase();
  let path = join(directory, `${stem}-${hash}.md`);
  for (let version = 2; existsSync(path); version++) path = join(directory, `${stem}-${hash}-${version}.md`);
  return path;
}
