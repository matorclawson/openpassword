// The pages, the five spaces they sit in, and each page's address.
import { Activity, Building2, House, Download, Info, KeyRound, LockKeyhole, Monitor, ShieldCheck, Users } from 'lucide-react'
export const tabs = [
  ['Overview', House],
  ['Team', Building2],
  ['Vault items', LockKeyhole],
  ['Private vault', LockKeyhole],
  ['Agent access', KeyRound],
  ['Approvals', ShieldCheck],
  ['Usage', Activity],
  ['Activity', Activity],
  ['Workspace', Building2],
  ['People', Users],
  ['Computers', Monitor],
  ['Security', ShieldCheck],
  ['Applications', Building2],
  ['Updates', Download],
  ['About', Info],
] as const
export type Tab = (typeof tabs)[number][0]
// The sidebar has five spaces. A space with several pages shows them as tabs above its content; every page keeps its address.
export const spaces: { name: string; home: Tab; pages: Tab[] }[] = [
  { name: 'Activity', home: 'Activity', pages: ['Activity', 'Usage'] },
  { name: 'Overview', home: 'Overview', pages: ['Overview'] },
  { name: 'Vault', home: 'Vault items', pages: ['Vault items', 'Private vault'] },
  { name: 'Approvals', home: 'Approvals', pages: ['Approvals'] },
  {
    name: 'Agents & Access',
    home: 'Agent access',
    pages: ['Agent access'],
  },
  { name: 'Settings', home: 'Workspace', pages: ['Workspace', 'People', 'Computers', 'Security', 'Applications', 'Team', 'Updates', 'About'] },
]
export const paths: Record<Tab, string> = {
  Overview: '/overview',
  'Team': '/settings/team',
  Updates: '/settings/updates',
  About: '/settings/about',
  'Agent access': '/agents',
  Approvals: '/approvals',
  Usage: '/activity/usage',
  Activity: '/activity',
  'Vault items': '/vault',
  'Private vault': '/vault/private',
  Workspace: '/settings',
  People: '/settings/people',
  Computers: '/settings/computers',
  Security: '/settings/security',
  Applications: '/settings/applications',
}
