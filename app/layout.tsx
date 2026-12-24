import './style.css'
import './hardware.css'
export const metadata = {
  title: 'OpenPassword · Workspace',
  description: 'Manage provider connections and scoped access.',
}
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script src="/appearance.js" />
      </head>
      <body>{children}</body>
    </html>
  )
}
