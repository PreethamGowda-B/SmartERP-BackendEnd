const fetch = require('node-fetch');

const base = process.env.API_BASE || 'http://localhost:4000';

function extractCookie(res) {
  const headers = res.headers;
  // Use .get('set-cookie') which is standard for both node-fetch and native fetch
  const setCookie = headers.get('set-cookie');
  if (!setCookie) return null;
  // Handle multiple set-cookie headers if they are joined by commas (standard fetch behavior)
  return setCookie.split(',').map(s => s.split(';')[0].trim()).join('; ');
}

async function run() {
  console.log('Running smoke tests against', base);
  const testEmail = process.env.SMOKE_TEST_EMAIL;
  const testPassword = process.env.SMOKE_TEST_PASSWORD;
  if (!testEmail || !testPassword) {
    throw new Error('SMOKE_TEST_EMAIL and SMOKE_TEST_PASSWORD env vars are required');
  }
  const login = await fetch(base + '/api/auth/login', { method: 'POST', body: JSON.stringify({ email: testEmail, password: testPassword }), headers: { 'Content-Type': 'application/json' } });
  if (!login.ok) throw new Error('Login failed: ' + login.status);
  const body = await login.json();
  console.log('Login OK, user:', body.user.email);

  const cookie = extractCookie(login);
  if (!cookie) throw new Error('No cookies set by login');

  const me = await fetch(base + '/api/users/me', { headers: { Cookie: cookie } });
  if (!me.ok) throw new Error('/api/users/me failed: ' + me.status);
  console.log('/api/users/me OK');

  console.log('Smoke tests passed');
}

run().catch(err => { console.error(err); process.exit(1); });
