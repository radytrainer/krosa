/**
 * Fake Follow-up server for tests (docs/integration/follow-up-api.md B1–B3). node:http only,
 * on 127.0.0.1 and a random port. Fake credentials only.
 *
 *   const fu = await FakeFollowup.start({ username, password });
 *   fu.baseUrl                       // FOLLOWUP_BASE_URL (http, allowed in NODE_ENV=test only)
 *   fu.posts                         // accepted-or-not post requests: { key, auth, body, status }
 *   fu.logins                        // sign-in requests: { ok, status }
 *   fu.script('post', [500, 401])    // next post answers, in order (then 200)
 *   fu.script('login', [401])        // next sign-in answers, in order (then 200 + token)
 *   fu.revokeTokens()                // every issued token becomes invalid (posts get 401)
 *   fu.retryAfter = '0'              // Retry-After sent with scripted 429 / 503
 *   fu.delayMs = 0                   // answer this late (timeouts)
 *   await fu.waitFor(() => boolean)
 *   fu.reset(); await fu.close();
 *
 * A post with a valid token gets 200, or 409 when its idempotency key was already received.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface CapturedPost {
  key: string | undefined;
  auth: string | undefined;
  body: Record<string, unknown>;
  status: number;
}

export class FakeFollowup {
  posts: CapturedPost[] = [];
  logins: { ok: boolean; status: number }[] = [];
  retryAfter: string | null = null;
  delayMs = 0;
  /** `expiresAt` of issued tokens; null leaves it out. */
  expiresInMs: number | null = 3_600_000;
  private tokens = new Set<string>();
  private keys = new Set<string>();
  private scripts: Record<'post' | 'login', number[]> = { post: [], login: [] };

  private constructor(
    private readonly server: Server,
    private readonly creds: { username: string; password: string },
  ) {}

  static async start(creds: { username: string; password: string }): Promise<FakeFollowup> {
    let fake: FakeFollowup | undefined;
    const server = createServer((req, res) => void fake!.handle(req, res));
    fake = new FakeFollowup(server, creds);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return fake;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  script(kind: 'post' | 'login', statuses: number[]): void {
    this.scripts[kind].push(...statuses);
  }

  revokeTokens(): void {
    this.tokens.clear();
  }

  reset(): void {
    this.posts = [];
    this.logins = [];
    this.scripts = { post: [], login: [] };
    this.tokens.clear();
    this.keys.clear();
    this.retryAfter = null;
    this.delayMs = 0;
    this.expiresInMs = 3_600_000;
  }

  async waitFor(cond: () => boolean, timeoutMs = 15_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (!cond()) {
      if (Date.now() > end) throw new Error('FakeFollowup.waitFor timed out');
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    } catch {
      body = {};
    }
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    if (res.destroyed) return;

    if (req.method === 'POST' && req.url === '/api/ssrs/auth/login') {
      const scripted = this.scripts.login.shift();
      const ok =
        body['username'] === this.creds.username && body['password'] === this.creds.password;
      const status = scripted ?? (ok ? 200 : 401);
      this.logins.push({ ok, status });
      if (status !== 200) return this.answer(res, status);
      const token = `fu-${randomUUID()}`;
      this.tokens.add(token);
      return this.answer(res, 200, {
        token,
        ...(this.expiresInMs === null
          ? {}
          : { expiresAt: new Date(Date.now() + this.expiresInMs).toISOString() }),
      });
    }
    if (req.method === 'POST' && req.url === '/api/ssrs/failing-students') {
      const auth = req.headers['authorization'];
      const key = req.headers['idempotency-key'] as string | undefined;
      const token = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
      let status = this.scripts.post.shift();
      if (status === undefined) {
        if (!this.tokens.has(token)) status = 401;
        else if (key && this.keys.has(key)) status = 409;
        else status = 200;
      }
      if (status === 200 && key) this.keys.add(key);
      this.posts.push({ key, auth, body, status });
      return this.answer(res, status);
    }
    this.answer(res, 404);
  }

  private answer(res: ServerResponse, status: number, json?: unknown): void {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.retryAfter !== null && (status === 429 || status === 503)) {
      headers['Retry-After'] = this.retryAfter;
    }
    res.writeHead(status, headers);
    res.end(json === undefined ? '{}' : JSON.stringify(json));
  }
}
