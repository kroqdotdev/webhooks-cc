use anyhow::Result;
use serde_json::{Value, json};

use crate::api::ApiClient;
use crate::cli::account::{ApprovalOptions, ask};
use crate::cli::confirm::confirm;
use crate::cli::output::{
    Cell, bold, dim, green, header_row, red, sanitize, sanitize_line, table_lines,
};
use crate::error::CliError;
use crate::types::{Team, TeamInvite, TeamMember};
use crate::util::format::format_timestamp;

/// Picks one team out of the caller's teams by id (exact) or by name
/// (case-insensitive). A name shared by several teams is an error rather than
/// a guess, because sharing an endpoint with the wrong team moves its billing.
pub fn resolve_team<'a>(teams: &'a [Team], needle: &str) -> Result<&'a Team> {
    let needle = needle.trim();
    if needle.is_empty() {
        return Err(CliError::Usage(
            "team is required (a team id or name; see `whk teams list`)".into(),
        )
        .into());
    }

    if let Some(team) = teams.iter().find(|t| t.id == needle) {
        return Ok(team);
    }

    let lowered = needle.to_lowercase();
    let by_name: Vec<&Team> = teams
        .iter()
        .filter(|t| t.name.to_lowercase() == lowered)
        .collect();

    match by_name.as_slice() {
        [team] => Ok(team),
        [] => Err(CliError::NotFound(format!(
            "no team named or with id {needle:?}; run `whk teams list` to see your teams"
        ))
        .into()),
        many => Err(CliError::Usage(format!(
            "{} teams are named {needle:?}; pass the id instead ({})",
            many.len(),
            many.iter()
                .map(|t| t.id.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ))
        .into()),
    }
}

pub async fn find_team(client: &ApiClient, needle: &str) -> Result<Team> {
    let teams = client.list_teams().await?;
    resolve_team(&teams, needle).cloned()
}

fn status_label(team: &Team) -> String {
    if team.suspended {
        return "suspended".to_string();
    }
    let status = team.subscription_status.as_deref().unwrap_or("active");
    if team.cancel_at_period_end {
        format!("{status} (ends at period end)")
    } else {
        status.to_string()
    }
}

pub fn print_team_table(teams: &[Team]) {
    let mut rows = vec![header_row(
        &[
            "NAME", "ROLE", "SEATS", "MEMBERS", "REQUESTS", "STATUS", "ID",
        ],
        &[],
    )];
    for team in teams {
        let requests = if team.suspended {
            "-".to_string()
        } else {
            format!("{}/{}", team.requests_used, team.request_limit)
        };
        rows.push(vec![
            (sanitize_line(&team.name), Cell::Bold),
            (sanitize_line(&team.role), Cell::Plain),
            (team.seats.to_string(), Cell::Plain),
            (team.member_count.to_string(), Cell::Plain),
            (requests, Cell::Plain),
            (status_label(team), Cell::Plain),
            (team.id.clone(), Cell::Dim),
        ]);
    }
    for line in table_lines("  ", &rows) {
        crate::outln!("{line}");
    }
}

fn print_invite_table(invites: &[TeamInvite], show_team: bool) {
    let first = if show_team { "TEAM" } else { "EMAIL" };
    let mut rows = vec![header_row(&[first, "FROM", "SENT", "INVITE ID"], &[])];
    for invite in invites {
        let sent = invite
            .created_at
            .map(format_timestamp)
            .unwrap_or_else(|| "-".to_string());
        let lead = if show_team {
            (sanitize_line(&invite.team_name), Cell::Bold)
        } else {
            (sanitize_line(&invite.invited_email), Cell::Plain)
        };
        rows.push(vec![
            lead,
            (sanitize_line(&invite.inviter_email), Cell::Plain),
            (sent, Cell::Plain),
            (invite.id.clone(), Cell::Dim),
        ]);
    }
    for line in table_lines("  ", &rows) {
        crate::outln!("{line}");
    }
}

