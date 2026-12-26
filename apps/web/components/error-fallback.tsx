"use client";

import { useEffect } from "react";
import {
  isChunkLoadError,
  reportBoundaryError,
  tryReloadOnChunkError,
} from "@/lib/observability-browser";

export interface ErrorBoundaryProps {
  error: Error & { digest?: string };
  reset: () => void;
}

/** What app/error.tsx and app/global-error.tsx show; `boundary` is sent with the error. */
export function ErrorFallback({
  error,
  reset,
  boundary,
}: ErrorBoundaryProps & { boundary: "app" | "global" }) {
  useEffect(() => {
    console.error(error);
    reportBoundaryError(error, boundary);
    tryReloadOnChunkError(error);
  }, [error, boundary]);

  const isChunk = isChunkLoadError(error);

  return (
    <div style={{ padding: "2rem", textAlign: "center" }}>
      <h2>Something went wrong</h2>
      <button
        onClick={() => (isChunk ? window.location.reload() : reset())}
        style={{ marginTop: "1rem" }}
      >
        {isChunk ? "Reload page" : "Try again"}
      </button>
    </div>
  );
}
