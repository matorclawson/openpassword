// Same loopback HTTP protocol as server/dostoevsky/index.js.
// One publisher, one long-poll reader, fresh isolated gateway per trial.
use reqwest::{blocking::Client, header::CONTENT_TYPE, redirect::Policy};
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    io::{BufRead, BufReader},
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
struct Gateway(Child, PathBuf);
impl Drop for Gateway {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
        let _ = std::fs::remove_dir_all(&self.1);
    }
}
fn quantiles(mut times: Vec<u128>) -> [u128; 3] {
    times.sort_unstable();
    [50, 95, 99].map(|p| times[(times.len() * p).div_ceil(100) - 1])
}
fn client() -> Client {
    Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap()
}
fn main() {
    let bin = std::env::args_os().nth(1).expect("path to gateway");
    let count = std::env::args()
        .nth(2)
        .map(|n| n.parse::<usize>().unwrap())
        .unwrap_or(3000);
    assert!((1..=100000).contains(&count));
    let paced = match std::env::args().nth(3).as_deref() {
        None | Some("stream") => false,
        Some("paced") => true,
        _ => panic!("choose stream or paced"),
    };
    let warmup = 100;
    let mut bytes = [0; 32];
    SystemRandom::new().fill(&mut bytes).unwrap();
    let token: String = bytes.iter().map(|x| format!("{x:02x}")).collect();
    let dir = std::env::temp_dir().join(format!("gateway-test-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let mut gateway = Gateway(
        Command::new(bin)
            .args(["-listen", "127.0.0.1:0", "-data"])
            .arg(&dir)
            .args(["-max-journal-mib", "16"])
            .env_clear()
            .env("DOSTOEVSKY_TOKEN", &token)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
        dir,
    );
    let mut line = String::new();
    BufReader::new(gateway.0.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let port: u16 = line
        .trim()
        .strip_prefix("listening 127.0.0.1:")
        .unwrap()
        .strip_suffix(" (tls=false)")
        .unwrap()
        .parse()
        .unwrap();
    let base = format!("http://127.0.0.1:{port}/dostoevsky/client/v1");
    let writer = client();
    let reader = client();
    let payload = |i: usize| format!("[[{},\"activity\"]]", i + 1);
    let now = Instant::now();
    let mut publish = vec![];
    let mut starts = vec![];
    // Paced trials wait for the subscriber before sending the next event.
    // Stream trials include subscriber backlog in end-to-end latency.
    let (sent, received) = std::sync::mpsc::sync_channel(0);
    let reads = std::thread::scope(|scope| {
        let token_ref = &token;
        let base_ref = &base;
        let thread = scope.spawn(move || {
            let (token, base) = (token_ref, base_ref);
            let mut seen = vec![];
            for i in 0..count + warmup {
                let resp = reader
                    .get(format!(
                        "{base}/read?topic=events&partition=0&offset={i}&wait_ms=10000"
                    ))
                    .bearer_auth(token)
                    .header(CONTENT_TYPE, "application/octet-stream")
                    .send()
                    .unwrap();
                assert_eq!(resp.status(), 200);
                assert_eq!(resp.headers()["Dostoevsky-Offset"], i.to_string());
                assert_eq!(resp.bytes().unwrap().as_ref(), payload(i).as_bytes());
                if i >= warmup {
                    seen.push(now.elapsed().as_micros())
                }
                if paced {
                    sent.send(()).unwrap()
                }
            }
            seen
        });
        for i in 0..count + warmup {
            let t = now.elapsed().as_micros();
            let resp = writer
                .post(format!("{base}/publish?topic=events&key=&id="))
                .bearer_auth(&token)
                .header(CONTENT_TYPE, "application/octet-stream")
                .body(payload(i))
                .send()
                .unwrap();
            assert!(
                resp.status().is_success(),
                "publish status {}",
                resp.status()
            );
            assert_eq!(resp.headers()["Dostoevsky-Offset"], i.to_string());
            let _ = resp.bytes().unwrap();
            if i >= warmup {
                starts.push(t);
                publish.push(now.elapsed().as_micros() - t)
            }
            if paced {
                received.recv().unwrap()
            }
        }
        thread.join().unwrap()
    });
    let elapsed = now.elapsed().as_micros() - starts[0];
    let delivery = reads
        .into_iter()
        .zip(starts)
        .map(|(end, start)| end - start)
        .collect();
    println!(
        "{}",
        serde_json::json!({"mode":if paced {"paced"} else {"stream"},"count":count,"warmup":warmup,"events_per_second":count as u128*1000000/elapsed,"publish_us":quantiles(publish),"delivery_us":quantiles(delivery)})
    );
}
