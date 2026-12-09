// Hide only known routine successes. New diagnostics and failures remain visible.
const routine = new Set([
  'Claude MCP: up to date',
  'Codex MCP: up to date',
  'Codex hooks: up to date',
  'Claude hooks: up to date',
  'Agent skill: up to date',
  'Agent skill: custom instructions retained',
  'Custom agent skill preserved; MCP access settings still apply.',
  'Canonical development skill preserved; project instructions reflect integration settings.',
  'Agent request capture active; native sessions and configured hooks are observed independently of explanation settings.',
]);
const reconnect = 'Existing Codex/Claude sessions: reconnect the project MCP server and start a new session to load project instructions and tools; approve project MCP access if prompted.';
const hookTrust = 'If your agent requests project, hook or MCP approval, review it there. Restart existing agent sessions to load new configuration.';
const titles = 'Request titles use the first six prompt words locally; full prompts are not retained. Existing title opt-outs are preserved.';

export function startupReport(report: string[], verbose = false): string[] {
  if (verbose) return report;
  const changed = report.some(message => /^(?:Claude|Codex) (?:MCP|hooks|project instructions): (?:configured|updated)$/.test(message) ||
    /^Agent skill: (?:installed|updated legacy default)$/.test(message) || message === 'Managed agent skill updated.');
  const hooksChanged = report.some(message => /^(?:Claude|Codex) hooks: (?:configured|updated)$/.test(message));
  const output = report.filter(message => !routine.has(message) && message !== reconnect && message !== hookTrust && (message !== titles || hooksChanged));
  // Configuration does not prove that the client has granted hook/MCP access.
  output.push(changed
    ? 'Agent setup changed: restart existing agent sessions and review any project, hook or MCP trust prompts.'
    : 'Agent access: review any pending project, hook or MCP trust prompts in your agent.');
  return output;
}
