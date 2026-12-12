import { createClient } from "npm:@supabase/supabase-js@2.95.0";
import webpush from "npm:web-push@3.6.7";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const origins = {
  member: "https://asterisk-attendance-member.vercel.app",
  visitor: "https://asterisk-attendance-visitor.vercel.app",
};
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Cache-Control": "no-store",
};
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: cors });
const hash = async (value: string) => Array.from(new Uint8Array(
  await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
), (n) => n.toString(16).padStart(2, "0")).join("");

async function rpc(name: string, args: Record<string, unknown>) {
  const { data, error } = await db.rpc("att_push_" + name, args);
  if (error) throw Object.assign(new Error(name), { code: error.code });
  return data;
}

type VapidKeys = { publicKey: string; privateKey: string };
let vapid: VapidKeys | undefined;
async function getKeys(): Promise<VapidKeys> {
  if (!vapid) vapid = await rpc("keys", {}) ||
    await rpc("keys", { candidate: webpush.generateVAPIDKeys() });
  return vapid!;
}

function validSubscription(sub: any) {
  if (typeof sub?.endpoint !== "string" || sub.endpoint.length > 2048 ||
      !/^B[A-Za-z0-9_-]{86}$/.test(sub.keys?.p256dh || "") ||
      !/^[A-Za-z0-9_-]{22}$/.test(sub.keys?.auth || "")) return false;
  try {
    const url = new URL(sub.endpoint);
    return url.protocol === "https:" && !url.port && !url.username && !url.password &&
      !url.hash && url.pathname.length > 1 &&
      (["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"].includes(url.hostname) ||
      url.hostname.endsWith(".push.apple.com") || url.hostname.endsWith(".notify.windows.com") ||
      url.hostname.endsWith(".push.services.mozilla.com"));
  } catch { return false; }
}

async function memberId(token: string) {
  if (typeof token !== "string" || !token || token.length > 256) return null;
  const digest = await hash(token);
  const legacy = await db.from("attendance_members").select("id").eq("member_token_hash",digest).maybeSingle();
  if (legacy.error) throw legacy.error;
  if (legacy.data) return legacy.data.id;
  const session = await db.from("attendance_member_sessions").select("member_id")
    .eq("token_hash",digest).gt("expires_at",new Date().toISOString()).maybeSingle();
  if (session.error) throw session.error;
  return session.data?.member_id;
}

async function deliver(job: any, keys: VapidKeys) {
  let outcome = "retry";
  try {
    const body = {
      title: "ASTERISK｜出席が確定しました",
      body: [job.event_date.replaceAll("-", "/"),
        [job.start_time,job.end_time].filter(Boolean).map(t => t.slice(0,5)).join("〜"),job.venue].filter(Boolean).join("　"),
      tag: "attendance-" + job.confirmation,
    };
    const message = webpush.generateRequestDetails(job.sub, JSON.stringify(body), {
      TTL: 300, urgency: "high", contentEncoding: "aes128gcm",
      vapidDetails: { subject: origins.member, ...keys },
    });
    const result = await fetch(job.sub.endpoint, {
      method: "POST", headers: message.headers, body: message.body,
      redirect: "error", signal: AbortSignal.timeout(8000),
    });
    await result.body?.cancel();
    if (result.ok) outcome="sent";
    else if ([404,410].includes(result.status)) outcome="gone";
    else if (result.status===400 || result.status===413) outcome="invalid";
    if (!result.ok) console.warn("Push service response",result.status);
  } catch {
    console.warn("Push delivery requires retry");
  }
  await rpc("finish",{ job:job.job_id, claimed:job.lease_id, outcome });
}

Deno.serve(async (req: Request) => {
  const path = new URL(req.url).pathname.split("/").pop();
  try {
    if (req.method === "OPTIONS") return new Response(null,{status:204,headers:cors});
    if (req.method === "GET" && path === "key") return json({ publicKey:(await getKeys()).publicKey });
    if (req.method !== "POST") return json({error:"Method not allowed"},405);
    if (path === "dispatch") {
      const token=req.headers.get("X-Dispatch-Key") || "";
      if (!/^[0-9a-f]{64}$/.test(token)) return json({error:"Forbidden"},403);
      const jobs=await rpc("claim",{dispatch_secret:token});
      if (jobs.length) {
        const keys=await getKeys();
        for (let i=0;i<jobs.length;i+=10) {
          await Promise.all(jobs.slice(i,i+10).map((j: any)=>deliver(j,keys)));
        }
      }
      return json({processed:jobs.length});
    }
    const audience = Object.entries(origins).find(([,url])=>req.headers.get("Origin")===url)?.[0];
    if (!audience) return json({error:"このサイトからは登録できません"},403);
    if (!["register","remove"].includes(path || "")) return json({error:"Not found"},404);
    const body=await req.json().catch(()=>null);
    if (typeof body?.device !== "string" || !/^[0-9a-f]{64}$/.test(body.device))
      return json({error:"端末情報を確認できません"},400);
    const device=await hash(body.device);
    if (path==="remove") {
      await rpc("remove",{device});
      return json({ok:true});
    }
    if (!validSubscription(body.subscription)) return json({error:"この端末の通知先を登録できません"},400);
    const owner = audience==="member" ? await memberId(body.member_token) : null;
    if (audience==="member" && !owner) return json({error:"ログインし直してください"},401);
    const {endpoint,keys:{p256dh,auth}}=body.subscription;
    await rpc("register",{device,audience_name:audience,subscription_data:{endpoint,keys:{p256dh,auth}},owner_id:owner});
    if (audience==="visitor" && Array.isArray(body.visitor_tokens)) {
      const tokens=body.visitor_tokens.slice(0,50).filter((t: unknown)=>typeof t==="string" && t.length<=256 && t.length>0);
      if (tokens.length) await rpc("bind_visitors",{device,token_hashes:await Promise.all(tokens.map(hash))});
    }
    return json({ok:true});
  } catch (error) {
    if (error.code==="42501" && path==="dispatch") return json({error:"Forbidden"},403);
    console.error("Attendance push error",path,error.code || error.name);
    return json({error:"通知を設定できませんでした。時間をおいて再度お試しください。"},500);
  }
});
