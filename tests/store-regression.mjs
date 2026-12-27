import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const context = vm.createContext({window:{}});
vm.runInContext(read('assets/js/promotions.js'), context);
const engine = context.window.PromotionEngine;
const base={id:'base',name:'Brazalete',price:18000,product_type:'base'};
const charm={id:'charm',name:'Charm',price:5000,product_type:'charm'};
const promo={id:'bundle',name:'Brazalete + 3 charms',active:true,type:'price',price:25000,requirements:[{matcher:'product_type',value:'base',quantity:1},{matcher:'product_type',value:'charm',quantity:3}]};
const inStock=[{...base,available_stock:1},{...charm,available_stock:3}];
assert.equal(engine.hasStock(promo,inStock),true);
assert.equal(engine.hasStock(promo,[{...base,available_stock:0},{...charm,available_stock:3}]),false);
assert.equal(engine.hasStock(promo,[{...base,available_stock:1},{...charm,available_stock:2}]),false);
assert.equal(engine.hasStock(promo,[{...base,available_stock:1},{...charm,available_stock:2},{...charm,id:'other',available_stock:1}]),true);
assert.equal(engine.hasStock(promo,[{...base,available_stock:1,stock:99},{...charm,available_stock:0,stock:99}]),false);
assert.equal(engine.hasStock(promo,[{...base,available_stock:1,published:false},{...charm,available_stock:3}]),false);
const overlapping={...promo,requirements:[{matcher:'category',value:'shared',quantity:1},{matcher:'product_type',value:'charm',quantity:1}]};
const shared={...charm,category:'shared',available_stock:1};
assert.equal(engine.hasStock(overlapping,[shared]),false);
assert.equal(engine.hasStock(overlapping,[shared,{...charm,id:'other',category:'other',available_stock:1}]),true);
assert.equal(engine.hasStock(overlapping,[shared,{...base,category:'shared',available_stock:1}]),true);
const exact={...promo,requirements:[{matcher:'product',value:'charm',quantity:1},{matcher:'product_type',value:'charm',quantity:1}]};
assert.equal(engine.hasStock(exact,[shared]),false);
assert.equal(engine.hasStock(exact,[{...shared,available_stock:2}]),true);
// Storefront availability respects available size stock and updates the action without rebuilding cards.
const storefront=read('assets/js/script.js');
const action={dataset:{promotionAvailability:promo.id},innerHTML:''};
const ui=vm.createContext({window:{PromotionEngine:engine},document:{querySelectorAll:()=>[action]},promo,base,charm,PRODUCT_SIZES:['17 cm','19 cm'],needsSize:p=>p.product_type==='base'});
vm.runInContext('let products=[], promotions=[promo], productStockKnown=false;',ui);
for(const name of ['normalizeSizeStock','sizeStockTotal','resolvedSizeStock','productAvailableStock','promotionAvailabilityMarkup','refreshPromotionAvailability']){
  const source=storefront.match(new RegExp('function '+name+'\\([^]*?\\n\\}'))?.[0];
  assert(source,name);
  vm.runInContext(source,ui);
}
vm.runInContext('refreshPromotionAvailability()',ui);
assert(action.innerHTML.includes('STOCK NO DISPONIBLE'));
vm.runInContext('productStockKnown=true; products=[{...base,stock:2,available_size_stock:{"17 cm":0,"19 cm":0}},{...charm,stock:3}]; refreshPromotionAvailability()',ui);
assert(action.innerHTML.includes('SIN STOCK'));
assert(!action.innerHTML.includes('ELEGIR PRODUCTOS'));
vm.runInContext('products[0].available_size_stock["19 cm"]=1; refreshPromotionAvailability()',ui);
assert(action.innerHTML.includes('ELEGIR PRODUCTOS'));
vm.runInContext('products[1].stock=2; refreshPromotionAvailability()',ui);
assert(action.innerHTML.includes('SIN STOCK'));
const cart=[base,charm,charm,charm];
assert.equal(engine.calculate(cart,[base,charm],[promo]).total,25000);
assert.equal(engine.calculate([base,charm],[base,charm],[promo]).discount,0);
assert.equal(engine.calculate(cart,[base,charm],[{...promo,active:false}]).discount,0);
assert.equal(engine.calculate([...cart,...cart],[base,charm],[promo]).total,50000);
const gift={...promo,id:'gift',type:'gift',gift:'Bolsa',requirements:[{matcher:'product_type',value:'base',quantity:1}]};
const exclusive={...promo,exclusive:true};
assert.equal(engine.calculate(cart,[base,charm],[exclusive,gift]).applications.length,1);
assert.equal(engine.parse(JSON.stringify([null,{},promo,{...promo,requirements:[null]}])).length,1);
assert.equal(engine.parse('{bad').length,0);
for(const file of ['assets/js/script.js','assets/js/checkout.js']){
 const source=read(file);
 // Storefront's declarations precede cart parsing; isolate the guarded storage read.
 const parsing=source.match(/try \{\n  const savedCart[^]*?\n\} catch \{[^]*?\n\}/)[0];
 for(const data of ['{}','null','[null,{}]','not JSON',JSON.stringify([charm])]){
  const c=vm.createContext({localStorage:{getItem:()=>data}});vm.runInContext('let cart=[];'+parsing,c);
  assert.equal(vm.runInContext('cart.length',c),data===JSON.stringify([charm])?1:0);
 }
}
const admin=read('assets/js/admin.js');
const persist=admin.match(/async function persistPromotions\([^]*?\n\}/)[0];
let fail=true;
const c=vm.createContext({imageOptimizationBusy:false,cleanupPreviousImages:async()=>{},supabase:{from:()=>({upsert:async()=>({error:fail?new Error('offline'):null})})},localStorage:{setItem(){}},renderPromotions(){},message(){}});
vm.runInContext('let promotions=[{id:"original"}];'+persist,c);
await assert.rejects(vm.runInContext('persistPromotions("saved",[{id:"new"}])',c));
assert.equal(vm.runInContext('promotions[0].id',c),'original');
fail=false;await vm.runInContext('persistPromotions("saved",[{id:"new"}])',c);
assert.equal(vm.runInContext('promotions[0].id',c),'new');
const client=read('assets/js/supabase-client.js');let creations=0;
const clientContext=vm.createContext({loadSupabaseModule:async()=>({createClient:()=>({id:++creations})}),SUPABASE_URL:'test',SUPABASE_PUBLISHABLE_KEY:'test'});
vm.runInContext(client.slice(client.indexOf('let clientPromise')).replace('export function','function'),clientContext);
const clients=await Promise.all([vm.runInContext('createSupabaseClient()',clientContext),vm.runInContext('createSupabaseClient()',clientContext)]);
assert.equal(creations,1);assert.equal(clients[0],clients[1]);
console.log('OK: descuentos, cantidades, exclusividad, datos dañados, guardado fallido y conexión compartida.');

