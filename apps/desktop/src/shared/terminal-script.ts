/** AppleScript that opens Terminal and runs a setup file the user can see. */
export function appleDoScript(scriptPath: string): string {
  const command = `bash ${shellSingle(scriptPath)}`;
  return `tell application "Terminal" to do script ${appleString(command)}`;
}

export function appleActivateTerminal(): string {
  return `tell application "Terminal" to activate`;
}

function shellSingle(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function appleString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
