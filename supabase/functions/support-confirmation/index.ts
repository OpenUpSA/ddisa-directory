// ============================================================================
// DDISA Support Desk — confirmation email via Brevo
// ----------------------------------------------------------------------------
// Supabase Edge Function. Publish/deploy it under the EXACT name:
//
//     support-confirmation
//
// The DDISA backend (server/lib/support-desk.mjs, production mode) POSTs
// { to, subject, text, html, attachments? } to
//     {SUPABASE_URL}/functions/v1/support-confirmation
// with the service-role key as the Bearer token (JWT verification stays at
// its default ON setting — do not disable it).
//
// `attachments` is an optional array of { name, contentType, content } with
// content base64-encoded; files ride the outbound email (Trello adds files
// emailed to a board as card attachments).
//
// Configure these secrets in Supabase (Dashboard → Edge Functions → Secrets,
// or `supabase secrets set NAME=value ...`):
//
//     BREVO_API_KEY          Brevo SMTP/API key (Brevo → SMTP & API → API keys)
//     SUPPORT_EMAIL_FROM     verified sender address, e.g. support@ddisafund.org
//     SUPPORT_EMAIL_REPLY_TO optional reply-to address
//
// The Brevo sender must be verified in Brevo (Senders & IP) or delivery
// fails with Brevo error 400 "unknown sender".
// ============================================================================

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const MAX_BODY_CHARS = 250_000; // generous cap: confirmation emails are a few KB

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS });
  }
  if (req.method !== "POST") {
    return json(405, { error: "Method not allowed." });
  }

  const brevoKey = Deno.env.get("BREVO_API_KEY");
  const from = Deno.env.get("SUPPORT_EMAIL_FROM");
  const replyTo = Deno.env.get("SUPPORT_EMAIL_REPLY_TO") || "";
  if (!brevoKey || !from) {
    return json(500, {
      error: "The support-confirmation function is missing BREVO_API_KEY or SUPPORT_EMAIL_FROM secrets.",
    });
  }

  let payload: { to?: unknown; subject?: unknown; text?: unknown; html?: unknown; attachments?: unknown };
  try {
    payload = await req.json();
  } catch {
    return json(400, { error: "Send a JSON body." });
  }

  const to = String(payload?.to ?? "").trim();
  const subject = String(payload?.subject ?? "").trim();
  const text = String(payload?.text ?? "");
  const html = String(payload?.html ?? "");

  // Optional file attachments (base64) — mapped onto Brevo's fields below.
  const attachments: { name: string; contentType: string; content: string }[] = [];
  for (const item of (Array.isArray(payload?.attachments) ? payload.attachments : []).slice(0, 5)) {
    const entry = item as Record<string, unknown>;
    const name = String(entry?.name ?? "").trim();
    const content = String(entry?.content ?? "");
    if (!name || !content) continue;
    attachments.push({
      name: name.slice(0, 200),
      contentType: String(entry?.contentType ?? "application/octet-stream").slice(0, 100),
      content,
    });
  }
  const attachmentChars = attachments.reduce((sum, entry) => sum + entry.content.length, 0);
  if (attachmentChars > 14_000_000) {
    return json(413, { error: "Attachments are too large." });
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return json(400, { error: '"to" must be a valid email address.' });
  }
  if (!subject || subject.length > 300) {
    return json(400, { error: '"subject" is required and must be 300 characters or fewer.' });
  }
  if (!text.trim()) {
    return json(400, { error: '"text" (plain-text body) is required.' });
  }
  if (text.length + html.length > MAX_BODY_CHARS) {
    return json(413, { error: "The email body is too large." });
  }

  const body: Record<string, unknown> = {
    sender: { email: from, name: "DDISA Support Desk" },
    to: [{ email: to }],
    subject,
    textContent: text,
  };
  if (html) body.htmlContent = html;
  // Brevo's sendTransacEmail spec documents this field as `attachment`
  // (singular — developers.brevo.com/openapi/email-api.json). Sending only
  // the plural `attachments` key is silently ignored: the API answers 200
  // and the mail goes out with no file attached, which is how attachments
  // went missing on confirmations and the Trello board forward. Send both
  // keys (spec shape for the singular one) so the file rides whichever
  // name the deployed API honours.
  if (attachments.length) {
    body.attachment = attachments.map(({ name, content }) => ({ name, content }));
    body.attachments = attachments;
  }
  if (replyTo) body.replyTo = { email: replyTo };

  try {
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        accept: "application/json",
        "api-key": brevoKey,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      return json(502, {
        error: result?.message || `Brevo returned ${response.status}.`,
      });
    }
    return json(200, { ok: true, messageId: result?.messageId ?? "" });
  } catch (error) {
    return json(502, { error: `Brevo could not be reached: ${error?.message ?? error}` });
  }
});
