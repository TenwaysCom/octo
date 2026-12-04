import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createSqliteDatabase } from "./database.js";
import { SqliteLarkContactStore } from "./lark-contact-store.js";

describe("SqliteLarkContactStore", () => {
  it("migrates an existing contact table and preserves multiple departments when omitted", async () => {
    const directory = mkdtempSync(join(tmpdir(), "octo-contact-departments-"));
    const path = join(directory, "legacy.db");
    const legacyDb = new DatabaseSync(path);
    legacyDb.exec(`CREATE TABLE lark_contacts (
      open_id TEXT PRIMARY KEY, email TEXT, name TEXT, meegle_user_key TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ); INSERT INTO lark_contacts VALUES ('ou_multi', 'multi@example.com', 'Multi', 'meegle_multi', '2026-01-01', '2026-01-01');`);
    legacyDb.close();
    const db = createSqliteDatabase(path);
    try {
      const store = new SqliteLarkContactStore(db);
      const identity = { openId: "ou_multi", name: "Multi", email: "multi@example.com", meegleUserKey: "meegle_multi" };
      expect(await store.getByOpenId(identity.openId)).toMatchObject({ ...identity, departments: [], createdAt: "2026-01-01" });
      const departments = [
        { openDepartmentId: "od_it", name: "IT" },
        { openDepartmentId: "od_ops", name: "Operations" },
      ];
      await store.upsert({ ...identity, departments });
      expect(await store.getByEmail(identity.email)).toMatchObject({ departments });
      expect(await store.getByMeegleUserKey(identity.meegleUserKey)).toMatchObject({ departments });
      await store.upsert(identity);
      expect(await store.getByOpenId(identity.openId)).toMatchObject({ ...identity, departments, createdAt: "2026-01-01" });
      const renamed = [{ openDepartmentId: "od_it", name: "Information Technology" }];
      await store.upsert({ ...identity, departments: renamed });
      expect(await store.getByOpenId(identity.openId)).toMatchObject({ departments: renamed });
      await store.upsert({ ...identity, departments: [] });
      expect(await store.getByOpenId(identity.openId)).toMatchObject({ departments: [] });
      db.close();
      const reopened = createSqliteDatabase(path);
      try {
        expect(await new SqliteLarkContactStore(reopened).getByOpenId(identity.openId)).toMatchObject({ ...identity, departments: [] });
      } finally { reopened.close(); }
    } finally {
      if (db.isOpen) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("upserts and looks up contacts by open id and email", async () => {
    const db = createSqliteDatabase(":memory:");
    const store = new SqliteLarkContactStore(db);

    await store.upsert({
      openId: "ou_mike",
      email: "mike.huang@tenways.com",
      name: "Mike Huang",
      meegleUserKey: "meegle_mike",
    });

    await expect(store.getByOpenId("ou_mike")).resolves.toMatchObject({
      openId: "ou_mike",
      email: "mike.huang@tenways.com",
      name: "Mike Huang",
      meegleUserKey: "meegle_mike",
    });
    await expect(store.getByEmail("mike.huang@tenways.com")).resolves.toMatchObject({
      openId: "ou_mike",
      email: "mike.huang@tenways.com",
      name: "Mike Huang",
      meegleUserKey: "meegle_mike",
    });
    await expect(store.getByMeegleUserKey("meegle_mike")).resolves.toMatchObject({
      openId: "ou_mike",
      email: "mike.huang@tenways.com",
      name: "Mike Huang",
      meegleUserKey: "meegle_mike",
    });

    await store.upsert({
      openId: "ou_mike",
      email: "mike.new@tenways.com",
      name: "Mike H.",
      meegleUserKey: "meegle_mike_new",
    });

    await expect(store.getByOpenId("ou_mike")).resolves.toMatchObject({
      openId: "ou_mike",
      email: "mike.new@tenways.com",
      name: "Mike H.",
      meegleUserKey: "meegle_mike_new",
    });
    await expect(store.getByMeegleUserKey("meegle_mike_new")).resolves.toMatchObject({
      openId: "ou_mike",
      email: "mike.new@tenways.com",
      name: "Mike H.",
      meegleUserKey: "meegle_mike_new",
    });
    await expect(store.getByEmail("mike.huang@tenways.com")).resolves.toBeUndefined();
  });
});