pub async fn list(client: &ApiClient, json: bool) -> Result<()> {
    let teams = client.list_teams().await?;

    if json {
        crate::outln!("{}", serde_json::to_string_pretty(&teams.json())?);
        return Ok(());
    }

    if teams.is_empty() {
        crate::outln!(
            "  No teams. Create one at {}",
            bold("https://webhooks.cc/teams")
        );
        return Ok(());
    }

    print_team_table(&teams);
    Ok(())
}

pub async fn members(client: &ApiClient, team: &str, json: bool) -> Result<()> {
    let team = find_team(client, team).await?;
    let result = client.list_team_members(&team.id).await?;

    if json {
        crate::outln!("{}", serde_json::to_string_pretty(&result.json())?);
        return Ok(());
    }

    crate::outln!("{} ({})", bold(&sanitize(&team.name)), status_label(&team));
    let mut rows = vec![header_row(&["EMAIL", "NAME", "ROLE", "JOINED"], &[])];
    for member in &result.members {
        let joined = member
            .joined_at
            .map(format_timestamp)
            .unwrap_or_else(|| "-".to_string());
        rows.push(vec![
            (sanitize_line(&member.email), Cell::Plain),
            (
                sanitize_line(member.name.as_deref().unwrap_or("-")),
                Cell::Plain,
            ),
            (sanitize_line(&member.role), Cell::Plain),
            (joined, Cell::Dim),
        ]);
    }
    for line in table_lines("  ", &rows) {
        crate::outln!("{line}");
    }

    if !result.pending_invites.is_empty() {
        crate::outln!("\n{}", bold("Pending invites"));
        print_invite_table(&result.pending_invites, false);
    }

    Ok(())
}

pub async fn share(client: &ApiClient, slug: &str, team: &str, json: bool) -> Result<()> {
    let (team, endpoint) = tokio::try_join!(find_team(client, team), client.get_endpoint(slug))?;
    client.share_endpoint(&team.id, &endpoint.id).await?;

    if json {
        crate::outln!(
            "{}",
            serde_json::json!({ "shared": true, "slug": endpoint.slug, "teamId": team.id, "teamName": team.name })
        );
    } else {
        crate::outln!(
            "{} Shared {} with {}",
            green("✓"),
            bold(&sanitize(&endpoint.slug)),
            bold(&sanitize(&team.name))
        );
        crate::outln!(
            "{}",
            dim("Requests on this endpoint now count against the team's pooled quota.")
        );
    }
    Ok(())
}

pub async fn unshare(client: &ApiClient, slug: &str, team: &str, json: bool) -> Result<()> {
    let (team, endpoint) = tokio::try_join!(find_team(client, team), client.get_endpoint(slug))?;
    client.unshare_endpoint(&team.id, &endpoint.id).await?;

    if json {
        crate::outln!(
            "{}",
            serde_json::json!({ "shared": false, "slug": endpoint.slug, "teamId": team.id, "teamName": team.name })
        );
    } else {
        crate::outln!(
            "{} Stopped sharing {} with {}",
            green("✓"),
            bold(&sanitize(&endpoint.slug)),
            bold(&sanitize(&team.name))
        );
    }
    Ok(())
}

/// The lines for a sent invite: who, to which team, and what happens next.
pub(crate) fn print_invite(invite: &Value, team_name: &str) {
    let text = |field: &str| invite.get(field).and_then(Value::as_str).unwrap_or("");
    let team = match text("teamName") {
        "" => team_name,
        name => name,
    };
    crate::outln!(
        "{} Invited {} to {}",
        green("✓"),
        bold(&sanitize(text("invitedEmail"))),
        bold(&sanitize(team))
    );
    match invite.get("warning").and_then(Value::as_str) {
        // The route answers with a warning when the invite row exists but
        // the email did not go out; the invitee only finds it in-app.
        Some(warning) => crate::outln!(
            "{} {} Tell them to sign up with that address and accept from their Teams page.",
            red("!"),
            sanitize(warning)
        ),
        None => crate::outln!(
            "{}",
            dim("They get an email; accepting claims one of the team's seats.")
        ),
    }
}

