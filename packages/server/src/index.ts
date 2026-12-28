#!/usr/bin/env bun
/**
 * LunchMonitor's web page and scheduler.
 *
 *   bun run server --set-password   choose the sign-in password (needed first)
 *   bun run server --set-token      enter the Lunch Money API token
 *   bun run server                  this computer only, at http://localhost:8790
 *
 * On a server, LUNCHMONITOR_ORIGIN=https://lunch.example.com listens for an HTTPS proxy instead.
 */
import { LunchMoneyClient } from "@lunchmonitor/core";
import { accessSync, constants, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "./app";
import { Auth } from "./auth";
import { Monitor } from "./monitor";

const port = Number(process.env.PORT ?? 8790);
const publicOrigin = process.env.LUNCHMONITOR_ORIGIN;
const folder = process.env.LUNCHMONITOR_DATA ?? join(process.env.HOME ?? ".", ".config/lunchmonitor/server");
const publicFolder = process.env.LUNCHMONITOR_PUBLIC ?? join(import.meta.dir, "../public");
const version = process.env.LUNCHMONITOR_VERSION ?? "dev";

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

/** Read a line without showing it. */
async function askHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY) stop("Run this in a terminal: it asks for a secret without showing it.");
  process.stdout.write(question);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  try {
    return await new Promise((resolve) => {
      let text = "";
      const onData = (data: Buffer) => {
        for (const char of data.toString("utf-8")) {
          if (char === "\u0003") process.exit(130);
          if (char === "\r" || char === "\n") {
            process.stdin.off("data", onData);
            return resolve(text);
          }
          if (char === "\u007f" || char === "\b") text = text.slice(0, -1);
          else if (char >= " ") text += char;
        }
      };
      process.stdin.on("data", onData);
    });
  } finally {
    process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write("\n");
  }
}

process.umask(0o077);
mkdirSync(folder, { recursive: true, mode: 0o700 });
accessSync(folder, constants.W_OK);
const auth = new Auth(folder);
const monitor = new Monitor(folder);

if (process.argv.includes("--set-password")) {
  const first = await askHidden("New password (at least 12 characters): ");
  if (first !== (await askHidden("Again: "))) stop("They did not match. Nothing changed.");
  await auth.setPassword(first).catch((e: Error) => stop(`${e.message} Nothing changed.`));
  console.log("Password set. Everyone has been signed out.");
  process.exit(0);
}

if (process.argv.includes("--set-token")) {
  const token = (await askHidden("Lunch Money API token: ")).trim();
  if (!token) stop("Nothing entered. Nothing changed.");
  const user = await new LunchMoneyClient({ apiToken: token }).getUser().catch(() => stop("Lunch Money did not accept that token. Nothing changed."));
  monitor.setToken(token);
  console.log(`Token saved. It belongs to the budget "${user.budget_name}".`);
  process.exit(0);
}

const origin = publicOrigin ?? `http://localhost:${port}`;
if (publicOrigin && (!publicOrigin.startsWith("https://") || new URL(publicOrigin).origin !== publicOrigin)) {
  stop("LUNCHMONITOR_ORIGIN must be just https:// and a host name.");
}
monitor.settings(); // a damaged settings file stops the start, so a deploy goes back
const app = createApp({ origin, publicFolder, version, auth, monitor, behindProxy: !!publicOrigin });
Bun.serve({
  hostname: publicOrigin ? "0.0.0.0" : "127.0.0.1",
  port,
  maxRequestBodySize: 128 * 1024,
  idleTimeout: 30,
  development: false,
  fetch: (request, server) => app(request, server.requestIP(request)?.address ?? ""),
  error: () => new Response("Something went wrong.", { status: 500 }),
});
console.log(`LunchMonitor ${version} is at ${origin}`);
if (!auth.hasPassword()) console.log("No password is set, so nobody can sign in. Run --set-password.");
if (!monitor.hasToken()) console.log("No Lunch Money token is set. Run --set-token.");

const tick = () => monitor.tick().catch((e) => console.error("scheduler:", e instanceof Error ? e.name : "unknown error"));
setInterval(tick, 60_000);
void tick();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
