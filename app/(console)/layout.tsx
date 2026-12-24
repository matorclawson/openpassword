import { ConsoleShell } from '../console/shell'

export default function ConsoleLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <ConsoleShell />
      {children}
    </>
  )
}