// Egress safeguards: throttled refresh, forced invalidation and no DOM rebuild when unchanged.
const stockSource=read('assets/js/script.js');
const fetchAvailability=stockSource.match(/async function refreshProductAvailability\([^]*?\n\}/)[0];
let clock=100000, fetches=0, renders=0, promoUpdates=0, catalog=[{id:'a',stock:1}];
const stockCtx=vm.createContext({Date:{now:()=>clock}, Map, JSON, Promise, normalizeStoreProduct:p=>p, mergeSizeStock:()=>({}), mixProducts:p=>p, renderProducts:()=>renders++, refreshPromotionAvailability:()=>promoUpdates++, document:{}, supabaseMock:{async rpc(){fetches++;return {data:catalog,error:null}},from(){return {async select(){return {data:[]}}}}}});
vm.runInContext('let storeClient=supabaseMock, products=[], mixedProducts=[], detailProduct=null, productStockKnown=false, lastProductAvailabilityAt=0, availabilityRequest=null, forcedAvailabilityRequest=null; const STOCK_REFRESH_INTERVAL_MS=60000;'+fetchAvailability,stockCtx);
await Promise.all([vm.runInContext('refreshProductAvailability()',stockCtx),vm.runInContext('refreshProductAvailability()',stockCtx)]);
assert.equal(fetches,1);
assert.equal(renders,1);
clock+=1000;await vm.runInContext('refreshProductAvailability()',stockCtx);assert.equal(fetches,1);
clock+=60000;await vm.runInContext('refreshProductAvailability()',stockCtx);assert.equal(fetches,2);assert.equal(renders,1);
catalog=[{id:'a',stock:0}];await vm.runInContext('refreshProductAvailability({force:true})',stockCtx);assert.equal(fetches,3);assert.equal(renders,2);
assert.equal(promoUpdates,3);
assert(stockSource.includes('validate_cart_stock'));
assert(read('assets/js/checkout.js').includes('validate_cart_stock'));

