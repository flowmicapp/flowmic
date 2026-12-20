// Card LLM-FALLBACK — a local stand-in for two OpenAI-compatible model servers
// (`/main/v1` and `/fb/v1` on one port), so the fallback tests run the product's
// real streamer over real HTTP without any paid API. Each path answers from its
// own queue of scripted replies; an empty queue answers with that path's default.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LlmConfig } from '@flowmic/protocol';

export type Reply =
  | { kind: 'ok'; text: string; delayMs?: number; usage?: { in: number; out: number }; firstTokenThenHang?: boolean; firstTokenThenDestroy?: boolean }
  | { kind: 'status'; status: number; delayMs?: number }
  | { kind: 'destroy'; delayMs?: number }
  | { kind: 'hang' };

export interface Recorded { path: 'main' | 'fb'; body: Record<string, unknown>; raw: string }

export interface StandIn {
  main: LlmConfig;
  fb: LlmConfig;
  queue: Record<'main' | 'fb', Reply[]>;
  requests: Recorded[];
  count(path: 'main' | 'fb'): number;
  close(): Promise<void>;
}

function sse(res: ServerResponse, frames: unknown[], done: boolean): void {
  for (const f of frames) res.write(`data: ${JSON.stringify(f)}\n\n`);
  if (done) res.end('data: [DONE]\n\n');
}

export async function startStandIn(defaults: Partial<Record<'main' | 'fb', Reply>> = {}): Promise<StandIn> {
  const queue: Record<'main' | 'fb', Reply[]> = { main: [], fb: [] };
  const requests: Recorded[] = [];
  const open = new Set<ServerResponse>();
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', () => {
      const path = req.url?.startsWith('/fb/') ? 'fb' : 'main';
      requests.push({ path, body: JSON.parse(raw) as Record<string, unknown>, raw });
      const reply = queue[path].shift() ?? defaults[path] ?? { kind: 'status', status: 500 };
      open.add(res);
      res.on('close', () => open.delete(res));
      const run = (): void => {
        if (reply.kind === 'hang') return;
        if (reply.kind === 'destroy') { req.socket.destroy(); return; }
        if (reply.kind === 'status') { res.writeHead(reply.status, { 'content-type': 'application/json' }); res.end('{"error":"scripted"}'); return; }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const model = path === 'fb' ? 'stand-in-fb' : 'stand-in-main';
        if (reply.firstTokenThenHang === true) { sse(res, [{ model, choices: [{ delta: { content: reply.text } }] }], false); return; }
        if (reply.firstTokenThenDestroy === true) { sse(res, [{ model, choices: [{ delta: { content: reply.text } }] }], false); setTimeout(() => req.socket.destroy(), 50); return; }
        sse(res, [
          { model, choices: [{ delta: { content: reply.text } }] },
          { model, choices: [{ delta: {}, finish_reason: 'stop' }] },
          { model, choices: [], usage: { prompt_tokens: reply.usage?.in ?? 10, completion_tokens: reply.usage?.out ?? 5 } },
        ], true);
      };
      const delay = 'delayMs' in reply ? reply.delayMs ?? 0 : 0;
      if (delay > 0) setTimeout(run, delay); else run();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    main: { protocol: 'openai-compatible', endpoint: `http://127.0.0.1:${port}/main/v1`, api_key: 'EMPTY', model: 'deepseek-v4-flash' },
    fb: { protocol: 'openai-compatible', endpoint: `http://127.0.0.1:${port}/fb/v1`, api_key: 'stand-in-key', model: 'gemini-3.5-flash-lite' },
    queue,
    requests,
    count: (p) => requests.filter((r) => r.path === p).length,
    close: async () => {
      for (const r of open) r.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
