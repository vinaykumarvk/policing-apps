// Oracle-owned echo upstream for the edge probe: answers every request with what it received.
// Runs in node:22-alpine on the throwaway network under every upstream alias (see _lib.sh stub_up).
import { createServer } from "node:http";

createServer((req, res) => {
  let size = 0;
  req.on("data", (c) => { size += c.length; });
  req.on("end", () => {
    const body = JSON.stringify({ stub: true, method: req.method, url: req.url, host: req.headers.host ?? "", headers: req.headers, size });
    res.writeHead(200, { "content-type": "application/json", "x-stub": "1" });
    res.end(body);
  });
}).listen(8080, "0.0.0.0");
