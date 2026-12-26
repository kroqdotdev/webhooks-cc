import { readFileSync } from "node:fs";
import net from "node:net";
import { Client, type SFTPWrapper } from "ssh2";

/** The password of the test servers that file-drop-servers.test.ts says how to start; empty without them. */
export const DROP_PASSWORD =
  process.env.DROP_TEST_PASSWORD ??
  (() => {
    try {
      return readFileSync("/tmp/whdev/drops/test-password", "utf8").trim();
    } catch {
      return "";
    }
  })();

export function reachable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** Runs work in a session of its own on the SFTP test server. */
export function sftp<T>(work: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    client
      .on("ready", () =>
        client.sftp((error, wrapper) => {
          if (error) return reject(error);
          work(wrapper)
            .then(resolve, reject)
            .finally(() => client.end());
        })
      )
      .on("error", reject)
      .connect({ host: "127.0.0.1", port: 2222, username: "acme", password: DROP_PASSWORD });
  });
}
