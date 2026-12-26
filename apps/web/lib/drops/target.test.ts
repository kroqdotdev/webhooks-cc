import { expect, it, vi } from "vitest";
import type { FileDropConfig } from "./config";

vi.mock("./s3", () => ({ s3Put: () => new Promise(() => undefined) }));

import { openDropTarget } from "./target";

it("ends a file that comes to no end when the drop's time is up", async () => {
  const config = {
    protocol: "s3",
    endpoint: "https://storage.acme.example",
    bucket: "drops",
    accessKeyId: "acme",
  } as FileDropConfig;
  const target = await openDropTarget(config, { secretAccessKey: "x" }, 50);
  await expect(target.put("orders.csv", Buffer.from("a"), "text/csv")).rejects.toMatchObject({
    message: "The drop took too long.",
    retry: true,
  });
  await target.close();
});
