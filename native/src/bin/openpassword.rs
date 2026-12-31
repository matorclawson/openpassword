//! Experimental dual-proof client. Never accepts a key as a command argument.
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use reqwest::{blocking::Client, redirect::Policy, Url};
use ring::{
    digest::{digest, SHA256},
    signature::{Ed25519KeyPair, KeyPair},
};
use serde_json::{json, Value};
use std::{
    env,
    io::{self, IsTerminal, Read},
    path::PathBuf,
    time::Duration,
};
use zeroize::Zeroizing;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn hash(data: &str) -> String {
    digest(&SHA256, data.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn fingerprint(origin: &str, path: &str, body: &str) -> String {
    hash(&json!([origin, "POST", path, hash(""), hash(body)]).to_string())
}
fn proof(key: &Ed25519KeyPair, origin: &str, path: &str, body: &str, host: &str) -> String {
    let msg = [
        "OpenPassword.agent.1",
        origin,
        "POST",
        path,
        &hash(body),
        host,
    ]
    .join("\n");
    URL_SAFE_NO_PAD.encode(key.sign(msg.as_bytes()))
}
fn origin(s: &str) -> Result<String> {
    let u = Url::parse(s)?;
    let canonical = u.origin().ascii_serialization();
    if s != canonical
        || !(u.scheme() == "https"
            || (u.scheme() == "http"
                && matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
    {
        return Err("invalid origin".into());
    }
    Ok(canonical)
}
fn agent() -> Result<Ed25519KeyPair> {
    if io::stdin().is_terminal() {
        return Err("use a private pipe".into());
    }
    let mut pem = Zeroizing::new(String::with_capacity(4097));
    io::stdin().take(4097).read_to_string(&mut pem)?;
    if pem.len() > 4096 {
        return Err("key length".into());
    }
    let body = pem
        .trim()
        .strip_prefix("-----BEGIN PRIVATE KEY-----")
        .and_then(|s| s.strip_suffix("-----END PRIVATE KEY-----"))
        .ok_or("key")?;
    let mut data = Zeroizing::new(String::with_capacity(body.len()));
    data.extend(body.chars().filter(|c| !c.is_ascii_whitespace()));
    let der = Zeroizing::new(STANDARD.decode(data.as_bytes())?);
    Ed25519KeyPair::from_pkcs8_maybe_unchecked(&der).map_err(|_| "invalid key".into())
}
fn valid_id(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}
fn run() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    if let [command, scope_path, challenge, artifact, expected] = args.as_slice() {
        if command == "release-witness" {
            // Read the independently reviewed scope locally, never from the broker.
            let mut scope_bytes = Vec::new();
            std::fs::File::open(scope_path)?
                .take(8193)
                .read_to_end(&mut scope_bytes)?;
            if scope_bytes.len() > 8192 || URL_SAFE_NO_PAD.decode(challenge)?.len() != 32 {
                return Err("invalid scope".into());
            }
            let scope: openpassword_core::capability::WitnessScope =
                serde_json::from_slice(&scope_bytes)?;
            let mut data = Vec::new();
            std::fs::File::open(artifact)?
                .take(8 * 1024 * 1024 + 1)
                .read_to_end(&mut data)?;
            if data.is_empty() || data.len() > 8 * 1024 * 1024 {
                return Err("artifact length".into());
            }
            let digest: [u8; 32] = digest(&SHA256, &data).as_ref().try_into()?;
            let hex = digest
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>();
            if expected != &hex {
                return Err("artifact mismatch".into());
            }
            let statement = scope.statement(challenge, &digest);
            let signature = agent()?.sign(&statement);
            println!(
                "{}",
                json!({"scope":scope,"challenge":challenge,"sha256":hex,
                "witness_signature":URL_SAFE_NO_PAD.encode(signature.as_ref())})
            );
            return Ok(());
        }
    }
    if args.is_empty() || args == ["--help"] {
        println!("Experimental offline witness: openpassword release-witness TRUSTED_SCOPE.json CHALLENGE FILE EXPECTED_SHA256 (independent operator PKCS#8 PEM on stdin)");
        println!("openpassword status ORIGIN REQUEST_ID\nopenpassword request ORIGIN AGENT NAME HOURS PURPOSE\nSupply the agent PKCS#8 PEM on stdin and set OPENPASSWORD_HOST_SOCKET. No secret values are returned.");
        return Ok(());
    }
    let at = origin(args.get(1).ok_or("origin")?)?;
    let socket = PathBuf::from(env::var_os("OPENPASSWORD_HOST_SOCKET").ok_or("bridge")?);
    if !socket.is_absolute() {
        return Err("socket".into());
    }
    let key = agent()?;
    let (path,body)=match args.as_slice(){
 [cmd,_,id] if cmd=="status" && valid_id(id)=>(format!("/v1/secrets/requests/{id}/status"),"{}".to_string()),
 [cmd,_,agent,name,hours,purpose] if cmd=="request"=>("/v1/secrets/requests".to_string(),json!({"key":URL_SAFE_NO_PAD.encode(key.public_key().as_ref()),"agent":agent,"name":name,"purpose":purpose,"hours":hours.parse::<u16>()?}).to_string()),
 _=>return Err("arguments".into())
 };
    let client = || {
        Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .retry(reqwest::retry::never())
    };
    let bridge = client()
        .unix_socket(socket)
        .timeout(Duration::from_secs(3))
        .build()?;
    let r = bridge
        .get(format!(
            "http://localhost/{}",
            fingerprint(&at, &path, &body)
        ))
        .send()?;
    if r.status() != 200 {
        return Err("host refused".into());
    }
    let mut host = String::new();
    r.take(301).read_to_string(&mut host)?;
    if host.is_empty()
        || host.len() > 300
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err("host proof".into());
    }
    let signature = proof(&key, &at, &path, &body, &host);
    let r = client()
        .timeout(Duration::from_secs(15))
        .build()?
        .post(format!("{at}{path}"))
        .header("OpenPassword-Protocol-Version", "1")
        .header("OpenPassword-Capabilities", "expected-binding")
        .header("OpenPassword-Host", host)
        .header("OpenPassword-Agent", signature)
        .header("Content-Type", "application/json")
        .body(body)
        .send()?;
    if !r.status().is_success()
        || r.headers()
            .get("openpassword-protocol-version")
            .and_then(|v| v.to_str().ok())
            != Some("1")
    {
        return Err("broker refused".into());
    }
    let mut data = Vec::new();
    r.take(16385).read_to_end(&mut data)?;
    if data.len() > 16384 {
        return Err("size".into());
    }
    let answer: Value = serde_json::from_slice(&data)?;
    let id = answer["id"].as_str().ok_or("id")?;
    let state = answer["state"].as_str().ok_or("state")?;
    if !valid_id(id)
        || (args[0] == "status" && args[2] != id)
        || !matches!(
            state,
            "waiting" | "approved" | "denied" | "revoked" | "expired" | "used"
        )
    {
        return Err("invalid response".into());
    }
    println!(
        "{}",
        json!({"id":id,"state":state,"approvals":format!("{at}/approvals")})
    );
    Ok(())
}
fn main() {
    if run().is_err() {
        eprintln!("Request failed. Check the broker origin, host bridge, agent key and arguments with --help.");
        std::process::exit(1)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn origins() {
        for s in [
            "http://example.org",
            "https://a@b",
            "https://a/p",
            "https://a?q",
            "https://a#f",
            "http://127.0.0.1.evil",
        ] {
            assert!(origin(s).is_err());
        }
        assert!(origin("http://127.0.0.1:1234").is_ok());
        assert!(origin("https://example.org").is_ok());
    }
    #[test]
    fn node_vector() {
        let k = Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap();
        let (origin, path, body, host) = (
            "https://example.org",
            "/v1/secrets/requests",
            "{\"purpose\":\"México\"}",
            "host.stamp.nonce.proof",
        );
        assert_eq!(
            fingerprint(origin, path, body),
            "71d68b70c2503f7aaa8cfa0dda0ec5101f174a5b9fb873b8eabbdac382aa771e"
        );
        assert_eq!(proof(&k,origin,path,body,host),"q1lHzf4UMtTf5d930C3A2uIMfaA2744XccAjusj9Gwd2eJL-9i_7EnPphPRLwk24jAQjqMeLauDYlv8RdJJsBA");
    }
}
