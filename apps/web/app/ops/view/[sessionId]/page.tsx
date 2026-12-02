"use client";

import { use } from "react";
import { ViewAs } from "@/components/ops/view-as";
import { isUuid } from "@/lib/uuid";

export default function OpsViewPage({
  params,
  searchParams,
}: {
  params: Promise<{ sessionId: string }>;
  searchParams: Promise<{ endpoint?: string | string[] }>;
}) {
  const { sessionId } = use(params);
  const { endpoint } = use(searchParams);
  const first = typeof endpoint === "string" && isUuid(endpoint) ? endpoint : null;
  return <ViewAs sessionId={sessionId} initialEndpointId={first} />;
}
