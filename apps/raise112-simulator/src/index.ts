import { buildSimulator } from "./server";

async function main(): Promise<void> {
  const app = buildSimulator({ key: process.env.RAISE112_SIM_KEY ?? "", logger: true });
  await app.listen({ port: Number(process.env.PORT) || 8093, host: "0.0.0.0" });
  for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => void app.close().then(() => process.exit(0)));
}
main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
