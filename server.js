// Backend sécurisé MOFA Studio — Node.js 18+
// Lancez avec: npm install && npm start
const express = require('express');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();
const db = require('./db');

const app = express();
const adminTokens = new Set();
app.use(express.json({ verify: (req, res, buf) => { if (req.originalUrl === '/api/webhooks/wave') req.rawBody = Buffer.from(buf); } }));
app.use(express.static(__dirname));

app.post('/api/admin/login', (req,res)=>{
  const password=String(req.body?.password||'');
  if(!process.env.ADMIN_PASSWORD || password!==process.env.ADMIN_PASSWORD) return res.status(401).json({error:'Mot de passe incorrect.'});
  const token=crypto.randomBytes(24).toString('hex');adminTokens.add(token);res.json({token});
});
function adminOnly(req,res,next){const token=req.get('Authorization')?.replace('Bearer ','');if(!token||!adminTokens.has(token))return res.status(401).json({error:'Accès administrateur requis.'});next()}
app.get('/api/admin/summary',adminOnly,(req,res)=>{
  const stats={customers:db.prepare('SELECT COUNT(*) n FROM customers').get().n,orders:db.prepare("SELECT COUNT(*) n FROM orders WHERE payment_status='paid'").get().n,revenue:db.prepare("SELECT COALESCE(SUM(amount_xof),0) n FROM orders WHERE payment_status='paid'").get().n,downloads:db.prepare('SELECT COUNT(*) n FROM downloads').get().n};
  const orders=db.prepare(`SELECT o.order_code,o.amount_xof,o.provider,o.payment_status,o.paid_at,c.email,c.phone FROM orders o JOIN customers c ON c.id=o.customer_id ORDER BY o.created_at DESC LIMIT 50`).all();
  res.json({stats,orders});
});

function fulfillOrder(orderCode, provider) {
  const order = db.prepare('SELECT * FROM orders WHERE order_code=?').get(orderCode);
  if (!order || order.payment_status === 'paid') return false;
  db.prepare("UPDATE orders SET payment_status='paid', paid_at=CURRENT_TIMESTAMP, provider=? WHERE id=?").run(provider, order.id);
  const product = db.prepare("SELECT id FROM products WHERE slug='mofa-retouch-pack'").get();
  db.prepare('INSERT OR IGNORE INTO entitlements(customer_id,product_id,order_id) VALUES(?,?,?)').run(order.customer_id, product.id, order.id);
  return true;
}

app.post('/api/webhooks/wave', express.raw({ type: 'application/json' }), (req, res) => {
  const header = req.get('Wave-Signature') || '';
  const match = header.match(/t=(\d+),v1=([a-f0-9]+)/);
  if (process.env.WAVE_SIGNING_SECRET) {
    if (!match) return res.sendStatus(400);
    const expected = crypto.createHmac('sha256', process.env.WAVE_SIGNING_SECRET).update(match[1] + req.rawBody.toString()).digest('hex');
    if (expected !== match[2]) return res.sendStatus(401);
  }
  let event; try { event = JSON.parse(req.rawBody.toString()); } catch { return res.sendStatus(400); }
  const session = event.data || event;
  if (session.payment_status === 'succeeded' && session.client_reference) fulfillOrder(session.client_reference, 'wave');
  res.sendStatus(204);
});

app.post('/api/webhooks/orange', (req, res) => {
  const event = req.body || {};
  const code = event.client_reference || event.order_id || event.orderCode;
  const status = String(event.status || event.payment_status || '').toLowerCase();
  if (['success','succeeded','paid','successful'].includes(status) && code) fulfillOrder(code, 'orange');
  res.sendStatus(204);
});

app.get('/api/account', (req, res) => {
  const email = String(req.query.email || '').trim().toLowerCase();
  if (!email) return res.status(400).json({ error: 'Email requis.' });
  const customer = db.prepare('SELECT id,email,name,created_at FROM customers WHERE email=?').get(email);
  if (!customer) return res.json({ customer: null, purchases: [] });
  const purchases = db.prepare(`SELECT p.name,p.version,p.slug,o.order_code,o.paid_at
    FROM entitlements e JOIN products p ON p.id=e.product_id
    LEFT JOIN orders o ON o.id=e.order_id WHERE e.customer_id=? AND o.payment_status='paid'`).all(customer.id);
  res.json({ customer, purchases });
});

app.post('/api/create-payment', async (req, res) => {
  const { provider, phone, amount, items, email } = req.body || {};
  if (!['wave', 'orange'].includes(provider)) return res.status(400).json({ error: 'Moyen de paiement invalide.' });
  if (!/^\+?221\s?(70|71|75|76|77|78)\s?\d{3}\s?\d{2}\s?\d{2}$/.test(String(phone || '').replace(/-/g, ' '))) return res.status(400).json({ error: 'Numéro sénégalais invalide.' });
  if (!Number.isFinite(Number(amount)) || Number(amount) <= 0) return res.status(400).json({ error: 'Montant invalide.' });
  if (!/^\S+@\S+\.\S+$/.test(String(email || '').trim())) return res.status(400).json({ error: 'Email invalide.' });

  const orderId = `MOFA-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const customer = db.prepare('INSERT INTO customers(email,phone) VALUES(?,?) ON CONFLICT(email) DO UPDATE SET phone=excluded.phone RETURNING id').get(String(email).trim().toLowerCase(), phone);
  db.prepare('INSERT INTO orders(order_code,customer_id,provider,amount_xof) VALUES(?,?,?,?)').run(orderId, customer.id, provider, Number(amount));
  // Les appels API réels sont volontairement côté serveur. Ajoutez les clés dans .env.
  if (provider === 'wave' && process.env.WAVE_API_KEY) {
    const response = await fetch('https://api.wave.com/v1/checkout/sessions', {
      method: 'POST', headers: { Authorization: `Bearer ${process.env.WAVE_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: String(amount), currency: 'XOF', client_reference: orderId, success_url: `${process.env.PUBLIC_URL}/success.html?order=${orderId}`, error_url: `${process.env.PUBLIC_URL}/lesvideos.html?payment=failed` })
    });
    const data = await response.json();
    if (!response.ok) return res.status(502).json({ error: 'Wave a refusé la transaction.', details: data });
    return res.json({ orderId, redirectUrl: data.wave_launch_url });
  }
  if (provider === 'orange' && process.env.ORANGE_CLIENT_ID && process.env.ORANGE_CLIENT_SECRET) {
    return res.status(501).json({ error: 'Ajoutez les paramètres Orange Web Payment validés par Orange Sénégal dans server.js.' });
  }
  return res.status(503).json({ error: `Le compte marchand ${provider === 'wave' ? 'Wave' : 'Orange Money'} n'est pas encore configuré.` });
});

app.post('/api/webhooks/wave', express.raw({ type: 'application/json' }), (req, res) => {
  // En production: vérifier la signature Wave avant de livrer les fichiers.
  res.sendStatus(204);
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`MOFA Studio: http://localhost:${port}`));
