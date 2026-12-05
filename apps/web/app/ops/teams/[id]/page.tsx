"use client";

import { use } from "react";
import { TeamInspector } from "@/components/ops/teams";

export default function OpsTeamPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <TeamInspector id={id} />;
}
