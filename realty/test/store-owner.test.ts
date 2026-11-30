import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PeriskopeStore } from "../node/periskope-store.ts";
import { chownToStoreOwner, repairStoreOwnership, storeOwnerIds } from "../node/store-owner.ts";

test("store writes and repairStoreOwnership leave files owned like the directory (and do not throw)", () => {
  const root = mkdtempSync(join(tmpdir(), "store-owner-"));
  const owner = storeOwnerIds(root);
  assert.equal(owner.uid, statSync(root).uid);
  const store = new PeriskopeStore(root);
  store.recordAutomatchAlertSent([{ requestId: "a", listingKey: "b", at: new Date().toISOString(), kind: "sent" }]);
  const file = join(root, "automatch-alert-sent.jsonl");
  assert.equal(statSync(file).uid, owner.uid);
  writeFileSync(join(root, "extra.txt"), "x", { mode: 0o600 });
  repairStoreOwnership(root);
  chownToStoreOwner(file, root);
  assert.equal(statSync(file).uid, owner.uid);
  assert.equal(statSync(join(root, "extra.txt")).uid, owner.uid);
});
