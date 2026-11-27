import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http, { createServer } from 'node:http';
import { startProtocolGateway } from '../protocol-gateway/server.js';

let upstream: http.Server;
let gateway: http.Server;
let upstreamPort = 0;
let gatewayPort = 0;
let received: string[] = [];

beforeAll(async () => {
  process.env.CONVERSION_PORT = '0';

  upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      received.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        model: 'test',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  upstreamPort = (upstream.address() as { port: number }).port;

  gateway = startProtocolGateway({ maxImagesPerRequest: 2 });
  await new Promise<void>((r) => {
    if (gateway.listening) return r();
    gateway.once('listening', () => r());
  });
  gatewayPort = (gateway.address() as { port: number }).port;
});

afterAll(async () => {
  gateway.closeAllConnections?.();
  await new Promise<void>((r) => gateway.close(() => r()));
  await new Promise<void>((r) => upstream.close(() => r()));
});

function post(path: string, body: unknown): Promise<string> {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: gatewayPort,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

describe('protocol gateway image cap', () => {
  it('replaces older images with [image_read] before converting the request', async () => {
    received = [];
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
    const path = `/gw/${encodeURIComponent(`http://127.0.0.1:${upstreamPort}/v1`)}/v1/messages`;

    const response = await post(path, {
      model: 'test',
      max_tokens: 16,
      stream: false,
      messages: [{ role: 'user', content: [image, image, image] }],
    });

    expect(response).toContain('"type":"message"');
    expect(received).toHaveLength(1);
    const upstreamBody = received[0]!;
    expect(upstreamBody.match(/"type":"image_url"/g) ?? []).toHaveLength(2);
    expect(upstreamBody).toContain('[image_read]');
  });
});