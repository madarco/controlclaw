//! `tailscale.test.ts`.

use std::sync::Arc;
use std::time::Duration;

use cc_proc::{Output, RecordingRunner, ok};
use serde_json::json;

use super::*;

const JOINED: &str = r#"{"BackendState":"Running","Self":{"DNSName":"ada.tail1234.ts.net.","HostName":"ada","TailscaleIPs":["fd7a::1","100.101.102.103"],"sshHostKeys":["ssh-ed25519 AAAA"]}}"#;

fn fail(stderr: &str) -> Output {
    Output {
        code: Some(1),
        stderr: stderr.as_bytes().to_vec(),
        ..Output::default()
    }
}

fn ts(r: &RecordingRunner) -> Tailscale {
    // Serve allowed, as on a box the console asked; `serve_is_refused_where_it_is_not_on` checks the other way.
    Tailscale::new(Arc::new(r.clone()))
        .with_settle_delay(Duration::from_millis(1))
        .with_serve_allowed(true)
}

#[tokio::test]
async fn serve_is_refused_where_it_is_not_on() {
    let r = RecordingRunner::new();
    let t = Tailscale::new(Arc::new(r.clone()))
        .with_settle_delay(Duration::from_millis(1))
        .with_serve_allowed(false);
    match t.apply_with("tskey-auth-k1-S", false, "ada", true, None, None).await {
        Err(TsError::Failed(why)) => assert!(why.contains("not on for this agent"), "{why}"),
        _ => panic!("a Serve join must be refused where Serve is not on"),
    }
    // Nothing ran: the key never reached the helper.
    assert!(r.calls().is_empty());
}

