import './style.css'
import { version } from '../package.json'
export const metadata = {
  title: 'OpenPassword · Workspace',
  description: 'Manage provider connections and scoped access.',
}
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-zeo-app="openpassword" suppressHydrationWarning>
      <head>
        {/* The script and the styles name the theme the same way, so a page of one release must not run another's script. */}
        <script src={'/appearance.js?v=' + version} />
      </head>
      <body>{children}</body>
    </html>
  )
}
