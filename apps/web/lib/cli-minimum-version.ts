/**
 * The oldest `whk` that webhooks.cc supports, sent on every API response as
 * `X-Whk-Cli-Minimum` (next.config.ts). A CLI below it (1.21.0 and later read
 * the header) updates itself at once, skipping its daily check and the day a
 * new release otherwise waits, and warns on every command until it is
 * current; one that cannot update itself (Homebrew, a directory it cannot
 * write) names the command that does.
 *
 * Raise it when an older CLI would break or do harm against the API, or to
 * move every install off a bad release (publish the fixed release first:
 * the CLI installs GitHub's latest). A change reaches CLIs with the next web
 * deploy. Never above the latest published CLI release.
 */
export const CLI_MINIMUM_VERSION = "1.0.0";

export const CLI_MINIMUM_HEADER = "X-Whk-Cli-Minimum";
