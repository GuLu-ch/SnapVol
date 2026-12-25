/** Local network address helpers used for the startup banner. */

import os from 'node:os';

export function getLanAddresses(interfaces = os.networkInterfaces()) {
  const addresses = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      const family = typeof entry.family === 'string' ? entry.family : String(entry.family);
      if (family !== 'IPv4' && family !== '4') continue;
      if (entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue; // link-local autoconfiguration
      if (!addresses.includes(entry.address)) addresses.push(entry.address);
    }
  }
  return addresses;
}

export function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return value === 'localhost' || value === '::1' || value === '127.0.0.1' || value.startsWith('127.');
}

export function formatHostForUrl(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** Build the list of URLs a user can open for a given listen address. */
export function buildAccessUrls(host, port, interfaces = os.networkInterfaces()) {
  const urls = [];
  const add = (value) => {
    const url = `http://${formatHostForUrl(value)}:${port}`;
    if (!urls.includes(url)) urls.push(url);
  };

  if (isLoopbackHost(host)) {
    add(host === 'localhost' ? 'localhost' : host === '::1' ? '[::1]' : host);
    return urls;
  }

  if (host === '0.0.0.0' || host === '::' || host === '') {
    for (const address of getLanAddresses(interfaces)) add(address);
    add('localhost');
    return urls;
  }

  add(host);
  return urls;
}
