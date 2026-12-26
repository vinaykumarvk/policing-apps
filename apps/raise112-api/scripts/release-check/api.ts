// The real service, for the release checks only: it runs with a throwaway sign-in key and hands the check one token per officer.
import fs from "node:fs";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";

const ROLES = ["call_taker", "dispatcher", "supervisor", "administrator", "first_responder", "investigating_officer", "command_centre"];
async function main(): Promise<void> {
  if (process.env.NODE_ENV === "production") throw new Error("a check never runs in production");
  await ensureTestPlatformKey();
  const officers = ROLES.flatMap((role) => [role, ...Array.from({ length: 9 }, (_, i) => `${role}-${i + 2}`)].map((name) => ({ role, name })));
  const tokens = await Promise.all(officers.map(async ({ role, name }) => [name, await mintTestAccessToken({ audience: "raise112", sub: `u-${name}`, username: name, roles: [role], tenant: "telangana-police", nodes: ["ts.com_demo"] })]));
  fs.writeFileSync(process.env.CHECK_TOKENS!, JSON.stringify(Object.fromEntries(tokens)), { mode: 0o600 });
  await import("../../src/index");
}
void main();
