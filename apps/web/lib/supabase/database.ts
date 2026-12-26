export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

/** What a checkout link buys (migration 00104, lib/billing/checkout-links.ts). */
export type BillingCheckoutKind = "plan" | "team_plan" | "blocks" | "monthly_blocks" | "overage";

/** Where a checkout link stands (migration 00104). */
export type BillingCheckoutStatus = "open" | "paid" | "expired" | "superseded";
/** Why an opened link expired unpaid while Polar never said it was not paid (migration 00104). */
export type BillingCheckoutExpiredReason = "unsettled";

/** A feature staff can turn off from /ops (migrations 00113, 00122). */
export type OpsSwitchName = "ai_assists" | "tools_send" | "held_waits";
/** The entry points a network block refuses (migrations 00119, 00120, 00122). */
export type NetworkBlockSurface =
  | "guest_endpoints"
  | "agent_registration"
  | "oauth_registration"
  | "reports"
  | "guest_captures"
  | "signups"
  | "tools_send";
/** The per-account limit families staff can scale (migration 00119). */
export type RateLimitFamily =
  "endpoints" | "search" | "sharing" | "teams" | "domains" | "ai" | "mcp" | "support";

/** What a comp grant gives (migration 00117). */
export type CompGrantKind = "requests" | "pages" | "plan";
/** A complimentary plan: Pro or Business for an account, a team plan for a team. */
export type CompPlan = "pro" | "business" | "team" | "team_business";
/** How a comp grant ended (migration 00117). */
export type CompGrantEndReason = "expired" | "revoked" | "subscription" | "replaced";

/** Why a refund was recorded (migration 00086, lib/billing/refunds.ts). */
export type PolarRefundReason =
  "duplicate_plan" | "duplicate_addon" | "deleted_account" | "addon_not_applied" | "addon_ended";

/** Where a recorded refund stands (migration 00086). */
export type PolarRefundStatus =
  "held" | "pending" | "refunded" | "nothing" | "failed" | "dismissed";

/** How a destination's deliveries go out (migration 00063). */
export type DestinationFormat =
  | "as_received"
  | "json"
  | "chat"
  | "template"
  | "postmark"
  | "sendgrid"
  | "mailgun"
  | "cloudmailin"
  | "sheets"
  | "file_drop";

/** How a destination's deliveries carry attachments (migration 00068). */
export type DestinationAttachments = "none" | "links" | "inline";

/** A support ticket's topic (migration 00087). */
export type SupportCategory =
  "billing" | "bug" | "email" | "forwarding" | "account" | "idea" | "other";

/** What an event line in a ticket records (migration 00087). */
export type SupportEvent =
  "access_granted" | "access_withdrawn" | "closed" | "reopened" | "auto_closed" | "reminded";

/** Rows of plan_entitlements (migration 00067). */
export type PlanKey = "free" | "pro" | "business" | "team" | "team_business";