#[test]
fn statuses() {
    assert_eq!(
        parse_status(JOINED),
        json!({"state": "joined", "name": "ada.tail1234.ts.net", "ip": "100.101.102.103", "ssh": true, "backendState": "Running", "message": null})
    );
    assert_eq!(
        parse_status(r#"{"BackendState":"Stopped"}"#),
        json!({"state": "off", "name": null, "ip": null, "ssh": false, "backendState": "Stopped", "message": "This box is not signed in to a tailnet."})
    );
    assert_eq!(parse_status(r#"{"BackendState":"Starting"}"#)["state"], "starting");
    assert_eq!(
        parse_status(r#"{"BackendState":"Running","Health":["no route"]}"#)["message"],
        "no route"
    );
    assert_eq!(parse_status("not json")["state"], "unavailable");
    assert!(valid_auth_key("tskey-auth-k123-abcDEF"));
    for bad in ["tskey-k-a", "tskey-auth-a-b-c", "tskey-auth--b", "x"] {
        assert!(!valid_auth_key(bad), "{bad}");
    }
}

#[tokio::test]
async fn apply_passes_the_key_on_stdin_never_in_argv() {
    let r = RecordingRunner::new();
    r.answer(&["sudo", "-n", "/usr/local/bin/cc-tailscale", "up"], ok(""));
    r.answer(&["sudo", "-n", "/usr/local/bin/cc-tailscale", "status"], ok(JOINED));
    let out = ts(&r)
        .apply("tskey-auth-k1-SECRET", false, "ada")
        .await
        .ok()
        .expect("apply");
    assert_eq!(
        out,
        json!({"ok": true, "ssh": false, "node": {"name": "ada.tail1234.ts.net", "ip": "100.101.102.103"}})
    );
    let up = &r.calls()[0];
    assert_eq!(up.args, ["-n", "/usr/local/bin/cc-tailscale", "up", "ada", "ssh0"]);
    assert_eq!(up.stdin.as_deref(), Some(&b"tskey-auth-k1-SECRET\n"[..]));
    assert!(r.calls().iter().all(|c| !c.args.iter().any(|a| a.contains("SECRET"))));
}

#[tokio::test]
async fn refusals_unsupported_and_waiting() {
    let r = RecordingRunner::new();
    r.answer(&["sudo"], fail("sudo: a password is required\n"));
    assert!(matches!(
        ts(&r).apply("tskey-auth-k1-s", true, "ada").await,
        Err(TsError::Unsupported)
    ));
    assert_eq!(ts(&r).status().await["message"], TAILSCALE_UNSUPPORTED_MESSAGE);
    assert!(matches!(ts(&r).logout().await, Err(TsError::Unsupported)));

    let r = RecordingRunner::new();
    r.answer(
        &["sudo", "-n", "/usr/local/bin/cc-tailscale", "up"],
        fail("backend error: invalid key: not found\n"),
    );
    match ts(&r).apply("tskey-auth-k1-s", true, "ada").await {
        Err(TsError::Failed(e)) => assert_eq!(
            e,
            "Tailscale could not join the network: backend error: invalid key: not found"
        ),
        _ => panic!("refused"),
    }
    assert!(matches!(
        ts(&r).apply("tskey-auth-k1-s", true, "-bad-").await,
        Err(TsError::Failed(_))
    ));
    assert_eq!(r.calls().len(), 1, "the bad hostname never reached the helper");

    // Up, but never an address: fails loudly after waiting.
    let r = RecordingRunner::new();
    r.answer(&["sudo", "-n", "/usr/local/bin/cc-tailscale", "up"], ok(""));
    r.answer(
        &["sudo", "-n", "/usr/local/bin/cc-tailscale", "status"],
        ok(r#"{"BackendState":"Starting"}"#),
    );
    match ts(&r).apply("tskey-auth-k1-s", true, "ada").await {
        Err(TsError::Failed(e)) => assert_eq!(e, "Tailscale is still starting on this box."),
        _ => panic!("failed"),
    }
    let statuses = r
        .calls()
        .iter()
        .filter(|c| c.args.get(2).map(String::as_str) == Some("status"))
        .count();
    assert_eq!(statuses, 10);
}

const SERVING: &str = r#"{"TCP":{"443":{"HTTPS":true}},"Web":{"ada.tail1234.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:8445"}}}}}"#;

#[tokio::test]
async fn a_serve_join_asks_the_helper_for_serve_and_keeps_the_tailnet_name() {
    let dir = std::env::temp_dir().join(format!("cc-ts-serve-{}", std::process::id()));
    let r = RecordingRunner::new();
    r.answer(&["sudo", "-n", "/usr/local/bin/cc-tailscale", "up"], ok(""));
    r.answer(&["sudo", "-n", "/usr/local/bin/cc-tailscale", "status"], ok(JOINED));
    r.answer(
        &["sudo", "-n", "/usr/local/bin/cc-tailscale", "serve-status"],
        ok(SERVING),
    );
    let t = ts(&r).with_state_dir(dir.clone());
    let out = t
        .apply_with(
            "tskey-auth-k1-SECRET",
            false,
            "ada",
            true,
            Some("https://controlclaw.tail1234.ts.net"),
            Some("https://fw.tail1234.ts.net"),
        )
        .await
        .ok()
        .expect("apply");
    assert_eq!(out["serve"], true);
    let up = r
        .calls()
        .into_iter()
        .find(|c| c.args.contains(&"up".to_string()))
        .expect("up");
    assert_eq!(up.program, "sudo");
    assert_eq!(
        &up.args[..],
        &["-n", "/usr/local/bin/cc-tailscale", "up", "ada", "ssh0", "serve"]
    );
    let kept = crate::boxside::tailnet::load(&dir).expect("kept");
    assert_eq!(kept.name, "ada.tail1234.ts.net");
    assert_eq!(
        kept.console_origin.as_deref(),
        Some("https://controlclaw.tail1234.ts.net")
    );
    assert_eq!(kept.firewall_origin.as_deref(), Some("https://fw.tail1234.ts.net"));
    // Leaving forgets it.
    r.answer(&["sudo", "-n", "/usr/local/bin/cc-tailscale", "logout"], ok(""));
    assert!(t.logout().await.is_ok());
    assert!(crate::boxside::tailnet::load(&dir).is_none());
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn serve_is_never_with_ssh_and_a_serve_that_does_not_answer_is_said() {
    let r = RecordingRunner::new();
    assert!(
        ts(&r)
            .apply_with("tskey-auth-k1-S", true, "ada", true, None, None)
            .await
            .is_err()
    );
    assert!(r.calls().is_empty());
    let dir = std::env::temp_dir().join(format!("cc-ts-noserve-{}", std::process::id()));
    r.answer(&["sudo", "-n", "/usr/local/bin/cc-tailscale", "up"], ok(""));
    r.answer(&["sudo", "-n", "/usr/local/bin/cc-tailscale", "status"], ok(JOINED));
    r.answer(&["sudo", "-n", "/usr/local/bin/cc-tailscale", "serve-status"], ok("{}"));
    let out = ts(&r)
        .with_state_dir(dir.clone())
        .apply_with("tskey-auth-k1-S", false, "ada", true, None, None)
        .await
        .ok()
        .expect("apply");
    assert_eq!(out["serve"], false);
    assert!(crate::boxside::tailnet::load(&dir).is_none());
    assert!(serve_answers(SERVING));
    assert!(!serve_answers(r#"{"TCP":{"443":{"HTTPS":false}}}"#));
}
