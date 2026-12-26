export {};
declare const Deno: { env: { get(key: string): string | undefined }; serve(handler: (request: Request) => Promise<Response>): void };
type Job = { id: string; channel: "whatsapp" | "email"; recipient: string; subject: string; message: string };
type Outcome = { status: string; provider: string; provider_id?: string; provider_status?: string; error_message?: string; sent_at?: string };
const env = (key: string) => Deno.env.get(key)?.trim();

async function deliver(job: Job): Promise<Outcome> {
  const email = job.channel === "email";
  const provider = email ? "resend" : "twilio";
  const missing: Outcome = { status: "Provider Not Configured", provider, error_message: "Configure the demo sender in Edge Function Secrets." };
  let response: Response;
  if (email) {
    const key = env("RESEND_API_KEY"), from = env("BALO_NOTIFICATION_FROM_EMAIL");
    if (!key || !from) return missing;
    response = await fetch("https://api.resend.com/emails", {
      method: "POST", signal: AbortSignal.timeout(12000),
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json", "Idempotency-Key": job.id },
      body: JSON.stringify({ from, to: [job.recipient], subject: job.subject, text: job.message })
    });
  } else {
    const sid = env("TWILIO_ACCOUNT_SID"), token = env("TWILIO_AUTH_TOKEN"), from = env("TWILIO_WHATSAPP_FROM");
    if (!sid || !token || !from) return missing;
    const body = new URLSearchParams({ From: "whatsapp:" + from.replace(/^whatsapp:/i,""), To: "whatsapp:" + job.recipient, Body: job.message });
    const callback = env("TWILIO_STATUS_CALLBACK_URL");
    if (callback) body.set("StatusCallback", callback);
    response = await fetch("https://api.twilio.com/2010-04-01/Accounts/" + encodeURIComponent(sid) + "/Messages.json", {
      method: "POST", signal: AbortSignal.timeout(12000),
      headers: { Authorization: "Basic " + btoa(sid + ":" + token) }, body
    });
  }
  const result = await response.json();
  if (!response.ok) return { status: "Failed", provider, error_message: provider + " rejected the request (" + String(result.code || result.name || response.status) + ")." };
  const id = email ? result.id : result.sid;
  if (!id) throw new Error("Unconfirmed provider response");
  const sent = email || result.status === "sent";
  return { status: sent ? "Sent" : "Processing", provider, provider_id: id,
    provider_status: result.status || "accepted", ...(sent ? { sent_at: new Date().toISOString() } : {}) };
}

Deno.serve(async request => {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const {ticket} = await request.json().catch(() => ({})) || {};
  if (typeof ticket !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ticket))
    return new Response(null, { status: 403 });
  const key = env("SUPABASE_SERVICE_ROLE_KEY")!;
  const rest = env("SUPABASE_URL") + "/rest/v1/";
  const headers = { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" };
  const claim = await fetch(rest + "rpc/claim_balo_demo_ticket", { method: "POST", headers, body: JSON.stringify({ p_ticket: ticket }) });
  if (!claim.ok) return new Response(null, { status: 503 });
  const [job]: Job[] = await claim.json();
  if (!job) return new Response(null, { status: 403 });
  let outcome: Outcome;
  try { outcome = await deliver(job); }
  catch { outcome = { status: "Processing", provider: job.channel === "email" ? "resend" : "twilio", error_message: "Delivery unconfirmed. Check provider logs before retrying." }; }
  const saved = await fetch(rest + "notification_history?id=eq." + job.id, {
    method: "PATCH", headers: {...headers, Prefer: "return=representation"},
    body: JSON.stringify({ ...outcome, updated_at: new Date().toISOString() })
  });
  if (!saved.ok || !(await saved.json()).length) return new Response(null, { status: 503 });
  return new Response(null, { status: 204 });
});
