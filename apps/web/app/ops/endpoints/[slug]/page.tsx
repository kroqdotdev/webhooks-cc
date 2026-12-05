"use client";

import { use } from "react";
import { EndpointInspector } from "@/components/ops/moderation-page";

export default function OpsEndpointPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = use(params);
  return <EndpointInspector slug={slug} />;
}
