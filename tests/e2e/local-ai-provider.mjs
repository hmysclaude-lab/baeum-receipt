import http from 'node:http';

/** A loopback provider for the local Worker, shared by the browser E2E scenarios. */
export async function startAiFixture() {
  const handlers = new Map();
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method !== 'POST') return send(405, { error: 'expected POST' });
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) return send(413, { error: 'fixture input too large' });
        chunks.push(chunk);
      }
      const { path, body } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      calls.push({ path, body });
      const handler = handlers.get(path);
      if (!handler) return send(501, { error: `no local AI fixture for ${path}` });
      const answer = await handler(body);
      if (Number.isInteger(answer?.status)) return send(answer.status, answer.body);
      send(200, answer);
    } catch (err) {
      send(500, { error: String(err?.message || err) });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    on(path, handler) { handlers.set(path, handler); },
    off(path) { handlers.delete(path); },
    close() {
      return new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}
