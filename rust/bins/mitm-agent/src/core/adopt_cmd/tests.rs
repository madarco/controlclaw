//! `mitm-agent adopt`: the console's answer is taken only with this code's mac and this request's
//! nonce; the files it writes; the stores of a firewall that ran standalone sealed for the new ids.

use serde_json::json;

use super::*;

const CODE: &str = "4F7K92QDXM3P";
const ORIGIN: &str = "https://console.example";
const PEM: &str = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA7hKSCmVKVi6b+2K2NO9QQTNESbxXgv4bBZcoyKjaKec=\n-----END PUBLIC KEY-----\n";

fn adoption(nonce: &str) -> Adoption {
    Adoption {
        v: 1,
        nonce: nonce.into(),
        vm_id: "vm_fw".into(),
        organization_id: "org_1".into(),
        organization_name: "Acme".into(),
        saas_public_key: PEM.into(),
        console_url: "https://console.example".into(),
        pages_address: "203.0.113.4".into(),
        extra: Default::default(),
    }
}

fn reply(a: &Adoption, code: &str) -> AdoptReply {
    let text = serde_json::to_string(a).expect("json");
    AdoptReply {
        mac: hmac_hex(code, RESPONSE_TAG, &text),
        adoption: text,
    }
}

#[test]
fn the_answer_is_taken_only_with_the_codes_mac_and_the_nonce() {
    let nonce = "ab".repeat(32);
    let a = adoption(&nonce);
    assert_eq!(check_reply(CODE, &nonce, ORIGIN, &reply(&a, CODE)).expect("taken"), a);
    // Another code made the mac: someone who does not know this code answered.
    assert!(check_reply(CODE, &nonce, ORIGIN, &reply(&a, "AAAAAAAAAAAA")).is_err());
    // A replayed answer to another request.
    assert!(check_reply(CODE, &"cd".repeat(32), ORIGIN, &reply(&a, CODE)).is_err());
    // The text changed under the mac.
    let mut r = reply(&a, CODE);
    r.adoption = r.adoption.replace("org_1", "org_2");
    assert!(check_reply(CODE, &nonce, ORIGIN, &r).is_err());
    let mut no_key = adoption(&nonce);
    no_key.saas_public_key = String::new();
    assert!(check_reply(CODE, &nonce, ORIGIN, &reply(&no_key, CODE)).is_err());
}

