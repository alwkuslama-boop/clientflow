const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const bcrypt = require("bcryptjs");
const { Pool } = require("pg");
const path = require("path");
const crypto = require("crypto");

const app = express();
const port = process.env.PORT || 3000;
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required. Add a PostgreSQL database before starting CLIENTFLOW.");
  process.exit(1);
}
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
});

app.set("trust proxy", 1);

const shopifyVariantPlans = {
  "68459621581133": { plan: "basic", amount: "9.00" },
  "68459624989005": { plan: "pro", amount: "19.00" },
  "68459726504269": { plan: "premium", amount: "49.00" }
};
function signValue(value, secret) { return crypto.createHmac("sha256", secret).update(value).digest("base64url"); }
function safeEqual(a, b) { const aa=Buffer.from(String(a||"")), bb=Buffer.from(String(b||"")); return aa.length===bb.length && crypto.timingSafeEqual(aa,bb); }
function makeCheckoutToken(userId, plan, variantId) {
  const secret=process.env.CHECKOUT_SIGNING_SECRET||process.env.SESSION_SECRET;
  if(!secret||secret==="change-this-before-launch") throw new Error("Billing security is not configured.");
  const payload=Buffer.from(JSON.stringify({userId:String(userId),plan,variantId,exp:Date.now()+30*60*1000})).toString("base64url");
  return payload+"."+signValue(payload,secret);
}
function readCheckoutToken(token) {
  const secret=process.env.CHECKOUT_SIGNING_SECRET||process.env.SESSION_SECRET;
  if(!secret||secret==="change-this-before-launch") return null;
  const parts=String(token||"").split(".");
  if(parts.length!==2||!safeEqual(signValue(parts[0],secret),parts[1])) return null;
  try { const data=JSON.parse(Buffer.from(parts[0],"base64url").toString("utf8")); if(!data.userId||!data.plan||!data.variantId||!data.exp||Date.now()>data.exp)return null; return data; } catch{return null;}
}
app.post("/api/webhooks/shopify/orders-paid", express.raw({type:"application/json"}), async (req,res)=>{
  try {
    const secret=process.env.SHOPIFY_WEBHOOK_SECRET;
    if(!secret)return res.status(503).send("Webhook signing secret is not configured.");
    const received=req.get("X-Shopify-Hmac-Sha256");
    const expected=crypto.createHmac("sha256",secret).update(req.body).digest("base64");
    if(!safeEqual(received,expected))return res.status(401).send("Invalid webhook signature.");
    const order=JSON.parse(req.body.toString("utf8"));
    if(String(order.financial_status||"").toLowerCase()!=="paid")return res.status(200).send("Ignored unpaid order.");
    const attrs=Array.isArray(order.note_attributes)?order.note_attributes:[];
    const attr=attrs.find(x=>x&&x.name==="clientflow_token");
    const token=readCheckoutToken(attr&&attr.value);
    if(!token)return res.status(200).send("Ignored order without a valid CLIENTFLOW checkout token.");
    const items=Array.isArray(order.line_items)?order.line_items:[];
    const variant=items.map(x=>String(x.variant_id||"")).find(id=>id===token.variantId&&shopifyVariantPlans[id]);
    const plan=variant&&shopifyVariantPlans[variant];
    if(!plan||plan.plan!==token.plan)return res.status(200).send("Ignored order with mismatched product.");
    const client=await pool.connect();
    try {
      await client.query("BEGIN");
      const inserted=await client.query("INSERT INTO shopify_orders(order_id,user_id,plan,amount,currency) VALUES($1,$2,$3,$4,$5) ON CONFLICT(order_id) DO NOTHING RETURNING order_id",[String(order.id),token.userId,plan.plan,String(order.total_price||plan.amount),String(order.currency||"EUR")]);
      if(inserted.rowCount) {
        await client.query("UPDATE users SET plan=$1 WHERE id=$2",[plan.plan,token.userId]);
        await client.query("UPDATE checkout_attempts SET status='paid',order_id=$1,updated_at=NOW() WHERE id=(SELECT id FROM checkout_attempts WHERE user_id=$2 AND plan=$3 AND status='pending' ORDER BY created_at DESC LIMIT 1)",[String(order.id),token.userId,plan.plan]);
      }
      await client.query("COMMIT");
      return res.status(200).send(inserted.rowCount?"CLIENTFLOW plan activated.":"Order already processed.");
    } catch(e){await client.query("ROLLBACK");throw e;} finally{client.release();}
  } catch(e){console.error("Shopify webhook processing failed",e);return res.status(500).send("Webhook processing failed.");}
});

