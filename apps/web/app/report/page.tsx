import type { Metadata } from "next";
import { SiteHeader } from "@/components/nav/site-header";
import { ReportForm } from "@/components/tunnels/report-form";
import { addressHosts } from "@/lib/abuse/targets";
import { turnstileSiteKey } from "@/lib/turnstile";

export const metadata: Metadata = {
  title: "Report abuse",
  description:
    "Tell webhooks.cc about an endpoint, a mail address or a shared preview used to steal data, for phishing, malware, or illegal or abusive content.",
  alternates: { canonical: "/report" },
  // A form, not an answer to a search; its links may still be followed.
  robots: { index: false, follow: true },
};

// The Turnstile key is read on each request, not baked into the build.
export const dynamic = "force-dynamic";

export default async function ReportPage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await props.searchParams;
  const url = typeof params.url === "string" ? params.url.slice(0, 2000) : "";
  const hosts = addressHosts();
  return (
    <div className="min-h-screen">
      <SiteHeader />
      <main className="mx-auto max-w-xl px-6 py-10 md:px-10">
        <h1 className="mb-4 text-3xl font-bold md:text-4xl">Report abuse</h1>
        <p className="text-sm text-muted-foreground">
          Tell us about{" "}
          {hosts.previewHost
            ? "an endpoint, a mail address or a shared preview"
            : "an endpoint or a mail address"}{" "}
          on webhooks.cc that collects stolen passwords or other data, tricks people, spreads
          malware, or shows illegal or abusive content. Reports go to webhooks.cc, not to the person
          using the address. Someone at webhooks.cc reads every report and can turn an endpoint off
          or take a preview down at once.
        </p>
        <ReportForm
          url={url}
          siteKey={turnstileSiteKey()}
          captureHost={new URL(hosts.captureOrigin).host}
          captureDomain={hosts.captureDomain}
          sharing={hosts.previewHost !== null}
        />
      </main>
    </div>
  );
}