export interface Database {
  public: {
    Tables: {
      /** What staff gave an account or a team without Polar (migration 00117, lib/ops/comp-grants.ts). */
      comp_grants: {
        Row: {
          id: string;
          user_id: string | null;
          team_id: string | null;
          kind: CompGrantKind;
          units: number | null;
          amount: number | null;
          plan: CompPlan | null;
          seats: number | null;
          ends_at: string | null;
          reason: string;
          granted_by: string | null;
          created_at: string;
          ended_at: string | null;
          end_reason: CompGrantEndReason | null;
          ended_by: string | null;
          taken_back: number | null;
          // Order among the owner's credit additions, taken under its row lock (00117).
          credit_order: number;
        };
        // Written only by the ops_* functions.
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      api_keys: {
        Row: {
          id: string;
          // NULLABLE since migration 00029: unowned agent-issued keys are not
          // bound to a user until claimed (auth.md anonymous flow).
          user_id: string | null;
          key_hash: string;
          key_prefix: string;
          name: string;
          last_used_at: string | null;
          expires_at: string | null;
          created_at: string;
          // Agent self-registration (auth.md) metadata — migration 00029.
          scopes: string[];
          is_agent_issued: boolean;
          client_name: string | null;
          claimed_at: string | null;
          // Minted by the CLI device flow (rotation-eligible) — migration 00033.
          is_device_auth: boolean;
          // Set on agent access tokens (auth.md v0.6), migration 00055.
          agent_registration_id: string | null;
        };
        Insert: {
          id?: string;
          user_id?: string | null;
          key_hash: string;
          key_prefix: string;
          name: string;
          last_used_at?: string | null;
          expires_at?: string | null;
          created_at?: string;
          scopes?: string[];
          is_agent_issued?: boolean;
          client_name?: string | null;
          claimed_at?: string | null;
          is_device_auth?: boolean;
          agent_registration_id?: string | null;
        };
        Update: {
          id?: string;
          user_id?: string | null;
          key_hash?: string;
          key_prefix?: string;
          name?: string;
          last_used_at?: string | null;
          expires_at?: string | null;
          created_at?: string;
          scopes?: string[];
          is_agent_issued?: boolean;
          client_name?: string | null;
          claimed_at?: string | null;
          is_device_auth?: boolean;
          agent_registration_id?: string | null;
        };
        Relationships: [];
      };
      agent_claims: {
        Row: {
          id: string;
          flow: "anonymous" | "verified_email";
          claim_token_hash: string;
          // NULLABLE (migration 00030): short human claim code (XXXX-XXXX) for
          // the anonymous in-app claim-by-code path.
          user_code: string | null;
          api_key_id: string | null;
          email: string | null;
          otp_hash: string | null;
          attempts: number;
          max_attempts: number;
          post_claim_scopes: string[];
          pre_claim_scopes: string[];
          client_name: string | null;
          status: "pending" | "claimed";
          claimed_by_user_id: string | null;
          expires_at: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          flow: "anonymous" | "verified_email";
          claim_token_hash: string;
          user_code?: string | null;
          api_key_id?: string | null;
          email?: string | null;
          otp_hash?: string | null;
          attempts?: number;
          max_attempts?: number;
          post_claim_scopes?: string[];
          pre_claim_scopes?: string[];
          client_name?: string | null;
          status?: "pending" | "claimed";
          claimed_by_user_id?: string | null;
          expires_at: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          flow?: "anonymous" | "verified_email";
          claim_token_hash?: string;
          user_code?: string | null;
          api_key_id?: string | null;
          email?: string | null;
          otp_hash?: string | null;
          attempts?: number;
          max_attempts?: number;
          post_claim_scopes?: string[];
          pre_claim_scopes?: string[];
          client_name?: string | null;
          status?: "pending" | "claimed";
          claimed_by_user_id?: string | null;
          expires_at?: string;
          created_at?: string;
        };
        Relationships: [];
      };
      // One row per agent registration (auth.md v0.6), migration 00055.
      agent_registrations: {
        Row: {
          id: string;
          kind: "anonymous" | "service_auth" | "identity_assertion" | "oauth";
          user_id: string | null;
          client_name: string | null;
          claim_token_hash: string | null;
          expires_at: string;
          claimed_at: string | null;
          claim_consumed_at: string | null;
          revoked_at: string | null;
          pow_challenge_id: string | null;
          sandbox_requests_used: number;
          sandbox_request_limit: number;
          attempt_token_hash: string | null;
          attempt_user_code_hash: string | null;
          attempt_login_hint: string | null;
          attempt_expires_at: string | null;
          attempt_failures: number;
          attempts_issued: number;
          attempt_denied_at: string | null;
          idjag_iss: string | null;
          idjag_sub: string | null;
          idjag_team_issuer_id: string | null;
          oauth_client_id: string | null;
          oauth_refresh_hash: string | null;
          oauth_previous_refresh_hash: string | null;
          oauth_superseded_refresh_hash: string | null;
          oauth_refreshed_at: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          kind: "anonymous" | "service_auth" | "identity_assertion" | "oauth";
          user_id?: string | null;
          client_name?: string | null;
          claim_token_hash?: string | null;
          expires_at: string;
          claimed_at?: string | null;
          claim_consumed_at?: string | null;
          revoked_at?: string | null;
          pow_challenge_id?: string | null;
          sandbox_requests_used?: number;
          sandbox_request_limit?: number;
          attempt_token_hash?: string | null;
          attempt_user_code_hash?: string | null;
          attempt_login_hint?: string | null;
          attempt_expires_at?: string | null;
          attempt_failures?: number;
          attempts_issued?: number;
          attempt_denied_at?: string | null;
          idjag_iss?: string | null;
          idjag_sub?: string | null;
          idjag_team_issuer_id?: string | null;
          oauth_client_id?: string | null;
          oauth_refresh_hash?: string | null;
          oauth_previous_refresh_hash?: string | null;
          oauth_superseded_refresh_hash?: string | null;
          oauth_refreshed_at?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          kind?: "anonymous" | "service_auth" | "identity_assertion" | "oauth";
          user_id?: string | null;
          client_name?: string | null;
          claim_token_hash?: string | null;
          expires_at?: string;
          claimed_at?: string | null;
          claim_consumed_at?: string | null;
          revoked_at?: string | null;
          pow_challenge_id?: string | null;
          sandbox_requests_used?: number;
          sandbox_request_limit?: number;
          attempt_token_hash?: string | null;
          attempt_user_code_hash?: string | null;
          attempt_login_hint?: string | null;
          attempt_expires_at?: string | null;
          attempt_failures?: number;
          attempts_issued?: number;
          attempt_denied_at?: string | null;
          idjag_iss?: string | null;
          idjag_sub?: string | null;
          idjag_team_issuer_id?: string | null;
          oauth_client_id?: string | null;
          oauth_refresh_hash?: string | null;
          oauth_previous_refresh_hash?: string | null;
          oauth_superseded_refresh_hash?: string | null;
          oauth_refreshed_at?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      oauth_clients: {
        Row: {
          client_id: string;
          client_name: string | null;
          client_uri: string | null;
          redirect_uris: string[];
          created_at: string;
          last_used_at: string | null;
        };
        Insert: {
          client_id: string;
          client_name?: string | null;
          client_uri?: string | null;
          redirect_uris: string[];
          created_at?: string;
          last_used_at?: string | null;
        };
        Update: {
          client_id?: string;
          client_name?: string | null;
          client_uri?: string | null;
          redirect_uris?: string[];
          created_at?: string;
          last_used_at?: string | null;
        };
        Relationships: [];
      };
      oauth_authorization_codes: {
        Row: {
          code_hash: string;
          client_id: string;
          client_name: string | null;
          user_id: string;
          redirect_uri: string;
          code_challenge: string;
          scope: string;
          resource: string | null;
          expires_at: string;
          used_at: string | null;
          registration_id: string | null;
          created_at: string;
        };
        Insert: {
          code_hash: string;
          client_id: string;
          client_name?: string | null;
          user_id: string;
          redirect_uri: string;
          code_challenge: string;
          scope: string;
          resource?: string | null;
          expires_at: string;
          used_at?: string | null;
          registration_id?: string | null;
          created_at?: string;
        };
        Update: {
          code_hash?: string;
          client_id?: string;
          client_name?: string | null;
          user_id?: string;
          redirect_uri?: string;
          code_challenge?: string;
          scope?: string;
          resource?: string | null;
          expires_at?: string;
          used_at?: string | null;
          registration_id?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      agent_idjag_jti: {
        Row: {
          jti: string;
          issuer: string;
          purpose: "id-jag" | "logout";
          expires_at: string;
          seen_at: string;
        };
        Insert: {
          jti: string;
          issuer: string;
          purpose?: "id-jag" | "logout";
          expires_at: string;
          seen_at?: string;
        };
        Update: {
          jti?: string;
          issuer?: string;
          purpose?: "id-jag" | "logout";
          expires_at?: string;
          seen_at?: string;
        };
        Relationships: [];
      };
      blog_posts: {
        Row: {
          id: string;
          slug: string;
          title: string;
          description: string;
          content: string;
          category: string;
          read_minutes: number;
          tags: string[];
          status: "draft" | "published";
          published_at: string | null;
          updated_at: string;
          author_name: string;
          seo_title: string;
          seo_description: string;
          canonical_url: string | null;
          featured: boolean;
          keywords: string[];
          schema_type: "howto" | "tech-article" | "faq" | "blog-posting";
          change_frequency: "weekly" | "monthly" | "yearly";
          priority: number;
        };
        Insert: {
          id?: string;
          slug: string;
          title: string;
          description: string;
          content: string;
          category: string;
          read_minutes: number;
          tags?: string[];
          status?: "draft" | "published";
          published_at?: string | null;
          updated_at?: string;
          author_name: string;
          seo_title: string;
          seo_description: string;
          canonical_url?: string | null;
          featured?: boolean;
          keywords?: string[];
          schema_type: "howto" | "tech-article" | "faq" | "blog-posting";
          change_frequency?: "weekly" | "monthly" | "yearly";
          priority?: number;
        };
        Update: {
          id?: string;
          slug?: string;
          title?: string;
          description?: string;
          content?: string;
          category?: string;
          read_minutes?: number;
          tags?: string[];
          status?: "draft" | "published";
          published_at?: string | null;
          updated_at?: string;
          author_name?: string;
          seo_title?: string;
          seo_description?: string;
          canonical_url?: string | null;
          featured?: boolean;
          keywords?: string[];
          schema_type?: "howto" | "tech-article" | "faq" | "blog-posting";
          change_frequency?: "weekly" | "monthly" | "yearly";
          priority?: number;
        };
        Relationships: [];
      };
      approvals: {
        Row: {
          id: string;
          user_id: string;
          action:
            | "api_keys.create"
            | "request_shares.create"
            | "domains.remove"
            | "account.rename"
            | "google.connect"
            | "google.pick"
            | "ai.assist"
            | "teams.delete"
            | "teams.invite"
            | "billing.change"
            | "billing.agent_budget";
          params: Json;
          summary: string;
          user_code: string;
          status: "pending" | "approved" | "denied" | "completed";
          requested_by_key: string | null;
          requested_by_agent: string | null;
          requester: string;
          client: string | null;
          country: string | null;
          network: string | null;
          result: Json | null;
          created_at: string;
          expires_at: string;
          decided_at: string | null;
          completed_at: string | null;
        };
        Insert: {
          id?: string;
          user_id: string;
          action:
            | "api_keys.create"
            | "request_shares.create"
            | "domains.remove"
            | "account.rename"
            | "google.connect"
            | "google.pick"
            | "ai.assist"
            | "teams.delete"
            | "teams.invite"
            | "billing.change"
            | "billing.agent_budget";
          params?: Json;
          summary: string;
          user_code: string;
          status?: "pending" | "approved" | "denied" | "completed";
          requested_by_key?: string | null;
          requested_by_agent?: string | null;
          requester: string;
          client?: string | null;
          country?: string | null;
          network?: string | null;
          result?: Json | null;
          created_at?: string;
          expires_at: string;
          decided_at?: string | null;
          completed_at?: string | null;
        };
        Update: {
          id?: string;
          user_id?: string;
          action?:
            | "api_keys.create"
            | "request_shares.create"
            | "domains.remove"
            | "account.rename"
            | "google.connect"
            | "google.pick"
            | "ai.assist"
            | "teams.delete"
            | "teams.invite"
            | "billing.change"
            | "billing.agent_budget";
          params?: Json;
          summary?: string;
          user_code?: string;
          status?: "pending" | "approved" | "denied" | "completed";
          requested_by_key?: string | null;
          requested_by_agent?: string | null;
          requester?: string;
          client?: string | null;
          country?: string | null;
          network?: string | null;
          result?: Json | null;
          created_at?: string;
          expires_at?: string;
          decided_at?: string | null;
          completed_at?: string | null;
        };
        Relationships: [];
      };
      device_codes: {
        Row: {
          id: string;
          device_code: string;
          user_code: string;
          expires_at: string;
          status: "pending" | "authorized" | "denied";
          user_id: string | null;
          client: string | null;
          country: string | null;
          network: string | null;
          remote: boolean;
          created_at: string;
        };
        Insert: {
          id?: string;
          device_code: string;
          user_code: string;
          expires_at: string;
          status?: "pending" | "authorized" | "denied";
          user_id?: string | null;
          client?: string | null;
          country?: string | null;
          network?: string | null;
          remote?: boolean;
          created_at?: string;
        };
        Update: {
          id?: string;
          device_code?: string;
          user_code?: string;
          expires_at?: string;
          status?: "pending" | "authorized" | "denied";
          user_id?: string | null;
          client?: string | null;
          country?: string | null;
          network?: string | null;
          remote?: boolean;
          created_at?: string;
        };
        Relationships: [];
      };
      endpoints: {
        Row: {
          id: string;
          user_id: string | null;
          slug: string;
          name: string | null;
          mock_response: Json | null;
          response_rules: Json | null;
          notification_url: string | null;
          is_ephemeral: boolean;
          expires_at: string | null;
          request_count: number;
          created_at: string;
          signing_provider: string | null;
          signing_secret_encrypted: string | null;
          signing_header: string | null;
          show_email_extracts: boolean;
          /** The open `whk tunnel --live` run (migration 00091). */
          live_session_id: string | null;
          /** Until when a dropped live session keeps the endpoint live (00091). */
          live_grace_until: string | null;
          /** Turned off by staff (migration 00114): captures are refused. */
          disabled_at: string | null;
          /**
           * "abuse" after a report, "staff" from the endpoint's ops page
           * (migration 00116), "suspended" with its account.
           */
          disabled_reason: "abuse" | "staff" | "suspended" | null;
          /** The moderation_actions row of the takedown in force (migration 00121). */
          disabled_log_id: number | null;
          site: string;
          /** Named fields picked out of every email (migration 00064). */
          email_fields: Json;
          forward_enabled: boolean;
          forward_url: string | null;
          forward_secret_encrypted: string | null;
          // Forwarding beyond email (migration 00058).
          forward_http: boolean;
          forward_email: boolean;
          forward_format: "as_received" | "json" | "chat" | null;
          forward_headers_encrypted: string | null;
          forward_append_path: boolean;
          forward_retry_seconds: number;
          forward_keep_order: boolean;
          forward_sent_field: string | null;
          // Agent sandbox endpoints (migration 00055); never set with user_id.
          agent_registration_id: string | null;
          retention_days: number | null;
          delete_after_delivery: boolean;
          layouts: Json;
          last_email_at: string | null;
          /** GitHub owner/name for fix prompts (migration 00103). */
          agent_repo: string | null;
        };
        Insert: {
          id?: string;
          user_id?: string | null;
          slug: string;
          name?: string | null;
          mock_response?: Json | null;
          response_rules?: Json | null;
          notification_url?: string | null;
          is_ephemeral?: boolean;
          expires_at?: string | null;
          request_count?: number;
          created_at?: string;
          signing_provider?: string | null;
          signing_secret_encrypted?: string | null;
          signing_header?: string | null;
          show_email_extracts?: boolean;
          site?: string;
          email_fields?: Json;
          forward_enabled?: boolean;
          forward_url?: string | null;
          forward_secret_encrypted?: string | null;
          forward_http?: boolean;
          forward_email?: boolean;
          forward_format?: "as_received" | "json" | "chat" | null;
          forward_headers_encrypted?: string | null;
          forward_append_path?: boolean;
          forward_retry_seconds?: number;
          forward_keep_order?: boolean;
          forward_sent_field?: string | null;
          agent_registration_id?: string | null;
          retention_days?: number | null;
          delete_after_delivery?: boolean;
          agent_repo?: string | null;
          layouts?: Json;
          last_email_at?: string | null;
        };
        Update: {
          id?: string;
          user_id?: string | null;
          slug?: string;
          name?: string | null;
          mock_response?: Json | null;
          response_rules?: Json | null;
          notification_url?: string | null;
          is_ephemeral?: boolean;
          expires_at?: string | null;
          request_count?: number;
          created_at?: string;
          signing_provider?: string | null;
          signing_secret_encrypted?: string | null;
          signing_header?: string | null;
          show_email_extracts?: boolean;
          site?: string;
          email_fields?: Json;
          forward_enabled?: boolean;
          forward_url?: string | null;
          forward_secret_encrypted?: string | null;
          forward_http?: boolean;
          forward_email?: boolean;
          forward_format?: "as_received" | "json" | "chat" | null;
          forward_headers_encrypted?: string | null;
          forward_append_path?: boolean;
          forward_retry_seconds?: number;
          forward_keep_order?: boolean;
          forward_sent_field?: string | null;
          agent_registration_id?: string | null;
          retention_days?: number | null;
          delete_after_delivery?: boolean;
          agent_repo?: string | null;
          layouts?: Json;
          last_email_at?: string | null;
          /** Only cleared: a stop ends the grace a drop started (lib/tunnels/stops.ts). */
          live_grace_until?: null;
        };
        Relationships: [];
      };
      requests: {
        Row: {
          id: string;
          endpoint_id: string;
          user_id: string | null;
          team_id: string | null;
          /** What the app answered a live capture (migration 00091). */
          live_response: Json | null;
          method: string;
          path: string;
          headers: Json;
          body: string | null;
          body_raw: string | null;
          query_raw: string | null;
          query_params: Json;
          content_type: string | null;
          ip: string;
          size: number;
          received_at: string;
          signature_verified: boolean | null;
          signature_error: string | null;
          signing_provider: string | null;
          response_status: number | null;
          response_rule: string | null;
          kind: "http" | "email";
          email: Json | null;
          dedupe_key: string | null;
          object_prefix: string | null;
        };
        Insert: {
          id?: string;
          endpoint_id: string;
          user_id?: string | null;
          team_id?: string | null;
          method: string;
          path: string;
          headers?: Json;
          body?: string | null;
          body_raw?: string | null;
          query_raw?: string | null;
          query_params?: Json;
          content_type?: string | null;
          ip: string;
          size?: number;
          received_at?: string;
          signature_verified?: boolean | null;
          signature_error?: string | null;
          signing_provider?: string | null;
          response_status?: number | null;
          response_rule?: string | null;
          kind?: "http" | "email";
          email?: Json | null;
          dedupe_key?: string | null;
          object_prefix?: string | null;
        };
        Update: {
          id?: string;
          endpoint_id?: string;
          user_id?: string | null;
          team_id?: string | null;
          method?: string;
          path?: string;
          headers?: Json;
          body?: string | null;
          body_raw?: string | null;
          query_raw?: string | null;
          query_params?: Json;
          content_type?: string | null;
          ip?: string;
          size?: number;
          received_at?: string;
          signature_verified?: boolean | null;
          signature_error?: string | null;
          signing_provider?: string | null;
          response_status?: number | null;
          response_rule?: string | null;
          kind?: "http" | "email";
          email?: Json | null;
          dedupe_key?: string | null;
          object_prefix?: string | null;
        };
        Relationships: [];
      };
      users: {
        Row: {
          agent_budget_cents: number;
          /** A complimentary plan staff gave, and until when (migration 00117). */
          comp_plan: "pro" | "business" | null;
          comp_until: string | null;
          id: string;
          email: string;
          name: string | null;
          image: string | null;
          plan: "free" | "pro" | "business";
          polar_customer_id: string | null;
          polar_subscription_id: string | null;
          subscription_status: "active" | "canceled" | "past_due" | null;
          period_start: string | null;
          period_end: string | null;
          cancel_at_period_end: boolean;
          requests_used: number;
          request_limit: number;
          created_at: string;
          quota_email_sent_at: string | null;
          quota_email_claimed_at: string | null;
          welcome_email_sent_at: string | null;
          welcome_email_claimed_at: string | null;
          emails_used: number;
          emails_period_start: string | null;
          block_requests: number;
          credit_requests: number;
          overage_active: boolean;
          overage_max: number;
          overage_used: number;
          overage_period_start: string | null;
          overage_total: number;
          overage_reported: number;
          overage_reporting_to: number | null;
          overage_report_lease: string | null;
          overage_reporting_since: string | null;
          billing_interval: "month" | "year" | null;
          billing_period_end: string | null;
          prorated_pages: number | null;
          prorated_window: string | null;
          pending_plan: string | null;
          pending_interval: string | null;
          home_site: "webhooks" | "mailhooks";
          analytics_consent: "granted" | "denied" | null;
          analytics_consent_at: string | null;
          approval_emails: boolean;
          retention_floor_days: number | null;
          retention_floor_until: string | null;
          pages_used: number;
          pages_period_start: string | null;
          credit_pages: number;
          page_block_pages: number;
          page_overage_active: boolean;
          page_overage_max: number;
          page_overage_used: number;
          page_overage_period_start: string | null;
          page_overage_total: number;
          page_overage_reported: number;
          page_overage_reporting_to: number | null;
          page_overage_report_lease: string | null;
          page_overage_reporting_since: string | null;
          extra_domains: number;
          /** Test accounts, left out of the ops metrics (migration 00087). */
          internal: boolean;
          /** When the account first got a paid plan (migration 00091). */
          paid_since: string | null;
          /** Staff lifted the new-account visitor notice on previews (00091). */
          tunnel_notice_lifted: boolean;
          /** Staff took sharing away from the account (00091). */
          /** Suspended by staff (migration 00114): sign-in, keys and endpoints refused. */
          suspended_at: string | null;
          /** A timeout's end (migration 00116); null while suspended until lifted. */
          suspended_until: string | null;
          tunnels_suspended: boolean;
        };
        Insert: {
          agent_budget_cents?: number;
          id: string;
          email: string;
          name?: string | null;
          image?: string | null;
          plan?: "free" | "pro" | "business";
          polar_customer_id?: string | null;
          polar_subscription_id?: string | null;
          subscription_status?: "active" | "canceled" | "past_due" | null;
          period_start?: string | null;
          period_end?: string | null;
          cancel_at_period_end?: boolean;
          requests_used?: number;
          request_limit?: number;
          created_at?: string;
          quota_email_sent_at?: string | null;
          quota_email_claimed_at?: string | null;
          welcome_email_sent_at?: string | null;
          welcome_email_claimed_at?: string | null;
          emails_used?: number;
          emails_period_start?: string | null;
          block_requests?: number;
          credit_requests?: number;
          overage_active?: boolean;
          overage_max?: number;
          overage_used?: number;
          overage_period_start?: string | null;
          overage_total?: number;
          overage_reported?: number;
          overage_reporting_to?: number | null;
          overage_report_lease?: string | null;
          overage_reporting_since?: string | null;
          billing_interval?: "month" | "year" | null;
          billing_period_end?: string | null;
          prorated_pages?: number | null;
          prorated_window?: string | null;
          pending_plan?: string | null;
          pending_interval?: string | null;
          home_site?: "webhooks" | "mailhooks";
          analytics_consent?: "granted" | "denied" | null;
          analytics_consent_at?: string | null;
          approval_emails?: boolean;
          retention_floor_days?: number | null;
          retention_floor_until?: string | null;
          pages_used?: number;
          pages_period_start?: string | null;
          credit_pages?: number;
          page_block_pages?: number;
          page_overage_active?: boolean;
          page_overage_max?: number;
          page_overage_used?: number;
          page_overage_period_start?: string | null;
          page_overage_total?: number;
          page_overage_reported?: number;
          page_overage_reporting_to?: number | null;
          page_overage_report_lease?: string | null;
          page_overage_reporting_since?: string | null;
          extra_domains?: number;
        };
        Update: {
          agent_budget_cents?: number;
          id?: string;
          email?: string;
          name?: string | null;
          image?: string | null;
          plan?: "free" | "pro" | "business";
          polar_customer_id?: string | null;
          polar_subscription_id?: string | null;
          subscription_status?: "active" | "canceled" | "past_due" | null;
          period_start?: string | null;
          period_end?: string | null;
          cancel_at_period_end?: boolean;
          requests_used?: number;
          request_limit?: number;
          created_at?: string;
          paid_since?: string | null;
          tunnel_notice_lifted?: boolean;
          tunnels_suspended?: boolean;
          quota_email_sent_at?: string | null;
          quota_email_claimed_at?: string | null;
          welcome_email_sent_at?: string | null;
          welcome_email_claimed_at?: string | null;
          emails_used?: number;
          emails_period_start?: string | null;
          block_requests?: number;
          credit_requests?: number;
          overage_active?: boolean;
          overage_max?: number;
          overage_used?: number;
          overage_period_start?: string | null;
          overage_total?: number;
          overage_reported?: number;
          overage_reporting_to?: number | null;
          overage_report_lease?: string | null;
          overage_reporting_since?: string | null;
          billing_interval?: "month" | "year" | null;
          billing_period_end?: string | null;
          prorated_pages?: number | null;
          prorated_window?: string | null;
          pending_plan?: string | null;
          pending_interval?: string | null;
          home_site?: "webhooks" | "mailhooks";
          analytics_consent?: "granted" | "denied" | null;
          analytics_consent_at?: string | null;
          approval_emails?: boolean;
          retention_floor_days?: number | null;
          retention_floor_until?: string | null;
          pages_used?: number;
          pages_period_start?: string | null;
          credit_pages?: number;
          page_block_pages?: number;
          page_overage_active?: boolean;
          page_overage_max?: number;
          page_overage_used?: number;
          page_overage_period_start?: string | null;
          page_overage_total?: number;
          page_overage_reported?: number;
          page_overage_reporting_to?: number | null;
          page_overage_report_lease?: string | null;
          page_overage_reporting_since?: string | null;
          extra_domains?: number;
          internal?: boolean;
        };
        Relationships: [];
      };
      team_endpoints: {
        Row: {
          id: string;
          team_id: string;
          endpoint_id: string;
          shared_by: string;
          shared_at: string;
        };
        Insert: {
          id?: string;
          team_id: string;
          endpoint_id: string;
          shared_by: string;
          shared_at?: string;
        };
        Update: {
          id?: string;
          team_id?: string;
          endpoint_id?: string;
          shared_by?: string;
          shared_at?: string;
        };
        Relationships: [];
      };
      team_invites: {
        Row: {
          id: string;
          team_id: string;
          invited_by: string;
          invited_email: string;
          invited_user_id: string | null;
          status: "pending" | "accepted" | "declined";
          created_at: string;
        };
        Insert: {
          id?: string;
          team_id: string;
          invited_by: string;
          invited_email: string;
          invited_user_id?: string | null;
          status?: "pending" | "accepted" | "declined";
          created_at?: string;
        };
        Update: {
          id?: string;
          team_id?: string;
          invited_by?: string;
          invited_email?: string;
          invited_user_id?: string | null;
          status?: "pending" | "accepted" | "declined";
          created_at?: string;
        };
        Relationships: [];
      };
      team_idjag_issuers: {
        Row: {
          id: string;
          team_id: string;
          issuer: string;
          allowed_client_ids: string[];
          added_by: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          team_id: string;
          issuer: string;
          allowed_client_ids?: string[];
          added_by?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          team_id?: string;
          issuer?: string;
          allowed_client_ids?: string[];
          added_by?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      team_idjag_connect_windows: {
        Row: {
          trust_id: string;
          user_id: string;
          opened_at: string;
          expires_at: string;
        };
        Insert: {
          trust_id: string;
          user_id: string;
          opened_at?: string;
          expires_at: string;
        };
        Update: {
          trust_id?: string;
          user_id?: string;
          opened_at?: string;
          expires_at?: string;
        };
        Relationships: [];
      };
      team_members: {
        Row: {
          id: string;
          team_id: string;
          user_id: string;
          role: "owner" | "member";
          joined_at: string;
          polar_seat_id: string | null;
        };
        Insert: {
          id?: string;
          team_id: string;
          user_id: string;
          role: "owner" | "member";
          joined_at?: string;
          polar_seat_id?: string | null;
        };
        Update: {
          id?: string;
          team_id?: string;
          user_id?: string;
          role?: "owner" | "member";
          joined_at?: string;
          polar_seat_id?: string | null;
        };
        Relationships: [];
      };
      teams: {
        Row: {
          agent_budget_cents: number;
          /** A complimentary plan staff gave, with its seats, until when (migration 00117). */
          comp_plan: "team" | "team_business" | null;
          comp_seats: number | null;
          comp_until: string | null;
          id: string;
          name: string;
          created_by: string;
          created_at: string;
          polar_customer_id: string | null;
          polar_subscription_id: string | null;
          subscription_status: "active" | "canceled" | "past_due" | null;
          seats: number;
          requests_used: number;
          request_limit: number;
          period_start: string | null;
          period_end: string | null;
          cancel_at_period_end: boolean;
          pending_checkout: Json | null;
          pending_seats: number | null;
          pending_seats_as_of: string | null;
          /** When the team first had a subscription (migration 00091). */
          paid_since: string | null;
          block_requests: number;
          credit_requests: number;
          overage_active: boolean;
          overage_max: number;
          overage_used: number;
          overage_period_start: string | null;
          overage_total: number;
          overage_reported: number;
          overage_reporting_to: number | null;
          overage_report_lease: string | null;
          overage_reporting_since: string | null;
          business: boolean;
          /** The subscription's interval; null while unsubscribed (migration 00083). */
          billing_interval: "month" | "year" | null;
          billing_period_end: string | null;
          pending_plan: "team" | "team_business" | null;
          pending_interval: "month" | "year" | null;
          prorated_window: string | null;
          prorated_seat_requests: number | null;
          prorated_seat_pages: number | null;
          retention_floor_days: number | null;
          retention_floor_until: string | null;
          pages_used: number;
          pages_period_start: string | null;
          credit_pages: number;
          page_block_pages: number;
          page_overage_active: boolean;
          page_overage_max: number;
          page_overage_used: number;
          page_overage_period_start: string | null;
          page_overage_total: number;
          page_overage_reported: number;
          page_overage_reporting_to: number | null;
          page_overage_report_lease: string | null;
          page_overage_reporting_since: string | null;
          extra_domains: number;
        };
        Insert: {
          agent_budget_cents?: number;
          id?: string;
          name: string;
          created_by: string;
          created_at?: string;
          polar_customer_id?: string | null;
          polar_subscription_id?: string | null;
          subscription_status?: "active" | "canceled" | "past_due" | null;
          seats?: number;
          requests_used?: number;
          request_limit?: number;
          period_start?: string | null;
          period_end?: string | null;
          cancel_at_period_end?: boolean;
          pending_checkout?: Json | null;
          pending_seats?: number | null;
          pending_seats_as_of?: string | null;
          block_requests?: number;
          credit_requests?: number;
          overage_active?: boolean;
          overage_max?: number;
          overage_used?: number;
          overage_period_start?: string | null;
          overage_total?: number;
          overage_reported?: number;
          overage_reporting_to?: number | null;
          overage_report_lease?: string | null;
          overage_reporting_since?: string | null;
          business?: boolean;
          billing_interval?: "month" | "year" | null;
          billing_period_end?: string | null;
          pending_plan?: "team" | "team_business" | null;
          pending_interval?: "month" | "year" | null;
          prorated_window?: string | null;
          prorated_seat_requests?: number | null;
          prorated_seat_pages?: number | null;
          retention_floor_days?: number | null;
          retention_floor_until?: string | null;
          pages_used?: number;
          pages_period_start?: string | null;
          credit_pages?: number;
          page_block_pages?: number;
          page_overage_active?: boolean;
          page_overage_max?: number;
          page_overage_used?: number;
          page_overage_period_start?: string | null;
          page_overage_total?: number;
          page_overage_reported?: number;
          page_overage_reporting_to?: number | null;
          page_overage_report_lease?: string | null;
          page_overage_reporting_since?: string | null;
          extra_domains?: number;
        };
        Update: {
          agent_budget_cents?: number;
          id?: string;
          name?: string;
          created_by?: string;
          created_at?: string;
          polar_customer_id?: string | null;
          polar_subscription_id?: string | null;
          subscription_status?: "active" | "canceled" | "past_due" | null;
          seats?: number;
          requests_used?: number;
          request_limit?: number;
          period_start?: string | null;
          period_end?: string | null;
          cancel_at_period_end?: boolean;
          pending_checkout?: Json | null;
          pending_seats?: number | null;
          pending_seats_as_of?: string | null;
          block_requests?: number;
          credit_requests?: number;
          overage_active?: boolean;
          overage_max?: number;
          overage_used?: number;
          overage_period_start?: string | null;
          overage_total?: number;
          overage_reported?: number;
          overage_reporting_to?: number | null;
          overage_report_lease?: string | null;
          overage_reporting_since?: string | null;
          business?: boolean;
          billing_interval?: "month" | "year" | null;
          billing_period_end?: string | null;
          pending_plan?: "team" | "team_business" | null;
          pending_interval?: "month" | "year" | null;
          prorated_window?: string | null;
          prorated_seat_requests?: number | null;
          prorated_seat_pages?: number | null;
          retention_floor_days?: number | null;
          retention_floor_until?: string | null;
          pages_used?: number;
          pages_period_start?: string | null;
          credit_pages?: number;
          page_block_pages?: number;
          page_overage_active?: boolean;
          page_overage_max?: number;
          page_overage_used?: number;
          page_overage_period_start?: string | null;
          page_overage_total?: number;
          page_overage_reported?: number;
          page_overage_reporting_to?: number | null;
          page_overage_report_lease?: string | null;
          page_overage_reporting_since?: string | null;
          extra_domains?: number;
        };
        Relationships: [];
      };
      billing_checkouts: {
        Row: {
          id: string;
          user_id: string | null;
          team_id: string | null;
          created_by: string;
          requested_by_key: string | null;
          requested_by_agent: string | null;
          network: string | null;
          country: string | null;
          kind: BillingCheckoutKind;
          item: Json;
          url: string;
          polar_checkout_id: string | null;
          paid_checkout_id: string | null;
          expected: Json | null;
          bought: Json | null;
          mismatch: "base" | "replaced" | null;
          previous_checkout_ids: string[];
          cancelled_at: string | null;
          detached_at: string | null;
          opening_at: string | null;
          opened_at: string | null;
          polar_checked_at: string | null;
          status: BillingCheckoutStatus;
          expired_reason: BillingCheckoutExpiredReason | null;
          created_at: string;
          expires_at: string;
          paid_at: string | null;
        };
        Insert: {
          id?: string;
          user_id?: string | null;
          team_id?: string | null;
          created_by: string;
          requested_by_key?: string | null;
          requested_by_agent?: string | null;
          network?: string | null;
          country?: string | null;
          kind: BillingCheckoutKind;
          item?: Json;
          url: string;
          polar_checkout_id?: string | null;
          paid_checkout_id?: string | null;
          expected?: Json | null;
          bought?: Json | null;
          mismatch?: "base" | "replaced" | null;
          previous_checkout_ids?: string[];
          cancelled_at?: string | null;
          detached_at?: string | null;
          opening_at?: string | null;
          opened_at?: string | null;
          polar_checked_at?: string | null;
          status?: BillingCheckoutStatus;
          expired_reason?: BillingCheckoutExpiredReason | null;
          created_at?: string;
          expires_at: string;
          paid_at?: string | null;
        };
        Update: {
          item?: Json;
          polar_checkout_id?: string | null;
          paid_checkout_id?: string | null;
          expected?: Json | null;
          bought?: Json | null;
          mismatch?: "base" | "replaced" | null;
          previous_checkout_ids?: string[];
          cancelled_at?: string | null;
          detached_at?: string | null;
          opening_at?: string | null;
          opened_at?: string | null;
          polar_checked_at?: string | null;
          status?: BillingCheckoutStatus;
          expired_reason?: BillingCheckoutExpiredReason | null;
          expires_at?: string;
          paid_at?: string | null;
        };
        Relationships: [];
      };
      // Agent spend budget ledger (migration 00107); written only through its RPCs.
      agent_budget_spends: {
        Row: {
          id: string;
          user_id: string | null;
          team_id: string | null;
          idempotency_key: string;
          key_id: string | null;
          agent_registration_id: string | null;
          change: Json;
          description: string;
          quoted_cents: number;
          amount_cents: number;
          status: "running" | "applied" | "unsettled" | "returned";
          polar_subscription_id: string | null;
          target: Json;
          polar_order_id: string | null;
          outcome: Json | null;
          period_end: string | null;
          facts: Json;
          emailed_at: string | null;
          unknown_emailed_at: string | null;
          email_claimed_at: string | null;
          email_attempts: number;
          email_next_at: string;
          email_undeliverable: boolean;
          taken_at: string;
          counts_until: string;
          unsettled_at: string | null;
          status_changed_at: string;
          retry_claimed_at: string | null;
          target_seen_at: string | null;
          returned_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id?: string | null;
          team_id?: string | null;
          idempotency_key?: string;
          key_id?: string | null;
          agent_registration_id?: string | null;
          change?: Json;
          description?: string;
          quoted_cents?: number;
          amount_cents?: number;
          status?: "running" | "applied" | "unsettled" | "returned";
          polar_subscription_id?: string | null;
          target?: Json;
          polar_order_id?: string | null;
          outcome?: Json | null;
          period_end?: string | null;
          facts?: Json;
          emailed_at?: string | null;
          unknown_emailed_at?: string | null;
          email_claimed_at?: string | null;
          email_attempts?: number;
          email_next_at?: string;
          email_undeliverable?: boolean;
          taken_at?: string;
          counts_until?: string;
          unsettled_at?: string | null;
          status_changed_at?: string;
          retry_claimed_at?: string | null;
          target_seen_at?: string | null;
          returned_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string | null;
          team_id?: string | null;
          idempotency_key?: string;
          key_id?: string | null;
          agent_registration_id?: string | null;
          change?: Json;
          description?: string;
          quoted_cents?: number;
          amount_cents?: number;
          status?: "running" | "applied" | "unsettled" | "returned";
          polar_subscription_id?: string | null;
          target?: Json;
          polar_order_id?: string | null;
          outcome?: Json | null;
          period_end?: string | null;
          facts?: Json;
          emailed_at?: string | null;
          unknown_emailed_at?: string | null;
          email_claimed_at?: string | null;
          email_attempts?: number;
          email_next_at?: string;
          email_undeliverable?: boolean;
          taken_at?: string;
          counts_until?: string;
          unsettled_at?: string | null;
          status_changed_at?: string;
          retry_claimed_at?: string | null;
          target_seen_at?: string | null;
          returned_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      // Reductions a key made on the agent budget, for their notices (migration 00107).
      agent_budget_reductions: {
        Row: {
          id: string;
          user_id: string | null;
          team_id: string | null;
          key_id: string | null;
          agent_registration_id: string | null;
          description: string;
          renewal_cents: number | null;
          made_at: string;
          emailed_at: string | null;
          email_claim: string | null;
          email_claimed_at: string | null;
          email_attempts: number;
          email_next_at: string;
          email_undeliverable: boolean;
        };
        Insert: {
          id?: string;
          user_id?: string | null;
          team_id?: string | null;
          key_id?: string | null;
          agent_registration_id?: string | null;
          description?: string;
          renewal_cents?: number | null;
          made_at?: string;
          emailed_at?: string | null;
          email_claim?: string | null;
          email_claimed_at?: string | null;
          email_attempts?: number;
          email_next_at?: string;
          email_undeliverable?: boolean;
        };
        Update: {
          id?: string;
          user_id?: string | null;
          team_id?: string | null;
          key_id?: string | null;
          agent_registration_id?: string | null;
          description?: string;
          renewal_cents?: number | null;
          made_at?: string;
          emailed_at?: string | null;
          email_claim?: string | null;
          email_claimed_at?: string | null;
          email_attempts?: number;
          email_next_at?: string;
          email_undeliverable?: boolean;
        };
        Relationships: [];
      };
      capacity_subscriptions: {
        Row: {
          id: string;
          user_id: string | null;
          team_id: string | null;
          kind: "blocks" | "overage" | "page_blocks" | "page_overage" | "domain_blocks";
          polar_subscription_id: string;
          status: "active" | "canceled" | "past_due" | null;
          units: number;
          pending_units: number | null;
          cancel_at_period_end: boolean;
          canceled_with_plan: boolean;
          period_start: string | null;
          period_end: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id?: string | null;
          team_id?: string | null;
          kind: "blocks" | "overage" | "page_blocks" | "page_overage" | "domain_blocks";
          polar_subscription_id: string;
          status?: "active" | "canceled" | "past_due" | null;
          units?: number;
          pending_units?: number | null;
          cancel_at_period_end?: boolean;
          canceled_with_plan?: boolean;
          period_start?: string | null;
          period_end?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string | null;
          team_id?: string | null;
          kind?: "blocks" | "overage";
          polar_subscription_id?: string;
          status?: "active" | "canceled" | "past_due" | null;
          units?: number;
          pending_units?: number | null;
          cancel_at_period_end?: boolean;
          canceled_with_plan?: boolean;
          period_start?: string | null;
          period_end?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      polar_refunds: {
        Row: {
          id: string;
          target: string;
          reason: PolarRefundReason;
          user_id: string | null;
          team_id: string | null;
          status: PolarRefundStatus;
          hold_reason: "manual" | "over_cap" | "old_orders" | null;
          orders: Json | null;
          planned_cents: number | null;
          refunded_cents: number;
          refund_ids: string[];
          approved_at: string | null;
          attempts: number;
          next_attempt_at: string;
          lease_until: string | null;
          last_error: string | null;
          created_at: string;
          updated_at: string;
          finished_at: string | null;
        };
        Insert: {
          id?: string;
          target: string;
          reason: PolarRefundReason;
          user_id?: string | null;
          team_id?: string | null;
          status: PolarRefundStatus;
          hold_reason?: "manual" | "over_cap" | "old_orders" | null;
          orders?: Json | null;
          planned_cents?: number | null;
          refunded_cents?: number;
          refund_ids?: string[];
          approved_at?: string | null;
          attempts?: number;
          next_attempt_at?: string;
          lease_until?: string | null;
          last_error?: string | null;
          created_at?: string;
          updated_at?: string;
          finished_at?: string | null;
        };
        Update: {
          id?: string;
          target?: string;
          reason?: PolarRefundReason;
          user_id?: string | null;
          team_id?: string | null;
          status?: PolarRefundStatus;
          hold_reason?: "manual" | "over_cap" | "old_orders" | null;
          orders?: Json | null;
          planned_cents?: number | null;
          refunded_cents?: number;
          refund_ids?: string[];
          approved_at?: string | null;
          attempts?: number;
          next_attempt_at?: string;
          lease_until?: string | null;
          last_error?: string | null;
          created_at?: string;
          updated_at?: string;
          finished_at?: string | null;
        };
        Relationships: [];
      };
      capacity_purchases: {
        Row: {
          id: string;
          polar_order_id: string;
          user_id: string | null;
          team_id: string | null;
          kind:
            | "credits"
            | "block_increase"
            | "page_credits"
            | "page_block_increase"
            | "domain_increase";
          units: number;
          requests: number;
          amount: number | null;
          polar_subscription_id: string | null;
          target_units: number | null;
          synced_at: string | null;
          refunded_at: string | null;
          created_at: string;
          // Order among the owner's credit additions, taken under its row lock
          // from a sequence default (00117); never written by hand.
          credit_order: number;
        };
        Insert: {
          id?: string;
          polar_order_id: string;
          user_id?: string | null;
          team_id?: string | null;
          kind:
            | "credits"
            | "block_increase"
            | "page_credits"
            | "page_block_increase"
            | "domain_increase";
          units: number;
          requests: number;
          amount?: number | null;
          polar_subscription_id?: string | null;
          target_units?: number | null;
          synced_at?: string | null;
          refunded_at?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          polar_order_id?: string;
          user_id?: string | null;
          team_id?: string | null;
          kind?: "credits" | "block_increase";
          units?: number;
          requests?: number;
          amount?: number | null;
          polar_subscription_id?: string | null;
          target_units?: number | null;
          synced_at?: string | null;
          refunded_at?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      audit_events: {
        Row: {
          id: number;
          occurred_at: string;
          actor_type: "user" | "polar" | "system" | "agent";
          actor_user_id: string | null;
          via: "session" | "api_key" | "agent_token" | null;
          user_agent: string | null;
          action: string;
          outcome: "ok" | "refused" | "error";
          team_id: string | null;
          target_user_id: string | null;
          target_id: string | null;
          metadata: Json;
        };
        Insert: {
          occurred_at?: string;
          actor_type: "user" | "polar" | "system" | "agent";
          actor_user_id?: string | null;
          via?: "session" | "api_key" | "agent_token" | null;
          user_agent?: string | null;
          action: string;
          outcome?: "ok" | "refused" | "error";
          team_id?: string | null;
          target_user_id?: string | null;
          target_id?: string | null;
          metadata?: Json;
        };
        Update: Record<string, never>;
        Relationships: [];
      };
      endpoint_daily_stats: {
        Row: {
          endpoint_id: string;
          day: string;
          user_id: string | null;
          team_id: string | null;
          captured: number;
          team_billed: number;
          quota_rejected: number;
          bytes: number;
          emails: number;
        };
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      endpoint_daily_work: {
        Row: {
          endpoint_id: string;
          day: string;
          user_id: string | null;
          deliveries_succeeded: number;
          deliveries_failed: number;
          deliveries_skipped: number;
          parses: number;
          pages_parsed: number;
        };
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      email_deliveries: {
        Row: {
          id: string;
          request_id: string;
          endpoint_id: string;
          status: "pending" | "succeeded" | "failed" | "skipped";
          kind: "http" | "email";
          /** The destination it goes to (migration 00063); null once that destination is gone. */
          destination_id: string | null;
          bypass_filter: boolean;
          attempts: number;
          next_attempt_at: string;
          locked_until: string | null;
          last_status: number | null;
          last_error: string | null;
          created_at: string;
          finished_at: string | null;
          format: DestinationFormat | null;
          target: string | null;
          sender_at: string | null;
          sender_source: string | null;
        };
        Insert: {
          id?: string;
          request_id: string;
          endpoint_id: string;
          destination_id?: string | null;
          status?: "pending" | "succeeded" | "failed" | "skipped";
          kind?: "http" | "email";
          attempts?: number;
          next_attempt_at?: string;
          locked_until?: string | null;
          last_status?: number | null;
          last_error?: string | null;
          created_at?: string;
          finished_at?: string | null;
        };
        Update: {
          status?: "pending" | "succeeded" | "failed" | "skipped";
          next_attempt_at?: string;
          locked_until?: string | null;
          last_status?: number | null;
          last_error?: string | null;
          finished_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "email_deliveries_destination_id_fkey";
            columns: ["destination_id"];
            isOneToOne: false;
            referencedRelation: "endpoint_destinations";
            referencedColumns: ["id"];
          },
        ];
      };
      endpoint_destinations: {
        Row: {
          id: string;
          endpoint_id: string;
          position: number;
          name: string | null;
          enabled: boolean;
          url: string;
          /** AES-GCM ciphertext (bytea, read as hex); null until a format that signs needs one. */
          secret_encrypted: string | null;
          mailgun_key_encrypted: string | null;
          drop_secret_encrypted: string | null;
          http: boolean;
          email: boolean;
          /** null picks from the URL. */
          format: DestinationFormat | null;
          /** { logic, conditions }, null lets everything through. */
          filter: Json | null;
          body_template: Json | null;
          message_template: string | null;
          headers_encrypted: string | null;
          append_path: boolean;
          retry_seconds: number;
          keep_order: boolean;
          sent_field: string | null;
          throttle_seconds: number;
          delay_seconds: number;
          last_queued_at: string | null;
          legacy_role: "forward" | "notify" | null;
          created_at: string;
          updated_at: string;
          attachments: DestinationAttachments;
          config: Json | null;
        };
        Insert: {
          id?: string;
          endpoint_id: string;
          position?: number;
          name?: string | null;
          enabled?: boolean;
          url: string;
          secret_encrypted?: string | null;
          mailgun_key_encrypted?: string | null;
          drop_secret_encrypted?: string | null;
          http?: boolean;
          email?: boolean;
          format?: DestinationFormat | null;
          filter?: Json | null;
          body_template?: Json | null;
          message_template?: string | null;
          headers_encrypted?: string | null;
          append_path?: boolean;
          retry_seconds?: number;
          keep_order?: boolean;
          sent_field?: string | null;
          throttle_seconds?: number;
          delay_seconds?: number;
          last_queued_at?: string | null;
          legacy_role?: "forward" | "notify" | null;
          updated_at?: string;
          attachments?: DestinationAttachments;
          config?: Json | null;
        };
        Update: {
          position?: number;
          name?: string | null;
          enabled?: boolean;
          url?: string;
          secret_encrypted?: string | null;
          mailgun_key_encrypted?: string | null;
          drop_secret_encrypted?: string | null;
          http?: boolean;
          email?: boolean;
          format?: DestinationFormat | null;
          filter?: Json | null;
          body_template?: Json | null;
          message_template?: string | null;
          headers_encrypted?: string | null;
          append_path?: boolean;
          retry_seconds?: number;
          keep_order?: boolean;
          sent_field?: string | null;
          throttle_seconds?: number;
          delay_seconds?: number;
          last_queued_at?: string | null;
          legacy_role?: "forward" | "notify" | null;
          updated_at?: string;
          attachments?: DestinationAttachments;
          config?: Json | null;
        };
        Relationships: [
          {
            foreignKeyName: "endpoint_destinations_endpoint_id_fkey";
            columns: ["endpoint_id"];
            isOneToOne: false;
            referencedRelation: "endpoints";
            referencedColumns: ["id"];
          },
        ];
      };
      email_delivery_attempts: {
        Row: {
          id: number;
          delivery_id: string;
          attempted_at: string;
          status: number | null;
          duration_ms: number;
          error: string | null;
          response_excerpt: string | null;
        };
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      // Migration 00079: endpoints a person marked as favourites.
      endpoint_favorites: {
        Row: {
          user_id: string;
          endpoint_id: string;
          created_at: string;
        };
        Insert: {
          user_id: string;
          endpoint_id: string;
          created_at?: string;
        };
        Update: Record<string, never>;
        Relationships: [];
      };
      // Migration 00062: read-only snapshots published at /s/{token}.
      request_shares: {
        Row: {
          id: string;
          token: string;
          user_id: string;
          endpoint_id: string;
          request_id: string | null;
          snapshot: Json;
          created_at: string;
          expires_at: string;
        };
        Insert: {
          id?: string;
          token: string;
          user_id: string;
          endpoint_id: string;
          request_id?: string | null;
          snapshot: Json;
          created_at?: string;
          expires_at: string;
        };
        Update: Record<string, never>;
        Relationships: [];
      };
      plan_entitlements: {
        Row: {
          key: PlanKey;
          request_limit: number;
          pool_requests: number;
          quota_period: "day" | "month";
          retention_days: number;
          parsed_pages: number;
          layouts_per_endpoint: number;
          ai_assists: number;
          custom_domains: number;
          file_drops: boolean;
          request_addons: boolean;
          page_addons: boolean;
          annual_billing: boolean;
          /** Team keys: parsed pages and AI assists are per seat too (migration 00083). */
          per_seat: boolean;
          /** Tunnels (migration 00091). */
          share_slots: number;
          share_session_minutes: number | null;
          share_data_gb: number;
          reserved_names: number;
          share_passwords: boolean;
        };
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      // Claimed analytics report periods (migration 00080).
      analytics_report_runs: {
        Row: {
          report: "signups" | "daily_usage" | "site_daily" | "package_downloads";
          period_start: string;
          claimed_at: string;
        };
        Insert: {
          report: "signups" | "daily_usage" | "site_daily" | "package_downloads";
          period_start: string;
        };
        Update: Record<string, never>;
        Relationships: [];
      };
      // Tunnels (migration 00091): kept preview names.
      tunnel_names: {
        Row: {
          name: string;
          user_id: string;
          team_id: string | null;
          password_hash: string | null;
          password_version: string | null;
          created_at: string;
        };
        Insert: {
          name: string;
          user_id: string;
          team_id?: string | null;
          password_hash?: string | null;
          password_version?: string | null;
        };
        Update: {
          user_id?: string;
          team_id?: string | null;
          password_hash?: string | null;
          password_version?: string | null;
        };
        Relationships: [];
      };
      tunnel_shares: {
        Row: {
          id: string;
          kind: "share" | "live";
          user_id: string | null;
          name: string | null;
          endpoint_id: string | null;
          free: boolean;
          notice: boolean;
          client: string;
          key_id: string | null;
          agent_registration_id: string | null;
          instance: string | null;
          client_address: string | null;
          started_at: string;
          expires_at: string | null;
          ended_at: string | null;
          end_reason: string | null;
          password_hash: string | null;
          password_version: string | null;
          bytes: number;
          requests: number;
        };
        Insert: Record<string, never>;
        Update: {
          expires_at?: string | null;
          ended_at?: string | null;
          end_reason?: string | null;
          password_hash?: string | null;
          password_version?: string | null;
        };
        Relationships: [];
      };
      tunnel_usage: {
        Row: {
          user_id: string;
          month: string;
          bytes: number;
          requests: number;
          paused_at: string | null;
        };
        Insert: Record<string, never>;
        Update: {
          paused_at?: string | null;
        };
        Relationships: [];
      };
      tunnel_usage_batches: {
        Row: {
          id: string;
          applied_at: string;
        };
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      tunnel_blocked_names: {
        Row: {
          name: string;
          reason: string;
          blocked_by: string | null;
          created_at: string;
        };
        Insert: {
          name: string;
          reason?: string;
          blocked_by?: string | null;
        };
        Update: Record<string, never>;
        Relationships: [];
      };
      tunnel_blocked_words: {
        Row: {
          word: string;
          reason: string;
          blocked_by: string | null;
          created_at: string;
        };
        Insert: {
          word: string;
          reason?: string;
          blocked_by?: string | null;
        };
        Update: Record<string, never>;
        Relationships: [];
      };
      abuse_reports: {
        Row: {
          id: string;
          source: "form" | "flag" | "reputation" | "email" | "staff";
          kind:
            | "phishing"
            | "malware"
            | "csam"
            | "illegal"
            | "copyright"
            | "spam"
            | "privacy"
            | "stolen_data"
            | "other";
          /** What was reported (migration 00114): a preview or a capture endpoint. */
          target: "preview" | "endpoint";
          url: string;
          name: string | null;
          /** The reported endpoint's slug, kept after the endpoint is deleted. */
          slug: string | null;
          endpoint_id: string | null;
          /** When staff first turned its endpoint off, deleted it or suspended the account. */
          acted_at: string | null;
          /** When staff started deleting its endpoint, which cannot be undone. */
          endpoint_deleted_at: string | null;
          user_id: string | null;
          share_id: string | null;
          details: string;
          reporter_name: string | null;
          reporter_email: string | null;
          good_faith: boolean;
          status: "open" | "resolved";
          outcome: string | null;
          statement_sent_at: string | null;
          resolved_by: string | null;
          resolved_at: string | null;
          created_at: string;
        };
        Insert: {
          source: Database["public"]["Tables"]["abuse_reports"]["Row"]["source"];
          kind: Database["public"]["Tables"]["abuse_reports"]["Row"]["kind"];
          target?: "preview" | "endpoint";
          url: string;
          name?: string | null;
          slug?: string | null;
          endpoint_id?: string | null;
          user_id?: string | null;
          share_id?: string | null;
          details?: string;
          reporter_name?: string | null;
          reporter_email?: string | null;
          good_faith?: boolean;
        };
        Update: {
          status?: "open" | "resolved";
          outcome?: string | null;
          acted_at?: string | null;
          endpoint_deleted_at?: string | null;
          statement_sent_at?: string | null;
          resolved_by?: string | null;
          resolved_at?: string | null;
        };
        Relationships: [];
      };
      // What staff read while reviewing a report (migration 00114). Never
      // shown to the account's owner.
      abuse_review_log: {
        Row: {
          id: number;
          report_id: string;
          user_id: string | null;
          staff_id: string | null;
          action:
            | "view_started"
            | "view_endpoint"
            | "view_request"
            | "view_ended"
            | "evidence_kept"
            | "evidence_viewed"
            | "evidence_released";
          target_id: string | null;
          created_at: string;
        };
        Insert: {
          report_id: string;
          user_id?: string | null;
          staff_id?: string | null;
          action: Database["public"]["Tables"]["abuse_review_log"]["Row"]["action"];
          target_id?: string | null;
        };
        Update: Record<string, never>;
        Relationships: [];
      };
      // Captured requests kept as evidence of abuse (migration 00114).
      abuse_evidence: {
        Row: {
          id: string;
          report_id: string | null;
          report_kind: string;
          request_id: string;
          endpoint_id: string | null;
          endpoint_slug: string;
          user_id: string | null;
          kind: string;
          method: string;
          path: string;
          headers: Json | null;
          body: string | null;
          body_raw: string | null;
          query_raw: string | null;
          content_type: string | null;
          ip: string | null;
          size: number | null;
          email: Json | null;
          received_at: string;
          kept_by: string | null;
          kept_at: string;
          expires_at: string | null;
          legal_hold: boolean;
        };
        Insert: Record<string, never>;
        Update: {
          legal_hold?: boolean;
          expires_at?: string | null;
        };
        Relationships: [];
      };
      // API reads per account, UTC day and client (migration 00089).
      analytics_api_reads: {
        Row: {
          user_id: string;
          day: string;
          client: string;
          reads: number;
          client_version: string | null;
        };
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      analytics_counts: {
        Row: {
          user_id: string;
          day: string;
          metric: string;
          client: string;
          key: string;
          count: number;
        };
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      package_download_snapshots: {
        Row: {
          source: string;
          package: string;
          day: string;
          total: number;
        };
        Insert: {
          source: string;
          package: string;
          day: string;
          total: number;
        };
        Update: {
          total?: number;
        };
        Relationships: [];
      };
      storage_deletions: {
        Row: {
          id: number;
          prefix: string;
          created_at: string;
          attempts: number;
          locked_until: string | null;
        };
        Insert: {
          prefix: string;
        };
        Update: Record<string, never>;
        Relationships: [];
      };
      endpoint_alerts: {
        Row: {
          endpoint_id: string;
          enabled: boolean;
          field_failures: number | null;
          field_failure_share: number | null;
          required_fields: string[] | null;
          silence_hours: number | null;
          destination_failures: boolean;
          notify_email: boolean;
          notify_destination_ids: string[];
          checked_through: string | null;
          checked_through_id: string | null;
          deliveries_checked_through: string | null;
          failure_streak: number;
          recent_outcomes: string;
          next_check_at: string;
          locked_until: string | null;
          created_at: string;
          updated_at: string;
          seen_ids: string[];
        };
        Insert: {
          endpoint_id: string;
          enabled?: boolean;
          field_failures?: number | null;
          field_failure_share?: number | null;
          required_fields?: string[] | null;
          silence_hours?: number | null;
          destination_failures?: boolean;
          notify_email?: boolean;
          notify_destination_ids?: string[];
          checked_through?: string | null;
          checked_through_id?: string | null;
          deliveries_checked_through?: string | null;
          failure_streak?: number;
          recent_outcomes?: string;
          next_check_at?: string;
          locked_until?: string | null;
          updated_at?: string;
          seen_ids?: string[];
        };
        Update: {
          enabled?: boolean;
          field_failures?: number | null;
          field_failure_share?: number | null;
          required_fields?: string[] | null;
          silence_hours?: number | null;
          destination_failures?: boolean;
          notify_email?: boolean;
          notify_destination_ids?: string[];
          checked_through?: string | null;
          checked_through_id?: string | null;
          deliveries_checked_through?: string | null;
          failure_streak?: number;
          recent_outcomes?: string;
          next_check_at?: string;
          locked_until?: string | null;
          updated_at?: string;
          seen_ids?: string[];
        };
        Relationships: [];
      };
      alert_events: {
        Row: {
          id: string;
          endpoint_id: string;
          kind: "fields" | "silence" | "destination";
          subject: string | null;
          opened_at: string;
          resolved_at: string | null;
          details: Json;
          notified_open_at: string | null;
          notified_resolve_at: string | null;
          notify_attempts: number;
          notify_claimed_until: string | null;
        };
        Insert: {
          endpoint_id: string;
          kind: "fields" | "silence" | "destination";
          subject?: string | null;
          opened_at?: string;
          resolved_at?: string | null;
          details?: Json;
          notify_claimed_until?: string | null;
        };
        Update: {
          resolved_at?: string | null;
          details?: Json;
          notified_open_at?: string | null;
          notified_resolve_at?: string | null;
          notify_attempts?: number;
          notify_claimed_until?: string | null;
        };
        Relationships: [];
      };
      google_connections: {
        Row: {
          id: string;
          user_id: string;
          google_sub: string;
          google_email: string | null;
          refresh_token_encrypted: string;
          scopes: string;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          user_id: string;
          google_sub: string;
          google_email?: string | null;
          refresh_token_encrypted: string;
          scopes?: string;
          updated_at?: string;
        };
        Update: {
          google_email?: string | null;
          refresh_token_encrypted?: string;
          scopes?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      request_parses: {
        Row: {
          request_id: string;
          endpoint_id: string;
          status: "pending" | "done" | "failed";
          attempts: number;
          locked_until: string | null;
          result: Json | null;
          pages: number;
          error: string | null;
          deliver: boolean;
          redelivery: boolean;
          claim: string | null;
          /** Pages charged per attachment index (charge_parsed_file). */
          charged: Json;
          /** The result's small part: what lists and alerts read. */
          summary: Json | null;
          created_at: string;
          finished_at: string | null;
        };
        Insert: { request_id: string; endpoint_id: string; deliver?: boolean };
        /** The worker only moves a lease it holds; the functions do the rest. */
        Update: { locked_until?: string | null };
        Relationships: [];
      };
      inbound_domains: {
        Row: {
          id: string;
          user_id: string | null;
          team_id: string | null;
          domain: string;
          token: string;
          status: "pending" | "verified" | "lapsed";
          verified_at: string | null;
          last_checked_at: string | null;
          failed_checks: number;
          failing_since: string | null;
          catch_all_endpoint_id: string | null;
          released_at: string | null;
          lookup_failures: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id?: string | null;
          team_id?: string | null;
          domain: string;
          token?: string;
          status?: "pending" | "verified" | "lapsed";
          verified_at?: string | null;
          last_checked_at?: string | null;
          failed_checks?: number;
          failing_since?: string | null;
          catch_all_endpoint_id?: string | null;
          released_at?: string | null;
          lookup_failures?: number;
          created_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string | null;
          team_id?: string | null;
          domain?: string;
          token?: string;
          status?: "pending" | "verified" | "lapsed";
          verified_at?: string | null;
          last_checked_at?: string | null;
          failed_checks?: number;
          failing_since?: string | null;
          catch_all_endpoint_id?: string | null;
          released_at?: string | null;
          lookup_failures?: number;
          created_at?: string;
        };
        Relationships: [];
      };
      inbound_domain_routes: {
        Row: {
          domain_id: string;
          local_part: string;
          endpoint_id: string;
          created_at: string;
        };
        Insert: {
          domain_id: string;
          local_part: string;
          endpoint_id: string;
          created_at?: string;
        };
        Update: {
          domain_id?: string;
          local_part?: string;
          endpoint_id?: string;
          created_at?: string;
        };
        Relationships: [];
      };
      // Staff, support tickets and ops metrics (migration 00087).
      /** Sessions a site switch carried the second factor to (migration 00088). */
      billing_change_locks: {
        Row: { account_key: string; holder: string; expires_at: string };
        Insert: { account_key: string; holder: string; expires_at: string };
        Update: { account_key?: string; holder?: string; expires_at?: string };
        Relationships: [];
      };
      mfa_trusted_sessions: {
        Row: { session_id: string; user_id: string; created_at: string };
        Insert: { session_id: string; user_id: string; created_at?: string };
        Update: { session_id?: string; user_id?: string; created_at?: string };
        Relationships: [];
      };
      mfa_recovery_codes: {
        Row: {
          id: number;
          user_id: string;
          code_hash: string;
          used_at: string | null;
          created_at: string;
        };
        Insert: {
          id?: number;
          user_id: string;
          code_hash: string;
          used_at?: string | null;
          created_at?: string;
        };
        Update: {
          id?: number;
          user_id?: string;
          code_hash?: string;
          used_at?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      staff: {
        Row: {
          user_id: string;
          created_at: string;
        };
        Insert: {
          user_id: string;
          created_at?: string;
        };
        Update: {
          user_id?: string;
          created_at?: string;
        };
        Relationships: [];
      };
      support_tickets: {
        Row: {
          id: string;
          number: number;
          user_id: string;
          site: "webhooks" | "mailhooks";
          category: SupportCategory;
          subject: string;
          status: "open" | "closed";
          waiting_on: "support" | "user";
          waiting_since: string;
          blocking: boolean;
          endpoint_id: string | null;
          notify_email: boolean;
          access_granted: boolean;
          access_changed_at: string | null;
          snoozed_until: string | null;
          spam: boolean;
          context: Json;
          has_attachments: boolean;
          reminder_sent_at: string | null;
          user_notified_at: string | null;
          closed_at: string | null;
          closed_by: "user" | "staff" | "auto" | null;
          rating: number | null;
          rating_comment: string | null;
          rated_at: string | null;
          last_message_at: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          number?: number;
          user_id: string;
          site?: "webhooks" | "mailhooks";
          category: SupportCategory;
          subject: string;
          status?: "open" | "closed";
          waiting_on?: "support" | "user";
          waiting_since?: string;
          blocking?: boolean;
          endpoint_id?: string | null;
          notify_email?: boolean;
          access_granted?: boolean;
          access_changed_at?: string | null;
          snoozed_until?: string | null;
          spam?: boolean;
          context?: Json;
          has_attachments?: boolean;
          reminder_sent_at?: string | null;
          user_notified_at?: string | null;
          closed_at?: string | null;
          closed_by?: "user" | "staff" | "auto" | null;
          rating?: number | null;
          rating_comment?: string | null;
          rated_at?: string | null;
          last_message_at?: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          number?: number;
          user_id?: string;
          site?: "webhooks" | "mailhooks";
          category?: SupportCategory;
          subject?: string;
          status?: "open" | "closed";
          waiting_on?: "support" | "user";
          waiting_since?: string;
          blocking?: boolean;
          endpoint_id?: string | null;
          notify_email?: boolean;
          access_granted?: boolean;
          access_changed_at?: string | null;
          snoozed_until?: string | null;
          spam?: boolean;
          context?: Json;
          has_attachments?: boolean;
          reminder_sent_at?: string | null;
          user_notified_at?: string | null;
          closed_at?: string | null;
          closed_by?: "user" | "staff" | "auto" | null;
          rating?: number | null;
          rating_comment?: string | null;
          rated_at?: string | null;
          last_message_at?: string;
          created_at?: string;
        };
        Relationships: [];
      };
      support_messages: {
        Row: {
          id: string;
          ticket_id: string;
          author: "user" | "staff" | "system";
          author_id: string | null;
          kind: "message" | "note" | "event";
          body: string;
          event: SupportEvent | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          ticket_id: string;
          author: "user" | "staff" | "system";
          author_id?: string | null;
          kind: "message" | "note" | "event";
          body?: string;
          event?: SupportEvent | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          ticket_id?: string;
          author?: "user" | "staff" | "system";
          author_id?: string | null;
          kind?: "message" | "note" | "event";
          body?: string;
          event?: SupportEvent | null;
          created_at?: string;
        };
        Relationships: [];
      };
      support_attachments: {
        Row: {
          id: string;
          ticket_id: string;
          message_id: string;
          content_type: "image/png" | "image/jpeg" | "image/webp";
          bytes: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          ticket_id: string;
          message_id: string;
          content_type: "image/png" | "image/jpeg" | "image/webp";
          bytes: number;
          created_at?: string;
        };
        Update: {
          id?: string;
          ticket_id?: string;
          message_id?: string;
          content_type?: "image/png" | "image/jpeg" | "image/webp";
          bytes?: number;
          created_at?: string;
        };
        Relationships: [];
      };
      support_notifications: {
        Row: {
          id: number;
          ticket_id: string;
          kind: "reply" | "closed" | "reminder" | "staff_new" | "staff_reply";
          due_at: string;
          locked_until: string | null;
          attempts: number;
          sent_at: string | null;
          created_at: string;
        };
        Insert: {
          id?: number;
          ticket_id: string;
          kind: "reply" | "closed" | "reminder" | "staff_new" | "staff_reply";
          due_at?: string;
          locked_until?: string | null;
          attempts?: number;
          sent_at?: string | null;
          created_at?: string;
        };
        Update: {
          id?: number;
          ticket_id?: string;
          kind?: "reply" | "closed" | "reminder" | "staff_new" | "staff_reply";
          due_at?: string;
          locked_until?: string | null;
          attempts?: number;
          sent_at?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      support_saved_replies: {
        Row: {
          id: string;
          title: string;
          body: string;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          title: string;
          body: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          title?: string;
          body?: string;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      support_access_log: {
        Row: {
          id: number;
          user_id: string;
          ticket_id: string | null;
          staff_id: string | null;
          action: "view_started" | "view_endpoint" | "view_request" | "view_ended";
          target_id: string | null;
          created_at: string;
        };
        Insert: {
          id?: number;
          user_id: string;
          ticket_id?: string | null;
          staff_id?: string | null;
          action: "view_started" | "view_endpoint" | "view_request" | "view_ended";
          target_id?: string | null;
          created_at?: string;
        };
        Update: {
          id?: number;
          user_id?: string;
          ticket_id?: string | null;
          staff_id?: string | null;
          action?: "view_started" | "view_endpoint" | "view_request" | "view_ended";
          target_id?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      support_view_sessions: {
        Row: {
          id: string;
          staff_id: string;
          user_id: string;
          /** The ticket that allows the view, or null for a report's (00114). */
          ticket_id: string | null;
          /** The report under review that allows the view (migration 00114). */
          report_id: string | null;
          created_at: string;
          expires_at: string;
          ended_at: string | null;
        };
        Insert: {
          id?: string;
          staff_id: string;
          user_id: string;
          ticket_id?: string | null;
          report_id?: string | null;
          created_at?: string;
          expires_at: string;
          ended_at?: string | null;
        };
        Update: {
          id?: string;
          staff_id?: string;
          user_id?: string;
          ticket_id?: string | null;
          report_id?: string | null;
          created_at?: string;
          expires_at?: string;
          ended_at?: string | null;
        };
        Relationships: [];
      };
      ops_daily_metrics: {
        Row: {
          day: string;
          signups: number;
          cohort_signups: number | null;
          cohort_activated: number | null;
          active_accounts: number;
          captured: number;
          quota_rejected: number;
          paid_accounts: number | null;
          new_paid: number | null;
          lost_paid: number | null;
          mrr_cents: number | null;
          new_subscriptions: number | null;
          canceled_subscriptions: number | null;
          computed_at: string;
        };
        Insert: {
          day: string;
          signups?: number;
          cohort_signups?: number | null;
          cohort_activated?: number | null;
          active_accounts?: number;
          captured?: number;
          quota_rejected?: number;
          paid_accounts?: number | null;
          new_paid?: number | null;
          lost_paid?: number | null;
          mrr_cents?: number | null;
          new_subscriptions?: number | null;
          canceled_subscriptions?: number | null;
          computed_at?: string;
        };
        Update: {
          day?: string;
          signups?: number;
          cohort_signups?: number | null;
          cohort_activated?: number | null;
          active_accounts?: number;
          captured?: number;
          quota_rejected?: number;
          paid_accounts?: number | null;
          new_paid?: number | null;
          lost_paid?: number | null;
          mrr_cents?: number | null;
          new_subscriptions?: number | null;
          canceled_subscriptions?: number | null;
          computed_at?: string;
        };
        Relationships: [];
      };
      /** Hourly snapshots behind the ops overview's "Last 24h" (migration 00111). */
      ops_snapshots: {
        Row: { taken_at: string; day: string };
        Insert: { taken_at: string; day: string };
        Update: { taken_at?: string; day?: string };
        Relationships: [];
      };
      ops_snapshot_counts: {
        Row: { taken_at: string; user_id: string | null; captured: number; quota_rejected: number };
        Insert: {
          taken_at: string;
          user_id?: string | null;
          captured?: number;
          quota_rejected?: number;
        };
        Update: {
          taken_at?: string;
          user_id?: string | null;
          captured?: number;
          quota_rejected?: number;
        };
        Relationships: [];
      };
      ops_snapshot_paid: {
        Row: { taken_at: string; account: string };
        Insert: { taken_at: string; account: string };
        Update: { taken_at?: string; account?: string };
        Relationships: [];
      };
      /** Features staff turn off for everyone from /ops (migration 00113, lib/ops/switches.ts). */
      ops_switches: {
        Row: {
          name: OpsSwitchName;
          off: boolean;
          reason: string | null;
          changed_by: string | null;
          changed_at: string;
        };
        Insert: {
          name: OpsSwitchName;
          off?: boolean;
          reason?: string | null;
          changed_by?: string | null;
          changed_at?: string;
        };
        Update: {
          name?: OpsSwitchName;
          off?: boolean;
          reason?: string | null;
          changed_by?: string | null;
          changed_at?: string;
        };
        Relationships: [];
      };
      /** Once-a-day jobs: one row per job and UTC day (migration 00115). */
      ops_daily_runs: {
        Row: { job: string; day: string; ran_at: string };
        Insert: { job: string; day: string; ran_at?: string };
        Update: { job?: string; day?: string; ran_at?: string };
        Relationships: [];
      };
      /** Hashes of banned addresses (migration 00116). */
      banned_emails: {
        Row: {
          id: string;
          email_hash: string;
          user_id: string | null;
          category: string | null;
          reason: string | null;
          staff_id: string | null;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      /** Email domains refused at sign-up (migration 00116). */
      signup_blocked_domains: {
        Row: { domain: string; reason: string | null; staff_id: string | null; created_at: string };
        Insert: { domain: string; reason?: string | null; staff_id?: string | null };
        Update: { reason?: string | null };
        Relationships: [];
      };
      /** What a suspension is for and which report made it (00116); service role only. */
      account_suspensions: {
        Row: {
          user_id: string;
          category: string | null;
          report_id: string | null;
          /** The log row that made the suspension what it is. */
          log_id: number | null;
          /** A ban's deletion of the account under way. */
          deleting_at: string | null;
        };
        Insert: {
          user_id: string;
          category?: string | null;
          report_id?: string | null;
          log_id?: number | null;
          deleting_at?: string | null;
        };
        Update: {
          category?: string | null;
          report_id?: string | null;
          log_id?: number | null;
          deleting_at?: string | null;
        };
        Relationships: [];
      };
      /** A delete of an endpoint under way (00116); service role only. */
      endpoint_deletions: {
        Row: {
          endpoint_id: string;
          started_at: string;
          failed_at: string | null;
          evidence_report_id: string | null;
          /** A staff delete's category, reason and staff member (migration 00121). */
          category: string | null;
          note: string | null;
          staff_id: string | null;
          /** Whether beginning it turned the endpoint off. */
          turned_off: boolean;
          /** Whether the latest try is a staff delete. */
          staff_delete: boolean;
          /** The latest try, new with each begin (migration 00121). */
          attempt: string;
        };
        Insert: {
          endpoint_id: string;
          started_at?: string;
          failed_at?: string | null;
          evidence_report_id?: string | null;
        };
        Update: { failed_at?: string | null; evidence_report_id?: string | null };
        Relationships: [];
      };
      /** Who moderated an account or endpoint, when and why (migration 00116). Staff only. */
      moderation_actions: {
        Row: {
          id: number;
          user_id: string | null;
          endpoint_id: string | null;
          slug: string | null;
          action:
            | "suspend"
            | "timeout"
            | "ban"
            | "change"
            | "lift"
            | "unban"
            | "timeout_ended"
            | "turn_off"
            | "turn_on"
            | "delete_endpoint"
            | "delete_account"
            | "repair";
          category: string | null;
          reason: string | null;
          until: string | null;
          report_id: string | null;
          staff_id: string | null;
          owner_emailed: boolean | null;
          /** A timeout-end notice claimed by one web process until then. */
          notice_claimed_until: string | null;
          /** When that notice's email started going out. */
          notice_sending_at: string | null;
          /** A timeout-end notice withheld for child sexual abuse (migration 00121). */
          notice_withheld: boolean;
          created_at: string;
        };
        Insert: {
          user_id?: string | null;
          endpoint_id?: string | null;
          slug?: string | null;
          action: Database["public"]["Tables"]["moderation_actions"]["Row"]["action"];
          category?: string | null;
          reason?: string | null;
          until?: string | null;
          report_id?: string | null;
          staff_id?: string | null;
          owner_emailed?: boolean | null;
        };
        Update: {
          owner_emailed?: boolean | null;
          notice_claimed_until?: string | null;
          notice_sending_at?: string | null;
        };
        Relationships: [];
      };
      /** Staff notes on an account (migration 00116). Never shown to the user. */
      account_notes: {
        Row: {
          id: string;
          user_id: string;
          author_id: string | null;
          body: string;
          created_at: string;
          updated_at: string;
        };
        Insert: { user_id: string; author_id: string | null; body: string };
        Update: { body?: string; updated_at?: string };
        Relationships: [];
      };
      /** Networks staff block from the unauthenticated entry points (migration 00119, lib/network-blocks). */
      network_blocks: {
        Row: {
          id: string;
          network: string;
          surfaces: NetworkBlockSurface[];
          reason: string;
          created_by: string;
          created_at: string;
          expires_at: string | null;
          ended_at: string | null;
          ended_by: string | null;
          end_reason: string | null;
        };
        Insert: {
          id?: string;
          network: string;
          surfaces: NetworkBlockSurface[];
          reason: string;
          created_by: string;
          created_at?: string;
          expires_at?: string | null;
          ended_at?: string | null;
          ended_by?: string | null;
          end_reason?: string | null;
        };
        Update: {
          surfaces?: NetworkBlockSurface[];
          reason?: string;
          expires_at?: string | null;
          ended_at?: string | null;
          ended_by?: string | null;
          end_reason?: string | null;
        };
        Relationships: [];
      };
      /** Refusals per block, day and entry point (migration 00119). */
      network_block_hits: {
        Row: {
          block_id: string;
          day: string;
          surface: NetworkBlockSurface;
          hits: number;
          last_hit_at: string;
        };
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      /** Staff's per-account rate-limit multipliers (migration 00119, lib/rate-limit-overrides.ts). */
      rate_limit_overrides: {
        Row: {
          user_id: string;
          family: RateLimitFamily;
          multiplier: number;
          reason: string;
          expires_at: string | null;
          set_by: string;
          set_at: string;
        };
        Insert: {
          user_id: string;
          family: RateLimitFamily;
          multiplier: number;
          reason: string;
          expires_at?: string | null;
          set_by: string;
          set_at?: string;
        };
        Update: {
          multiplier?: number;
          reason?: string;
          expires_at?: string | null;
          set_by?: string;
          set_at?: string;
        };
        Relationships: [];
      };
    };
    Views: Record<string, never>;
    Functions: {
      // Account administration from /ops (migration 00117).
      ops_grant_comp_plan: {
        Args: {
          p_user_id: string | null;
          p_team_id: string | null;
          p_plan: CompPlan;
          p_seats: number | null;
          p_until: string;
          p_reason: string;
          p_staff: string;
        };
        Returns: {
          status: "ok" | "not_found" | "staff" | "subscribed" | "invalid" | "seats";
          id?: string;
          members?: number;
        };
      };
      ops_end_comp_plan: {
        Args: { p_grant_id: string; p_reason: "revoked" | "expired"; p_staff: string | null };
        Returns: { status: "ok" | "not_found" | "ended" };
      };
      ops_end_expired_comp_plans: { Args: Record<string, never>; Returns: number };
      ops_grant_comp_credits: {
        Args: {
          p_user_id: string | null;
          p_team_id: string | null;
          p_kind: "requests" | "pages";
          p_units: number;
          p_reason: string;
          p_staff: string;
        };
        Returns: { status: "ok" | "not_found" | "invalid"; id?: string; amount?: number };
      };
      ops_revoke_comp_credits: {
        Args: { p_grant_id: string; p_staff: string };
        Returns: { status: "ok" | "not_found" | "ended"; taken_back?: number };
      };
      ops_sign_out_everywhere: { Args: { p_user_id: string }; Returns: number };
      /** Whether staff own the team (migration 00108). */
      team_is_staff_owned: { Args: { p_team_id: string }; Returns: boolean };
      ops_account_sessions: {
        Args: { p_user_id: string };
        Returns: { count: number; last_active: string | null };
      };
      ops_network_block_add: {
        Args: {
          p_network: string;
          p_surfaces: NetworkBlockSurface[];
          p_reason: string;
          p_expires_at: string | null;
          p_staff: string;
        };
        Returns: Database["public"]["Tables"]["network_blocks"]["Row"];
      };
      network_block_hits_add: {
        Args: { p_hits: Json };
        Returns: undefined;
      };
      reserve_billing_checkout: {
        Args: {
          p_user_id: string | null;
          p_team_id: string | null;
          p_created_by: string;
          p_key_id: string | null;
          p_agent_id: string | null;
          p_kind: BillingCheckoutKind;
          p_item: Json;
          p_origin: string;
          p_network: string | null;
          p_country: string | null;
        };
        Returns: string;
      };
      tunnel_open_share: {
        Args: {
          p_user_id: string;
          p_kind: "share" | "live";
          p_name: string | null;
          p_endpoint_id: string | null;
          p_slots: number;
          p_session_minutes: number | null;
          p_free: boolean;
          p_client: string;
          p_key_id: string | null;
          p_instance: string | null;
          p_client_address: string | null;
          p_password_hash: string | null;
          p_password_version: string | null;
          p_agent_registration_id?: string | null;
          p_notice?: boolean;
          p_final_endings?: string[] | null;
        };
        Returns: Json;
      };
      tunnel_end_unheld: {
        Args: { p_held: string[]; p_min_age_seconds?: number };
        Returns: { id: string }[];
      };
      tunnel_move_name_to_team: {
        Args: { p_user_id: string; p_team_id: string; p_name: string };
        Returns: "ok" | "team_limit" | "gone";
      };
      tunnel_runs_without_access: {
        Args: Record<string, never>;
        Returns: { id: string; reason: string }[];
      };
      tunnel_end_shares: {
        Args: { p_ids: string[]; p_reason: string };
        Returns: {
          id: string;
          user_id: string;
          kind: "share" | "live";
          name: string | null;
          endpoint_id: string | null;
        }[];
      };
      tunnel_close_all_open: {
        Args: { p_reason: string };
        Returns: number;
      };
      tunnel_apply_usage_batch: {
        Args: { p_batch_id: string; p_usage: Json; p_month: string };
        Returns: boolean;
      };
      tunnel_reserve_name: {
        Args: { p_user_id: string; p_team_id: string | null; p_name: string; p_limit: number };
        Returns: "ok" | "limit" | "team_limit" | "taken";
      };
      /** Written by the receiver after a live relay (migration 00092). */
      record_live_response: {
        Args: {
          p_request_id: string;
          p_status: number;
          p_headers: Json;
          p_body: string;
          p_body_truncated: boolean;
          p_ms: number;
          p_body_encoding?: "utf8" | "base64";
          p_outcome?: "answered" | "offline" | "timeout" | "unreachable" | "busy" | "refused";
        };
        Returns: boolean;
      };
      is_staff: {
        Args: { p_user_id: string };
        Returns: boolean;
      };
      support_create_ticket: {
        Args: {
          p_user_id: string;
          p_site: string;
          p_category: string;
          p_subject: string;
          p_body: string;
          p_blocking: boolean;
          p_endpoint_id: string | null;
          p_notify: boolean;
          p_grant: boolean;
          p_context: Json;
        };
        Returns: { ticket_id: string; ticket_number: number; message_id: string }[];
      };
      support_post_message: {
        Args: {
          p_ticket_id: string;
          p_author: "user" | "staff";
          p_author_id: string;
          p_kind: "message" | "note";
          p_body: string;
          p_close?: boolean;
        };
        Returns: {
          message_id: string | null;
          status: "open" | "closed";
          waiting_on: "support" | "user";
        }[];
      };
      support_close_ticket: {
        Args: { p_ticket_id: string; p_by: "user" | "staff" | "auto"; p_actor_id: string | null };
        Returns: boolean;
      };
      support_set_access: {
        Args: { p_ticket_id: string; p_user_id: string; p_granted: boolean };
        Returns: boolean;
      };
      // Staff actions on abuse (migration 00114).
      ops_set_endpoint_disabled: {
        Args: {
          p_endpoint_id: string;
          p_disabled: boolean;
          p_reason?: "abuse" | "staff" | "suspended";
        };
        Returns: boolean;
      };
      ops_set_account_suspended: {
        Args: { p_user_id: string; p_suspended: boolean };
        Returns: {
          status: "ok" | "unchanged" | "not_found" | "staff";
          endpoints?: number;
          /** Suspending: the moment it was made (migration 00116). */
          suspended_through?: string | null;
        };
      };
      ops_act_on_report: {
        Args: {
          p_report_id: string;
          p_action: "turn_off" | "suspend" | "delete";
          p_staff_id?: string | null;
          p_reason?: string | null;
        };
        Returns: {
          status:
            "ok" | "not_found" | "not_open" | "no_endpoint" | "no_account" | "unchanged" | "staff";
          endpoints?: number;
          /** The log row written with turning off or suspending. */
          log_id?: number | null;
          suspended_through?: string | null;
        };
      };
      /** A report's turn-on with its log row, in one transaction (migration 00121). */
      ops_turn_on_for_report: {
        Args: { p_report_id: string; p_staff_id: string; p_reason?: string | null };
        Returns: {
          status: "ok" | "not_found" | "no_endpoint" | "unchanged";
          log_id?: number;
          held_by_suspension?: boolean;
          disabled_reason?: string | null;
          deleting?: boolean;
        };
      };
      /** Closes reports nobody decided in p_days days (migration 00115). */
      abuse_reports_close_stale: {
        Args: { p_days?: number; p_limit?: number };
        Returns: Database["public"]["Tables"]["abuse_reports"]["Row"][];
      };
      ops_resolve_endpoint_report: {
        Args: {
          p_report_id: string;
          p_staff_id: string;
          p_outcome: "removed" | "kept";
          p_note: string;
        };
        /** endpoint_on: removed refused while the endpoint is on and the report took no action (00121). */
        Returns: "ok" | "not_found" | "not_open" | "action_stands" | "endpoint_on";
      };
      ops_keep_evidence: {
        Args: { p_report_id: string; p_request_ids: string[]; p_staff_id: string };
        Returns: number;
      };
      ops_keep_endpoint_evidence: {
        Args: { p_report_id: string; p_staff_id: string; p_limit?: number };
        Returns: number;
      };
      support_claim_notifications: {
        Args: { p_limit: number };
        Returns: Database["public"]["Tables"]["support_notifications"]["Row"][];
      };
      ops_rollup_day: {
        Args: { p_day: string; p_snapshot?: boolean };
        Returns: undefined;
      };
      ops_today: {
        Args: Record<string, never>;
        Returns: { signups: number; captured: number; active_accounts: number }[];
      };
      ops_excluded_users: {
        Args: Record<string, never>;
        Returns: { user_id: string }[];
      };
      ops_paid_now: {
        Args: Record<string, never>;
        Returns: { account: string }[];
      };
      ops_take_snapshot: {
        Args: Record<string, never>;
        Returns: string;
      };
      ops_last_24h: {
        Args: Record<string, never>;
        Returns: {
          snapshot_at: string | null;
          signups: number;
          cohort_signups: number;
          cohort_activated: number;
          active_accounts: number | null;
          captured: number | null;
          quota_rejected: number | null;
          paid_accounts: number;
          new_paid: number | null;
          lost_paid: number | null;
        }[];
      };
      analytics_daily_accounts: {
        Args: { p_day: string };
        Returns: Json;
      };
      // Adds counted API reads per account, day and client (migration 00089).
      analytics_add_api_reads: {
        Args: { p_rows: Json };
        Returns: undefined;
      };
      analytics_add_counts: {
        Args: { p_rows: Json };
        Returns: undefined;
      };
      analytics_site_daily: {
        Args: { p_day: string };
        Returns: Json;
      };
      append_endpoint_layout: {
        Args: { p_endpoint_id: string; p_layout: Json; p_expected_count: number };
        Returns: boolean;
      };
      inbound_domains_allowed: {
        Args: { p_user_id: string | null; p_team_id: string | null };
        Returns: number;
      };
      resolve_inbound_recipient: {
        Args: { p_domain: string; p_local: string };
        Returns: Json;
      };
      set_inbound_domain_routes: {
        Args: { p_domain_id: string; p_catch_all: string | null; p_routes: Json };
        Returns: undefined;
      };
      inbound_domain_has_accounts: {
        Args: { p_domain: string };
        Returns: boolean;
      };
      claim_alert_notices: {
        Args: { p_limit?: number };
        Returns: Database["public"]["Tables"]["alert_events"]["Row"][];
      };
      parsed_pages_available: {
        Args: { p_user_id: string | null; p_team_id: string | null };
        Returns: number;
      };
      parsed_pages_balance: {
        Args: { p_user_id: string | null; p_team_id: string | null };
        Returns: {
          window_start: string;
          allowance: number;
          used: number;
          credits: number;
          overage_left: number;
        }[];
      };
      take_parsed_pages: {
        Args: { p_user_id: string | null; p_team_id: string | null; p_pages: number };
        Returns: Json;
      };
      claim_request_parses: {
        Args: { p_limit?: number; p_lease_seconds?: number };
        Returns: { request_id: string; endpoint_id: string; attempts: number; claim: string }[];
      };
      charge_parsed_file: {
        Args: {
          p_request_id: string;
          p_index: number;
          p_user_id: string | null;
          p_team_id: string | null;
          p_pages: number;
        };
        Returns: Json;
      };
      complete_request_parse: {
        Args: {
          p_request_id: string;
          p_claim: string;
          p_status: "done" | "failed";
          p_result: Json;
          p_pages: number;
          p_error?: string | null;
        };
        Returns: number | null;
      };
      redo_request_parse: {
        Args: { p_request_id: string; p_deliver: boolean };
        Returns: boolean;
      };
      claim_destination_deliveries: {
        Args: { p_destination_id: string; p_limit?: number; p_lease_seconds?: number };
        Returns: {
          delivery_id: string;
          request_id: string;
          attempt: number;
          kind: "email" | "http";
          queued_at: string;
          bypass_filter: boolean;
        }[];
      };
      claim_drop_batch: {
        Args: { p_destination_id: string; p_limit?: number; p_lease_seconds?: number };
        Returns: {
          delivery_id: string;
          request_id: string;
          attempt: number;
          kind: "email" | "http";
          queued_at: string;
          bypass_filter: boolean;
        }[];
      };
      file_drops_allowed: {
        Args: { p_endpoint_id: string };
        Returns: boolean;
      };
      record_drop_deliveries: {
        Args: {
          p_delivery_ids: string[];
          p_attempts: number[];
          p_duration_ms: number;
          p_response_excerpt: string;
          p_target: string | null;
        };
        Returns: undefined;
      };
      ai_assists_left: {
        Args: { p_endpoint_id: string };
        Returns: Json;
      };
      ai_assists_left_for_user: {
        Args: { p_user_id: string };
        Returns: Json;
      };
      agent_budget_state: {
        Args: { p_user_id: string | null; p_team_id: string | null };
        Returns: Json;
      };
      agent_budget_decrease_check: {
        Args: { p_user_id: string | null; p_team_id: string | null; p_seats: number | null };
        Returns: string | null;
      };
      set_agent_budget: {
        Args: {
          p_user_id: string | null;
          p_team_id: string | null;
          p_cents: number;
          p_only_lower: boolean;
          p_expected?: number | null;
          p_approval?: string | null;
        };
        Returns: Json;
      };
      agent_budget_counted_cents: {
        Args: { p_user_id: string | null; p_team_id: string | null; p_except: string | null };
        Returns: number;
      };
      deny_agent_budget_raises: {
        Args: { p_user_id: string | null; p_team_id: string | null };
        Returns: number;
      };
      decide_approval: {
        Args: { p_id: string; p_from: string; p_status: string; p_ttl_seconds: number };
        Returns: boolean;
      };
      take_agent_budget: {
        Args: {
          p_user_id: string | null;
          p_team_id: string | null;
          p_idempotency_key: string;
          p_cents: number;
          p_key_id: string | null;
          p_agent_registration_id: string | null;
          p_change: Json;
          p_description: string;
          p_subscription_id: string | null;
          p_target: Json;
          p_period_end: string | null;
          p_facts: Json;
          p_id?: string | null;
        };
        Returns: Json;
      };
      retire_agent_budget_key: {
        Args: { p_id: string };
        Returns: boolean;
      };
      claim_agent_budget_email: {
        Args: { p_id: string; p_kind: string };
        Returns: boolean;
      };
      finish_agent_budget_email: {
        Args: { p_id: string; p_kind: string; p_result: "sent" | "undeliverable" | "failed" };
        Returns: undefined;
      };
      pending_agent_budget_emails: {
        Args: { p_limit: number };
        Returns: { spend_id: string; kind: "spent" | "unknown" }[];
      };
      record_agent_budget_reduction: {
        Args: {
          p_user_id: string | null;
          p_team_id: string | null;
          p_key_id: string | null;
          p_description: string;
          p_renewal_cents: number | null;
          p_agent_registration_id?: string | null;
        };
        Returns: string;
      };
      claim_agent_budget_reduction_notice: {
        Args: { p_user_id: string | null; p_team_id: string | null };
        Returns: Json;
      };
      finish_agent_budget_reduction_notice: {
        Args: { p_claim: string; p_result: "sent" | "undeliverable" | "failed" };
        Returns: undefined;
      };
      pending_agent_budget_reduction_notices: {
        Args: { p_limit: number };
        Returns: { user_id: string | null; team_id: string | null }[];
      };
      claim_agent_budget_retry: {
        Args: { p_id: string; p_cents: number | null };
        Returns: Json | null;
      };
      bury_lost_agent_budget_take: {
        Args: { p_id: string; p_user_id: string | null; p_team_id: string | null };
        Returns: string | null;
      };
      settle_agent_budget_spend: {
        Args: { p_id: string; p_status: string; p_outcome: Json | null };
        Returns: string;
      };
      settle_agent_budget_from_subscription: {
        Args: { p_subscription_id: string; p_seats: number | null; p_product_id: string | null };
        Returns: Json;
      };
      raise_agent_budget_from_order: {
        Args: {
          p_subscription_id: string;
          p_order_id: string;
          p_net_cents: number;
          p_ordered_at: string;
          p_product_id: string | null;
          p_seats: number | null;
          p_paid_at?: string | null;
        };
        Returns: Json;
      };
      zero_agent_budgets_for_user: {
        Args: { p_user_id: string };
        Returns: Json;
      };
      take_ai_assist: {
        Args: { p_endpoint_id: string; p_actor_id: string; p_kind: string };
        Returns: Json;
      };
      finish_ai_assist: {
        Args: { p_id: string; p_outcome: string };
        Returns: undefined;
      };
      pin_drop_host_key: {
        Args: {
          p_destination_id: string;
          p_host: string;
          p_port: number;
          p_username: string;
          p_host_key: string;
        };
        Returns: boolean;
      };
      claim_alert_checks: {
        Args: { p_limit?: number; p_lease_seconds?: number };
        Returns: Database["public"]["Tables"]["endpoint_alerts"]["Row"][];
      };
      claim_storage_deletions: {
        Args: { p_limit?: number; p_lease_seconds?: number };
        Returns: { id: number; prefix: string; attempts: number }[];
      };
      complete_storage_deletions: {
        Args: { p_ids: number[] };
        Returns: number;
      };
      cleanup_expired_requests: {
        Args: { p_batch?: number; p_max_rows?: number };
        Returns: number;
      };
      cleanup_delivered_requests: {
        Args: { p_limit?: number };
        Returns: number;
      };
      account_retention_days: {
        Args: { p_user_id: string | null; p_team_id: string | null };
        Returns: number;
      };
      start_agent_claim_attempt: {
        Args: {
          p_claim_token_hash: string;
          p_attempt_token_hash: string;
          p_user_code_hash: string;
          p_login_hint: string | null;
          p_attempt_seconds: number;
          p_max_attempts: number;
        };
        Returns: Json;
      };
      complete_agent_claim: {
        Args: {
          p_attempt_token_hash: string;
          p_user_code_hash: string;
          p_user_id: string;
          p_user_email: string;
          p_max_agents: number;
          p_max_failures: number;
          p_max_adopt?: number | null;
        };
        Returns: Json;
      };
      deny_agent_claim_attempt: {
        Args: { p_attempt_token_hash: string; p_user_email: string };
        Returns: Json;
      };
      revoke_agent_registration: {
        Args: { p_id: string; p_user_id: string };
        Returns: boolean;
      };
      redeem_oauth_code: {
        Args: {
          p_code_hash: string;
          p_client_id: string;
          p_redirect_uri: string;
          p_code_challenge: string;
          p_refresh_hash: string;
          p_expires_at: string;
          p_max_agents: number;
        };
        Returns: Json;
      };
      rotate_oauth_refresh: {
        Args: {
          p_refresh_hash: string;
          p_client_id: string;
          p_new_hash: string;
          p_expires_at: string;
          p_grace_seconds: number;
        };
        Returns: Json;
      };
      revoke_oauth_refresh: {
        Args: { p_refresh_hash: string };
        Returns: string | null;
      };
      cleanup_oauth: {
        Args: Record<PropertyKey, never>;
        Returns: undefined;
      };
      link_agent_idjag_identity: {
        Args: {
          p_iss: string;
          p_sub: string;
          p_login_hint: string;
          p_jit_user_id: string | null;
          p_claim_token_hash: string;
          p_attempt_token_hash: string;
          p_user_code_hash: string;
          p_lifetime_seconds: number;
          p_attempt_seconds: number;
          p_max_attempts: number;
          p_max_pending: number;
        };
        Returns: Json;
      };
      link_team_idjag_identity: {
        Args: {
          p_iss: string;
          p_sub: string;
          p_email: string;
          p_client_id: string;
          p_client_name: string;
          p_claim_token_hash: string;
          p_attempt_token_hash: string;
          p_user_code_hash: string;
          p_lifetime_seconds: number;
          p_attempt_seconds: number;
          p_max_attempts: number;
          p_max_pending: number;
          p_max_agents: number;
        };
        Returns: Json;
      };
      open_team_idjag_connect_window: {
        Args: { p_team_id: string; p_issuer_id: string; p_user_id: string; p_seconds: number };
        Returns: Json;
      };
      disconnect_team_idjag_member: {
        Args: { p_team_id: string; p_issuer_id: string; p_user_id: string };
        Returns: Json;
      };
      expire_team_idjag_connect_windows: {
        Args: Record<string, never>;
        Returns: number;
      };
      add_team_idjag_issuer: {
        Args: {
          p_team_id: string;
          p_user_id: string;
          p_issuer: string;
          p_client_ids: string[];
          p_max: number;
        };
        Returns: Json;
      };
      remove_team_idjag_issuer: {
        Args: { p_team_id: string; p_user_id: string; p_issuer_id: string };
        Returns: Json;
      };
      revoke_team_idjag_delegations: {
        Args: {
          p_trust_ids: string[];
          p_user_id: string | null;
          p_team_id: string | null;
          p_source: string;
          p_rehome: boolean;
        };
        Returns: string[];
      };
      insert_agent_access_token: {
        Args: {
          p_registration_id: string;
          p_user_id: string | null;
          p_key_hash: string;
          p_key_prefix: string;
          p_name: string;
          p_expires_at: string;
          p_scopes: string[];
        };
        Returns: boolean;
      };
      revoke_agent_delegation: {
        Args: { p_iss: string; p_sub: string };
        Returns: string[];
      };
      create_sandbox_endpoint: {
        Args: {
          p_registration_id: string;
          p_slug: string;
          p_max_endpoints: number;
          p_pool_size: number;
        };
        Returns: Json;
      };
      claim_email_deliveries: {
        Args: {
          p_limit?: number;
          p_per_endpoint?: number;
          p_lease_seconds?: number;
          /** Claim every delivery (the destinations' worker); without it, only what the 00058 worker can send. */
          p_all?: boolean;
        };
        Returns: Array<{
          delivery_id: string;
          request_id: string;
          endpoint_id: string;
          attempt: number;
          kind: "http" | "email";
          /** When the delivery was queued; retries stop after the endpoint's window. */
          queued_at: string;
          forward_url: string | null;
          /** base64 of the AES-GCM ciphertext (see lib/crypto.ts). */
          forward_secret_encrypted: string | null;
          forward_format: DestinationFormat | null;
          /** base64 of the AES-GCM ciphertext of the owner's headers. */
          forward_headers_encrypted: string | null;
          forward_append_path: boolean;
          forward_retry_seconds: number;
          forward_sent_field: string | null;
          show_email_extracts: boolean;
          endpoint_slug: string;
          endpoint_name: string | null;
          destination_id: string;
          destination_name: string | null;
          destination_filter: Json | null;
          body_template: Json | null;
          message_template: string | null;
          /** The endpoint's signature check, when one is set (a filter on it waits for the result). */
          signing_provider: string | null;
          /** Sent whatever the filter says (a redelivery asked for by hand). */
          bypass_filter: boolean;
          /** At most one delivery every this many seconds (0: no limit). */
          throttle_seconds: number;
          /** The endpoint's named email fields (migration 00064). */
          email_fields: Json;
          /** base64 of the AES-GCM ciphertext of the owner's Mailgun signing key. */
          mailgun_key_encrypted: string | null;
          attachments: DestinationAttachments;
          destination_config: Json | null;
        }>;
      };
      queue_email_redelivery: {
        Args: { p_request_id: string; p_endpoint_id: string };
        Returns: string | null;
      };
      queue_destination_delivery: {
        Args: {
          p_request_id: string;
          p_endpoint_id: string;
          p_destination_id: string;
          p_kind: "http" | "email";
          p_max_pending?: number;
          p_capture?: boolean;
          p_bypass_filter?: boolean;
        };
        Returns: string | null;
      };
      queue_destination_redelivery: {
        Args: { p_request_id: string; p_destination_id: string };
        Returns: string | null;
      };
      skip_email_delivery: {
        Args: { p_delivery_id: string; p_attempt: number; p_reason: string };
        Returns: undefined;
      };
      take_destination_slot: {
        Args: { p_destination_id: string };
        Returns: boolean;
      };
      detach_destination_log: {
        Args: { p_destination_id: string; p_limit?: number };
        Returns: number;
      };
      destination_summaries: {
        Args: { p_endpoint_id: string; p_since: string };
        Returns: Array<{
          destination_id: string;
          delivered_recent: number;
          failed_recent: number;
          skipped_recent: number;
          pending: number;
        }>;
      };
      record_email_delivery_attempt: {
        Args: {
          p_delivery_id: string;
          /** The try the caller claimed; a result for an older claim is dropped. */
          p_attempt: number;
          p_succeeded: boolean;
          p_status: number | null;
          p_duration_ms: number;
          p_error: string | null;
          p_response_excerpt: string | null;
          p_retry_in_seconds: number | null;
          p_format?: DestinationFormat | null;
          p_target?: string | null;
          p_sender_at?: string | null;
          p_sender_source?: string | null;
        };
        Returns: undefined;
      };
      release_email_delivery: {
        Args: { p_delivery_id: string; p_attempt: number; p_delay_ms: number };
        Returns: undefined;
      };
      queue_failed_redeliveries: {
        Args: { p_endpoint_id: string; p_max_pending?: number; p_destination_id?: string | null };
        Returns: number;
      };
      delivery_summary_for_destination: {
        Args: { p_endpoint_id: string; p_destination_id: string; p_since: string };
        Returns: Array<{
          delivered_recent: number;
          failed_recent: number;
          pending: number;
          failed: number;
          total: number;
        }>;
      };
      delivery_summary: {
        Args: { p_endpoint_id: string; p_since: string };
        Returns: Array<{
          delivered_recent: number;
          failed_recent: number;
          pending: number;
          failed: number;
          total: number;
        }>;
      };
      create_team_with_owner: {
        Args: {
          p_user_id: string;
          p_name: string;
        };
        Returns: Json;
      };
      accept_team_invite: {
        Args: {
          p_user_id: string;
          p_invite_id: string;
          p_seat_id?: string | null;
        };
        Returns: Json;
      };
      apply_capacity_subscription: {
        Args: {
          p_user_id: string | null;
          p_team_id: string | null;
          p_kind: "blocks" | "overage" | "page_blocks" | "page_overage" | "domain_blocks";
          p_subscription_id: string;
          p_status: "active" | "canceled" | "past_due" | null;
          p_units: number;
          p_pending_units: number | null;
          p_cancel_at_period_end: boolean;
          p_period_start: string | null;
          p_period_end: string | null;
        };
        Returns: Json;
      };
      grant_capacity_purchase: {
        Args: {
          p_order_id: string;
          p_user_id: string | null;
          p_team_id: string | null;
          p_kind:
            | "credits"
            | "block_increase"
            | "page_credits"
            | "page_block_increase"
            | "domain_increase";
          p_units: number;
          p_amount: number | null;
        };
        Returns: Json;
      };
      refund_capacity_purchase: {
        Args: {
          p_order_id: string;
        };
        Returns: Json;
      };
      sync_capacity_account: {
        Args: {
          p_user_id: string | null;
          p_team_id: string | null;
        };
        Returns: undefined;
      };
      claim_polar_refunds: {
        Args: {
          p_limit: number;
          p_lease_seconds: number;
        };
        Returns: Database["public"]["Tables"]["polar_refunds"]["Row"][];
      };
      approve_polar_refund: {
        Args: { p_id: string };
        Returns: boolean;
      };
      dismiss_polar_refund: {
        Args: { p_id: string };
        Returns: boolean;
      };
      claim_overage_reports: {
        Args: {
          p_limit?: number;
          p_lease_seconds?: number;
        };
        Returns: {
          account_kind: "user" | "team";
          account_id: string;
          polar_customer_id: string;
          from_total: number;
          to_total: number;
          /** Names the claim (migration 00118): set_aside_overage_report() takes it back. */
          lease: string;
        }[];
      };
      complete_overage_report: {
        Args: {
          p_account_kind: "user" | "team";
          p_account_id: string;
          p_to_total: number;
        };
        Returns: undefined;
      };
      claim_page_overage_reports: {
        Args: {
          p_limit?: number;
          p_lease_seconds?: number;
        };
        Returns: {
          account_kind: "user" | "team";
          account_id: string;
          polar_customer_id: string;
          from_total: number;
          to_total: number;
          /** Names the claim (migration 00118): set_aside_overage_report() takes it back. */
          lease: string;
        }[];
      };
      complete_page_overage_report: {
        Args: {
          p_account_kind: "user" | "team";
          p_account_id: string;
          p_to_total: number;
        };
        Returns: undefined;
      };
      set_aside_overage_report: {
        Args: {
          p_resource: "requests" | "pages";
          p_account_kind: "user" | "team";
          p_account_id: string;
          p_to_total: number;
          p_amount: number;
          p_event_id: string;
          p_lease: string;
        };
        Returns: boolean;
      };
      update_team_seats: {
        Args: {
          p_team_id: string;
          p_seats: number;
        };
        Returns: Json;
      };
      schedule_team_seat_reduction: {
        Args: {
          p_team_id: string;
          p_seats: number;
        };
        Returns: Json;
      };
      claim_device_code: {
        Args: {
          p_device_code: string;
          p_key_hash: string;
          p_key_prefix: string;
          p_key_name: string;
          p_key_expires_at: string;
          p_max_keys: number;
        };
        Returns: Json;
      };
      search_requests_page: {
        Args: {
          p_user_id: string;
          p_plan?: "free" | "pro" | "business" | null;
          p_slug?: string | null;
          p_method?: string | null;
          p_q?: string | null;
          p_from_ms?: number | null;
          p_to_ms?: number | null;
          p_limit?: number;
          p_offset?: number;
          p_order?: string;
          p_kind?: string | null;
          p_cursor?: string | null;
          p_budget_ms?: number;
          p_count?: boolean;
          p_cancel?: string | null;
        };
        Returns: Json;
      };
      cancel_request_search: {
        Args: { p_token: string };
        Returns: undefined;
      };
      claim_billing_change_lock: {
        Args: { p_account_key: string; p_holder: string; p_seconds: number };
        Returns: boolean;
      };
      extend_billing_change_lock: {
        Args: { p_account_key: string; p_holder: string; p_seconds: number };
        Returns: boolean;
      };
      release_billing_change_lock: {
        Args: { p_account_key: string; p_holder: string };
        Returns: undefined;
      };
      claim_quota_exhausted_users: {
        Args: { p_limit?: number };
        Returns: Array<{
          id: string;
          email: string;
          plan: string;
          request_limit: number;
          block_requests: number;
          period_end: string;
          cancel_at_period_end: boolean;
          overage_active: boolean;
          team_billed_endpoints: number;
        }>;
      };
      mark_quota_email_sent: {
        Args: { p_user_id: string };
        Returns: undefined;
      };
      claim_welcome_email_users: {
        Args: { p_limit?: number };
        Returns: Array<{ id: string; email: string; home_site: string }>;
      };
      mark_welcome_email_sent: {
        Args: { p_user_id: string };
        Returns: boolean;
      };
      cleanup_expired_request_shares: {
        Args: Record<string, never>;
        Returns: number;
      };
      count_team_billed_endpoints: {
        Args: { p_user_id: string };
        Returns: number;
      };
      get_quota_rejections: {
        Args: { p_user_id: string; p_limit?: number };
        Returns: Array<{
          slug: string;
          quota_rejected: number;
          total_rejected: number;
          endpoint_count: number;
        }>;
      };
      signup_email_refusal: {
        Args: { p_email: string };
        Returns: "banned" | "blocked_domain" | null;
      };
      moderation_normalize_email: {
        Args: { p_email: string };
        Returns: string;
      };
      ops_moderate_account: {
        Args: {
          p_user_id: string;
          p_action: "suspend" | "timeout" | "ban" | "lift";
          p_until: string | null;
          p_category: string | null;
          p_reason: string | null;
          p_staff_id: string | null;
          p_report_id?: string | null;
          /** With a ban: the account's deletion starts, and lifts wait for it. */
          p_delete?: boolean;
        };
        Returns: {
          status:
            | "ok"
            | "unchanged"
            | "not_found"
            | "staff"
            | "banned"
            | "deleting"
            | "not_suspended"
            | "not_from_report"
            | "invalid_until";
          endpoints?: number;
          suspended?: boolean;
          /** When this call started the suspension, the moment it was made. */
          suspended_through?: string | null;
          was_until?: string | null;
          until?: string | null;
          /** A lift: the category of what it lifted. */
          was_category?: string | null;
          logged?: string;
          log_id?: number;
        };
      };
      ops_end_account_deleting: {
        Args: { p_user_id: string };
        Returns: undefined;
      };
      ops_find_bans: {
        Args: { p_email: string };
        Returns: string[];
      };
      ops_child_abuse_hold: {
        Args: { p_user_id: string; p_endpoint_id?: string | null };
        Returns: boolean;
      };
      ops_begin_endpoint_delete: {
        Args: {
          p_endpoint_id: string;
          p_reason: "abuse" | "staff";
          /** A staff delete's category, reason and staff member (migration 00121). */
          p_category?: string | null;
          p_note?: string | null;
          p_staff_id?: string | null;
        };
        Returns: {
          status: "ok" | "gone" | "busy";
          turned_off?: boolean;
          evidence_report_id?: string | null;
          /** This try, which finishing or failing it names (migration 00121). */
          attempt?: string;
        };
      };
      /** Deletes an endpoint whose delete is under way, logging a staff delete with it (00121). */
      ops_finish_endpoint_delete: {
        Args: { p_endpoint_id: string; p_attempt: string; p_report_id?: string | null };
        Returns: { status: "deleted" | "gone" | "stopped"; log_id: number | null };
      };
      /** Deletes a batch of a delete's requests while its try runs; -1 once it stopped (00121). */
      ops_delete_endpoint_requests: {
        Args: { p_endpoint_id: string; p_attempt: string; p_limit?: number };
        Returns: number;
      };
      ops_fail_endpoint_delete: {
        Args: { p_endpoint_id: string; p_attempt: string };
        Returns: undefined;
      };
      ops_start_timeout_notice: {
        Args: { p_id: number; p_claimed_until: string };
        Returns: "ok" | "suspended" | "held" | "gone" | "lost";
      };
      ops_lift_ban: {
        Args: { p_ban_id: string; p_reason: string | null; p_staff_id: string | null };
        Returns: boolean;
      };
      ops_moderate_endpoint: {
        Args: {
          p_endpoint_id: string;
          p_off: boolean;
          p_category: string | null;
          p_reason: string | null;
          p_staff_id: string | null;
        };
        /** The log row's id when it changed, else null. */
        Returns: number | null;
      };
      ops_end_timeouts: {
        Args: { p_limit?: number };
        Returns: string[];
      };
      ops_claim_timeout_notices: {
        /** p_user_ids only for tests: claims those accounts' notices only (00121). */
        Args: { p_limit?: number; p_claim_seconds?: number; p_user_ids?: string[] | null };
        Returns: Array<{
          id: number;
          user_id: string | null;
          category: string | null;
          sending_at: string | null;
          /** The claim's end, named in every write made under it. */
          claimed_until: string;
        }>;
      };
      ops_moderation_current: {
        Args: { p_user_ids: string[]; p_endpoint_ids: string[] };
        Returns: Array<{
          user_id: string | null;
          endpoint_id: string | null;
          log_id: number | null;
          report_id: string | null;
          endpoints_off: number | null;
        }>;
      };
      ops_moderation_mismatches: {
        Args: { p_user_id?: string | null };
        Returns: Array<{
          user_id: string;
          email: string;
          kind: "banned_not_suspended" | "suspended_not_banned" | "ban_end_differs";
          banned_until: string | null;
          suspended_at: string | null;
          suspended_until: string | null;
        }>;
      };
      ops_auth_banned_until: {
        Args: { p_user_id: string };
        Returns: string | null;
      };
      moderation_log_cleanup: {
        Args: { p_limit?: number };
        Returns: number;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
}
