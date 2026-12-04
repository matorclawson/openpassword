// What the "what may it reach" field means for each service that has one.
export const resourceFields: Record<string, { label: string; example: string; needed?: true }> = {
  google_workspace: { label: 'Gmail label IDs it may read', example: 'INBOX, Label_123' },
  google_sheets: { label: 'Spreadsheet IDs it may use', example: '1AbC…xyz', needed: true },
  supabase_data: { label: 'Database tables it may use', example: 'contacts, orders', needed: true },
  revolut: { label: 'Account IDs it may read', example: 'The account’s ID in Revolut', needed: true },
  loops: { label: 'Mailing list IDs it may use', example: 'The list’s ID in Loops' },
  hubspot: {
    label: 'Folders it may use for templates and issue files',
    example: 'newsletter/, /issues/',
  },
}
