// Starts everything a release check needs on free ports, with a throwaway database, and takes it all down again.
// Needs Docker. With GEMINI_API_KEY set the real AI reads the (made-up) calls; without it the word rules alone do.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";

const REPO = path.resolve(import.meta.dirname, "../../../..");
export const nap = (ms) => new Promise((r) => setTimeout(r, ms));
export const percentile = (all, q) => [...all].sort((a, b) => a - b)[Math.max(0, Math.ceil(all.length * q) - 1)];
export const STATIONS = ["zon_1.sdv_11.ps_01", "zon_1.sdv_11.ps_02", "zon_1.sdv_12.ps_03", "zon_2.sdv_21.ps_05", "zon_2.sdv_22.ps_07"].map((s) => `ts.com_demo.${s}`);
const freePort = () => new Promise((done, fail) => { const s = createServer(); s.on("error", fail); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => done(port)); }); });
export async function until(what, f, ms = 30_000, every = 100) {
  for (const end = Date.now() + ms; Date.now() < end; await nap(every)) { const x = await Promise.resolve().then(f).catch(() => null); if (x) return x; }
  throw new Error(`waited ${ms} ms for: ${what}`);
}

export async function withStack({ ui = false, env = {} }, check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "raise112-check-"));
  const [db, sim, api, web] = [await freePort(), await freePort(), await freePort(), await freePort()];
  const [box, key, secret] = [`raise112-check-${process.pid}`, randomBytes(24).toString("hex"), randomBytes(12).toString("hex")];
  const docker = (...a) => execFileSync("docker", a, { stdio: ["ignore", "pipe", "pipe"] }).toString();
  const running = new Map();
  const start = (name, args, extra) => {
    const log = fs.openSync(path.join(dir, `${name}.log`), "a");
    const p = spawn(process.execPath, args, { cwd: REPO, stdio: ["ignore", log, log], env: { ...process.env, DATABASE_SSL: "false", ...extra } });
    fs.closeSync(log);
    running.set(name, p);
  };
  const stop = async (name, signal = "SIGTERM") => {
    const p = running.get(name);
    running.delete(name);
    if (!p || p.exitCode !== null || p.signalCode) return;
    const ended = new Promise((r) => p.once("exit", r));
    p.kill(signal);
    if (await Promise.race([ended.then(() => false), nap(8000).then(() => true)])) p.kill("SIGKILL");
  };
  const url = (user, pw) => `postgres://${user}:${pw}@127.0.0.1:${db}/raise112`;
  let tokens = {};
  const startApi = async () => {
    start("api", ["--import", "tsx", "apps/raise112-api/scripts/release-check/api.ts"], {
      PORT: String(api), RAISE112_DATABASE_URL: url("r112_check", secret), CHECK_TOKENS: path.join(dir, "tokens.json"), RAISE112_INTAKE_AREA: "ts.com_demo", CONNECTOR_MODE_DIAL112: "simulator",
      RAISE112_FEED_BASE_URL: `http://127.0.0.1:${sim}`, RAISE112_FEED_KEY: key, RAISE112_SOURCES_BASE_URL: `http://127.0.0.1:${sim}`, RAISE112_SOURCES_KEY: key, ...env,
    });
    await until("the service", async () => (await fetch(`http://127.0.0.1:${api}/health`)).ok);
    tokens = JSON.parse(fs.readFileSync(path.join(dir, "tokens.json"), "utf8")); // each start has a sign-in key of its own
  };
  try {
    docker("run", "-d", "--name", box, "-e", `POSTGRES_PASSWORD=${secret}`, "-e", "POSTGRES_DB=raise112", "-p", `127.0.0.1:${db}:5432`, "postgres:15-alpine");
    await until("the database", () => { docker("exec", box, "psql", "-h", "127.0.0.1", "-U", "postgres", "raise112", "-qc", `CREATE ROLE raise112_runtime NOLOGIN; CREATE ROLE r112_check LOGIN PASSWORD '${secret}' IN ROLE raise112_runtime`); return true; });
    execFileSync("npm", ["run", "-s", "migrate"], { cwd: path.join(REPO, "apps/raise112-api"), stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, DATABASE_SSL: "false", RAISE112_DATABASE_URL: url("postgres", secret) } });
    start("simulator", ["--import", "tsx", "apps/raise112-simulator/src/index.ts"], { PORT: String(sim), RAISE112_SIM_KEY: key });
    await until("the simulator", async () => (await fetch(`http://127.0.0.1:${sim}/health`)).ok);
    await startApi();
    if (ui) {
      start("ui", [path.join(REPO, "node_modules/vite/bin/vite.js"), "--port", String(web), "--strictPort", "--host", "127.0.0.1", "--config", path.join(import.meta.dirname, "vite.config.mts")], { CHECK_API: `http://127.0.0.1:${api}`, CHECK_CACHE: path.join(dir, "vite") });
      await until("the screens", async () => (await fetch(`http://127.0.0.1:${web}/raise112/`)).ok);
    }
    const ask = async (base, method, p, auth, body) => {
      const t = performance.now();
      const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${auth}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* a file, or a page */ }
      return { status: r.status, body: json, ms: performance.now() - t };
    };
    await check({
      token: (officer) => tokens[officer], webUrl: `http://127.0.0.1:${web}/raise112/`, startApi, stopApi: (signal) => stop("api", signal),
      api: (officer, p, body) => ask(`http://127.0.0.1:${api}/api/v1`, body ? "POST" : "GET", p, tokens[officer], body),
      sim: (method, p, body) => ask(`http://127.0.0.1:${sim}`, method, p, key, body),
      sql: (q) => docker("exec", box, "psql", "-U", "postgres", "raise112", "-qAtc", q).trim(),
      logs: () => ["api", "simulator"].map((n) => fs.readFileSync(path.join(dir, `${n}.log`), "utf8")).join("\n"),
    });
  } catch (e) {
    for (const n of ["api", "simulator", "ui"]) if (fs.existsSync(path.join(dir, `${n}.log`))) console.error(`--- ${n}\n${fs.readFileSync(path.join(dir, `${n}.log`), "utf8").slice(-1500)}`);
    throw e;
  } finally {
    await Promise.all([...running.keys()].map((n) => stop(n)));
    try { docker("rm", "-f", box); } catch { /* it never started */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/** Words of a call or the caller's number (never just digits: they also occur in a response time). */
export const NUMBER = /\+91[ %20]*00000[ %20]*00112/;
/** Prints what was found; the check fails when one thing did. */
export function judge() {
  let [bad, all] = [0, 0];
  return { ok: (what, good, more = "") => { console.log(`${good ? "ok  " : "FAIL"} ${what}${more ? `: ${more}` : ""}`); all++; if (!good) bad++; }, end: (name) => { console.log(!all ? `${name}: FAILED, nothing was checked` : bad ? `${name}: ${bad} FAILED` : `${name}: all ${all} passed`); process.exitCode = bad || !all ? 1 : 0; } };
}
