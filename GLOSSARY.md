# Glossary

One name for each thing, used everywhere a person reads it: every screen, URL, CLI command, help text, error message, email and doc. The code may keep older internal names (for example the `grants` table and the `/admin/grants` API path); people never see them. `tests/retired-terms.test.ts` fails when a retired term reaches a user-facing string, and `app/glossary.ts` holds the list it checks.

| Name | Meaning |
| --- | --- |
| Agent access | What one agent may do: which connection, which operations, for how long and under which limits. You give it, approve it and revoke it on the Agent access page (`/agent-access`). |
| Connection | A provider account that OpenPassword holds the key or login for. Agents use it through agent access and never see the key. |
| Computer | A machine connected to the workspace (`openpassword host connect`). Agents on it ask for their own agent access through it. |
| Approval | The owner's yes or no to something an agent asked for, confirmed with a passkey where it matters. |
| Activity | The owner's home page (`/activity`): every event and everything waiting for the owner. |
| Owner | The person who controls the workspace and approves with a passkey. |
| Member | A person the owner added to the workspace, as a viewer or an editor. |
| Workspace | One team's connections, computers, agent access, members and history. |
| Pairing request | An agent's request to be given agent access, shown to the owner until it is approved, refused or expires. |
| Passkey | The way a person signs in and confirms approvals with their device (Touch ID, Windows Hello, a phone or a security key). Not "fingerprint": a key fingerprint is the digest of a key, compared by eye. |

## Retired terms

Never shown to people: **grant**, **grants**, **Access grants**, **Agent grant**. Say *agent access* instead ("give agent access", "revoke this agent access", "agent access unavailable").

Never shown for signing in or approving: **fingerprint**. Say *passkey* ("Sign in with passkey", "Set up a passkey"). *Key fingerprint* and *recipient fingerprint* stay: they name a digest, not a way to sign in.
