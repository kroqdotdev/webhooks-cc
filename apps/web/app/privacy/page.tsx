import type { Metadata } from "next";
import Link from "next/link";
import { SiteHeader } from "@/components/nav/site-header";
import { CookieSettingsLink } from "@/components/providers/cookie-consent";
import { createPageMetadata } from "@/lib/seo";

export const metadata: Metadata = createPageMetadata({
  title: "Privacy Policy",
  description:
    "How webhooks.cc handles personal data: who runs the service, what we collect and why, where it is stored in the EU, how long we keep it, and your rights under the GDPR.",
  path: "/privacy",
});

const linkClass = "text-primary hover:underline font-bold";

function SupportEmail() {
  return (
    <a href="mailto:support@webhooks.cc" className={linkClass}>
      support@webhooks.cc
    </a>
  );
}

export default function PrivacyPage() {
  return (
    <div className="min-h-screen">
      <SiteHeader />

      <main className="max-w-3xl mx-auto px-6 py-10 md:px-10">
        <h1 className="text-3xl md:text-4xl font-bold mb-4">Privacy Policy</h1>
        <p className="text-sm text-muted-foreground mb-8">Last updated: December 25, 2026</p>

        <div className="space-y-3 text-sm text-muted-foreground">
          <p>
            webhooks.cc is a webhook inspection and testing tool. This policy explains what personal
            data we collect, why, where it is stored, how long we keep it, and the rights you have
            under the EU General Data Protection Regulation (GDPR).
          </p>
        </div>

        {/* Who We Are */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Who We Are</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              webhooks.cc is run by enkelt.design, a personally owned Danish business (personligt
              ejet mindre virksomhed) owned and operated by Mads Sauer. enkelt.design is the data
              controller for the personal data described in this policy.
            </p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
              <dt className="font-bold text-foreground">Business</dt>
              <dd>enkelt.design</dd>
              <dt className="font-bold text-foreground">CVR</dt>
              <dd>45871290</dd>
              <dt className="font-bold text-foreground">Address</dt>
              <dd>Lille Bygade 13, 2635 Ishøj, Denmark</dd>
              <dt className="font-bold text-foreground">Email</dt>
              <dd>
                <SupportEmail />
              </dd>
            </dl>
          </div>
        </section>

        {/* Where Your Data Is Stored */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Where Your Data Is Stored</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              Our servers are in the European Union. The database that holds accounts, endpoints,
              captured requests, teams, and billing records runs on a server we rent from Hetzner
              Online GmbH in Falkenstein, Germany, and Hetzner keeps the backups of that server in
              Falkenstein too. Supabase, the database and sign-in software we use, runs on that same
              server; Supabase Inc. does not receive your data. The original message and the
              attachments of each captured email are kept apart from the database, in Hetzner&apos;s
              object storage in Falkenstein, and deleted with the request.
            </p>
            <p>
              So that the service can be restored if those servers are lost, encrypted copies of the
              database and of captured emails are also kept in Cloudflare&apos;s R2 storage in the
              European Union. They are encrypted on our servers before they leave, with a key
              Cloudflare does not have.
            </p>
            <p>
              The emails we send leave from our own mail server in Copenhagen, Denmark, and are
              delivered through Amazon SES in Frankfurt, Germany. Product analytics, error reports
              and server logs are stored in PostHog&apos;s EU region in Frankfurt.
            </p>
            <p>
              All traffic to webhooks.cc, including every webhook sent to an endpoint, passes
              through Cloudflare, which protects the site against attacks. Cloudflare decrypts and
              re-encrypts each request at the data center nearest to whoever sent it, which can be
              outside the EU. A few of the services we use are run by companies based in the United
              States; see{" "}
              <a href="#international-transfers" className={linkClass}>
                International Transfers
              </a>{" "}
              below and our{" "}
              <Link href="/subprocessors" className={linkClass}>
                list of subprocessors
              </Link>
              .
            </p>
          </div>
        </section>

        {/* What We Collect */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">What We Collect</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              <span className="font-bold text-foreground">Account info.</span> When you sign in with
              GitHub or Google, we receive your email address, display name, and profile picture
              from the OAuth provider. When you sign up with an email address and password, we
              receive the email address you provide; the password is stored only as a salted hash by
              our authentication system (Supabase GoTrue).
            </p>
            <p>
              <span className="font-bold text-foreground">Teams.</span> If you create or join a
              team, we store the team name, its members and their roles, and the email addresses of
              people invited to it.
            </p>
            <p>
              <span className="font-bold text-foreground">Webhook data.</span> We store the requests
              sent to your endpoints: HTTP method, path, headers, query parameters, request body,
              and sender IP address. Captured requests can contain personal data about other people,
              depending on what your senders include; see{" "}
              <a href="#webhook-contents" className={linkClass}>
                Webhook Contents
              </a>
              .
            </p>
            <p>
              <span className="font-bold text-foreground">Shared previews.</span> When you share a
              local site with <code>whk share</code>, we record the share: its name, when it started
              and ended and why, the computer name and operating system the CLI reports, the address
              it connected from, and how many requests and bytes visitors took. The pages themselves
              pass through to visitors and are not stored. For each request a visitor makes, our
              servers write a line to an access log: the time, the visitor&apos;s IP address and
              country, the method, address and path, the answer&apos;s status, type and size, the
              browser&apos;s user agent and referrer, and which share and account served it. We use
              it to look into reports of abuse, such as phishing. For the request list you see, our
              servers keep a share&apos;s last 50 requests in memory, with a number per visitor
              instead of their address. Anyone who reports a preview or an endpoint through our
              report form gives us the report and, if they choose, their name and email; anyone who
              reports one by email gives us the report and their email address.
            </p>
            <p>
              <span className="font-bold text-foreground">Live tunnels.</span> With{" "}
              <code>whk tunnel --live</code>, each captured request is also sent to your own
              computer, and we store your app&apos;s answer with the request: its status, headers
              and the first 64 KB of its body.
            </p>
            <p>
              <span className="font-bold text-foreground">Forwarding and notifications.</span> If
              you add a destination to an endpoint, each captured request or email it takes is sent
              to the URL you chose: as received, as a JSON document, as a JSON body built from the
              fields you pick, or as a chat message (a notification is such a message). We keep a
              log of each delivery (when it was sent, the status of the answer and its first
              kilobyte) for as long as the request itself. You choose the destinations.
            </p>
            <p>
              <span className="font-bold text-foreground">Google Sheets.</span> If you connect a
              Google account for a Google Sheets destination, we store that account&apos;s email
              address and an encrypted refresh token. Its access is limited to the spreadsheets
              webhooks.cc creates or you pick (the drive.file scope). We use it only to create those
              spreadsheets and add the rows your destinations send; disconnecting the account
              deletes the token and revokes it at Google. Our use of information received from
              Google APIs adheres to the Google API Services User Data Policy, including the Limited
              Use requirements: we do not use it for anything else, share it with anyone else, or
              use it for advertising.
            </p>
            <p>
              <span className="font-bold text-foreground">File drops.</span> If you set up a file
              drop, we store the server&apos;s address, the user name, and the password, private key
              or secret key you enter, encrypted. We use them only to write your files to that
              server, and never show them again.
            </p>
            <p>
              <span className="font-bold text-foreground">AI setup and repair.</span> Only when you
              ask for it and agree for that request, the emails you pick (subject, sender,
              recipients, text and headers, never attachments) and what you describe are sent to
              Anthropic, which proposes patterns for fields and layouts. We keep a record that an
              assist was used (who, when and how it went), not what was sent. Nothing is sent for
              mail as it arrives.
            </p>
            <p>
              <span className="font-bold text-foreground">API keys.</span> We store API keys only as
              a hash, together with the name you give them, when they were created, and when they
              were last used.
            </p>
            <p>
              <span className="font-bold text-foreground">Billing identifiers.</span> If you
              subscribe to a paid plan, we store your Polar customer ID and subscription ID. Your
              payment details are collected by Polar; we never see or store payment card details.
            </p>
            <p>
              <span className="font-bold text-foreground">Audit and sign-in records.</span> When you
              change account, team, billing, API key, or endpoint settings, we record what changed,
              when, and your browser&apos;s user agent. Our sign-in system records sign-ups,
              sign-ins, and password resets together with your email address.
            </p>
            <p>
              <span className="font-bold text-foreground">Usage counts.</span> We count captured
              requests per endpoint per day. The counts contain no request contents.
            </p>
            <p id="server-logs">
              <span className="font-bold text-foreground">Server logs.</span> Our servers (the web
              app, the webhook receiver, the mail host and the tunnel edge) write technical logs,
              which can include IP addresses and account ids, so we can diagnose problems and stop
              abuse. Error reports and these logs go to PostHog&apos;s EU region in Frankfurt, which
              keeps log lines for 14 days and error reports for up to 2 years. They never include
              the contents of captured webhooks or emails, and the web app removes email addresses,
              URL queries, share link tokens and the secret parts of webhook URLs before it sends a
              report.
            </p>
            <p>
              When a page of webhooks.cc fails in your browser, the browser sends PostHog a report
              too: the error, the page address without its query (apart from the campaign parameters
              and page settings named under{" "}
              <a href="#analytics" className={linkClass}>
                Analytics
              </a>
              ), and your browser and operating system. Email addresses, share link tokens and the
              secret parts of webhook URLs are removed from it. It is sent the way your analytics
              are: if you accepted analytics, it carries PostHog&apos;s identifier from your browser
              and, once you sign in, your account id; if you declined or have not chosen yet, it is
              still sent, with nothing stored in your browser. PostHog is set not to keep the IP
              address.
            </p>
            <p>
              <span className="font-bold text-foreground">Status page.</span> Our status page,
              status.webhooks.cc, is run by Phare. When you open it, Phare and Bunny, the network
              that delivers the page, process your IP address, your browser&apos;s details and the
              address you asked for, to deliver the page and protect it. Phare keeps server logs
              with IP addresses for at most 14 days and uses no analytics there. To show whether
              webhooks.cc is up, Phare also checks our public addresses and receives regular signals
              from our servers that they are still running; neither carries personal data.
            </p>
            <p>
              <span className="font-bold text-foreground">Analytics.</span> See{" "}
              <a href="#analytics" className={linkClass}>
                Analytics
              </a>{" "}
              below.
            </p>
          </div>
        </section>

        {/* Why We Use It */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Why We Use It</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              <span className="font-bold text-foreground">
                To provide the service you signed up for
              </span>{" "}
              (GDPR Art.&nbsp;6(1)(b), performance of a contract): signing you in, capturing and
              showing your webhooks, teams, notifications, billing, and service emails such as
              sign-up confirmations, one getting-started email after you sign up, team invites, and
              quota notices.
            </p>
            <p>
              <span className="font-bold text-foreground">
                To keep the service secure and working
              </span>{" "}
              (GDPR Art.&nbsp;6(1)(f), legitimate interest): rate limiting, abuse prevention
              (including looking into reported endpoints, see{" "}
              <a href="#webhook-contents" className={linkClass}>
                Webhook Contents
              </a>
              ), audit records, error monitoring, server logs, and the status page.
            </p>
            <p>
              <span className="font-bold text-foreground">To improve the product</span>: the
              analytics described below, with your consent for what is stored in your browser (GDPR
              Art.&nbsp;6(1)(a)) and otherwise under legitimate interest (GDPR Art.&nbsp;6(1)(f)).
            </p>
            <p>
              We use your data only to run and improve webhooks.cc. We do not sell it, share it with
              anyone for their own purposes, or use it for advertising. The companies listed under
              Third-Party Services handle it only on our behalf. The one exception: we give it to
              the police or another authority when the law requires it, or to report a crime
              committed through webhooks.cc.
            </p>
          </div>
        </section>

        {/* Webhook Contents */}
        <section id="webhook-contents" className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Webhook Contents</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              You decide what is sent to your endpoints. If captured requests contain personal data
              about other people, you are responsible for having a lawful basis to send it to us. We
              process that data only to provide the service to you: we store it, show it to you and
              your team, deliver the notifications you set up, and delete it on schedule. We do not
              use it for anything else, except to look into abuse as described below.
            </p>
            <p>
              <span className="font-bold text-foreground">Support access:</span> To answer a support
              ticket we can see your account&apos;s settings and counts (plan, billing state,
              endpoint names, how many requests arrived and whether deliveries failed), but not what
              you captured. For support, we read captured requests and emails only when you allow it
              on a ticket, read-only, until 7 days after that ticket closes. You can withdraw it at
              any time, and every time we look is listed under Account, Support access (see{" "}
              <Link href="/docs/support" className={linkClass}>
                Support and Account Security
              </Link>
              ). Reports of abuse are the one exception, described below.
            </p>
            <p>
              <span className="font-bold text-foreground">Reports of abuse:</span> When someone
              tells us that an endpoint is used for something illegal or harmful, such as collecting
              other people&apos;s passwords, phishing, or spreading malware, or our own checks point
              to it, we may read what that endpoint and the account&apos;s other endpoints captured,
              without asking the account&apos;s owner first. Only the staff at webhooks.cc who
              handle reports of abuse read them, and only as much as the decision needs. We keep a
              record of each review; it is not listed under Account, Support access. We do this
              under our legitimate interest in keeping webhooks.cc from being used to harm people
              (GDPR Art.&nbsp;6(1)(f)). When we act on a report, we tell the account&apos;s owner
              what we did, why, and how to contest it, except for child sexual abuse material, which
              we report to the authorities instead. We may keep the captured requests that show the
              abuse (see{" "}
              <a href="#data-retention" className={linkClass}>
                Data Retention
              </a>
              ) and give them to the police or another authority when the law requires it or to
              report a crime.
            </p>
            <p>
              If your organization needs a data processing agreement (DPA) under GDPR
              Article&nbsp;28, email <SupportEmail />. We review each request individually and reply
              with what we can offer.
            </p>
          </div>
        </section>

        {/* Third-Party Services */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Third-Party Services</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>We use these companies to run webhooks.cc:</p>
            <ul className="list-disc pl-5 space-y-1">
              <li>Hetzner hosts our servers and backups in Germany</li>
              <li>
                Cloudflare protects and delivers all traffic to webhooks.cc and stores our encrypted
                backups in the EU
              </li>
              <li>Webdock hosts our mail server in Denmark</li>
              <li>Amazon SES delivers our emails from Germany</li>
              <li>
                PostHog provides product analytics and receives our error reports and server logs,
                in its EU region
              </li>
              <li>Phare checks that webhooks.cc is up and hosts our status page from Germany</li>
              <li>Polar sells our paid plans as merchant of record and processes payments</li>
              <li>
                Anthropic proposes patterns when you ask for AI setup or repair, from the emails you
                pick
              </li>
            </ul>
            <p>
              Our{" "}
              <Link href="/subprocessors" className={linkClass}>
                list of subprocessors
              </Link>{" "}
              shows what each one receives and where. If you sign in with GitHub or Google, that
              provider handles the sign-in under its own privacy policy. We do not use advertising
              networks.
            </p>
          </div>
        </section>

        {/* International Transfers */}
        <section id="international-transfers" className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">International Transfers</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              Cloudflare, PostHog, Polar, and Anthropic are companies based in the United States, as
              are GitHub and Google if you use them to sign in or connect Google Sheets. Where your
              personal data reaches a company outside the EU or EEA, the transfer is covered by the
              EU-US Data Privacy Framework, the European Commission&apos;s Standard Contractual
              Clauses, or both. Our list of subprocessors shows which applies to each company.
            </p>
          </div>
        </section>

        {/* Analytics */}
        <section id="analytics" className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Analytics</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              We use{" "}
              <a
                href="https://posthog.com"
                className={linkClass}
                target="_blank"
                rel="noopener noreferrer"
              >
                PostHog
              </a>{" "}
              to understand how webhooks.cc and mailhooks.cc are used, so we can improve them.{" "}
              <span className="font-bold text-foreground">
                Analytics are for our own use only: we do not sell them, share them with anyone for
                their own purposes, or use them for advertising.
              </span>{" "}
              PostHog processes them only on our behalf, as our processor.
            </p>
            <p>
              <span className="font-bold text-foreground">In your browser.</span> On your first
              visit we ask whether PostHog may keep an anonymous identifier in your browser&apos;s
              localStorage. If you accept, it recognizes your browser on later visits and, once you
              sign in, links what you do to your account. If you decline, or have not chosen yet,
              nothing is stored in your browser: visits are counted with a hash of your IP address
              and browser that changes every day, so a visit cannot be followed from one day to the
              next. Do Not Track and Global Privacy Control count as a decline. webhooks.cc and
              mailhooks.cc each keep their own choice; when you move between them signed in, with
              the site switcher, your choice comes along, and a decline on one site also applies on
              the other. Once you sign in, we also save your choice with your account and apply it
              in other browsers where you sign in: a decline applies everywhere, so withdrawing on
              one device withdraws on all of them, and an accept only answers a browser where you
              have not chosen yet. You can change your choice at any time with{" "}
              <CookieSettingsLink className={linkClass} />.
            </p>
            <p>
              <span className="font-bold text-foreground">What your browser sends.</span> Page
              views, time on page, clicks on links and buttons, page load performance, the referrer,
              and campaign parameters. Addresses are cleaned before they leave your browser: share
              link tokens, endpoint names in the address, and every query parameter other than
              campaign parameters and a few of our own page settings (such as which tab is open) are
              removed. Clicks inside the parts of the dashboard that show your requests, emails and
              endpoint names are not recorded. We do not record your sessions, fingerprint your
              browser, or track you across other sites. When a page fails, your browser also sends
              PostHog an error report; see{" "}
              <a href="#server-logs" className={linkClass}>
                Server logs
              </a>
              .
            </p>
            <p>
              <span className="font-bold text-foreground">If you have an account.</span> Our servers
              also record what you do with your account, from the dashboard, the API, the CLI, the
              SDKs, the MCP server or an agent: for example that you created an endpoint or a
              destination, started a share, signed in with the CLI, changed plans, or invited a
              teammate, whether it worked, and which kind of client made the request, with the
              version of our CLI, SDK or MCP server when it was one of them. Once a day we also
              record each active account&apos;s usage counts (how many requests and emails it
              captured, how many shares it started and how much they served, how many deliveries and
              parsed pages it had, how often each kind of client read data through the API, how
              often each MCP tool was used, and how often a request was turned away by a rate limit
              or for needing a browser session) and what it has set up (how many endpoints,
              destinations, domains, API keys, CLI sign-ins and teams). To count the tools, our MCP
              server names the tool in the first request each tool call makes to our API. These
              records are linked to your account by its id, with your plan, never by your name or
              email address. They never include the contents of your webhooks or emails, URLs, or
              secrets. They do not depend on the choice in your browser, because nothing is stored
              there for them.
            </p>
            <p>
              <span className="font-bold text-foreground">Legal basis.</span> Keeping an identifier
              in your browser relies on your consent (GDPR Art.&nbsp;6(1)(a)), which you can
              withdraw at any time. Counting visits without storing anything, and the account
              records above, rely on our legitimate interest in improving the service (GDPR
              Art.&nbsp;6(1)(f)); you can object by emailing <SupportEmail />.
            </p>
            <p>
              <span className="font-bold text-foreground">Location and deletion.</span> Analytics
              are sent through our own address, f.webhooks.cc (from your browser), or directly from
              our servers, to PostHog&apos;s EU region and stored there. Analytics recorded before
              November 2, 2026 may also hold the email address of a signed-in account; when you
              delete your account we remove it from your analytics profile. Once your account is
              deleted, its id no longer leads to you. See PostHog&apos;s{" "}
              <a
                href="https://posthog.com/privacy"
                className={linkClass}
                target="_blank"
                rel="noopener noreferrer"
              >
                privacy policy
              </a>
              .
            </p>
          </div>
        </section>

        {/* Data Retention */}
        <section id="data-retention" className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Data Retention</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              <span className="font-bold text-foreground">Free plan:</span> Captured requests are
              deleted 7 days after they are received.
            </p>
            <p>
              <span className="font-bold text-foreground">Pro plan:</span> Captured requests are
              deleted 31 days after they are received.
            </p>
            <p>
              <span className="font-bold text-foreground">Business plan:</span> Captured requests
              are deleted 90 days after they are received.
            </p>
            <p>
              <span className="font-bold text-foreground">Team-shared endpoints:</span> Requests
              billed to a team&apos;s subscription are retained for 31 days, or 90 days on Team
              Business, regardless of the endpoint owner&apos;s plan.
            </p>
            <p>
              <span className="font-bold text-foreground">Guest endpoints:</span> Endpoints created
              without an account, and their requests, are deleted 12 hours after they are created.
            </p>
            <p>
              <span className="font-bold text-foreground">Share links:</span> When you share a
              request, a copy of it without its authorization and cookie headers is kept until the
              link expires (after 1, 7 or 30 days, as you choose), you revoke it, or you delete the
              endpoint. Anyone with the link can view that copy.
            </p>
            <p>
              <span className="font-bold text-foreground">Live tunnel answers:</span> Kept with
              their request, for the same time.
            </p>
            <p>
              <span className="font-bold text-foreground">Shared previews:</span> The access log of
              requests to previews is deleted after 14 days. The address a share&apos;s CLI
              connected from is deleted 90 days after the share ends; when the share was reported
              for child sexual abuse material, it is kept until a year after the report, so the
              police can follow it up. The rest of a share&apos;s record (its name, computer name,
              times and counts) is kept while your account exists. When you delete your account, its
              shares&apos; records are no longer linked to you and are deleted 90 days after each
              share ended (with the same exception for a reported share).
            </p>
            <p>
              <span className="font-bold text-foreground">Abuse reports:</span> When you report a
              preview or an endpoint through our report form, or by email, we keep the report and,
              if you give them, your name and email. We delete your name and email 90 days after we
              close the report, and the report itself a year after it was made, or once the evidence
              kept with it is deleted and nothing it led to (an endpoint turned off, an account
              suspended) is still in force, whichever is later. A report we have not decided 90 days
              after it was made, and for which we kept no evidence, is closed then, and if you left
              an email we tell you. The email you sent us is deleted within a year.
            </p>
            <p>
              <span className="font-bold text-foreground">Moderation records:</span> When we act on
              an account or an endpoint (turning it off, suspending, banning or closing an account),
              we record who decided, when and why. Staff may also keep short notes on an account,
              such as what was agreed by email. Both are seen only by our staff, kept while the
              account or endpoint exists; once both are gone, a record is deleted when it is a year
              old. When we ban an account, we keep a keyed hash of its email address, not the
              address itself, so that a new account with the same address can be refused, until we
              lift the ban. We do this under our legitimate interest in keeping webhooks.cc from
              being used to harm people (GDPR Art.&nbsp;6(1)(f)).
            </p>
            <p>
              <span className="font-bold text-foreground">Evidence of abuse:</span> While we look
              into a report of abuse, we may keep the captured requests that show it, for up to a
              year after our decision, or for as long as the police or a court needs them after
              that, even if the endpoint or the account is deleted. When we decide that no action is
              needed and have taken none, we delete them then, unless the police or a court needs
              them. The rest of what the endpoint captured is deleted on its usual schedule.
            </p>
            <p>
              <span className="font-bold text-foreground">Account data:</span> Your account,
              endpoints, teams, and API keys are kept until you delete them or your account.
            </p>
            <p>
              <span className="font-bold text-foreground">Support tickets:</span> Your tickets,
              their screenshots and the list of when support viewed your account are kept until you
              delete your account.
            </p>
            <p>
              <span className="font-bold text-foreground">Audit and sign-in records:</span> Deleted
              after one year.
            </p>
            <p>
              <span className="font-bold text-foreground">Usage counts:</span> Kept after the
              requests themselves are deleted, so usage history stays available. When you delete
              your account they are no longer linked to you.
            </p>
            <p>
              <span className="font-bold text-foreground">Server logs:</span> On our servers, kept
              in size-limited files that are overwritten automatically as new entries arrive.
              PostHog keeps log lines for 14 days and error reports for up to 2 years. Reports and
              logs we sent to StatOSS, the monitoring service we used until December 2026, are kept
              on its servers in Denmark (Webdock) and Germany (Hetzner) and deleted there 90 days
              after they were sent. StatOSS&apos;s backups, kept at Cloudflare in Western Europe,
              are deleted within 16 days after that.
            </p>
            <p>
              <span className="font-bold text-foreground">Backups:</span> Hetzner keeps seven daily
              backups of our server and deletes the oldest each time it makes a new one. Our own
              encrypted backups in Cloudflare R2 let us restore the database to any moment in the
              past week and are deleted as they age. Data you delete leaves every backup within
              about ten days.
            </p>
            <p>
              <span className="font-bold text-foreground">Billing records:</span> Polar keeps the
              records of your purchases as the law requires of a seller.
            </p>
          </div>
        </section>

        {/* Cookies & Storage */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Cookies & Storage</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              <span className="font-bold text-foreground">Cookies.</span> Supabase sets the cookies
              that keep you signed in. We do not use tracking cookies. On our status page, Phare
              sets only the security cookies the page needs. On a shared preview (sharehooks.cc),
              our servers set a cookie when a visitor continues past the preview notice or enters a
              preview&apos;s password, so they are not asked again for 7 days; each holds only which
              preview it is for and when it was set, signed so it cannot be forged.
            </p>
            <p>
              <span className="font-bold text-foreground">localStorage.</span> Your theme and visual
              style, which style you were assigned to if you are part of our design experiment,
              dashboard layout preferences, the name of the endpoint your dashboard opens by
              default, so its requests load sooner next time (removed when you sign out), your
              analytics choice, and, only if you accept analytics, PostHog&apos;s anonymous
              identifier. It also keeps which requests you pinned on each endpoint and the notes you
              write on requests. Pins and notes stay only in this browser and are not sent to us,
              and they remain after you sign out until they are removed.
            </p>
          </div>
        </section>

        {/* Your Rights */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Your Rights</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              Under the GDPR you can ask us for a copy of your personal data, ask us to correct or
              delete it, ask us to restrict how we use it, receive it in a portable format, and
              object to processing based on legitimate interest, including analytics. Email{" "}
              <SupportEmail /> and we will reply within one month.
            </p>
            <p>
              You can also delete your endpoints and their captured requests at any time from the
              dashboard, and your whole account from your{" "}
              <Link href="/account" className={linkClass}>
                account page
              </Link>
              .
            </p>
            <p>
              If you think we handle your data unlawfully, you can complain to the Danish Data
              Protection Agency,{" "}
              <a
                href="https://www.datatilsynet.dk"
                className={linkClass}
                target="_blank"
                rel="noopener noreferrer"
              >
                Datatilsynet
              </a>
              , or to the data protection authority in the EU country where you live or work.
            </p>
          </div>
        </section>

        {/* Changes */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Changes</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>We update the date at the top of this page whenever this policy changes.</p>
          </div>
        </section>

        {/* Contact */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Contact</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              Questions about this policy or your data? Email <SupportEmail />.
            </p>
          </div>
        </section>
      </main>
    </div>
  );
}
