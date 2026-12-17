//! The words of the firewall's timed check (T-famfix, `Llm::verify_due`). The check itself is
//! `llm.check` ([`super::Llm::check`]): every 20 minutes, and soon after a Reconnect or a refusal
//! the proxy saw, each credential goes through it, so an idle agent, or an OpenClaw that stops
//! calling after one refusal, no longer hides a key or sign-in that stopped working.

/// The provider as people know it, by the domain its credential is swapped on.
pub fn provider_name(domain: &str) -> &'static str {
    match domain {
        "chatgpt.com" => "ChatGPT",
        "api.openai.com" => "OpenAI",
        "api.anthropic.com" => "Anthropic",
        "generativelanguage.googleapis.com" => "Google Gemini",
        "openrouter.ai" => "OpenRouter",
        "ai-gateway.vercel.sh" => "Vercel AI Gateway",
        _ => "The provider",
    }
}

/// What the console shows on a key the provider refused on the timed check.
pub fn refused_message(domain: &str) -> String {
    format!("{} no longer accepts this key. Add a new key.", provider_name(domain))
}

/// A refusal that is about the key's permissions, not the key: a restricted OpenAI key that may not
/// read the model list answers it with "insufficient permissions … missing scopes". It works for
/// chat, so the timed check does not fail it.
pub fn scope_only(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    m.contains("insufficient permissions") || m.contains("missing scope")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_words() {
        assert_eq!(
            refused_message("api.openai.com"),
            "OpenAI no longer accepts this key. Add a new key."
        );
        assert_eq!(provider_name("example.com"), "The provider");
        assert!(scope_only(
            "You have insufficient permissions for this operation. Missing scopes: api.model.read"
        ));
        assert!(!scope_only("Incorrect API key provided"));
    }
}
