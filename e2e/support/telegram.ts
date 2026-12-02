import { createServer, type Server } from 'node:http';
import {
  FakeTelegram,
  type CapturedSend,
  type ScriptedError,
} from '../../apps/worker/test/support/fake-telegram.js';

/**
 * The fake Telegram Bot API for end-to-end runs (apps/worker/test/support/fake-telegram.ts).
 * Global setup starts it on a fixed port before the worker, so the worker's TELEGRAM_API_BASE
 * points at it. Specs run in another process: they drive it through a small control server.
 * Fake token only; never a real one.
 */
export const TELEGRAM = {
  token: '123456:TEST-not-a-real-token',
  botUsername: 'krosa_e2e_bot',
  port: Number(process.env['E2E_TELEGRAM_PORT'] ?? 4290),
  controlPort: Number(process.env['E2E_TELEGRAM_CONTROL_PORT'] ?? 4291),
};

export const TELEGRAM_API_BASE = `http://127.0.0.1:${TELEGRAM.port}`;
const CONTROL_URL = `http://127.0.0.1:${TELEGRAM.controlPort}`;

/** Starts the fake and its control server; returns a function that stops both. */
export async function startFakeTelegram(): Promise<() => Promise<void>> {
  const tg = await FakeTelegram.start({
    token: TELEGRAM.token,
    botUsername: TELEGRAM.botUsername,
    port: TELEGRAM.port,
  });
  const control: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      let result: unknown = null;
      if (req.method === 'POST' && req.url === '/updates') {
        result = { updateId: tg.pushUpdate(body) };
      } else if (req.method === 'GET' && req.url === '/sent') {
        result = tg.sent;
      } else if (req.method === 'GET' && req.url === '/calls') {
        result = tg.calls;
      } else if (req.method === 'POST' && req.url === '/fail') {
        tg.failNext(
          String(body['method']),
          body['error'] as ScriptedError,
          Number(body['times'] ?? 1),
        );
      } else {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
    });
  });
  await new Promise<void>((resolve, reject) => {
    control.once('error', reject);
    control.listen(TELEGRAM.controlPort, '127.0.0.1', () => resolve());
  });
  return async () => {
    control.closeAllConnections();
    await new Promise<void>((resolve) => control.close(() => resolve()));
    await tg.close();
  };
}

/** Client for specs (another process than global setup). */
export const fakeTelegram = {
  async push(update: Record<string, unknown>): Promise<number> {
    const res = await fetch(`${CONTROL_URL}/updates`, {
      method: 'POST',
      body: JSON.stringify(update),
    });
    return ((await res.json()) as { updateId: number }).updateId;
  },
  async sent(): Promise<CapturedSend[]> {
    return (await fetch(`${CONTROL_URL}/sent`)).json() as Promise<CapturedSend[]>;
  },
  async calls(): Promise<{ method: string; tokenOk: boolean }[]> {
    return (await fetch(`${CONTROL_URL}/calls`)).json() as Promise<
      { method: string; tokenOk: boolean }[]
    >;
  },
  command: FakeTelegram.command,
  botRemoved: FakeTelegram.botRemoved,
  forwarded: FakeTelegram.forwarded,
};
