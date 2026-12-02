"use client";

import { Suspense } from "react";
import { OpsReports } from "@/components/ops/reports";

export default function OpsReportsPage() {
  // The chosen report rides in the address (?report=), which staff alerts link to.
  return (
    <Suspense>
      <OpsReports />
    </Suspense>
  );
}