pub async fn invite(
    client: &ApiClient,
    team: &str,
    email: &str,
    opts: ApprovalOptions,
    json: bool,
) -> Result<()> {
    let team = find_team(client, team).await?;
    let answer = client.invite_team_member(&team.id, email.trim()).await?;
    let team_name = team.name.clone();
    ask(client, answer, opts, json, move |invite| {
        print_invite(invite, &team_name)
    })
    .await
}

pub async fn invites(client: &ApiClient, json: bool) -> Result<()> {
    let invites = client.list_invites().await?;

    if json {
        crate::outln!("{}", serde_json::to_string_pretty(&invites.json())?);
        return Ok(());
    }

    if invites.is_empty() {
        crate::outln!("  No pending invites.");
        return Ok(());
    }

    print_invite_table(&invites, true);
    crate::outln!(
        "\n  {} whk teams accept <invite-id>   {} whk teams decline <invite-id>",
        dim("Accept:"),
        dim("Decline:")
    );
    Ok(())
}

pub async fn accept(client: &ApiClient, invite_id: &str, json: bool) -> Result<()> {
    client.accept_invite(invite_id).await?;
    if json {
        crate::outln!(
            "{}",
            serde_json::json!({ "accepted": true, "inviteId": invite_id })
        );
    } else {
        crate::outln!(
            "{} Invite accepted. Run {} to see the team.",
            green("✓"),
            bold("whk teams list")
        );
    }
    Ok(())
}

pub async fn decline(client: &ApiClient, invite_id: &str, json: bool) -> Result<()> {
    client.decline_invite(invite_id).await?;
    if json {
        crate::outln!(
            "{}",
            serde_json::json!({ "declined": true, "inviteId": invite_id })
        );
    } else {
        crate::outln!("{} Invite declined.", green("✓"));
    }
    Ok(())
}

/// Picks a member by user id (exact) or email (case-insensitive) out of a
/// team's member list.
pub fn resolve_member<'a>(members: &'a [TeamMember], needle: &str) -> Result<&'a TeamMember> {
    let needle = needle.trim();
    if needle.is_empty() {
        return Err(CliError::Usage(
            "member is required (a user id or email; see `whk teams members`)".into(),
        )
        .into());
    }
    if let Some(member) = members.iter().find(|m| m.user_id == needle) {
        return Ok(member);
    }
    let lowered = needle.to_lowercase();
    members
        .iter()
        .find(|m| m.email.to_lowercase() == lowered)
        .ok_or_else(|| {
            CliError::NotFound(format!(
                "no member with user id or email {needle:?}; run `whk teams members <team>` to see them"
            ))
            .into()
        })
}

/// Picks a pending invite by id (exact) or the invited email
/// (case-insensitive) out of a team's pending invites.
pub fn resolve_invite<'a>(invites: &'a [TeamInvite], needle: &str) -> Result<&'a TeamInvite> {
    let needle = needle.trim();
    if needle.is_empty() {
        return Err(CliError::Usage(
            "invite is required (an invite id or the invited email)".into(),
        )
        .into());
    }
    if let Some(invite) = invites.iter().find(|i| i.id == needle) {
        return Ok(invite);
    }
    let lowered = needle.to_lowercase();
    invites
        .iter()
        .find(|i| i.invited_email.to_lowercase() == lowered)
        .ok_or_else(|| {
            CliError::NotFound(format!(
                "no pending invite with id or email {needle:?}; run `whk teams members <team>` to see them"
            ))
            .into()
        })
}

pub async fn create(client: &ApiClient, name: &str, json: bool) -> Result<()> {
    let team = client.create_team(name.trim()).await?;
    if json {
        crate::outln!("{}", serde_json::to_string_pretty(&team.json())?);
        return Ok(());
    }
    crate::outln!(
        "{} Created team {} {}",
        green("✓"),
        bold(&sanitize(&team.name)),
        dim(&team.id)
    );
    crate::outln!(
        "{}",
        dim(
            "It needs a subscription (Account > Teams in the browser) before endpoints can be shared or members invited."
        )
    );
    Ok(())
}

