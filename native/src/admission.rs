//! Experimental single-writer queue for synthetic reservations. Inputs are
//! already verified. This is not a substitute for broker authorization.
use rusqlite::{params, Connection, TransactionBehavior};
use std::{
    sync::mpsc::{self, Receiver, SyncSender},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Decision {
    Reserved,
    Replay,
    Expired,
    Insufficient,
    Invalid,
    Busy,
    StorageFailure,
}
pub struct Request {
    pub host: String,
    pub nonce: String,
    pub workspace: String,
    pub amount: i64,
    pub expires_ms: i64,
}
struct Job(Request, SyncSender<Decision>);
#[derive(Clone)]
pub struct Writer(SyncSender<Job>);
impl Writer {
    pub fn start(
        mut db: Connection,
        capacity: usize,
        limit: usize,
    ) -> (Self, thread::JoinHandle<Vec<usize>>) {
        assert!((1..=128).contains(&limit) && capacity > 0);
        let (send, recv) = mpsc::sync_channel::<Job>(capacity);
        let handle = thread::spawn(move || {
            let mut histogram = vec![0; limit + 1];
            while let Ok(first) = recv.recv() {
                let mut jobs = vec![first];
                jobs.extend(recv.try_iter().take(limit - 1));
                histogram[jobs.len()] += 1;
                let outcomes = commit_group(&mut db, &jobs);
                for (i, Job(_, reply)) in jobs.into_iter().enumerate() {
                    let _ =
                        reply.send(outcomes.as_ref().map_or(Decision::StorageFailure, |v| v[i]));
                }
            }
            histogram
        });
        (Self(send), handle)
    }
    pub fn submit(&self, request: Request) -> Receiver<Decision> {
        let (send, recv) = mpsc::sync_channel(1);
        if let Err(e) = self.0.try_send(Job(request, send)) {
            let (job, why) = match e {
                mpsc::TrySendError::Full(j) => (j, Decision::Busy),
                mpsc::TrySendError::Disconnected(j) => (j, Decision::StorageFailure),
            };
            let _ = job.1.send(why);
        }
        recv
    }
}
fn commit_group(db: &mut Connection, jobs: &[Job]) -> rusqlite::Result<Vec<Decision>> {
    use Decision::*;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut result = Vec::with_capacity(jobs.len());
    for Job(r, _) in jobs {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| rusqlite::Error::InvalidQuery)?
            .as_millis();
        result.push(
            if r.amount <= 0 || r.workspace.is_empty() || r.host.is_empty() || r.nonce.is_empty() {
                Invalid
            } else if r.expires_ms <= 0 || now >= r.expires_ms as u128 {
                Expired
            } else if tx.execute(
                "INSERT INTO host_nonces VALUES(?,?,?) ON CONFLICT(host,nonce) DO NOTHING",
                params![r.host, r.nonce, r.expires_ms],
            )? == 0
            {
                Replay
            } else {
                tx.execute_batch("SAVEPOINT debit")?;
                let changed = tx.execute(
                    "UPDATE budget SET balance=balance-?1 WHERE id=?2 AND balance>=?1",
                    params![r.amount, r.workspace],
                )?;
                if changed == 0 {
                    tx.execute_batch("ROLLBACK TO debit; RELEASE debit")?;
                    Insufficient
                } else {
                    tx.execute(
                        "INSERT INTO reservation VALUES(?,?,?,?)",
                        params![r.host, r.nonce, r.workspace, r.amount],
                    )?;
                    tx.execute_batch("RELEASE debit")?;
                    Reserved
                }
            },
        );
    }
    tx.commit()?;
    Ok(result)
}
#[cfg(test)]
mod tests {
    use super::*;
    use Decision::*;
    fn setup() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE host_nonces(host,nonce,expires,PRIMARY KEY(host,nonce));
        CREATE TABLE reservation(host,nonce,workspace,amount);
        CREATE TABLE budget(id PRIMARY KEY,balance);INSERT INTO budget VALUES('w',2);",
        )
        .unwrap();
        db
    }
    fn request(n: &str, amount: i64) -> Request {
        Request {
            host: "h".into(),
            nonce: n.into(),
            workspace: "w".into(),
            amount,
            expires_ms: i64::MAX,
        }
    }
    #[test]
    fn partial_refusal_spends_nonce() {
        let mut db = setup();
        let mut expired = request("e", 1);
        expired.expires_ms = 1;
        let jobs = [
            request("a", 3),
            request("a", 1),
            request("b", 2),
            expired,
            request("x", -1),
        ]
        .map(|r| Job(r, mpsc::sync_channel(1).0));
        assert_eq!(
            commit_group(&mut db, &jobs).unwrap(),
            [Insufficient, Replay, Reserved, Expired, Invalid]
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM reservation", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }
    #[test]
    fn deferred_commit_error_rolls_back_group() {
        let mut db = setup();
        db.execute_batch("PRAGMA foreign_keys=ON; CREATE TABLE broken(w REFERENCES budget(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER bad AFTER INSERT ON reservation BEGIN INSERT INTO broken VALUES('missing'); END;").unwrap();
        let jobs = [Job(request("a", 1), mpsc::sync_channel(1).0)];
        assert!(commit_group(&mut db, &jobs).is_err());
        assert_eq!(
            db.query_row("SELECT count(*) FROM host_nonces", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        db.execute_batch("DROP TRIGGER bad").unwrap();
        assert_eq!(commit_group(&mut db, &jobs).unwrap(), [Reserved]);
    }
}
