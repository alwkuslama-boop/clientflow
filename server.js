const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const bcrypt = require("bcryptjs");
const { Pool } = require("pg");
const path = require("path");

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
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL, studio TEXT NOT NULL DEFAULT 'My Studio',
      plan TEXT NOT NULL DEFAULT 'basic', created_at TIMESTAMPTZ DEFAULT NOW()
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
}
const auth = (req, res, next) => req.session.userId ? next() : res.status(401).json({ error: "Please sign in." });
const emailOK = v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || ""));
app.get("/api/health", (req,res) => res.json({ ok: true, app: "CLIENTFLOW" }));

app.post("/api/auth/register", async (req,res) => {
  try {
    const { name, email, password, studio } = req.body;
    if (!name || !emailOK(email) || String(password || "").length < 8) return res.status(400).json({error:"Enter your name, a valid email and a password of at least 8 characters."});
    const hash = await bcrypt.hash(password, 12);
    const q = await pool.query("INSERT INTO users(name,email,password_hash,studio) VALUES($1,$2,$3,$4) RETURNING id,name,email,studio,plan", [name.trim(), email.toLowerCase().trim(), hash, (studio || "My Studio").trim()]);
    req.session.userId = q.rows[0].id;
    res.json({ user: q.rows[0] });
  } catch(e) { res.status(e.code === "23505" ? 409 : 500).json({error:e.code === "23505" ? "This email already has an account." : "Could not create account."}); }
});
app.post("/api/auth/login", async (req,res) => {
  const q = await pool.query("SELECT * FROM users WHERE email=$1", [String(req.body.email || "").toLowerCase().trim()]);
  if (!q.rowCount || !(await bcrypt.compare(String(req.body.password || ""), q.rows[0].password_hash))) return res.status(401).json({error:"Email or password is incorrect."});
  req.session.userId = q.rows[0].id;
  const {id,name,email,studio,plan} = q.rows[0]; res.json({user:{id,name,email,studio,plan}});
});
app.post("/api/auth/logout", (req,res) => req.session.destroy(() => res.json({ok:true})));
app.get("/api/auth/me", auth, async (req,res) => {
  const q = await pool.query("SELECT id,name,email,studio,plan FROM users WHERE id=$1",[req.session.userId]);
  if (!q.rowCount) return res.status(401).json({error:"Session expired."});
  res.json({user:q.rows[0]});
});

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
  const q=await pool.query("INSERT INTO appointments(user_id,client_name,service,starts_at,price,notes) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",[req.session.userId,client_name,service,starts_at,amount,notes||""]); res.status(201).json({appointment:q.rows[0]});
});
app.patch("/api/appointments/:id/status", auth, async (req,res) => {
  const allowed=["booked","completed","cancelled"];
  if (!allowed.includes(req.body.status)) return res.status(400).json({error:"Invalid status."});
  const q=await pool.query("UPDATE appointments SET status=$1 WHERE id=$2 AND user_id=$3 RETURNING *",[req.body.status,req.params.id,req.session.userId]);
  if (!q.rowCount) return res.status(404).json({error:"Appointment not found."});
  res.json({appointment:q.rows[0]});
});

app.get("/api/services", auth, async (req,res) => {
  const q=await pool.query("SELECT * FROM services WHERE user_id=$1 ORDER BY name",[req.session.userId]);
  res.json({services:q.rows});
});
app.post("/api/services", auth, async (req,res) => {
  const {name,duration_minutes,price}=req.body;
  const duration=Number(duration_minutes||30), amount=Number(price||0);
  if (!String(name||"").trim() || !Number.isInteger(duration) || duration<5 || duration>600 || !Number.isFinite(amount) || amount<0)
    return res.status(400).json({error:"Enter a service name, duration (5–600 minutes) and valid price."});
  try {
    const q=await pool.query("INSERT INTO services(user_id,name,duration_minutes,price) VALUES($1,$2,$3,$4) RETURNING *",[req.session.userId,name.trim(),duration,amount]);
    res.status(201).json({service:q.rows[0]});
  } catch(e) { res.status(e.code==="23505"?409:500).json({error:e.code==="23505"?"That service already exists.":"Could not save service."}); }
});
app.delete("/api/services/:id", auth, async (req,res) => {
  await pool.query("DELETE FROM services WHERE id=$1 AND user_id=$2",[req.params.id,req.session.userId]); res.json({ok:true});
});
app.get("/api/waitlist", auth, async (req,res) => {
  const q=await pool.query("SELECT * FROM waitlist WHERE user_id=$1 ORDER BY created_at DESC",[req.session.userId]);
  res.json({entries:q.rows});
});
app.post("/api/waitlist", auth, async (req,res) => {
  const {client_name,phone,service,preferred_date,notes}=req.body;
  if (!String(client_name||"").trim() || !String(service||"").trim()) return res.status(400).json({error:"Client name and requested service are required."});
  const q=await pool.query("INSERT INTO waitlist(user_id,client_name,phone,service,preferred_date,notes) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",[req.session.userId,client_name.trim(),phone||"",service.trim(),preferred_date||null,notes||""]);
  res.status(201).json({entry:q.rows[0]});
});
app.patch("/api/waitlist/:id/status", auth, async (req,res) => {
  const allowed=["waiting","contacted","booked","closed"];
  if (!allowed.includes(req.body.status)) return res.status(400).json({error:"Invalid waitlist status."});
  const q=await pool.query("UPDATE waitlist SET status=$1 WHERE id=$2 AND user_id=$3 RETURNING *",[req.body.status,req.params.id,req.session.userId]);
  if (!q.rowCount) return res.status(404).json({error:"Waitlist entry not found."});
  res.json({entry:q.rows[0]});
});

app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
init().then(()=>app.listen(port,()=>console.log("CLIENTFLOW listening on "+port))).catch(e=>{console.error("Database initialization failed",e);process.exit(1);});