pub async fn rename(client: &ApiClient, team: &str, name: &str, json: bool) -> Result<()> {
    let team = find_team(client, team).await?;
    let name = name.trim();
    let answer = client.rename_team(&team.id, name).await?;
    if json {
        crate::outln!("{}", serde_json::to_string_pretty(&answer)?);
    } else {
        crate::outln!(
            "{} Renamed {} to {}",
            green("✓"),
            bold(&sanitize(&team.name)),
            bold(&sanitize(name))
        );
    }
    Ok(())
}

pub async fn delete(
    client: &ApiClient,
    team: &str,
    opts: ApprovalOptions,
    json: bool,
) -> Result<()> {
    let team = find_team(client, team).await?;
    let answer = client.delete_team(&team.id).await?;
    // A browser session deletes at once and answers 204: say what went.
    let answer = if answer.is_null() {
        json!({ "deleted": team.name, "teamId": team.id })
    } else {
        answer
    };
    ask(client, answer, opts, json, |done| {
        let name = done
            .get("deleted")
            .and_then(Value::as_str)
            .unwrap_or_default();
        crate::outln!("  {} Deleted team {}", red("✓"), bold(&sanitize(name)));
    })
    .await
}

pub async fn remove(
    client: &ApiClient,
    team: &str,
    member: &str,
    yes: bool,
    json: bool,
) -> Result<()> {
    let team = find_team(client, team).await?;
    let members = client.list_team_members(&team.id).await?;
    let member = resolve_member(&members.members, member)?.clone();
    confirm(
        &format!(
            "Remove {} from {}? Endpoints they shared with the team stop being shared.",
            sanitize(&member.email),
            sanitize(&team.name)
        ),
        yes,
    )?;
    client.remove_team_member(&team.id, &member.user_id).await?;
    if json {
        crate::outln!(
            "{}",
            json!({ "removed": member.user_id, "email": member.email, "teamId": team.id })
        );
    } else {
        crate::outln!(
            "{} Removed {} from {}",
            red("✓"),
            bold(&sanitize(&member.email)),
            bold(&sanitize(&team.name))
        );
        crate::outln!("{}", dim("Their seat is free for someone else."));
    }
    Ok(())
}

pub async fn leave(client: &ApiClient, team: &str, yes: bool, json: bool) -> Result<()> {
    let team = find_team(client, team).await?;
    confirm(
        &format!(
            "Leave {}? Endpoints you shared with it stop being shared.",
            sanitize(&team.name)
        ),
        yes,
    )?;
    let answer = client.leave_team(&team.id).await?;
    if json {
        crate::outln!("{}", serde_json::to_string_pretty(&answer)?);
    } else {
        crate::outln!("{} Left {}", red("✓"), bold(&sanitize(&team.name)));
    }
    Ok(())
}

pub async fn withdraw(
    client: &ApiClient,
    team: &str,
    invite: &str,
    yes: bool,
    json: bool,
) -> Result<()> {
    let team = find_team(client, team).await?;
    let members = client.list_team_members(&team.id).await?;
    let invite = resolve_invite(&members.pending_invites, invite)?.clone();
    confirm(
        &format!(
            "Withdraw the invite for {} to {}?",
            sanitize(&invite.invited_email),
            sanitize(&team.name)
        ),
        yes,
    )?;
    let answer = client.withdraw_invite(&team.id, &invite.id).await?;
    if json {
        crate::outln!("{}", serde_json::to_string_pretty(&answer)?);
    } else {
        crate::outln!(
            "{} Withdrew the invite for {}",
            red("✓"),
            bold(&sanitize(&invite.invited_email))
        );
    }
    Ok(())
}

/// What `whk teams quote` prices: a seat count, or a plan and interval.
pub enum QuoteAsk {
    Seats(u32),
    Plan { plan: String, interval: String },
}

