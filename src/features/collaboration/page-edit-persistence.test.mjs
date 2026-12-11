import assert from "node:assert/strict";
import test from "node:test";
import { loadTranspiledModule } from "../workspace/test-module-loader.mjs";

test("page edits in collaborative mode still require local dirty state and backend save", async () => {
  const mod = await loadTranspiledModule("src/features/collaboration/page-edit-persistence.ts");

  const localOnly = mod.planPageEditPersistence(false);
  assert.equal(localOnly.commitLocalEdit, true);
  assert.equal(localOnly.scheduleSave, true);

  const collaborativePending = mod.planPageEditPersistence(true, false);
  assert.equal(collaborativePending.commitLocalEdit, true);
  assert.equal(collaborativePending.scheduleSave, false);

  const collaborative = mod.planPageEditPersistence(true, true);
  assert.equal(collaborative.commitLocalEdit, true);
  assert.equal(collaborative.scheduleSave, true);
});

test("actual edits to blank lines are persisted but equal Markdown is ignored", async () => {
  const mod = await loadTranspiledModule("src/features/collaboration/page-edit-persistence.ts");

  assert.equal(mod.isMeaningfulPageEdit("", ""), false);
  assert.equal(mod.isMeaningfulPageEdit("", "\n"), true);
  assert.equal(mod.isMeaningfulPageEdit("\n", "  \n"), true);
  assert.equal(mod.isMeaningfulPageEdit("same", "same"), false);
  assert.equal(mod.isMeaningfulPageEdit("before", "after"), true);
});

test("hydration and reconnect never infer a user edit from editor DOM drift", async () => {
  const mod = await loadTranspiledModule("src/features/collaboration/page-edit-persistence.ts");

  assert.equal(mod.shouldReplayUnboundPageEdit("current", "very old", false, false), false);
  assert.equal(mod.shouldReplayUnboundPageEdit("current", "very old", true, true), false);
  assert.equal(mod.shouldReplayUnboundPageEdit("current", "current", false, true), false);
  assert.equal(mod.shouldReplayUnboundPageEdit("current", "typed locally", false, true), true);
});

test("collaborative markdown never falls back to a whole-text REST save", async () => {
  const mod = await loadTranspiledModule("src/features/collaboration/page-edit-persistence.ts");

  assert.equal(mod.shouldPersistCollaborativeMarkdown(false, false, 0), true);
  assert.equal(mod.shouldPersistCollaborativeMarkdown(true, false, 0), true);
  assert.equal(mod.shouldPersistCollaborativeMarkdown(true, true, 1), true);
  assert.equal(mod.shouldPersistCollaborativeMarkdown(true, true, 0), false);
});