#[test]
fn the_fingerprint_is_the_keys_sha256_by_four() {
    let f = key_fingerprint(PEM).expect("fingerprint");
    assert_eq!(f.len(), 8 * 4 + 7);
    assert!(
        f.split(' ')
            .all(|g| g.len() == 4 && g.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
    );
    let der = pem_der(PEM).expect("der");
    let want = hex::encode(&Sha256::digest(&der)[..16]);
    assert_eq!(f.replace(' ', ""), want);
}

#[test]
fn the_console_is_an_origin() {
    assert_eq!(
        console_origin("https://console.example/x/y").expect("ok"),
        "https://console.example"
    );
    // Plain HTTP only to this machine.
    assert!(console_origin("http://10.0.0.5:3000").is_err());
    assert_eq!(
        console_origin("http://localhost:3000").expect("ok"),
        "http://localhost:3000"
    );
    assert_eq!(
        console_origin("http://127.0.0.1:3000").expect("ok"),
        "http://127.0.0.1:3000"
    );
    assert_eq!(console_origin("http://[::1]:3000").expect("ok"), "http://[::1]:3000");
    assert!(console_origin("ftp://x").is_err());
    assert!(console_origin("console.example").is_err());
}

#[test]
fn every_value_of_the_answer_that_reaches_a_file_or_a_settings_line_is_checked() {
    let nonce = "ab".repeat(32);
    let bad = |f: &dyn Fn(&mut Adoption)| {
        let mut a = adoption(&nonce);
        f(&mut a);
        check_reply(CODE, &nonce, ORIGIN, &reply(&a, CODE))
    };
    // A newline or `=` in an id would add settings to adopted.env.
    assert!(bad(&|a| a.organization_id = "org\nMITM_AI_JUDGE_URL=https://evil".into()).is_err());
    assert!(bad(&|a| a.vm_id = "vm=1".into()).is_err());
    assert!(bad(&|a| a.vm_id = "../keys".into()).is_err());
    assert!(bad(&|a| a.vm_id = "x".repeat(65)).is_err());
    assert!(bad(&|a| a.pages_address = "fw.example.com\nX=1".into()).is_err());
    assert!(bad(&|a| a.pages_address = "fw.example.com:8443".into()).is_err());
    assert!(bad(&|a| a.saas_public_key = format!("{PEM}EXTRA=1\n")).is_err());
    // The console it says it is must be the one typed.
    assert!(bad(&|a| a.console_url = "https://elsewhere.example".into()).is_err());
    assert!(bad(&|a| a.console_url = "http://console.example".into()).is_err());
    // The name is only shown: its control characters go, the answer is taken.
    let a = bad(&|a| a.organization_name = "Acme\nORG_ID=x".into()).expect("taken");
    assert_eq!(a.organization_name, "AcmeORG_ID=x");
    let env = env_file(&a, ORIGIN);
    assert!(!env.contains("Acme"), "the name is never on a settings line");
    assert!(env.lines().all(|l| {
        l.starts_with('#')
            || l.split_once('=')
                .is_some_and(|(k, _)| k.bytes().all(|b| b.is_ascii_uppercase() || b == b'_'))
    }));
}

#[test]
fn a_box_the_console_created_is_not_adopted() {
    let dir = tempfile::tempdir().expect("dir");
    assert_eq!(created_by_console(dir.path(), false), None);
    assert!(created_by_console(dir.path(), true).is_some(), "SaaS and never adopted");
    std::fs::write(dir.path().join("register_api_url"), "https://c/api/vm-agent/register").expect("w");
    assert!(created_by_console(dir.path(), false).is_some());
    // One that was adopted may join another console (--force).
    std::fs::write(dir.path().join(super::super::adopted::MARKER), "{}").expect("w");
    assert_eq!(created_by_console(dir.path(), true), None);
}

#[test]
fn the_files_say_saas_and_where_the_console_is() {
    let dir = tempfile::tempdir().expect("dir");
    let keys = dir.path();
    let a = adoption(&"ab".repeat(32));
    write_files(keys, &a, "https://console.example", "docker", false).expect("written");
    assert_eq!(
        std::fs::read_to_string(keys.join("saas_public_key.pem")).expect("key"),
        PEM
    );
    assert_eq!(std::fs::read_to_string(keys.join("vm_id")).expect("id"), "vm_fw");
    assert_eq!(
        std::fs::read_to_string(keys.join("vm_hostname")).expect("host"),
        "203.0.113.4"
    );
    let env = std::fs::read_to_string(keys.join(ENV_FILE)).expect("env");
    for line in [
        "MITM_MODE=saas",
        "ORG_ID=org_1",
        "BOX_ID=vm_fw",
        "FIREWALL_URL=https://console.example/api/vm-agent/firewall",
        "STORE_URL=https://console.example/api/vm-agent/store",
        "MITM_CONTROL_PLANE_HOST=console.example",
    ] {
        assert!(env.lines().any(|l| l == line), "{line} in\n{env}");
    }
    let m = super::super::adopted::marker(keys).expect("marker");
    assert_eq!(m.vm_id, "vm_fw");
    assert_eq!(m.install, "docker");
}

#[test]
fn a_standalone_firewalls_stores_are_sealed_for_the_new_ids() {
    let dir = tempfile::tempdir().expect("dir");
    let key = base64::engine::general_purpose::STANDARD.encode([7u8; 32]);
    let channels = dir.path().join("channels.enc");
    let other = dir.path().join("sub").join("mystery.enc");
    std::fs::create_dir_all(other.parent().expect("parent")).expect("dir");
    let v = json!({"bots": [{"id": "b1"}]});
    std::fs::write(
        &channels,
        cc_crypto::enc_file::encrypt_json(&v, &key, "local:fw_old:channels").expect("seal"),
    )
    .expect("write");
    std::fs::write(
        &other,
        cc_crypto::enc_file::encrypt_json(&v, &key, "local:fw_old:not-a-store").expect("seal"),
    )
    .expect("write");
    let (done, failed) = rekey_stores(
        &[dir.path().to_path_buf()],
        &key,
        ("local", "fw_old"),
        ("org_1", "vm_fw"),
    );
    assert_eq!(done, vec![channels.clone()]);
    // A store it does not know is left, and the reseal kept for it.
    assert_eq!(failed, vec![other.clone()]);
    let raw = std::fs::read_to_string(&channels).expect("read");
    assert_eq!(
        cc_crypto::enc_file::decrypt_json(&raw, &key, "org_1:vm_fw:channels").expect("open"),
        v
    );
    assert!(cc_crypto::enc_file::decrypt_json(&raw, &key, "local:fw_old:channels").is_err());
    assert!(channels.with_extension("enc.pre-adopt").exists());
}

#[test]
fn stores_named_after_their_file_are_sealed_again_too() {
    let dir = tempfile::tempdir().expect("dir");
    let key = base64::engine::general_purpose::STANDARD.encode([7u8; 32]);
    let v = json!({"x": 1});
    let files = [
        ("doctor/ds_abc123.enc", "doctor:transcript:ds_abc123"),
        (
            "content-rules/stopped.2026-12-01.enc",
            "content-rules:stopped:2026-12-01",
        ),
        ("ai-trace/vm_1.2026-12-01.enc", "ai-review:trace:vm_1:2026-12-01"),
    ];
    for (path, name) in files {
        let p = dir.path().join(path);
        std::fs::create_dir_all(p.parent().expect("parent")).expect("dir");
        std::fs::write(
            &p,
            cc_crypto::enc_file::encrypt_json(&v, &key, &format!("local:fw:{name}")).expect("seal"),
        )
        .expect("write");
    }
    let (done, failed) = rekey_stores(&[dir.path().to_path_buf()], &key, ("local", "fw"), ("org_1", "vm_fw"));
    assert_eq!(done.len(), 3, "{done:?}");
    assert!(failed.is_empty(), "{failed:?}");
    for (path, name) in files {
        let raw = std::fs::read_to_string(dir.path().join(path)).expect("read");
        assert_eq!(
            cc_crypto::enc_file::decrypt_json(&raw, &key, &format!("org_1:vm_fw:{name}")).expect("open"),
            v
        );
    }
    // Run again: all sealed for the new ids already, nothing left.
    let (done, failed) = rekey_stores(&[dir.path().to_path_buf()], &key, ("local", "fw"), ("org_1", "vm_fw"));
    assert!(done.is_empty() && failed.is_empty());
}

#[test]
fn a_reseal_still_waiting_keeps_the_ids_the_stores_are_sealed_for() {
    let dir = tempfile::tempdir().expect("dir");
    let keys = dir.path();
    // Never adopted: this firewall's own.
    assert_eq!(
        reseal_from(keys, ("local", "firewall")),
        ("local".into(), "firewall".into())
    );
    // Adopted by org_1 (marker), not restarted yet: the reseal from local:firewall waits.
    write_files(
        keys,
        &adoption(&"ab".repeat(32)),
        "https://console.example",
        "docker",
        true,
    )
    .expect("files");
    std::fs::write(
        keys.join(RESEAL_FILE),
        json!({"from_org": "local", "from_box": "firewall", "to_org": "org_1", "to_box": "vm_fw"}).to_string(),
    )
    .expect("reseal");
    // `--force` to another console now: the stores are still sealed for local:firewall.
    assert_eq!(
        reseal_from(keys, ("local", "firewall")),
        ("local".into(), "firewall".into())
    );
    // Once resealed (no file), an earlier adoption's ids.
    std::fs::remove_file(keys.join(RESEAL_FILE)).expect("rm");
    assert_eq!(
        reseal_from(keys, ("local", "firewall")),
        ("org_1".into(), "vm_fw".into())
    );
}

#[test]
fn a_store_that_could_not_be_sealed_keeps_the_reseal_for_the_next_start() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().expect("dir");
    let keys = dir.path().join("keys");
    let stores = dir.path().join("state");
    std::fs::create_dir_all(&keys).expect("keys");
    std::fs::create_dir_all(&stores).expect("state");
    let key = base64::engine::general_purpose::STANDARD.encode([7u8; 32]);
    let key_path = keys.join("box_key");
    std::fs::write(&key_path, &key).expect("box key");
    let v = json!({"x": 1});
    std::fs::write(
        stores.join("llm.enc"),
        cc_crypto::enc_file::encrypt_json(&v, &key, "local:firewall:llm").expect("seal"),
    )
    .expect("write");
    let reseal = json!({"from_org": "local", "from_box": "firewall", "to_org": "org_1", "to_box": "vm_fw"});
    std::fs::write(keys.join(RESEAL_FILE), reseal.to_string()).expect("reseal");
    // Running as other ids: nothing is done, the file stays.
    assert_eq!(
        reseal_pending_at(&keys, &key_path, ("local", "firewall"), std::slice::from_ref(&stores)),
        None
    );
    assert!(keys.join(RESEAL_FILE).exists());
    // A store it cannot write: not sealed again, the file stays for next time.
    std::fs::set_permissions(stores.join("llm.enc"), std::fs::Permissions::from_mode(0o400)).expect("ro");
    let unwritable = std::fs::OpenOptions::new()
        .write(true)
        .open(stores.join("llm.enc"))
        .is_err();
    if unwritable {
        assert_eq!(
            reseal_pending_at(&keys, &key_path, ("org_1", "vm_fw"), std::slice::from_ref(&stores)),
            Some(0)
        );
        assert!(keys.join(RESEAL_FILE).exists(), "kept for the next start");
    }
    std::fs::set_permissions(stores.join("llm.enc"), std::fs::Permissions::from_mode(0o600)).expect("rw");
    assert_eq!(
        reseal_pending_at(&keys, &key_path, ("org_1", "vm_fw"), std::slice::from_ref(&stores)),
        Some(1)
    );
    assert!(!keys.join(RESEAL_FILE).exists(), "done");
    let raw = std::fs::read_to_string(stores.join("llm.enc")).expect("read");
    assert_eq!(
        cc_crypto::enc_file::decrypt_json(&raw, &key, "org_1:vm_fw:llm").expect("open"),
        v
    );
}

#[test]
fn the_consoles_key_is_one_ed25519_pem_block() {
    let nonce = "ab".repeat(32);
    let mut two = adoption(&nonce);
    two.saas_public_key = format!("{PEM}{PEM}");
    assert!(
        check_reply(CODE, &nonce, ORIGIN, &reply(&two, CODE)).is_err(),
        "two blocks"
    );
    let mut bad = adoption(&nonce);
    bad.saas_public_key = "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n".into();
    assert!(
        check_reply(CODE, &nonce, ORIGIN, &reply(&bad, CODE)).is_err(),
        "not a key"
    );
}

#[test]
fn the_machine_name_is_the_hosts_when_the_cli_passes_it() {
    let s = |v: &str| Some(v.to_string());
    // In a container /etc/hostname is its id: the host's name, passed in, wins (F7).
    assert_eq!(hostname_from(s("ul-dock"), s("d59d3ecc7a25\n"), None), "ul-dock");
    // A name that is not a plain host name is not taken.
    assert_eq!(hostname_from(s("a b;c"), s("d59d3ecc7a25\n"), None), "d59d3ecc7a25");
    assert_eq!(hostname_from(s(""), None, s("env-host")), "env-host");
    assert_eq!(hostname_from(None, None, None), "firewall");
}
