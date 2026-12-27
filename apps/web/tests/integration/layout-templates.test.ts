import { afterAll, describe, expect, it } from "vitest";
import { createEndpointForUser } from "@/lib/supabase/endpoints";
import { POST as templateRoute } from "@/app/api/endpoints/[slug]/layouts/template/route";
import { adminClient } from "./helpers/clients";
import { createApiKey, createTestAccount } from "./helpers/accounts";

/**
 * Ready-made layouts added through POST /api/endpoints/{slug}/layouts/template
 * (append_endpoint_layout(), migration 00071): imports at the same moment each
 * land under their own id, and none writes over another.
 */

const admin = adminClient();
const userIds: string[] = [];

afterAll(async () => {
  for (const id of userIds) await admin.auth.admin.deleteUser(id);
});

async function owner(): Promise<{ userId: string; apiKey: string }> {
  const userId = await createTestAccount(
    `test-layout-templates-${Date.now()}-${userIds.length}@webhooks-test.local`,
    { track: userIds }
  );
  return { userId, apiKey: (await createApiKey(userId)).raw };
}

function importTemplate(slug: string, apiKey: string, template: string) {
  return templateRoute(
    new Request(`http://localhost/api/endpoints/${slug}/layouts/template`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ template }),
    }),
    { params: Promise.resolve({ slug }) }
  );
}

describe("layout templates", () => {
  it("keeps both of two imports made at the same moment", async () => {
    const { userId, apiKey } = await owner();
    const endpoint = await createEndpointForUser({ userId, name: "Imports" });
    const responses = await Promise.all([
      importTemplate(endpoint.slug, apiKey, "shopify-orders"),
      importTemplate(endpoint.slug, apiKey, "shopify-orders"),
    ]);
    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const ids = await Promise.all(
      responses.map(async (response) => ((await response.json()) as { layoutId: string }).layoutId)
    );
    expect(new Set(ids)).toEqual(new Set(["shopify-orders", "shopify-orders-2"]));
    const { data } = await admin.from("endpoints").select("layouts").eq("id", endpoint.id).single();
    expect((data?.layouts as { id: string }[]).map((layout) => layout.id).sort()).toEqual([
      "shopify-orders",
      "shopify-orders-2",
    ]);
  });

  it("refuses an unknown template", async () => {
    const { userId, apiKey } = await owner();
    const endpoint = await createEndpointForUser({ userId, name: "Unknown" });
    expect((await importTemplate(endpoint.slug, apiKey, "nope")).status).toBe(400);
  });
});
