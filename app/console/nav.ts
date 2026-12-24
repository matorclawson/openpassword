// The pages, the five spaces they sit in, and each page's address.
import { Activity, Building2, Download, House, KeyRound, LockKeyhole, Monitor, ShieldCheck, Users } from 'lucide-react'
export const tabs = [
  ['Overview', House],
  ['Team overview', Building2],
  ['Vault items', LockKeyhole],
  ['Private vault', LockKeyhole],
  ['Agent access', KeyRound],
  ['Approvals', ShieldCheck],
  ['Consumption', Activity],
  ['Activity', Activity],
  ['Workspace', Building2],
  ['People', Users],
  ['Computers', Monitor],
  ['Security', ShieldCheck],
  ['Applications', Building2],
  ['Updates', Download],
] as const
export type Tab = (typeof tabs)[number][0]
// The sidebar has five spaces. A space with several pages shows them as tabs above its content; every page keeps its address.
export const spaces: { name: string; home: Tab; pages: Tab[] }[] = [
  { name: 'Overview', home: 'Overview', pages: ['Overview'] },
  { name: 'Vault', home: 'Vault items', pages: ['Vault items', 'Private vault'] },
  { name: 'Approvals', home: 'Approvals', pages: ['Approvals'] },
  {
    name: 'Agents & Access',
    home: 'Agent access',
    pages: ['Agent access'],
  },
  { name: 'Activity', home: 'Activity', pages: ['Activity', 'Consumption'] },
  { name: 'Settings', home: 'Workspace', pages: ['Workspace', 'People', 'Computers', 'Security', 'Applications', 'Updates', 'Team overview'] },
]
export const paths: Record<Tab, string> = {
  Overview: '/',
  'Team overview': '/settings/team',
  Updates: '/settings/updates',
  'Agent access': '/agents',
  Approvals: '/approvals',
  Consumption: '/activity/usage',
  Activity: '/activity',
  'Vault items': '/vault',
  'Private vault': '/vault/private',
  Workspace: '/settings',
  People: '/settings/people',
  Computers: '/settings/computers',
  Security: '/settings/security',
  Applications: '/settings/applications',
}
