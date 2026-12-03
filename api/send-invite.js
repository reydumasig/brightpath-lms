// POST /api/send-invite
//
// Sends a "you've been added to BrightPath LMS" email via the Gmail API,
// impersonating a Workspace mailbox through domain-wide delegation — the
// same service account BrightPath MOS already uses to email IT ticket
// notifications (see brightpath-mos/lib/integrations/gmail-send.ts). No npm
// dependencies: JWT signing uses Node's built-in crypto, matching this
// project's zero-build, zero-dependency style (index.html, assessment.html).
//
// Required env vars (Vercel → Settings → Environment Variables), same
// values already configured for the brightpath-mos project:
//   GOOGLE_WORKSPACE_SA_EMAIL       service account's client_email
//   GOOGLE_WORKSPACE_SA_PRIVATE_KEY service account's private_key (\n escapes intact)
//   GOOGLE_WORKSPACE_MAIL_SENDER    mailbox to send as, e.g. rey.dumasig@brightpath-mn.com
// Optional:
//   LMS_URL                        defaults to https://brightpath-lms.vercel.app

const crypto = require('crypto');

// Same anon/publishable key already shipped in index.html and assessment.html
// — meant to be public, used here only to call bp_is_admin() as the caller.
const SUPABASE_URL = 'https://iwkwtduribxfazkyvbry.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_6bcmtKhQdh0s2azq27JzFQ_8fCIRynB';

const ALLOWED_DOMAINS = ['brightpath-mn.com', 's360team.com'];
const LMS_URL = process.env.LMS_URL || 'https://brightpath-lms.vercel.app';

function base64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Confirms the bearer token belongs to a signed-in admin, via the same
 *  bp_is_admin() Postgres function the app itself relies on — admin status
 *  is decided server-side, never trusted from the request body. */
async function callerIsAdmin(token) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/bp_is_admin`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  if (!res.ok) return false;
  return (await res.json()) === true;
}

/** Exchanges a signed JWT for a Gmail-send access token, impersonating the
 *  configured mailbox (domain-wide delegation — Gmail API has no generic
 *  "send as", it always sends as the impersonated user). */
async function getAccessToken() {
  const saEmail = process.env.GOOGLE_WORKSPACE_SA_EMAIL;
  const saKey = (process.env.GOOGLE_WORKSPACE_SA_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  const sender = process.env.GOOGLE_WORKSPACE_MAIL_SENDER || process.env.GOOGLE_WORKSPACE_ADMIN_EMAIL;
  if (!saEmail || !saKey || !sender) {
    throw new Error('Gmail send is not configured — missing GOOGLE_WORKSPACE_SA_EMAIL / _SA_PRIVATE_KEY / _MAIL_SENDER');
  }

  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64url(JSON.stringify({
    iss: saEmail,
    scope: 'https://www.googleapis.com/auth/gmail.send',
    aud: 'https://oauth2.googleapis.com/token',
    sub: sender,
    iat: now,
    exp: now + 3600,
  }));

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${claim}`);
  signer.end();
  const signature = base64url(signer.sign(saKey));
  const assertion = `${header}.${claim}.${signature}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Token exchange failed: ${json.error_description || json.error || res.status}`);
  return { accessToken: json.access_token, sender };
}

/** Header values can carry user-influenced text; CR/LF would let it inject headers. */
function headerSafe(value) {
  return String(value).replace(/[\r\n]+/g, ' ').trim();
}

/** RFC 2047 encode a header value only when it isn't plain ASCII. */
function encodeHeader(value) {
  const safe = headerSafe(value);
  return /^[\x00-\x7F]*$/.test(safe) ? safe : `=?UTF-8?B?${Buffer.from(safe).toString('base64')}?=`;
}

async function sendGmail({ accessToken, sender, to, subject, text, fromName }) {
  const raw = [
    `From: ${encodeHeader(fromName)} <${sender}>`,
    `To: ${headerSafe(to)}`,
    `Subject: ${encodeHeader(subject)}`,
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    text,
  ].join('\r\n');

  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw: base64url(raw) }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Gmail send failed: ${res.status} ${body}`);
  }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) {
    res.status(401).json({ error: 'Missing bearer token' });
    return;
  }

  let isAdmin = false;
  try {
    isAdmin = await callerIsAdmin(token);
  } catch (err) {
    console.error('send-invite: admin check failed:', err);
    res.status(500).json({ error: 'Could not verify admin status' });
    return;
  }
  if (!isAdmin) {
    res.status(403).json({ error: 'Admin access required' });
    return;
  }

  const body = req.body || {};
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const name = typeof body.name === 'string' ? body.name.trim() : '';

  if (!email || !email.includes('@')) {
    res.status(400).json({ error: 'A valid email is required' });
    return;
  }
  const domain = email.split('@')[1];
  if (!ALLOWED_DOMAINS.includes(domain)) {
    res.status(400).json({ error: `Email must end with @${ALLOWED_DOMAINS.join(' or @')}` });
    return;
  }

  const displayName = name || email.split('@')[0];
  const subject = "You've been added to BrightPath LMS";
  const text = [
    `Hi ${displayName},`,
    '',
    "You've been added to BrightPath's training platform (LMS).",
    '',
    `Sign in with your Google Workspace account (${email}) here:`,
    LMS_URL,
    '',
    'No separate password is needed — click "Sign in with Google" and use your BrightPath Google account.',
    '',
    'Questions? Reply to this email or contact IT.',
  ].join('\n');

  try {
    const { accessToken, sender } = await getAccessToken();
    await sendGmail({ accessToken, sender, to: email, subject, text, fromName: 'BrightPath LMS' });
  } catch (err) {
    console.error('send-invite: mail send failed:', err);
    res.status(502).json({ error: 'Failed to send invite email' });
    return;
  }

  res.status(200).json({ ok: true });
};
