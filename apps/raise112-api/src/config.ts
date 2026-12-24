export interface RaiseConfig {
  port: number;
  databaseUrl: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RaiseConfig {
  const databaseUrl = (env.RAISE112_DATABASE_URL ?? "").trim();
  if (!databaseUrl) throw new Error("FATAL: RAISE112_DATABASE_URL is required");
  const port = Number((env.PORT ?? "").trim() || "8080");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("FATAL: PORT must be a TCP port number");
  return { port, databaseUrl };
}
