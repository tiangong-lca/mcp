const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function validateOpenLcaServerUrl(serverUrl: string): string {
  const raw = serverUrl.trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(
      'OpenLCA serverUrl must be a loopback http(s) URL (localhost, 127.0.0.1, or [::1]) without credentials, query, or hash.',
    );
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !LOOPBACK_HOSTS.has(url.hostname) ||
    url.username ||
    url.password ||
    raw.includes('?') ||
    raw.includes('#') ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'OpenLCA serverUrl must be a loopback http(s) URL (localhost, 127.0.0.1, or [::1]) without credentials, query, or hash.',
    );
  }
  return `${url.origin}${url.pathname.replace(/\/+$/u, '')}`;
}

export const LCA_CALCULATION_GUIDANCE = `The workflow to perform LCA calculations using the MCP tool is as follows:
1. Use the OpenLCA_List_LCIA_Methods_Tool to list all LCIA (Life Cycle Impact Assessment) method UUIDs and their corresponding names.
2. Use the OpenLCA_List_System_Processes_Tool to list all product system UUIDs and their corresponding names.
3. Use the OpenLCA_Impact_Assessment_Tool to perform LCA calculations.`;
