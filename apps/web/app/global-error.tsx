"use client";

import { ErrorFallback, type ErrorBoundaryProps } from "@/components/error-fallback";

export default function GlobalError(props: ErrorBoundaryProps) {
  return (
    <html lang="en">
      <body>
        <ErrorFallback {...props} boundary="global" />
      </body>
    </html>
  );
}
