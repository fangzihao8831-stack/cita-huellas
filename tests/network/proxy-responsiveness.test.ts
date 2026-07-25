import {
  createServer,
  type AddressInfo,
  type Socket,
} from "node:net";

import { describe, expect, it } from "vitest";

import { proxyResponds } from "../../src/network/index.js";

describe("proxyResponds", () => {
  it("distinguishes a responsive HTTP proxy from a socket that stays silent", async () => {
    const responsive = createServer((socket) => {
      socket.once("data", () => {
        socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n");
      });
    });
    await listen(responsive);
    try {
      await expect(proxyResponds(proxyUrl(responsive), { timeoutMs: 500 }))
        .resolves.toBe(true);
    } finally {
      await close(responsive);
    }

    const sockets = new Set<Socket>();
    const silent = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    await listen(silent);
    try {
      await expect(proxyResponds(proxyUrl(silent), { timeoutMs: 100 }))
        .resolves.toBe(false);
    } finally {
      for (const socket of sockets) socket.destroy();
      await close(silent);
    }
  });
});

function listen(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

function close(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

function proxyUrl(server: ReturnType<typeof createServer>): string {
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}
