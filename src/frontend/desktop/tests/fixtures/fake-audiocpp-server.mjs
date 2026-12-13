// A stand-in for audiocpp_server in the desktop tests (not a real server).
// FAKE_MODE: "ok" (default), "auth" (requires AUDIOCPP_BEARER_AUTH_TOKEN),
// "in-use" (prints the bind error and exits), "silent" (never listens),
// "crash" (answers, then exits on its own).
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const mode = process.env.FAKE_MODE ?? "ok";
if (process.env.FAKE_ARGS_FILE)
  appendFileSync(process.env.FAKE_ARGS_FILE, `${JSON.stringify(args)}\n`);
if (mode === "in-use") {
  console.error("bind failed: Address already in use");
  process.exit(1);
}
if (mode === "crash") setTimeout(() => process.exit(3), 400);
if (mode === "silent") setInterval(() => undefined, 1_000);
else {
  const token = process.env.AUDIOCPP_BEARER_AUTH_TOKEN;
  createServer((request, response) => {
    if (request.url === "/health") return response.end('{"status":"ok"}');
    if (
      mode === "auth" &&
      request.headers.authorization !== `Bearer ${token}`
    ) {
      response.statusCode = 401;
      return response.end();
    }
    response.end('{"data":[]}');
  }).listen(port, "127.0.0.1", () => console.log(`listening on ${port}`));
}
process.on("SIGTERM", () => process.exit(0));
