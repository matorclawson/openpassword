// Spending on connected services: budgets in integer microdollars and a ledger that is only added to. A call's cost is
// reserved in the transaction that claims it, and stays reserved until it is settled or released.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Refusal } from './refusal.ts'
import type { Quote } from './spend-prices.ts'

// Above this the owner types the amount twice.
export const LARGE = 1000000000000

export type Call = { id: string; tenant: string; grant: string; agent: string; server: string; service: string; tool: string }
export type Budget = { id: string; grant_id: string; server: string; cap_microusd: number; expires: number | null; revoked: number | null }

export function spendLedger(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS mcp_budgets(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,grant_id TEXT NOT NULL,server TEXT NOT NULL,cap_microusd INTEGER NOT NULL,expires INTEGER,created INTEGER NOT NULL,revoked INTEGER);
    CREATE TABLE IF NOT EXISTS mcp_rates(server TEXT PRIMARY KEY,microusd_per_credit INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_spend(seq INTEGER PRIMARY KEY AUTOINCREMENT,entry_id TEXT NOT NULL UNIQUE,tenant TEXT NOT NULL,budget_id TEXT,call_id TEXT,grant_id TEXT NOT NULL,agent TEXT NOT NULL,service TEXT NOT NULL,tool TEXT,kind TEXT NOT NULL,amount_microusd INTEGER,credits INTEGER,rate INTEGER,priced TEXT,note TEXT,at INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS mcp_spend_reserve ON mcp_spend(call_id) WHERE kind='reserve';
    CREATE UNIQUE INDEX IF NOT EXISTS mcp_spend_end ON mcp_spend(call_id) WHERE kind IN ('settle','release');
    CREATE INDEX IF NOT EXISTS mcp_spend_budget ON mcp_spend(budget_id);
    CREATE TRIGGER IF NOT EXISTS mcp_spend_kept BEFORE DELETE ON mcp_spend BEGIN SELECT RAISE(ABORT,'The spend ledger is only added to'); END;
    CREATE TRIGGER IF NOT EXISTS mcp_spend_fixed BEFORE UPDATE ON mcp_spend BEGIN SELECT RAISE(ABORT,'The spend ledger is only added to'); END;`)
  type Row = Record<string, any>
  const write = (e: Row) =>
    db
      .prepare('INSERT INTO mcp_spend(entry_id,tenant,budget_id,call_id,grant_id,agent,service,tool,kind,amount_microusd,credits,rate,priced,note,at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(e.entry_id ?? randomUUID(), e.tenant, e.budget_id ?? null, e.call_id ?? null, e.grant_id, e.agent, e.service, e.tool ?? null, e.kind, e.amount_microusd ?? null, e.credits ?? null, e.rate ?? null, e.priced ?? null, e.note ?? null, Date.now())

  // Sums in BigInt: a total that no longer fits a number is refused, not rounded.
  const total = (values: unknown[]) => {
    const sum = values.reduce<bigint>((a, v) => a + BigInt(v as number), 0n)
    if (sum > BigInt(Number.MAX_SAFE_INTEGER)) throw new Refusal(409, 'The spend total is out of range')
    return Number(sum)
  }
  // Reservations of calls with no settlement or release yet.
  const open = "kind='reserve' AND NOT EXISTS(SELECT 1 FROM mcp_spend e WHERE e.call_id=s.call_id AND e.kind IN ('settle','release'))"
  function spent(budget: string) {
    const amounts = (where: string) =>
      db
        .prepare('SELECT amount_microusd AS a FROM mcp_spend s WHERE budget_id=? AND amount_microusd IS NOT NULL AND ' + where)
        .all(budget)
        .map((r) => r.a)
    const held = total(amounts(open))
    // Calls whose cost nobody knows: counted, never added as nothing.
    const unknown = Number(
      db
        .prepare("SELECT count(*) AS n FROM mcp_spend s WHERE budget_id=? AND kind='reserve' AND amount_microusd IS NULL AND NOT EXISTS(SELECT 1 FROM mcp_spend e WHERE e.call_id=s.call_id AND (e.kind='release' OR (e.kind IN ('settle','correct') AND e.amount_microusd IS NOT NULL)))")
        .get(budget)!.n,
    )
    return { used: total([held, ...amounts("kind IN ('settle','correct')")]), held, unknown }
  }

  // The newest budget of this agent on this service, live or not.
  const latest = (grant: string, server: string) =>
    db.prepare('SELECT * FROM mcp_budgets WHERE grant_id=? AND server=? ORDER BY rowid DESC LIMIT 1').get(grant, server) as
      | Budget
      | undefined
  const live = (b: Budget | undefined) => !!b && !b.revoked && (b.expires === null || b.expires > Date.now())

  const reservation = (call: string) =>
    db.prepare("SELECT * FROM mcp_spend WHERE call_id=? AND kind='reserve'").get(call) as Row | undefined
  const ended = (call: string) =>
    db.prepare("SELECT * FROM mcp_spend WHERE call_id=? AND kind IN ('settle','release')").get(call) as Row | undefined
  // What the call costs as it stands: its settlement and every correction, or null while nobody knows.
  function cost(call: string) {
    const amounts = db
      .prepare("SELECT amount_microusd AS a FROM mcp_spend WHERE call_id=? AND kind IN ('settle','correct') AND amount_microusd IS NOT NULL")
      .all(call)
      .map((r) => r.a)
    return amounts.length ? total(amounts) : null
  }
  // The entry that follows a reservation carries its budget and labels.
  const after = (r: Row, kind: string, more: Row) => write({ ...r, entry_id: undefined, note: null, ...more, kind })

  return {
    spent,
    latest,
    live,
    reservation,
    ended,
    cost,
    rate: (server: string) => db.prepare('SELECT microusd_per_credit AS r FROM mcp_rates WHERE server=?').get(server)?.r as number | undefined,
    // Inside the claiming transaction. Refuses when a known cost does not fit the budget.
    reserve(call: Call, budget: Budget | undefined, price: Quote | null) {
      if (budget && price && total([spent(budget.id).used, price.amount]) > budget.cap_microusd)
        throw new Refusal(402, 'The budget does not cover this call: ask the owner to top it up, then send the same key again')
      write({
        tenant: call.tenant,
        budget_id: budget?.id,
        call_id: call.id,
        grant_id: call.grant,
        agent: call.agent,
        service: call.service,
        tool: call.tool,
        kind: 'reserve',
        amount_microusd: price?.amount,
        credits: price?.credits,
        rate: price?.rate,
        priced: price?.priced,
      })
    },
    // The service answered: it may have charged, so the reserved ceiling counts.
    settle(call: string) {
      const r = reservation(call)
      if (r && !ended(call)) after(r, 'settle', {})
    },
    // The owner's word on a call that was held.
    resolve(call: string, amount: number | 'release', note: string) {
      const r = reservation(call)!
      if (amount === 'release') after(r, 'release', { note })
      else after(r, 'settle', { amount_microusd: amount, note })
    },
    // Sets what a settled call cost; the ledger records the change. The same entry id with the same call, amount and
    // note writes once; with anything else it is refused. True when something was written.
    correct(call: string, entry: string, amount: number, note: string) {
      const before = db.prepare('SELECT seq,call_id,kind,note FROM mcp_spend WHERE entry_id=?').get(entry) as Row | undefined
      if (before) {
        const then = db
          .prepare("SELECT amount_microusd AS a FROM mcp_spend WHERE call_id=? AND seq<=? AND kind IN ('settle','correct') AND amount_microusd IS NOT NULL")
          .all(call, before.seq)
          .map((r) => r.a)
        if (before.call_id !== call || before.kind !== 'correct' || before.note !== note || total(then) !== amount)
          throw new Refusal(409, 'This entry id was used for another correction')
        return false
      }
      after(reservation(call)!, 'correct', { entry_id: entry, amount_microusd: amount - (cost(call) ?? 0), note })
      return true
    },
    cap(tenant: string, budget: Budget, agent: string, service: string, delta: number) {
      write({ tenant, budget_id: budget.id, grant_id: budget.grant_id, agent, service, kind: 'cap', amount_microusd: delta })
    },
  }
}
