// What the keeper keeps on disk. One file for the adopted snapshot and its work list, one for the identity counter and one
// for each lease. Every monotonic value kept here is kept with the boot it belongs to (the work list's `boot`, a lease
// record's `boot`) and is never read in another. A lease's record is written before the host is changed for it, and is
// changed only under that lease's removal lock, so the timer-run remover and the keeper never write it at once.
import { z } from 'zod'
import type { HostFiles } from './driver.ts'

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
const count = z.number().int().min(0)
export const counts = z.record(z.string().max(40), count)

export const lease = z
  .object({
    lease: uuid,
    user: z.string(),
    // No identity when the lease was refused before an account could be made.
    uid: count.nullable(),
    // The deadline an armed timer enforces, and an earlier one adopted but not yet enforced: values of the monotonic
    // clock of the boot the lease was made in (milliseconds). Nothing here depends on how the wall clock is set.
    until: count,
    requestedUntil: count.nullable(),
    // The quota the broker fixed for the lease. A record made before quotas came with each lease has none, and the
    // keeper's former constants stand in for it (`limits.quotaBytes`, `limits.quotaInodes`).
    bytes: count.optional(),
    files: count.optional(),
    // A deploy target's host group, joined when the account is made and left when it is removed.
    group: z.string().regex(/^op-deploy-[a-z0-9-]{1,22}$/).optional(),
    // The broker's end as adopted (its clock), and the one it has been told is enforced.
    brokerEnd: count,
    toldEnd: count.nullable(),
    // Removed because the host restarted: the broker is told so, as a live lease is removed early. `endedBoot` is the
    // boot in which the removal was verified, kept so that a report made again later names the same one.
    restarted: z.boolean(),
    endedBoot: z.string().nullable(),
    firstSeen: count,
    boot: z.string(),
    step: z.enum(['creating', 'ready', 'removing', 'removed', 'unclean', 'refused']),
    // Why it was refused or ended early, for the owner.
    why: z.string().max(100).nullable(),
    // A lease whose creation failed is reported failed before its removal is reported.
    failed: z.boolean(),
    counts: counts.nullable(),
    // Which reports the broker has taken.
    told: z.array(z.enum(['ready', 'failed', 'removed', 'unclean'])),
  })
  .strict()
export type Lease = z.infer<typeof lease>

const work = z
  .object({
    action: z.enum(['create', 'remove', 'shorten', 'cleanup', 'retell']),
    lease: uuid,
    user: z.string(),
    // The end the broker states (seconds), and the deadline to enforce on this host's monotonic clock (milliseconds).
    end: count,
    until: count,
    // For `create`: the quota and any host group from the list.
    bytes: count.optional(),
    files: count.optional(),
    group: z.string().regex(/^op-deploy-[a-z0-9-]{1,22}$/).optional(),
    done: z.boolean(),
  })
  .strict()
export type Work = z.infer<typeof work>

export const adoption = z
  .object({
    sequence: count,
    // The pinned snapshot key the sequence was counted under: another key starts another count.
    key: z.string(),
    // The boot the work was planned in. Its deadlines are values of that boot's monotonic clock and mean nothing in
    // another.
    boot: z.string(),
    wanted: z.array(
      z
        .object({
          lease: uuid,
          user: z.string(),
          end: count,
          bytes: count.optional(),
          files: count.optional(),
          group: z.string().regex(/^op-deploy-[a-z0-9-]{1,22}$/).optional(),
        })
        .strict(),
    ),
    work: z.array(work),
  })
  .strict()
export type Adoption = z.infer<typeof adoption>

export function records(files: HostFiles) {
  // A file that cannot be read as it was written stops the keeper: nothing is guessed about what is on the host.
  async function load<T>(name: string, shape: z.ZodType<T>): Promise<T | null> {
    const text = await files.read(name)
    return text === null ? null : shape.parse(JSON.parse(text))
  }
  const path = (id: string) => 'leases/' + id + '.json'
  return {
    adoption: async () => (await load('adoption.json', adoption)) ?? { sequence: 0, key: '', boot: '', wanted: [], work: [] },
    saveAdoption: (value: Adoption) => files.write('adoption.json', JSON.stringify(adoption.parse(value))),
    lease: (id: string) => load(path(id), lease),
    saveLease: (value: Lease) => files.write(path(value.lease), JSON.stringify(lease.parse(value))),
    async leases() {
      const out: Lease[] = []
      for (const name of (await files.list('leases')).sort()) {
        const found = await load('leases/' + name, lease)
        if (found) out.push(found)
      }
      return out
    },
    // Identities are handed out upwards and never again: the counter moves before the identity is used.
    nextId: async (first: number) =>
      (await load('identity.json', z.object({ next: count }).strict()))?.next ?? first,
    saveNextId: (next: number) => files.write('identity.json', JSON.stringify({ next })),
  }
}
export type Records = ReturnType<typeof records>
