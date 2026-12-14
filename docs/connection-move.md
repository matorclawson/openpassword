# Moving a connection to another workspace

The owner can move a connection from the workspace it is in to another workspace. The agent access that uses the
connection, its incoming webhooks and the computers that access is bound to go with it. The connection's secret is
sealed with the connection's own id, not with its workspace, so nothing is encrypted again: the account is not asked to
consent again, and the agent's tokens keep working.

## Plan, then move

1. Switch to the workspace the connection is in.
2. Read the plan, which changes nothing:

   `GET /admin/connections/{id}/move?workspace={target}&hosts={old}:{new},{old}:{new}`

   It answers with the connection, the target workspace, each agent access with the computer it is bound to and the one
   it will be bound to, the webhooks, the stop switches of both workspaces (and whether they differ), and `blockers`.
3. Move it, when `blockers` is empty:

   `POST /admin/connections/{id}/move` with `{"workspace": "{target}", "hosts": {"{old}": "{new}"}}`

   This needs a passkey: without one enrolled it is refused, and with one the console asks for it. The move happens in
   one transaction, or not at all. The old workspace's activity records `Connection moved to {target}` and the target's
   records `Connection moved from {old}`. If anything stops the move, the answer is 409 `connection_move_blocked`, with
   the same plan.

Only the console's owner, who owns every workspace, can move a connection. A member cannot.

## Computers

A computer belongs to one workspace. A computer that serves several workspaces, such as a shared build host, is
enrolled once in each, with its own identity folder and bridge for each. For every computer that the connection's agent
access is bound to, `hosts` names its counterpart: the same machine's enrollment in the target workspace. The move
rebinds each agent access to that counterpart. After the move, the agent signs through the target workspace's bridge.

## What stops a move

| Code | Why | What to do |
| --- | --- | --- |
| `personal_connection` | The connection is personal, or shared with chosen people of the old workspace. | Make it an organization connection first. |
| `work_in_progress` | A call, a batch or an issue run on it has not finished, or a write was approved and has not run yet. | Wait for it, or end it. |
| `staged_files` | Files staged for it have not expired. | Wait for them to expire. |
| `linked_item` | A vault item is linked to it. Vault items stay in their workspace. | Unlink it. |
| `member_issued_access` | A member issued agent access to it. Members belong to one workspace. | The owner issues that access again after the move. |
| `computer_without_counterpart` | Agent access is bound to a computer with no counterpart in the target workspace. | Enroll that computer in the target workspace, and name the pair in `hosts`. |

Each blocker lists the ids it is about.

## What does not move

- Finished work and its records stay in the old workspace as history.
- Activity stays where it was written.
- Stop switches belong to each workspace. The target's switches apply from the move on. The plan shows both sets.