// Oversized uploads cannot reach Storage even if compression fails.
const adminSource=read('assets/js/admin.js');
const uploadSource=adminSource.match(/async function uploadImage\([^]*?\n\}/)[0];
let uploads=0, optimizedFile={size:149999,type:'image/webp'}, failCompression=false;
const uploadCtx=vm.createContext({IMAGE_MIME_EXTENSIONS:{'image/webp':'webp','image/jpeg':'jpg'},MAX_UPLOAD_IMAGE_BYTES:150000,IMAGE_CACHE_SECONDS:604800,crypto:{randomUUID:()=> 'test'},console:{warn(){}},optimizeImage:async()=>{if(failCompression)throw Error('unsupported');return optimizedFile;},supabase:{storage:{from:()=>({upload:async(path,blob,options)=>{uploads++;assert(blob.size<=150000);assert.equal(options.cacheControl,'604800');return {error:null};},getPublicUrl:()=>({data:{publicUrl:'test-url'}})})}}});
vm.runInContext(uploadSource,uploadCtx);
await vm.runInContext('uploadImage({size:250000,type:"image/jpeg"})',uploadCtx);assert.equal(uploads,1);
optimizedFile={size:150001,type:'image/webp'};
await assert.rejects(vm.runInContext('uploadImage({size:250000,type:"image/jpeg"})',uploadCtx));
failCompression=true;
await assert.rejects(vm.runInContext('uploadImage({size:250000,type:"image/jpeg"})',uploadCtx));
assert.equal(uploads,1);
await vm.runInContext('uploadImage({size:100000,type:"image/jpeg"})',uploadCtx);assert.equal(uploads,2);

// Cache-extension action reuploads the exact bytes at the existing path and does not alter references.
const cacheSource=adminSource.match(/function imageCacheSeconds\([^]*?\n\}/)[0];
const extendSource=adminSource.match(/async function extendImageCache\([^]*?\n\}/)[0];
const sample=new Blob(['original bytes'],{type:'image/webp'});
let cacheControl='max-age=3600',updates=0;
const cacheCtx=vm.createContext({Blob, IMAGE_CACHE_SECONDS:604800,document:{body:{hasAttribute:()=>true}},cacheButton:{disabled:false},imageOptimizationMessage(){},verifyAdmin:async()=>{},listImageObjects:async()=>[{bucket:'products',name:'original.webp',size:sample.size,type:sample.type,cacheControl,updatedAt:'same'}],lookupImage:async()=>({updated_at:'same',metadata:{size:sample.size,mimetype:sample.type,cacheControl}}),supabase:{auth:{getUser:async()=>({data:{user:{id:'test'}}})},storage:{from:()=>({download:async()=>({data:sample,error:null}),update:async(name,blob,options)=>{assert.equal(name,'original.webp');assert.equal(await blob.text(),await sample.text());assert.equal(options.cacheControl,'604800');updates++;cacheControl='max-age=604800';return {error:null};}})}}});
vm.runInContext('let imageOptimizationBusy=false, maintenanceScanBusy=false;'+cacheSource+'\n'+extendSource,cacheCtx);
await vm.runInContext('extendImageCache()',cacheCtx);assert.equal(updates,1);
await vm.runInContext('extendImageCache()',cacheCtx);assert.equal(updates,1);
console.log('OK: consultas limitadas, stock validado, límite de 150 KB y caché extendida sin cambiar URLs.');
