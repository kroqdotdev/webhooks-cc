import { accountActive } from "@/lib/account-status";
import { auditUserAction } from "@/lib/audit";
import { publicEnv } from "@/lib/env";
import {
  browserHash,
  browserNonceOf,
  clearBrowserCookie,
  exchangeCode,
  googleConfig,
  GoogleError,
  openPickState,
  openState,
  pickedFileId,
  sealFinishTicket,
} from "@/lib/integrations/google";
import { completeBrowserApproval, reopenBrowserApproval } from "@/lib/approvals/store";
import { reportError } from "@/lib/observability";
import { siteOrigin } from "@/lib/site";
import { saveGoogleConnection } from "@/lib/supabase/google-connections";

/**
 * GET /api/integrations/google/callback: where Google sends the browser
 * back. The state says who started it and where to return; the connection
 * is saved for that user, and the browser goes back with ?google=connected
 * (or an error). A Drive pick (pickerUrl) goes on to the picked page of the
 * site it started on instead, and saves nothing.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const pick = openPickState(url.searchParams.get("state") ?? "");
  if (pick) {
    const picked = new URL("/api/integrations/google/picked", `${siteOrigin(pick.site)}/`);
    picked.searchParams.set("n", pick.nonce);
    const file = pickedFileId(url.searchParams.get("picked_file_ids"));
    if (pick.expired) picked.searchParams.set("error", "expired");
    else if (file) picked.searchParams.set("file", file);
    else picked.searchParams.set("error", url.searchParams.get("error") ? "cancelled" : "failed");
    return new Response(null, {
      status: 303,
      headers: {
        location: picked.toString(),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }
  const state = openState(url.searchParams.get("state") ?? "");
  // Back to the site the flow started on (mailhooks.cc goes through begin).
  const appUrl = (
    state?.site === "mailhooks" ? siteOrigin("mailhooks") : publicEnv().NEXT_PUBLIC_APP_URL
  ).replace(/\/+$/, "");
  const secure = url.protocol === "https:";
  const back = async (path: string, outcome: string) => {
    // One line per attempt, so failed ones are seen too (never who, or which account).
    console.info(`[google] connect ${outcome}`);
    // An approval an agent asked for waits again when it did not finish,
    // so the person can try once more from its page.
    if (state?.approval && outcome !== "connected" && outcome !== "late") {
      await reopenBrowserApproval(state.approval, state.userId).catch((error) =>
        reportError("Reopening a Google approval failed", error)
      );
    }
    const target = new URL(path, `${appUrl}/`);
    target.searchParams.set("google", outcome);
    return new Response(null, {
      status: 303,
      headers: { location: target.toString(), "set-cookie": clearBrowserCookie(secure) },
    });
  };
  if (!state) return await back("/dashboard", "expired");
  // The browser that finishes must be the one that started (a consent URL
  // someone else made would otherwise link your Google account to theirs).
  const nonce = browserNonceOf(request);
  if (!nonce || browserHash(nonce) !== state.browser) return await back(state.returnTo, "expired");
  if (url.searchParams.get("error")) return await back(state.returnTo, "cancelled");
  const code = url.searchParams.get("code");
  const config = googleConfig();
  if (!code || !config) return await back(state.returnTo, "failed");
  if (state.site === "mailhooks" && state.handoff) {
    // Saved on mailhooks.cc, for the browser that started there only.
    const finish = new URL("/api/integrations/google/finish", siteOrigin("mailhooks"));
    finish.searchParams.set("ticket", sealFinishTicket(code, state));
    return new Response(null, {
      status: 303,
      headers: {
        location: finish.toString(),
        "set-cookie": clearBrowserCookie(secure),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }
  try {
    // The flow outlives the session check it started with.
    if (!(await accountActive(state.userId))) return await back(state.returnTo, "failed");
    const account = await exchangeCode(config, code, state.verifier);
    const connection = await saveGoogleConnection(state.userId, account);
    await auditUserAction(request, state.userId, {
      action: "integration.google_connected",
      status: 200,
      metadata: {
        connectionId: connection.id,
        ...(state.approval ? { approvalId: state.approval } : {}),
      },
    });
    // Asked for by an agent: it reads the connection from the approval.
    if (state.approval) {
      const completed = await completeBrowserApproval(state.approval, state.userId, {
        connectionId: connection.id,
        email: connection.email,
      });
      // Connected, but the approval ended meanwhile (refused or expired):
      // the asker never gets it, so the page says so.
      if (!completed) return await back(state.returnTo, "late");
    }
    return await back(state.returnTo, "connected");
  } catch (error) {
    if (!(error instanceof GoogleError)) reportError("Google connection failed", error);
    return await back(
      state.returnTo,
      error instanceof GoogleError && error.message.startsWith("Allow") ? "scope" : "failed"
    );
  }
}
