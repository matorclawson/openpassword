// The pages, the five spaces they sit in, and each page's address.
import { Activity, Blocks, Building2, Download, KeyRound, LockKeyhole, ShieldCheck, Vault } from 'lucide-react'
export const tabs = [
  ['Team overview', Building2],
  ['Vault items', LockKeyhole],
  ['Private vault', LockKeyhole],
  ['Connections', Vault],
  ['Integrations', Blocks],
  ['Agent access', KeyRound],
  ['Approvals', ShieldCheck],
  ['Consumption', Activity],
  ['Activity', Activity],
  ['Workspace', Building2],
  ['Updates', Download],
] as const
export type Tab = (typeof tabs)[number][0]
// The sidebar has five spaces. A space with several pages shows them as tabs above its content; every page keeps its address.
export const spaces: { name: string; home: Tab; pages: Tab[] }[] = [
  { name: 'Vault', home: 'Vault items', pages: ['Vault items', 'Private vault'] },
  { name: 'Approvals', home: 'Approvals', pages: ['Approvals'] },
  {
    name: 'Agents & Access',
    home: 'Agent access',
    pages: ['Agent access', 'Connections', 'Integrations'],
  },
  { name: 'Activity', home: 'Activity', pages: ['Activity', 'Consumption'] },
  { name: 'Settings', home: 'Workspace', pages: ['Workspace', 'Updates', 'Team overview'] },
]
export const paths: Record<Tab, string> = {
  'Team overview': '/settings/team',
  Updates: '/settings/updates',
  Connections: '/connections',
  Integrations: '/integrations',
  'Agent access': '/agents',
  Approvals: '/approvals',
  Consumption: '/activity/usage',
  Activity: '/activity',
  'Vault items': '/vault',
  'Private vault': '/vault/private',
  Workspace: '/settings',
}
