// Shared by the command-line tools (setup, backup, restore, key rotation):
// they work on the data folder directly, so the server must not be running.
import net from "node:net";

export function serverRunning(port = Number(process.env.PORT || 8787), host = "127.0.0.1") {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
    s.setTimeout(1500, () => done(false));
  });
}

export async function refuseIfRunning(what) {
  const port = Number(process.env.PORT || 8787);
  // NYAYA_SERVER_HOST: where the server runs when the tool is started in a
  // container of its own (deploy/docker-compose.yml).
  const hosts = ["127.0.0.1", process.env.NYAYA_SERVER_HOST].filter(Boolean);
  for (const host of hosts) {
    if (await serverRunning(port, host)) {
      console.error(`Nyaya is running on port ${port}. Stop it first, then run ${what} again.`);
      process.exit(1);
    }
  }
}
