//! The webhooks.cc agent skill, embedded at build time from the one copy in
//! `plugins/webhooks-cc/skills/webhooks-cc/`. A test fails when a file is
//! added there and not here.

/// The skill's directory name, and its `name` in SKILL.md.
pub const NAME: &str = "webhooks-cc";

macro_rules! skill_file {
    ($path:literal) => {
        (
            $path,
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../plugins/webhooks-cc/skills/webhooks-cc/",
                $path
            )),
        )
    };
}

/// (path inside the skill directory, contents), with `/` as the separator.
pub const FILES: &[(&str, &str)] = &[
    skill_file!("SKILL.md"),
    skill_file!("references/account.md"),
    skill_file!("references/cli.md"),
    skill_file!("references/email.md"),
    skill_file!("references/forwarding.md"),
    skill_file!("references/responses.md"),
    skill_file!("references/sdk-tests.md"),
    skill_file!("references/testing.md"),
    skill_file!("references/tunnels.md"),
];

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::path::Path;

    use super::*;

    #[test]
    fn embeds_exactly_the_plugins_skill() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../plugins/webhooks-cc/skills/webhooks-cc");
        let on_disk = super::super::read_tree(&dir).unwrap().files;
        let embedded: BTreeMap<String, Vec<u8>> = FILES
            .iter()
            .map(|(path, text)| (path.to_string(), text.as_bytes().to_vec()))
            .collect();
        assert_eq!(
            on_disk.keys().collect::<Vec<_>>(),
            embedded.keys().collect::<Vec<_>>(),
            "list every file of plugins/webhooks-cc/skills/webhooks-cc in FILES"
        );
        assert!(
            on_disk == embedded,
            "the embedded skill differs from the plugin's"
        );
        assert!(
            String::from_utf8_lossy(&embedded["SKILL.md"]).contains(&format!("name: {NAME}\n")),
            "the skill's name is its directory name"
        );
    }
}
