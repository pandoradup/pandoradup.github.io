import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const read = path => fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const source = read('assets/js/checkout.js');
const products = [
  { id: 'box', name: 'Caja packaging', price: 7000, product_type: 'packaging' },
  { id: 'base', name: 'Brazalete', price: 12000, product_type: 'base' },
  { id: 'charm', name: 'Charm', price: 4000, product_type: 'charm' }
];
const cart = Array.from({length:4}, () => products).flat();
const promotion = {
  id: 'bundle', name: 'Brazalete + charm', active: true, type: 'price', price: 14000,
  requirements: [{matcher:'product_type', value:'base', quantity:1}, {matcher:'product_type', value:'charm', quantity:1}]
};
const promoJson = JSON.stringify([promotion]);
const nodes = new Map();
const getNode = selector => {
  if (!nodes.has(selector)) nodes.set(selector, {textContent:'',innerHTML:'',classList:{toggle(){}}});
  return nodes.get(selector);
};
let inserted = [];
let notifications = [];
const client = {
  async rpc(name) {
    if (name === 'get_store_products') return { data: products, error: null };
    if (name === 'validate_cart_stock') return { data: true, error: null };
    throw new Error(name);
  },
  from(table) {
    if(table === 'site_content') return { select(){return this;}, eq(){return this;}, async maybeSingle(){return { data:{value:promoJson}, error:null };} };
    if(table === 'orders') return {async insert(row){inserted.push(row);return {error:null};}};
    throw new Error(table);
  },
  functions:{ async invoke(name,args){notifications.push({name,args});return {error:null};} }
};
const context = vm.createContext({
  window:{}, console, document:{querySelector:getNode},
  localStorage:{getItem:key=>key==='pandoraCart'?JSON.stringify(cart):promoJson},
  mockImport:async()=>({createSupabaseClient:async()=>client,isSupabaseConfigured:true})
});
vm.runInContext(read('assets/js/promotions.js'),context);
// Load declarations, pricing, receipt rendering, and the actual order-writing function.
// UI event listeners below this boundary do not change the pricing.
vm.runInContext(source.slice(0,source.indexOf('if (!cart.length) {')).replace('await import("./supabase-client.js")','await mockImport()'),context);
const format = new Intl.NumberFormat('es-AR',{style:'currency',currency:'ARS',maximumFractionDigits:0});
const form = new Map([['delivery','Retiro en el local [Castelli 695, 8000 Bahía Blanca, Provincia de Buenos Aires]'],['name','Test'],['surname','Test'],['email','test@example.invalid'],['phone','12345678']]);
context.form=form;
for (const method of ['Efectivo','Transferencia','Tarjeta de crédito']) {
  context.method=method;
  vm.runInContext('renderSummary(); updatePayment(method);',context);
  assert.equal(getNode('[data-total]').textContent,format.format(84000));
  await vm.runInContext('saveOrder(form, "TEST1234")',context);
  const row=inserted.at(-1);
  assert.equal(row.payment_method,method);
  assert.equal(row.subtotal,92000);
  assert.equal(row.discount,8000);
  assert.equal(row.total,84000);
  assert.equal(row.total,row.subtotal-row.discount);
  assert.equal(getNode('[data-total]').textContent,format.format(row.total));
  const receipt=vm.runInContext('buildReceipt(form,"TEST1234")',context);
  assert(receipt.includes('TOTAL: '+format.format(row.total)));
  assert(receipt.includes('Forma de pago: '+method));
}
assert.equal(notifications.length,3);
const old = vm.createContext({window:{}});
vm.runInContext(read('assets/js/payment-prices.js'),old);
assert.equal(old.window.PaymentPrices.cardPrice(84000),84000);
for (const name of ['index.html','admin.html','checkout.html']) {
  assert(!read(name).includes('payment-prices.js'));
}
for (const name of ['assets/js/script.js','assets/js/admin.js','assets/js/checkout.js']) {
  assert(!read(name).includes('PaymentPrices'));
}
console.log('OK: $92.000 − $8.000 = $84.000 por efectivo, transferencia y tarjeta; mismo total en resumen, pedido y comprobante, sin pedidos reales.');
