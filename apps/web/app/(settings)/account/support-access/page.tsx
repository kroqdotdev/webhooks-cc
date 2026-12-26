"use client";

import Link from "next/link";
import { SupportAccess } from "@/components/account/support-access";
import { SiteLink } from "@/components/nav/site-link";
import { useAuth } from "@/components/providers/supabase-auth-provider";
import { SettingsPageHeader, settingsLink } from "@/components/settings/panel";

export default function SupportAccessPage() {
  const { session } = useAuth();
  return (
    <>
      <SettingsPageHeader
        title="Support access"
        description={
          <>
            Support never sees what you capture unless you allow it on a ticket, and every look
            support takes is listed here. Reports of abuse are handled separately, as the{" "}
            <SiteLink href="/privacy#webhook-contents" className={settingsLink}>
              Privacy Policy
            </SiteLink>{" "}
            describes.{" "}
            <Link href="/support" className={settingsLink}>
              Your tickets
            </Link>
          </>
        }
      />
      <SupportAccess token={session?.access_token ?? null} />
    </>
  );
}
