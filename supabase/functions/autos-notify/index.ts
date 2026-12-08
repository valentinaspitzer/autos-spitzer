// Envía notificaciones push cuando cambia una reserva de autos.
// La llama el disparador autos_res_avisar de la tabla autos_reservations.
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const TZ = "America/Argentina/Buenos_Aires";
const APP_URL = "https://autos-spitzer.vercel.app/";

type Row = { id: string; member_id: string; created_by: string | null; car_id: string; start_at: string; end_at: string; reason: string };
type Res = Row & { s: number; e: number };
type Msg = { title: string; body: string; tag: string };

let cfg: Record<string, string> | null = null;
async function config() {
  if (cfg) return cfg;
  const { data, error } = await sb.rpc("autos_push_config");
  if (error) throw error;
  cfg = data as Record<string, string>;
  webpush.setVapidDetails("mailto:valentinaspitzer01@gmail.com", cfg.autos_vapid_public, cfg.autos_vapid_private);
  return cfg;
}

const norm = (r: Row): Res => ({ ...r, s: Date.parse(r.start_at), e: Date.parse(r.end_at) });
const ov = (a: Res, b: Res) => a.s < b.e && b.s < a.e;
const dayF = new Intl.DateTimeFormat("es-AR", { timeZone: TZ, weekday: "short", day: "numeric", month: "short" });
const hourF = new Intl.DateTimeFormat("es-AR", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function range(r: Res) {
  const d1 = dayF.format(r.s), d2 = dayF.format(r.e - 1);
  const h1 = hourF.format(r.s), h2 = hourF.format(r.e);
  if (h1 === "00:00" && h2 === "00:00") return d1 === d2 ? `${d1}, todo el día` : `${d1} a ${d2}`;
  return d1 === d2
    ? `${d1} ${h1}–${h2 === "00:00" ? "24:00" : h2}`
    : `${d1} ${h1} a ${dayF.format(r.e)} ${h2}`;
}

Deno.serve(async (req) => {
  try {
    const c = await config();
    if (req.headers.get("x-autos-secret") !== c.autos_hook_secret) return new Response("no", { status: 401 });
    const { type, record, old_record } = await req.json();
    const R = record ? norm(record) : null, O = old_record ? norm(old_record) : null;
    const now = Date.now();

    const [{ data: members }, { data: cars }] = await Promise.all([
      sb.from("autos_members").select("id,name,active"),
      sb.from("autos_cars").select("id,name"),
    ]);
    const name = (id: string | null) => members?.find((m) => m.id === id)?.name ?? id ?? "";
    const car = (id: string) => cars?.find((x) => x.id === id)?.name ?? id;

    const carIds = [...new Set([R?.car_id, O?.car_id].filter(Boolean))] as string[];
    const { data: rows } = await sb.from("autos_reservations").select("*").in("car_id", carIds).gte("end_at", new Date(now).toISOString());
    const all = (rows ?? []).map(norm);

    const ref = R ?? O!;
    const actor = ref.created_by ?? ref.member_id;
    const skip = new Set([R?.member_id, R?.created_by, O?.member_id, O?.created_by].filter(Boolean));
    const out = new Map<string, Msg[]>();
    const add = (m: string, msg: Msg) => { if (skip.has(m)) return; out.set(m, [...(out.get(m) ?? []), msg]); };
    const who = (r: Res) => r.created_by && r.created_by !== r.member_id ? `${name(r.created_by)} (para ${name(r.member_id)})` : name(r.member_id);

    const before = O ? all.filter((x) => x.id !== O.id && x.car_id === O.car_id && ov(x, O)) : [];
    const after = R ? all.filter((x) => x.id !== R.id && x.car_id === R.car_id && ov(x, R)) : [];
    const conflictMsg = (x: Res): Msg => ({
      title: `Por coordinar: ${car(R!.car_id)}`,
      body: `${who(R!)} también pidió ${car(R!.car_id)} el ${range(R!)} (${R!.reason}). Tu reserva: ${range(x)}.`,
      tag: `conf-${x.id}`,
    });
    const resolvedFor = (x: Res, why: string) => {
      const still = all.some((y) => y.id !== x.id && y.car_id === x.car_id && ov(x, y));
      if (!still) add(x.member_id, { title: `Resuelto: ${car(x.car_id)} es tuyo`, body: `${why} Ya no hay superposición en tu reserva del ${range(x)}.`, tag: `conf-${x.id}` });
    };

    if (type === "INSERT" && R && R.e > now) {
      const inConflict = new Set(after.map((x) => x.member_id));
      after.forEach((x) => add(x.member_id, conflictMsg(x)));
      for (const m of members ?? []) {
        if (!m.active || inConflict.has(m.id)) continue;
        add(m.id, { title: `${who(R)} reservó ${car(R.car_id)}`, body: `${range(R)} · ${R.reason}`, tag: `res-${R.id}` });
      }
    } else if (type === "UPDATE" && R && O) {
      const beforeIds = new Set(before.map((x) => x.id)), afterIds = new Set(after.map((x) => x.id));
      after.filter((x) => !beforeIds.has(x.id)).forEach((x) => add(x.member_id, conflictMsg(x)));
      before.filter((x) => !afterIds.has(x.id)).forEach((x) =>
        resolvedFor(x, R.car_id !== O.car_id ? `${name(actor)} se pasó a ${car(R.car_id)}.` : `${name(actor)} cambió su horario.`));
    } else if (type === "DELETE" && O) {
      before.forEach((x) => resolvedFor(x, `${name(actor)} canceló su reserva.`));
    }

    if (!out.size) return Response.json({ sent: 0 });
    const { data: subs } = await sb.from("autos_push_subs").select("*").in("member_id", [...out.keys()]);
    let sent = 0;
    await Promise.all((subs ?? []).flatMap((s) => (out.get(s.member_id) ?? []).map(async (msg) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify({ ...msg, url: APP_URL }),
          { TTL: 60 * 60 * 12, urgency: "high" },
        );
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await sb.from("autos_push_subs").delete().eq("endpoint", s.endpoint);
        else console.error("push", code, String(e));
      }
    })));
    return Response.json({ sent });
  } catch (e) {
    console.error(e);
    return new Response(String(e), { status: 500 });
  }
});