app.use(express.json({ limit: "1mb" }));
app.use(session({
  store: new PgSession({ pool, createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || "change-this-before-launch",
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 7 * 86400000 }
}));
app.use(express.static(path.join(__dirname, "public")));

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS site_events (
      id BIGSERIAL PRIMARY KEY,
      event_name TEXT NOT NULL,
      page TEXT NOT NULL DEFAULT '/',
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS site_events_created_at_idx ON site_events(created_at DESC);
    CREATE INDEX IF NOT EXISTS site_events_name_idx ON site_events(event_name, created_at DESC);
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL, studio TEXT NOT NULL DEFAULT 'My Studio',
      plan TEXT NOT NULL DEFAULT 'free', public_slug TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS studio_staff (id BIGSERIAL PRIMARY KEY,owner_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,name TEXT NOT NULL,email TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,role TEXT NOT NULL CHECK (role IN ('manager','staff')),active BOOLEAN NOT NULL DEFAULT TRUE,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS checkout_attempts (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      plan TEXT NOT NULL,
      amount NUMERIC(10,2) NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      order_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS checkout_attempts_created_at_idx ON checkout_attempts(created_at DESC);
    CREATE TABLE IF NOT EXISTS shopify_orders (
      order_id TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      plan TEXT NOT NULL, amount NUMERIC(10,2) NOT NULL, currency TEXT NOT NULL DEFAULT 'EUR',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS clients (
      id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, phone TEXT DEFAULT '', email TEXT DEFAULT '', notes TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS services (
      id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, duration_minutes INTEGER NOT NULL DEFAULT 30,
      price NUMERIC(10,2) NOT NULL DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(user_id,name)
    );
    CREATE TABLE IF NOT EXISTS waitlist (
      id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_name TEXT NOT NULL, phone TEXT DEFAULT '', service TEXT NOT NULL,
      preferred_date DATE, notes TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'waiting',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS appointments (
      id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_id BIGINT REFERENCES clients(id) ON DELETE SET NULL, client_name TEXT NOT NULL,
      service TEXT NOT NULL, starts_at TIMESTAMPTZ NOT NULL, price NUMERIC(10,2) NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'booked', notes TEXT DEFAULT '', created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query("ALTER TABLE users ALTER COLUMN plan SET DEFAULT 'free'");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS public_slug TEXT");
  await pool.query("UPDATE users SET public_slug=trim(both '-' from regexp_replace(lower(coalesce(studio,'studio')),'[^a-z0-9]+','-','g'))||'-'||id WHERE public_slug IS NULL OR public_slug=''");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS users_public_slug_idx ON users(public_slug)");
}
const auth = (req, res, next) => req.session.userId ? next() : res.status(401).json({ error: "Please sign in." });
const managerOnly = (req,res,next) => ["owner","manager"].includes(req.session.role||"owner") ? next() : res.status(403).json({error:"Your team role does not have access to this area."});
const emailOK = v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || ""));
app.get("/api/health", (req,res) => res.json({ ok: true, app: "CLIENTFLOW" }));
const allowedTrackingEvents = new Set(["page_view","signup_start","signup_success","signup_failed","login_start","login_success","login_failed","pricing_view","checkout_click","checkout_redirect","checkout_error"]);
app.post("/api/track", async (req,res) => {
  try {
    const event=String(req.body.event||"");
    if(!allowedTrackingEvents.has(event))return res.status(400).json({error:"Invalid event."});
    const page=String(req.body.page||"/").slice(0,200);
    const details={};
    if(["basic","pro","premium"].includes(String(req.body.plan||"")))details.plan=String(req.body.plan);
    await pool.query("INSERT INTO site_events(event_name,page,details) VALUES($1,$2,$3::jsonb)",[event,page,JSON.stringify(details)]);
    res.status(202).json({ok:true});
  } catch(e){console.error("Analytics event could not be saved",e);res.status(503).json({error:"Tracking is temporarily unavailable."});}
});
app.get("/api/admin/analytics", auth, async (req,res) => {
  try {
    const owner=await pool.query("SELECT email FROM users WHERE id=$1",[req.session.userId]);
    if(!owner.rowCount||owner.rows[0].email.toLowerCase()!=="alwkuslama@gmail.com")return res.status(403).json({error:"Not authorized."});
    const [summary,recent]=await Promise.all([
      pool.query("SELECT event_name,COUNT(*)::int AS count FROM site_events WHERE created_at>=NOW()-INTERVAL '30 days' GROUP BY event_name ORDER BY count DESC"),
      pool.query("SELECT event_name,page,details,created_at FROM site_events ORDER BY created_at DESC LIMIT 100")
    ]);
    const [totals, orders, attempts, funnel] = await Promise.all([
      pool.query("SELECT COUNT(*)::int AS registered_users FROM users"),
      pool.query("SELECT COUNT(*)::int AS paid_orders,COALESCE(SUM(amount),0)::numeric(12,2) AS revenue FROM shopify_orders"),
      pool.query("SELECT COUNT(*) FILTER (WHERE status='pending')::int AS pending_checkouts,COALESCE(SUM(amount) FILTER (WHERE status='pending'),0)::numeric(12,2) AS pending_value FROM checkout_attempts WHERE created_at>=NOW()-INTERVAL '30 days'"),
      pool.query("SELECT event_name,COUNT(*)::int AS count FROM site_events WHERE created_at>=NOW()-INTERVAL '30 days' GROUP BY event_name")
    ]);
    const latest=await pool.query("SELECT o.order_id,o.plan,o.amount,o.currency,o.created_at,u.name,u.email FROM shopify_orders o JOIN users u ON u.id=o.user_id ORDER BY o.created_at DESC LIMIT 50");
    res.json({summary:summary.rows,recent:recent.rows,totals:totals.rows[0],orders:orders.rows[0],attempts:attempts.rows[0],funnel:funnel.rows,latest:latest.rows});
  } catch(e){console.error("Analytics report failed",e);res.status(503).json({error:"Analytics is unavailable."});}
});

app.post("/api/billing/checkout", auth, async (req,res)=>{
  if((req.session.role||"owner")!=="owner")return res.status(403).json({error:"Only the studio owner can manage billing."});
  try {
    const plan=String(req.body.plan||"").toLowerCase();
    const variants={basic:"68459621581133",pro:"68459624989005",premium:"68459726504269"};
    const variantId=variants[plan];
    if(!variantId)return res.status(400).json({error:"Choose a valid plan."});
    // Shopify checkout is available immediately; plan activation is handled manually until webhook automation is configured.
    const q=await pool.query("SELECT email FROM users WHERE id=$1",[req.session.userId]);
    if(!q.rowCount)return res.status(401).json({error:"Please sign in again."});
    const token=makeCheckoutToken(req.session.userId,plan,variantId);
    await pool.query("INSERT INTO checkout_attempts(user_id,plan,amount) VALUES($1,$2,$3)",[req.session.userId,plan,shopifyVariantPlans[variantId].amount]);
    const shop=String(process.env.SHOPIFY_STORE_DOMAIN||"gku0dw-vb.myshopify.com").replace(/^https?:\/\//,"").replace(/\/$/,"");
    const params=new URLSearchParams();
    params.set("checkout[email]",q.rows[0].email);
    params.set("attributes[clientflow_token]",token);
    return res.json({url:"https://"+shop+"/cart/"+variantId+":1?"+params.toString()});
  } catch(e){return res.status(503).json({error:e.message||"Billing is not configured."});}
});

app.post("/api/auth/register", async (req,res) => {
  try {
    const { name, email, password, studio } = req.body;
    if (!name || !emailOK(email) || String(password || "").length < 8) return res.status(400).json({error:"Enter your name, a valid email and a password of at least 8 characters."});
    const hash = await bcrypt.hash(password, 12);
    const q = await pool.query("INSERT INTO users(name,email,password_hash,studio,plan) VALUES($1,$2,$3,$4,'free') RETURNING id,name,email,studio,plan", [name.trim(), email.toLowerCase().trim(), hash, (studio || "My Studio").trim()]);
    await pool.query("UPDATE users SET public_slug=trim(both '-' from regexp_replace(lower(coalesce(studio,'studio')),'[^a-z0-9]+','-','g'))||'-'||id WHERE id=$1",[q.rows[0].id]);
    const profile=await pool.query("SELECT id,name,email,studio,plan,public_slug FROM users WHERE id=$1",[q.rows[0].id]);
    req.session.userId=q.rows[0].id;req.session.role="owner";
    res.json({user:{...profile.rows[0],role:"owner"}});
  } catch(e) { res.status(e.code === "23505" ? 409 : 500).json({error:e.code === "23505" ? "This email already has an account." : "Could not create account."}); }
});
app.post("/api/auth/login", async (req,res) => {
  const email=String(req.body.email||"").toLowerCase().trim(),password=String(req.body.password||"");
  const q=await pool.query("SELECT * FROM users WHERE email=$1",[email]);
  if(q.rowCount&&await bcrypt.compare(password,q.rows[0].password_hash)){req.session.userId=q.rows[0].id;req.session.role="owner";req.session.staffName=null;req.session.staffEmail=null;const u=q.rows[0];return res.json({user:{id:u.id,name:u.name,email:u.email,studio:u.studio,plan:u.plan,public_slug:u.public_slug,role:"owner"}});}
  const staff=await pool.query("SELECT * FROM studio_staff WHERE lower(email)=$1 AND active=TRUE",[email]);
  if(!staff.rowCount||!(await bcrypt.compare(password,staff.rows[0].password_hash)))return res.status(401).json({error:"Email or password is incorrect."});
  const m=staff.rows[0],o=await pool.query("SELECT id,studio,plan,public_slug FROM users WHERE id=$1",[m.owner_user_id]);if(!o.rowCount)return res.status(401).json({error:"The studio account is unavailable."});
  req.session.userId=m.owner_user_id;req.session.role=m.role;req.session.staffName=m.name;req.session.staffEmail=m.email;return res.json({user:{id:m.id,name:m.name,email:m.email,studio:o.rows[0].studio,plan:o.rows[0].plan,public_slug:o.rows[0].public_slug,role:m.role}});
});
app.post("/api/auth/logout", (req,res) => req.session.destroy(() => res.json({ok:true})));
app.get("/api/auth/me",auth,async(req,res)=>{const q=await pool.query("SELECT id,name,email,studio,plan,public_slug FROM users WHERE id=$1",[req.session.userId]);if(!q.rowCount)return res.status(401).json({error:"Session expired."});const u=q.rows[0];res.json({user:{...u,name:req.session.staffName||u.name,email:req.session.staffEmail||u.email,role:req.session.role||"owner"}});});
app.get("/api/team",auth,async(req,res)=>{if((req.session.role||"owner")!=="owner")return res.status(403).json({error:"Only the studio owner can manage team access."});const q=await pool.query("SELECT id,name,email,role,active,created_at FROM studio_staff WHERE owner_user_id=$1 ORDER BY created_at DESC",[req.session.userId]);res.json({members:q.rows});});
app.post("/api/team",auth,async(req,res)=>{if((req.session.role||"owner")!=="owner")return res.status(403).json({error:"Only the studio owner can add team members."});const name=String(req.body.name||"").trim(),email=String(req.body.email||"").toLowerCase().trim(),password=String(req.body.password||""),role=String(req.body.role||"staff");if(!name||!emailOK(email)||password.length<10||!['manager','staff'].includes(role))return res.status(400).json({error:"Enter a name, valid email, password (at least 10 characters) and role."});const ownerEmail=await pool.query("SELECT id FROM users WHERE lower(email)=$1",[email]);if(ownerEmail.rowCount)return res.status(409).json({error:"That email already belongs to a studio owner."});try{const hash=await bcrypt.hash(password,12),q=await pool.query("INSERT INTO studio_staff(owner_user_id,name,email,password_hash,role) VALUES($1,$2,$3,$4,$5) RETURNING id,name,email,role,active,created_at",[req.session.userId,name,email,hash,role]);res.status(201).json({member:q.rows[0]});}catch(e){res.status(e.code==="23505"?409:500).json({error:e.code==="23505"?"This email is already used by a CLIENTFLOW account.":"Could not add team member."});}});
app.patch("/api/team/:id",auth,async(req,res)=>{if((req.session.role||"owner")!=="owner")return res.status(403).json({error:"Only the studio owner can manage team access."});const q=await pool.query("UPDATE studio_staff SET active=$1 WHERE id=$2 AND owner_user_id=$3 RETURNING id,name,email,role,active",[!!req.body.active,req.params.id,req.session.userId]);if(!q.rowCount)return res.status(404).json({error:"Team member not found."});res.json({member:q.rows[0]});});
app.delete("/api/team/:id",auth,async(req,res)=>{if((req.session.role||"owner")!=="owner")return res.status(403).json({error:"Only the studio owner can manage team access."});await pool.query("DELETE FROM studio_staff WHERE id=$1 AND owner_user_id=$2",[req.params.id,req.session.userId]);res.json({ok:true});});

app.get("/book/:slug",(req,res)=>res.sendFile(path.join(__dirname,"public","book.html")));
app.get("/api/public/studios/:slug",async(req,res)=>{const q=await pool.query("SELECT id,studio,public_slug FROM users WHERE public_slug=$1",[String(req.params.slug||"")]);if(!q.rowCount)return res.status(404).json({error:"Studio not found."});const sv=await pool.query("SELECT id,name,duration_minutes,price FROM services WHERE user_id=$1 ORDER BY name",[q.rows[0].id]);res.json({studio:q.rows[0].studio,slug:q.rows[0].public_slug,services:sv.rows});});
app.post("/api/public/studios/:slug/book",async(req,res)=>{const q=await pool.query("SELECT id FROM users WHERE public_slug=$1",[String(req.params.slug||"")]);if(!q.rowCount)return res.status(404).json({error:"Studio not found."});const name=String(req.body.name||"").trim(),phone=String(req.body.phone||"").trim(),email=String(req.body.email||"").trim(),sid=Number(req.body.service_id),starts=String(req.body.starts_at||"");if(!name||!phone||!emailOK(email)||!Number.isInteger(sid)||!Number.isFinite(Date.parse(starts))||Date.parse(starts)<Date.now())return res.status(400).json({error:"Enter your name, phone, valid email, service and a future date/time."});const sv=await pool.query("SELECT name,price FROM services WHERE id=$1 AND user_id=$2",[sid,q.rows[0].id]);if(!sv.rowCount)return res.status(400).json({error:"Please choose a valid service."});const conflict=await pool.query("SELECT id FROM appointments WHERE user_id=$1 AND starts_at=$2 AND status IN ('booked','requested')",[q.rows[0].id,starts]);if(conflict.rowCount)return res.status(409).json({error:"That time has already been requested. Choose another."});const result=await pool.query("INSERT INTO appointments(user_id,client_name,service,starts_at,price,notes,status) VALUES($1,$2,$3,$4,$5,$6,'requested') RETURNING id",[q.rows[0].id,name,sv.rows[0].name,starts,sv.rows[0].price,`Public booking request · ${phone} · ${email}`]);res.status(201).json({ok:true,request_id:result.rows[0].id,message:"Your request was sent. The studio must confirm the appointment."});});
app.get("/api/dashboard", auth, async (req,res) => {
  const uid=req.session.userId;
  const [clients, today, upcoming, revenue] = await Promise.all([
    pool.query("SELECT COUNT(*)::int AS count FROM clients WHERE user_id=$1",[uid]),
    pool.query("SELECT COUNT(*)::int AS count FROM appointments WHERE user_id=$1 AND starts_at::date=CURRENT_DATE AND status <> 'cancelled'",[uid]),
    pool.query("SELECT COUNT(*)::int AS count FROM appointments WHERE user_id=$1 AND starts_at >= NOW() AND status='booked'",[uid]),
    pool.query("SELECT COALESCE(SUM(price),0)::numeric(10,2) AS total FROM appointments WHERE user_id=$1 AND status='completed' AND date_trunc('month',starts_at)=date_trunc('month',CURRENT_DATE)",[uid])
  ]);
  res.json({clients:clients.rows[0].count,today:today.rows[0].count,upcoming:upcoming.rows[0].count,revenue:Number(revenue.rows[0].total)});
});
app.get("/api/clients/:id/history",auth,async(req,res)=>{const c=await pool.query("SELECT id,name,phone,email,notes,created_at FROM clients WHERE id=$1 AND user_id=$2",[req.params.id,req.session.userId]);if(!c.rowCount)return res.status(404).json({error:"Client not found."});const a=await pool.query("SELECT id,service,starts_at,price,status,notes FROM appointments WHERE user_id=$1 AND (client_id=$2 OR lower(client_name)=lower($3)) ORDER BY starts_at DESC LIMIT 200",[req.session.userId,req.params.id,c.rows[0].name]);res.json({client:c.rows[0],appointments:a.rows});});
app.get("/api/clients", auth, async (req,res) => {
  const q=await pool.query("SELECT * FROM clients WHERE user_id=$1 ORDER BY created_at DESC",[req.session.userId]); res.json({clients:q.rows});
});
app.post("/api/clients", auth, async (req,res) => {
  const {name,phone,email,notes}=req.body;
  if (!String(name||"").trim()) return res.status(400).json({error:"Client name is required."});
  const q=await pool.query("INSERT INTO clients(user_id,name,phone,email,notes) VALUES($1,$2,$3,$4,$5) RETURNING *",[req.session.userId,name.trim(),phone||"",email||"",notes||""]); res.status(201).json({client:q.rows[0]});
});
app.delete("/api/clients/:id", auth, async (req,res) => {
  await pool.query("DELETE FROM clients WHERE id=$1 AND user_id=$2",[req.params.id,req.session.userId]); res.json({ok:true});
});
app.get("/api/appointments", auth, async (req,res) => {
  const q=await pool.query("SELECT * FROM appointments WHERE user_id=$1 ORDER BY starts_at ASC LIMIT 200",[req.session.userId]); res.json({appointments:q.rows});
});
app.post("/api/appointments", auth, async (req,res) => {
  const {client_name,service,starts_at,price,notes}=req.body;
  if (!client_name || !service || !starts_at || Number.isNaN(Date.parse(starts_at))) return res.status(400).json({error:"Client, service and a valid date/time are required."});
  const amount=Number(price||0); if (!Number.isFinite(amount)||amount<0) return res.status(400).json({error:"Enter a valid price."});
  const client=await pool.query("SELECT id FROM clients WHERE user_id=$1 AND lower(name)=lower($2) ORDER BY created_at DESC LIMIT 1",[req.session.userId,client_name]);
  const q=await pool.query("INSERT INTO appointments(user_id,client_id,client_name,service,starts_at,price,notes) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",[req.session.userId,client.rows[0]?.id||null,client_name,service,starts_at,amount,notes||""]);res.status(201).json({appointment:q.rows[0]});
});
app.patch("/api/appointments/:id/status", auth, async (req,res) => {
  const allowed=["requested","booked","completed","cancelled"];
  if (!allowed.includes(req.body.status)) return res.status(400).json({error:"Invalid status."});
  const q=await pool.query("UPDATE appointments SET status=$1 WHERE id=$2 AND user_id=$3 RETURNING *",[req.body.status,req.params.id,req.session.userId]);
  if (!q.rowCount) return res.status(404).json({error:"Appointment not found."});
  res.json({appointment:q.rows[0]});
});

app.get("/api/services", auth, managerOnly, async (req,res) => {
  const q=await pool.query("SELECT * FROM services WHERE user_id=$1 ORDER BY name",[req.session.userId]);
  res.json({services:q.rows});
});
app.post("/api/services", auth, managerOnly, async (req,res) => {
  const {name,duration_minutes,price}=req.body;
  const duration=Number(duration_minutes||30), amount=Number(price||0);
  if (!String(name||"").trim() || !Number.isInteger(duration) || duration<5 || duration>600 || !Number.isFinite(amount) || amount<0)
    return res.status(400).json({error:"Enter a service name, duration (5–600 minutes) and valid price."});
  try {
    const q=await pool.query("INSERT INTO services(user_id,name,duration_minutes,price) VALUES($1,$2,$3,$4) RETURNING *",[req.session.userId,name.trim(),duration,amount]);
    res.status(201).json({service:q.rows[0]});
  } catch(e) { res.status(e.code==="23505"?409:500).json({error:e.code==="23505"?"That service already exists.":"Could not save service."}); }
});
app.delete("/api/services/:id", auth, managerOnly, async (req,res) => {
  await pool.query("DELETE FROM services WHERE id=$1 AND user_id=$2",[req.params.id,req.session.userId]); res.json({ok:true});
});
app.get("/api/waitlist", auth, managerOnly, async (req,res) => {
  const q=await pool.query("SELECT * FROM waitlist WHERE user_id=$1 ORDER BY created_at DESC",[req.session.userId]);
  res.json({entries:q.rows});
});
app.post("/api/waitlist", auth, managerOnly, async (req,res) => {
  const {client_name,phone,service,preferred_date,notes}=req.body;
  if (!String(client_name||"").trim() || !String(service||"").trim()) return res.status(400).json({error:"Client name and requested service are required."});
  const q=await pool.query("INSERT INTO waitlist(user_id,client_name,phone,service,preferred_date,notes) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",[req.session.userId,client_name.trim(),phone||"",service.trim(),preferred_date||null,notes||""]);
  res.status(201).json({entry:q.rows[0]});
});
app.patch("/api/waitlist/:id/status", auth, managerOnly, async (req,res) => {
  const allowed=["waiting","contacted","booked","closed"];
  if (!allowed.includes(req.body.status)) return res.status(400).json({error:"Invalid waitlist status."});
  const q=await pool.query("UPDATE waitlist SET status=$1 WHERE id=$2 AND user_id=$3 RETURNING *",[req.body.status,req.params.id,req.session.userId]);
  if (!q.rowCount) return res.status(404).json({error:"Waitlist entry not found."});
  res.json({entry:q.rows[0]});
});

app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
init().then(()=>app.listen(port,()=>console.log("CLIENTFLOW listening on "+port))).catch(e=>{console.error("Database initialization failed",e);process.exit(1);});