pub async fn quote(client: &ApiClient, team: &str, ask: QuoteAsk, json: bool) -> Result<()> {
    let team = find_team(client, team).await?;
    let quote = match &ask {
        QuoteAsk::Seats(seats) => client.quote_team_seats(&team.id, *seats).await?,
        QuoteAsk::Plan { plan, interval } => {
            client.quote_team_plan(&team.id, plan, interval).await?
        }
    };
    if json {
        crate::outln!("{}", serde_json::to_string_pretty(&quote.json())?);
        return Ok(());
    }
    crate::outln!("{}", bold(&sanitize(&team.name)));
    let lines = match ask {
        QuoteAsk::Seats(_) => seat_quote_lines(&quote.value),
        QuoteAsk::Plan { .. } => plan_quote_lines(&quote.value),
    };
    for line in lines {
        crate::outln!("{line}");
    }
    crate::outln!(
        "\n  {}",
        dim(
            "A quote only: `whk billing seats` and `whk billing plan` with --team make the change."
        )
    );
    Ok(())
}

fn money(v: &Value) -> String {
    let cents = v.as_i64().unwrap_or(0);
    let sign = if cents < 0 { "-" } else { "" };
    let cents = cents.unsigned_abs();
    format!("{sign}${}.{:02}", cents / 100, cents % 100)
}

fn quote_date(v: &Value) -> String {
    v.as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|t| format_timestamp(t.timestamp_millis()))
        .unwrap_or_else(|| "-".into())
}

fn seat_quote_lines(q: &Value) -> Vec<String> {
    let mut out = vec![format!(
        "  Seats: {} to {}",
        q["currentSeats"].as_u64().unwrap_or(0),
        q["newSeats"].as_u64().unwrap_or(0)
    )];
    if let Some(pending) = q["pendingSeats"].as_u64() {
        out.push(format!(
            "  Already scheduled: {pending} seats from the renewal"
        ));
    }
    out.push(format!(
        "  Price per seat: {}",
        money(&q["pricePerSeatCents"])
    ));
    if q["appliesAtRenewal"].as_bool() == Some(true) {
        out.push(format!(
            "  Applies at the renewal ({}); nothing is charged now",
            quote_date(&q["periodEnd"])
        ));
    } else {
        out.push(format!(
            "  For the rest of the period: {}",
            money(&q["prorationCents"])
        ));
        if q["creditAppliedCents"].as_i64().unwrap_or(0) > 0 {
            out.push(format!(
                "  Account credit used: {}",
                money(&q["creditAppliedCents"])
            ));
        }
        out.push(format!("  Due now: {}", bold(&money(&q["dueNowCents"]))));
    }
    out.push(format!(
        "  Then {} a month from the renewal",
        money(&q["renewalCents"])
    ));
    out
}

