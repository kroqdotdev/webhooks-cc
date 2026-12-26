import { onTestFinished, vi } from "vitest";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  InMemoryTransport,
  McpServer,
  PROTOCOL_VERSION_META_KEY,
  type JSONRPCMessage,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

/** The names of the tools `register` puts on a server. */
export function toolNames(register: (server: McpServer) => void): string[] {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  const spy = vi.spyOn(server, "registerTool");
  register(server);
  return spy.mock.calls.map((call) => call[0] as string);
}

/** One request of a 2026-07-28 client, which names itself in _meta, and its result. */
export async function ask<Result>(
  makeServer: () => McpServer,
  method: string,
  clientName: string
): Promise<Result> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = serveStdio(makeServer, { transport: serverSide });
  onTestFinished(async () => {
    await Promise.all([server.close(), clientSide.close()]);
  });
  const answers: JSONRPCMessage[] = [];
  clientSide.onmessage = (message) => {
    answers.push(message);
  };
  await clientSide.start();
  await clientSide.send({
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      _meta: {
        [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
        [CLIENT_INFO_META_KEY]: { name: clientName, version: "1.0.0" },
        [CLIENT_CAPABILITIES_META_KEY]: {},
      },
    },
  });
  const answer = (await vi.waitUntil(() =>
    answers.find((message) => "id" in message && message.id === 1)
  )) as { result?: Result; error?: unknown };
  if (answer.error) throw new Error(JSON.stringify(answer.error));
  return answer.result!;
}
