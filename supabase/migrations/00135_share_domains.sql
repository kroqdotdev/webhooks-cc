-- ============================================================================
-- 00135: a customer's own domain on a reserved preview name
-- ============================================================================
-- `whk names domain acme preview.example.com` shows the previews under acme at
-- that address too. The web app sets it only once the domain's CNAME names the
-- account (lib/tunnels/domains.ts), so a domain is on one name at a time and
-- whoever controls its DNS now can move it to theirs.
--
-- Additive and re-runnable; the web app before it ignores the column.
-- ============================================================================

alter table public.tunnel_names add column if not exists domain text;
create unique index if not exists tunnel_names_domain on public.tunnel_names (domain);
