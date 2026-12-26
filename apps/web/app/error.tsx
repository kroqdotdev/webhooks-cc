"use client";

import { ErrorFallback, type ErrorBoundaryProps } from "@/components/error-fallback";

export default function Error(props: ErrorBoundaryProps) {
  return <ErrorFallback {...props} boundary="app" />;
}
