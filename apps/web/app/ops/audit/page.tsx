"use client";

import { Suspense } from "react";
import { OpsAuditLog } from "@/components/ops/audit-log";

export default function OpsAuditPage() {
  // The filters ride in the address, so a filtered view can be linked.
  return (
    <Suspense>
      <OpsAuditLog />
    </Suspense>
  );
}