fn plan_quote_lines(q: &Value) -> Vec<String> {
    let plan = match q["plan"].as_str().unwrap_or("") {
        "team" => "Teams",
        "team_business" => "Team Business",
        other => other,
    };
    let interval = match q["interval"].as_str().unwrap_or("") {
        "year" => "annual",
        _ => "monthly",
    };
    let mut out = vec![format!(
        "  Plan: {} ({interval}), {} seats",
        sanitize(plan),
        q["seats"].as_u64().unwrap_or(0)
    )];
    if q["applies"].as_str() == Some("renewal") {
        out.push(format!(
            "  Applies at the renewal ({}); nothing is charged now",
            quote_date(&q["periodEnd"])
        ));
    } else {
        out.push(format!(
            "  New price for what it covers: {}",
            money(&q["chargeCents"])
        ));
        if q["creditCents"].as_i64().unwrap_or(0) > 0 {
            out.push(format!(
                "  Unused part of the current price: -{}",
                money(&q["creditCents"])
            ));
        }
        if q["creditAppliedCents"].as_i64().unwrap_or(0) > 0 {
            out.push(format!(
                "  Account credit used: {}",
                money(&q["creditAppliedCents"])
            ));
        }
        out.push(format!(
            "  Due now: about {}",
            bold(&money(&q["dueNowCents"]))
        ));
        out.push(format!("  First renewal: {}", quote_date(&q["periodEnd"])));
    }
    let per = if q["interval"].as_str() == Some("year") {
        "a year"
    } else {
        "a month"
    };
    out.push(format!("  Then {} {per}", money(&q["renewalCents"])));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn team(id: &str, name: &str) -> Team {
        Team {
            id: id.to_string(),
            name: name.to_string(),
            role: "member".to_string(),
            member_count: 1,
            suspended: false,
            subscription_status: Some("active".to_string()),
            seats: 1,
            requests_used: 0,
            request_limit: 100_000,
            period_end: None,
            cancel_at_period_end: false,
        }
    }

    #[test]
    fn resolves_by_exact_id_before_name() {
        let teams = vec![team("abc", "Payments"), team("def", "abc")];
        assert_eq!(resolve_team(&teams, "abc").unwrap().name, "Payments");
    }

    #[test]
    fn resolves_by_name_case_insensitively() {
        let teams = vec![team("abc", "Payments"), team("def", "Platform")];
        assert_eq!(resolve_team(&teams, "  payments ").unwrap().id, "abc");
    }

    #[test]
    fn rejects_ambiguous_names_and_lists_ids() {
        let teams = vec![team("abc", "Payments"), team("def", "payments")];
        let err = resolve_team(&teams, "PAYMENTS").unwrap_err().to_string();
        assert!(err.contains("2 teams"), "{err}");
        assert!(err.contains("abc") && err.contains("def"), "{err}");
    }

    #[test]
    fn reports_unknown_and_empty_needles() {
        let teams = vec![team("abc", "Payments")];
        assert!(
            resolve_team(&teams, "nope")
                .unwrap_err()
                .to_string()
                .contains("no team")
        );
        assert!(
            resolve_team(&teams, "   ")
                .unwrap_err()
                .to_string()
                .contains("required")
        );
    }

    #[test]
    fn parses_team_json_with_missing_optional_fields() {
        let json = r#"[{"id":"t1","name":"A","role":"owner","seats":2,"requestsUsed":5,"requestLimit":200000,"periodEnd":null,"suspended":false}]"#;
        let teams: Vec<Team> = serde_json::from_str(json).unwrap();
        assert_eq!(teams[0].seats, 2);
        assert_eq!(teams[0].member_count, 0);
        assert!(teams[0].subscription_status.is_none());
        assert_eq!(status_label(&teams[0]), "active");
    }

    #[test]
    fn labels_suspended_and_canceling_teams() {
        let mut t = team("a", "A");
        t.cancel_at_period_end = true;
        assert_eq!(status_label(&t), "active (ends at period end)");
        t.suspended = true;
        assert_eq!(status_label(&t), "suspended");
    }

    fn member(user_id: &str, email: &str) -> TeamMember {
        TeamMember {
            user_id: user_id.to_string(),
            email: email.to_string(),
            name: None,
            role: "member".to_string(),
            joined_at: None,
        }
    }

    fn pending(id: &str, email: &str) -> TeamInvite {
        TeamInvite {
            id: id.to_string(),
            team_id: "t1".to_string(),
            team_name: "Payments".to_string(),
            inviter_email: "owner@example.com".to_string(),
            invited_email: email.to_string(),
            status: "pending".to_string(),
            created_at: None,
            warning: None,
        }
    }

    #[test]
    fn resolves_a_member_by_user_id_or_email() {
        let members = vec![
            member("u1", "dev@example.com"),
            member("u2", "ops@example.com"),
        ];
        assert_eq!(
            resolve_member(&members, "u2").unwrap().email,
            "ops@example.com"
        );
        assert_eq!(
            resolve_member(&members, " Dev@Example.com ")
                .unwrap()
                .user_id,
            "u1"
        );
        let err = resolve_member(&members, "nobody@example.com")
            .unwrap_err()
            .to_string();
        assert!(err.contains("no member"), "{err}");
        assert!(
            resolve_member(&members, "  ")
                .unwrap_err()
                .to_string()
                .contains("required")
        );
    }

    #[test]
    fn resolves_an_invite_by_id_or_invited_email() {
        let invites = vec![
            pending("i1", "new@example.com"),
            pending("i2", "late@example.com"),
        ];
        assert_eq!(
            resolve_invite(&invites, "i2").unwrap().invited_email,
            "late@example.com"
        );
        assert_eq!(
            resolve_invite(&invites, "NEW@example.com").unwrap().id,
            "i1"
        );
        assert!(
            resolve_invite(&invites, "other@example.com")
                .unwrap_err()
                .to_string()
                .contains("no pending invite")
        );
    }

    #[test]
    fn prices_a_seat_increase_and_a_reduction() {
        let up = seat_quote_lines(&json!({
            "currentSeats": 2, "newSeats": 4, "pendingSeats": null, "appliesAtRenewal": false,
            "pricePerSeatCents": 1500, "prorationCents": 1499, "creditAppliedCents": 0,
            "dueNowCents": 1499, "renewalCents": 6000, "periodEnd": "2026-12-10T00:00:00.000Z"
        }))
        .join("\n");
        assert!(up.contains("Seats: 2 to 4"), "{up}");
        assert!(up.contains("$14.99"), "{up}");
        assert!(up.contains("Then $60.00 a month"), "{up}");
        let down = seat_quote_lines(&json!({
            "currentSeats": 4, "newSeats": 2, "pendingSeats": null, "appliesAtRenewal": true,
            "pricePerSeatCents": 1500, "prorationCents": 0, "creditAppliedCents": 0,
            "dueNowCents": 0, "renewalCents": 3000, "periodEnd": "2026-12-10T00:00:00.000Z"
        }))
        .join("\n");
        assert!(down.contains("nothing is charged now"), "{down}");
        assert!(!down.contains("Due now"), "{down}");
    }

    #[test]
    fn prices_a_plan_change() {
        let lines = plan_quote_lines(&json!({
            "plan": "team_business", "interval": "year", "seats": 3, "applies": "now",
            "creditCents": 2000, "chargeCents": 105000, "creditAppliedCents": 0,
            "dueNowCents": 103000, "renewalCents": 105000, "periodEnd": "2027-11-14T00:00:00.000Z"
        }))
        .join("\n");
        assert!(lines.contains("Team Business (annual), 3 seats"), "{lines}");
        assert!(lines.contains("$1030.00"), "{lines}");
        assert!(lines.contains("Then $1050.00 a year"), "{lines}");
    }

    async fn serve(app: axum::Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        base
    }

    fn client(base: &str) -> ApiClient {
        ApiClient::with_credentials(Some(base), Some(base), Some("whcc_test".into()), None).unwrap()
    }

    const TEAM: &str = "4f8d6a5e-1c2f-4f3a-9d7e-2a1b3c4d5e6f";

    fn teams_route() -> axum::routing::MethodRouter {
        axum::routing::get(|| async {
            axum::Json(json!([{
                "id": TEAM, "name": "Payments", "role": "owner", "seats": 2,
                "requestsUsed": 0, "requestLimit": 200000, "periodEnd": null, "suspended": false
            }]))
        })
    }

    #[tokio::test]
    async fn deleting_a_team_asks_for_approval_then_collects_it() {
        let polls = std::sync::Arc::new(std::sync::Mutex::new(0usize));
        let approval = |status: &str| {
            json!({
                "id": "0b8d6a5e-1c2f-4f3a-9d7e-2a1b3c4d5e6f", "status": status,
                "action": "teams.delete", "summary": "Delete the team \"Payments\".",
                "code": "ABCD-EFGH", "url": "https://webhooks.cc/approve?code=ABCD-EFGH",
                "expiresAt": "2026-11-14T12:15:00.000Z",
            })
        };
        let app = axum::Router::new()
            .route("/api/teams", teams_route())
            .route(
                "/api/teams/{id}",
                axum::routing::delete(
                    move |axum::extract::Path(id): axum::extract::Path<String>| async move {
                        assert_eq!(id, TEAM);
                        (
                            axum::http::StatusCode::ACCEPTED,
                            axum::Json(json!({ "approval": approval("pending") })),
                        )
                    },
                ),
            )
            .route(
                "/api/approvals/{id}",
                axum::routing::get(move || {
                    let polls = polls.clone();
                    async move {
                        let mut n = polls.lock().unwrap();
                        *n += 1;
                        if *n < 2 {
                            return axum::Json(json!({ "approval": approval("pending") }));
                        }
                        axum::Json(json!({
                            "approval": approval("completed"),
                            "result": { "deleted": "Payments", "teamId": TEAM },
                        }))
                    }
                }),
            );
        let base = serve(app).await;
        let opts = ApprovalOptions {
            remote: true,
            no_browser: true,
            no_wait: false,
            timeout: "1m".into(),
        };
        delete(&client(&base), "payments", opts, true)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn removing_a_member_by_email_sends_their_user_id() {
        let removed: std::sync::Arc<std::sync::Mutex<Option<String>>> = Default::default();
        let seen = removed.clone();
        let app = axum::Router::new()
            .route("/api/teams", teams_route())
            .route(
                "/api/teams/{id}/members",
                axum::routing::get(|| async {
                    axum::Json(json!({
                        "members": [
                            { "userId": "u-owner", "email": "owner@example.com", "role": "owner" },
                            { "userId": "u-dev", "email": "dev@example.com", "role": "member" }
                        ],
                        "pendingInvites": []
                    }))
                }),
            )
            .route(
                "/api/teams/{id}/members/{user}",
                axum::routing::delete(
                    move |axum::extract::Path((_, user)): axum::extract::Path<(String, String)>| async move {
                        *seen.lock().unwrap() = Some(user);
                        axum::Json(json!({ "success": true }))
                    },
                ),
            );
        let base = serve(app).await;
        remove(&client(&base), "Payments", "DEV@example.com", true, true)
            .await
            .unwrap();
        assert_eq!(removed.lock().unwrap().as_deref(), Some("u-dev"));
    }

    #[tokio::test]
    async fn an_invite_asks_for_approval_with_the_email_then_collects_it() {
        let sent: std::sync::Arc<std::sync::Mutex<Option<Value>>> = Default::default();
        let seen = sent.clone();
        let approval = |status: &str| {
            json!({
                "id": "0c8d6a5e-1c2f-4f3a-9d7e-2a1b3c4d5e6f", "status": status,
                "action": "teams.invite", "summary": "Invite dev@example.com to \"Payments\".",
                "code": "ABCD-EFGH", "url": "https://webhooks.cc/approve?code=ABCD-EFGH",
                "expiresAt": "2026-11-14T12:15:00.000Z",
            })
        };
        let app = axum::Router::new()
            .route("/api/teams", teams_route())
            .route(
                "/api/teams/{id}/invite",
                axum::routing::post(move |axum::Json(body): axum::Json<Value>| async move {
                    *seen.lock().unwrap() = Some(body);
                    (
                        axum::http::StatusCode::ACCEPTED,
                        axum::Json(json!({ "approval": approval("pending") })),
                    )
                }),
            )
            .route(
                "/api/approvals/{id}",
                axum::routing::get(move || async move {
                    axum::Json(json!({
                        "approval": approval("completed"),
                        "result": {
                            "id": "i1", "teamId": TEAM, "teamName": "Payments",
                            "invitedEmail": "dev@example.com", "status": "pending",
                        },
                    }))
                }),
            );
        let base = serve(app).await;
        let opts = ApprovalOptions {
            remote: true,
            no_browser: true,
            no_wait: false,
            timeout: "1m".into(),
        };
        invite(&client(&base), "Payments", " dev@example.com ", opts, true)
            .await
            .unwrap();
        assert_eq!(
            sent.lock().unwrap().clone().unwrap(),
            json!({ "email": "dev@example.com" })
        );
    }

    #[tokio::test]
    async fn an_invite_a_session_sent_at_once_needs_no_approval() {
        let app = axum::Router::new()
            .route("/api/teams", teams_route())
            .route(
                "/api/teams/{id}/invite",
                axum::routing::post(|| async {
                    axum::Json(json!({
                        "id": "i1", "teamId": TEAM, "teamName": "Payments",
                        "invitedEmail": "dev@example.com", "status": "pending",
                    }))
                }),
            );
        let base = serve(app).await;
        let opts = ApprovalOptions {
            remote: true,
            no_browser: true,
            no_wait: false,
            timeout: "1m".into(),
        };
        // No approvals route: asking for one would fail the call.
        invite(&client(&base), "Payments", "dev@example.com", opts, false)
            .await
            .unwrap();
    }
}
