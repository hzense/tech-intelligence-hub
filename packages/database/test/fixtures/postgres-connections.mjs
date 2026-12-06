import { URL } from 'node:url';
import pg from 'pg';

const { Client } = pg;

export function quotedIdentifier(value) {
  if (!/^[a-z][a-z0-9_]+$/.test(value)) throw new Error(`Unsafe test identifier: ${value}`);
  return `"${value}"`;
}

export function createTestDatabaseUrls(adminUrl, databaseName) {
  function targetUrl() {
    const url = new URL(adminUrl);
    url.pathname = `/${databaseName}`;
    return url;
  }

  return {
    adminDatabaseUrl() {
      return targetUrl().toString();
    },
    databaseUrl(role, password) {
      const url = targetUrl();
      url.username = role;
      url.password = password;
      return url.toString();
    },
  };
}

export async function withClient(connectionString, callback) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    return await callback(client);
  } finally {
    await client.end();
  }
}
