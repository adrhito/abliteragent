import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, isLoopbackUrl } from '../src/config.js';

export async function runDoctor({ env = process.env, fetchImpl = fetch, write = console.log } = {}) {
  let config;
  try { config = loadConfig(env); }
  catch (error) {
    write('Configuration: needs attention');
    for (const issue of error.issues ?? ['Unable to read configuration']) write(`  ${issue}`);
    return false;
  }
  write('Configuration: valid');
  for (const warning of config.warnings) write(`Notice: ${warning}`);
  write(`Connectors: workspace ready; memory ready; web ready; shell ${config.shellEnabled ? 'enabled (host access)' : 'disabled'}`);
  write(`Google OAuth: ${config.googleClientId ? 'client configured; authorize in local dashboard (no consent request made by doctor)' : 'not configured; set GOOGLE_CLIENT_ID for persistent authorization'}`);
  write(`Gmail: ${config.gmailAccessToken ? 'manual token configured (not verified)' : 'requires dashboard Google authorization or GMAIL_ACCESS_TOKEN'}`);
  write(`Calendar: ${config.calendarAccessToken ? 'manual token configured (not verified)' : 'requires dashboard Google authorization or CALENDAR_ACCESS_TOKEN'}`);
  write(`SMS: ${config.smsEnabled ? 'configured and enabled (billable)' : 'disabled; no SMS requests made'}`);
  if (!isLoopbackUrl(config.modelBaseUrl)) {
    write('Model: remote endpoint check skipped; doctor makes no paid provider requests.');
    return true;
  }
  try {
    const response = await fetchImpl(`${config.modelBaseUrl}/models`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (!response.ok) throw new Error();
    const payload = await response.json();
    if (!Array.isArray(payload.data)) throw new Error();
    const available = payload.data.some(model => model.id === config.modelName);
    write(`Local model service: reachable; configured MODEL_NAME ${available ? 'available' : 'not installed or name mismatch'}`);
    return available;
  } catch {
    write('Local model service: unavailable. Start your local inference server and install MODEL_NAME.');
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runDoctor().then(ok => { if (!ok) process.exitCode = 1; }).catch(() => { console.error('Doctor failed without exposing configuration values.'); process.exitCode = 1; });
}
