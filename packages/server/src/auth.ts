import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { join } from "node:path";
import { readJson, readLoose, writePrivate } from "./files";

export const MIN_PASSWORD_LENGTH = 12;
export const SESSION_SECONDS = 14 * 86400;
const MAX_PASSWORD_LENGTH = 1024;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60_000;
const MAX_NETWORK_FAILURES = 20;
const MAX_TRACKED = 10_000;
const MAX_WAITING = 5;
const HASHING = { algorithm: "argon2id", memoryCost: 19_456, timeCost: 2 } as const; // OWASP's minimum

export type SignInResult = { token: string } | { refused: "wrong" | "blocked" | "busy" };

/** One IPv4 address, or one IPv6 /64, since a single visitor usually has a whole /64. */
export function clientKey(address: string): string {
  const ip = address.trim().toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return mapped[1];
  const kind = isIP(ip);
  if (kind === 4) return ip;
  if (kind !== 6) return "unknown";
  const [head, tail] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/** The address, and for IPv6 also its /48: one visitor can hold every /64 inside. Each has its own limit. */
function limits(client: string): [key: string, limit: number][] {
  const own: [string, number] = [client, MAX_FAILURES];
  return client.endsWith("::/64") ? [own, [`${client.split(":").slice(0, 3).join(":")}::/48`, MAX_NETWORK_FAILURES]] : [own];
}

/** One shared password, server-side sessions, and a limit on wrong guesses. */
export class Auth {
  private readonly passwordFile: string;
  private readonly sessionFile: string;
  private failures = new Map<string, number[]>();
  private hashing: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  constructor(folder: string) {
    this.passwordFile = join(folder, "password.json");
    this.sessionFile = join(folder, "sessions.json");
  }

  async setPassword(password: string): Promise<void> {
    if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
    if (password.length > MAX_PASSWORD_LENGTH) throw new Error("That password is too long.");
    const hash = await Bun.password.hash(password, HASHING);
    writePrivate(this.passwordFile, JSON.stringify({ hash }));
    writePrivate(this.sessionFile, "{}"); // a new password signs everyone out
  }

  private passwordHash(): string | undefined {
    return (readJson(this.passwordFile) as { hash: string } | undefined)?.hash;
  }

  hasPassword(): boolean {
    return this.passwordHash() !== undefined;
  }

  private recentFailures(key: string): number[] {
    const since = Date.now() - FAILURE_WINDOW_MS;
    return (this.failures.get(key) ?? []).filter((t) => t > since);
  }

  private recordTry(client: string): void {
    for (const [key] of limits(client)) {
      const times = [...this.recentFailures(key), Date.now()];
      this.failures.delete(key); // re-adding keeps the map ordered by latest try
      this.failures.set(key, times);
    }
    for (const key of this.failures.keys()) {
      if (this.failures.size <= MAX_TRACKED && this.recentFailures(key).length) break;
      this.failures.delete(key);
    }
  }

  blocked(client: string): boolean {
    return limits(client).some(([key, limit]) => this.recentFailures(key).length >= limit);
  }

  /** Counts the try before checking it, so parallel guesses count too. */
  async signIn(password: string, client: string): Promise<SignInResult> {
    if (this.blocked(client)) return { refused: "blocked" };
    // Hashing is slow and memory-hungry on purpose: one at a time, and a short queue.
    if (this.waiting >= MAX_WAITING) return { refused: "busy" };
    this.recordTry(client);

    const hash = this.passwordHash();
    if (!hash || password.length > MAX_PASSWORD_LENGTH) return { refused: "wrong" }; // no password set: nobody gets in
    this.waiting++;
    const check = this.hashing.then(() => Bun.password.verify(password, hash));
    this.hashing = check.catch(() => {});
    let good: boolean;
    try {
      good = await check;
    } finally {
      this.waiting--;
    }
    if (!good || this.passwordHash() !== hash) return { refused: "wrong" }; // or changed while checking

    for (const [key] of limits(client)) this.failures.delete(key);
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    const sessions = Object.fromEntries(Object.entries(this.sessions()).filter(([, expires]) => expires > now));
    sessions[sessionId(token)] = now + SESSION_SECONDS * 1000;
    writePrivate(this.sessionFile, JSON.stringify(sessions));
    return { token };
  }

  private sessions(): Record<string, number> {
    return readLoose<Record<string, number>>(this.sessionFile, {}); // damaged: everyone signs in again
  }

  valid(token: string | undefined): boolean {
    if (!token) return false;
    const sessions = this.sessions();
    const id = sessionId(token);
    return Object.hasOwn(sessions, id) && sessions[id] > Date.now();
  }

  signOut(token: string | undefined): void {
    if (!this.valid(token)) return;
    const sessions = this.sessions();
    delete sessions[sessionId(token!)];
    writePrivate(this.sessionFile, JSON.stringify(sessions));
  }
}

/** The session file never holds a usable token. */
function sessionId(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
