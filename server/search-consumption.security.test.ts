import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hashSearchDetails } from "./access-auth";

const root = new URL("..", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, root), "utf8");

describe("search-consumption security contracts", () => {
  it("hashes search details on the server and stores session binding", () => {
    const source = read("server/access-auth.ts");
    expect(hashSearchDetails("name · phone")).toMatch(/^[a-f0-9]{64}$/);
    expect(source).toContain("const queryHash = hashSearchDetails(details)");
    expect(source).toContain("session_id, query_hash");
    expect(source).toContain("String(existing.session_id) !== String(session.id)");
  });

  it("rejects a changed details header for an existing search id", () => {
    const source = read("server/access-auth.ts") + read("server/user-auth.ts");
    expect(source).toContain("existing.query_hash !== queryHash");
    expect(source).toContain("מזהה החיפוש אינו שייך ל־Session או לפרטי החיפוש");
  });

  it("requires an approved, unexpired search for protected ranges", () => {
    const source = read("server/_core/index.ts");
    expect(source).toContain("session_id = $3");
    expect(source).toContain("query_hash = $4");
    expect(source).toContain("expires_at > now()");
    expect(source).toContain("נדרש חיפוש מאושר");
  });

  it("uses a unique search id and transactional row locks for concurrent requests", () => {
    const migration = read("migrations/005_search_consumptions.sql");
    const access = read("server/access-auth.ts");
    const user = read("server/user-auth.ts");
    expect(migration).toContain("search_id TEXT PRIMARY KEY");
    expect(access).toContain('await client.query("BEGIN")');
    expect(access).toContain("FOR UPDATE");
    expect(user).toContain('await client.query("BEGIN")');
    expect(user).toContain("FOR UPDATE OF u");
  });

  it("stores the migration after the existing access and user schemas", () => {
    const migration = read("migrations/005_search_consumptions.sql");
    expect(migration).toContain("REFERENCES access_codes(id)");
    expect(migration).toContain("REFERENCES user_accounts(id)");
    expect(read("migrations/002_access_control.sql")).toContain("CREATE TABLE IF NOT EXISTS access_codes");
    expect(read("migrations/003_user_accounts.sql")).toContain("CREATE TABLE IF NOT EXISTS user_accounts");
  });
});
