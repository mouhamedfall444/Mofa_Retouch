const { createClient } = require('@supabase/supabase-js');

exports.handler = async (event) => {
  const headers = { 'Content-Type': 'application/json' };
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  if (event.httpMethod !== 'GET' || !event.path.endsWith('/account')) return { statusCode: 404, headers, body: JSON.stringify({ error: 'Route introuvable.' }) };
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) return { statusCode: 503, headers, body: JSON.stringify({ error: 'Supabase n’est pas configuré sur Netlify.' }) };
  const email = String(event.queryStringParameters?.email || '').trim().toLowerCase();
  if (!email) return { statusCode: 400, headers, body: JSON.stringify({ error: 'Email requis.' }) };
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } });
  const { data: customer, error: customerError } = await supabase.from('customers').select('id,email,name,created_at').eq('email', email).maybeSingle();
  if (customerError) return { statusCode: 500, headers, body: JSON.stringify({ error: customerError.message }) };
  if (!customer) return { statusCode: 200, headers, body: JSON.stringify({ customer: null, purchases: [] }) };
  const { data: purchases, error: purchaseError } = await supabase.from('entitlements').select('products(name,version,slug),orders(order_code,paid_at,payment_status)').eq('customer_id', customer.id);
  if (purchaseError) return { statusCode: 500, headers, body: JSON.stringify({ error: purchaseError.message }) };
  const valid = (purchases || []).filter(p => p.orders?.payment_status === 'paid');
  return { statusCode: 200, headers, body: JSON.stringify({ customer: { email: customer.email }, purchases: valid.length ? [{ access: true }] : [] }) };
};
