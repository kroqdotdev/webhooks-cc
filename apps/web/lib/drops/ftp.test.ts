import { once } from "node:events";
import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

/** FtpSession against a small server here, over plain connections to this machine. */
vi.mock("./connect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./connect")>()),
  openDropSocket: async (_host: string, port: number) => {
    const socket = net.connect(port, "127.0.0.1");
    await once(socket, "connect");
    return { socket, address: null };
  },
}));

import { FtpSession } from "./ftp";

const servers: net.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function listen(onConnection: (socket: net.Socket) => void): Promise<number> {
  const server = net.createServer(onConnection);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A server that treats each data connection as `onStore` says; what it was asked, and a session. */
async function connected(
  onStore: (data: net.Socket, reply: (line: string) => void) => Promise<void>
): Promise<{ commands: string[]; session: FtpSession }> {
  const commands: string[] = [];
  const port = await listen((control) => {
    const reply = (line: string) => void control.write(`${line}\r\n`);
    let data: Promise<net.Socket>;
    control.on("error", () => undefined);
    control.on("data", async (chunk) => {
      const command = chunk.toString().trim().split(" ")[0]!;
      commands.push(command);
      if (command === "EPSV") {
        const opened = Promise.withResolvers<net.Socket>();
        data = opened.promise;
        const dataPort = await listen((socket) => {
          socket.on("error", () => undefined);
          opened.resolve(socket);
        });
        reply(`229 Extended passive (|||${dataPort}|)`);
      } else if (command === "STOR") await onStore(await data, reply);
      else reply({ USER: "230 ok", TYPE: "200 ok", RNFR: "350 ok", RNTO: "250 ok" }[command]!);
    });
    reply("220 ready");
  });
  const session = await FtpSession.connect({
    host: "files.acme.example",
    port,
    username: "acme",
    password: "x",
    secure: false,
  });
  return { commands, session };
}

const unsent = { message: "The data connection closed before the file was sent.", retry: true };

describe("a file over FTP", () => {
  it("is renamed into place once all of it was taken", async () => {
    const file = Buffer.alloc(3_000_000, "ab");
    const chunks: Buffer[] = [];
    const { commands, session } = await connected(async (data, reply) => {
      reply("150 go on");
      data.on("data", (chunk: Buffer) => chunks.push(chunk));
      await once(data, "end");
      reply("226 done");
    });
    await session.put("orders.csv", file);
    expect(Buffer.concat(chunks).equals(file)).toBe(true);
    expect(commands.slice(-2)).toEqual(["RNFR", "RNTO"]);
  });

  it.each([
    ["ends", (data: net.Socket) => void data.end()],
    ["closes", (data: net.Socket) => void data.destroy()],
  ])("fails when the server %s the data connection before its reply", async (_how, close) => {
    const { commands, session } = await connected(async (data, reply) => {
      close(data);
      await after(50);
      reply("150 go on");
    });
    await expect(session.put("orders.csv", Buffer.from("a,b\n"))).rejects.toMatchObject(unsent);
    expect(commands.at(-1)).toBe("STOR");
  });

  it("fails when the server ends the data connection midway", async () => {
    const { commands, session } = await connected(async (data, reply) => {
      reply("150 go on");
      await once(data, "readable");
      data.end();
      await after(50);
      data.resume();
      await after(50);
      reply("226 done");
    });
    await expect(session.put("orders.csv", Buffer.alloc(20_000_000))).rejects.toThrow(
      /^The data connection/
    );
    expect(commands.at(-1)).toBe("STOR");
  });
});
