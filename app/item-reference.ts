// What the operator pastes into a chat so an agent knows exactly which item is meant, whatever the item is called. It
// holds the title, the stable id and the workspace, and never the stored value.
export const itemReference = (title: string, id: string, workspace: string) =>
  'OpenPassword vault item "' + title + '" (id: ' + id + ', workspace: ' + workspace + ')'
