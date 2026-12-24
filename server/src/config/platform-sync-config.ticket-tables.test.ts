import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readTicketTables } from "./platform-sync-config.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "octo-ticket-tables-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("reads the team's Ticket tables from the sync configuration, and again after it changes", async () => {
  const path = join(dir, "sync.json");
  const write = (tables: string[]) => writeFile(path, JSON.stringify({ github: [{ owner: "o", repo: "r" }],
    larkBase: tables.map((tableId) => ({ baseId: "app_1", tableId, titleFieldName: "Title" })), scheduler: { enabled: false } }));
  await write(["tbl_1", "tbl_2"]);
  expect(await readTicketTables(path)).toEqual([{ baseId: "app_1", tableId: "tbl_1" }, { baseId: "app_1", tableId: "tbl_2" }]);
  await write(["tbl_2"]);
  expect(await readTicketTables(path)).toEqual([{ baseId: "app_1", tableId: "tbl_2" }]);
});

it("throws when the configuration is missing, instead of returning no or every table", async () => {
  await expect(readTicketTables(join(dir, "none.json"))).rejects.toThrow();
});
