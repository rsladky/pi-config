import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { purposeFilename, unusedPlanPath } from "./plan-files.ts";

test("long purposes generate stable readable filenames instead of failing", () => {
  const purpose = "spotify pipeline clean start ready ".repeat(9);
  const filename = purposeFilename(purpose);
  assert.match(filename, /^SPOTIFY-PIPELINE-CLEAN-START-READY-/);
  assert.ok(filename.length <= 83);
  assert.equal(filename, purposeFilename(purpose));
  assert.notEqual(filename, purposeFilename(`${purpose}other`));
  assert.throws(() => purposeFilename("---"), /purpose/);
});

test("existing plan is preserved while a unique name is selected", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-plan-names-"));
  try {
    const filename = purposeFilename("spotify pipeline clean start ready");
    const original = join(dir, filename);
    writeFileSync(original, "original plan");
    const second = unusedPlanPath(dir, filename, "new plan");
    assert.notEqual(second, original);
    assert.match(basename(second), /^SPOTIFY-PIPELINE-CLEAN-START-READY-[A-F0-9]{8}\.md$/);
    writeFileSync(second, "another plan");
    assert.match(basename(unusedPlanPath(dir, filename, "new plan")), /-2\.md$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
