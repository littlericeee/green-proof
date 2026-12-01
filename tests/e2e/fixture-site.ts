import { mkdtempSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { runCli } from "../../src/cli.js";

export const workspace = () => mkdtempSync(join(tmpdir(), "gp-browser-"));

export async function cli<T>(...args: string[]): Promise<T> {
  let result: unknown;
  const code = await runCli(args, output => { result = output; });
  expect(code, JSON.stringify(result)).toBe(0);
  return result as T;
}

export async function serve(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
  return {
    url: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); })
  };
}
