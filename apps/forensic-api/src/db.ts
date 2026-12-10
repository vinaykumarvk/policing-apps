import dotenv from "dotenv";
import path from "path";
import { createPool, logWarn } from "@puda/api-core";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

const db = createPool({
  envPrefix: "FORENSIC",
  defaultTestUrl: "postgres://puda:puda@localhost:5432/forensic",
  logWarnFn: logWarn,
});

export const pool = db.pool;
export const query = db.query;
export const getClient = db.getClient;
