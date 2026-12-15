import { serviceBrand, poweredBy, createSession, createApi, connectEvents, h, mount, money, badge, toast, busy, field, modal,
  STATUS, STEPS, isActive, time, dateTime, ago, authScreen, cap,
  setNotice,
} from './core.js';
import { createMap } from './map.js';
import { getPosition, permissionState, roadKm, formatDistance } from './geo.js';

const session = createSession('customer');
const api = createApi(session, () => logout());
const root = document.getElementById('app');

const state = {
  me: null,
  view: 'home',       // home | store | checkout | track | orders | account
  tab: 'home',
  merchants: [],
  category: 'All',
  store: null,        // merchant with products
  orderId: null,
  orders: new Map(),
  cart: loadCart(),   // { merchant_id, merchant_name, items: { [productId]: { id, name, price, qty } } }
  location: loadLocation(),
  here: null,         // live GPS fix { lat, lng, accuracy }
  gpsError: null,
  query:'', products:[], catalogError:null, authReturn:null, searchSequence:0,specialDraft:null,specialRequests:[],specialError:null,
};
let stopEvents = null;
let trackMap = null;

// ---------- persistence ----------
function loadCart() {
  try { return JSON.parse(localStorage.getItem('hatid.cart')) || null; } catch { return null; }
}
function saveCart() {
  if (state.cart && Object.keys(state.cart.items).length) localStorage.setItem('hatid.cart', JSON.stringify(state.cart));
  else { state.cart = null; localStorage.removeItem('hatid.cart'); }
}
function loadLocation() {
  try { return JSON.parse(localStorage.getItem('hatid.location')) || null; } catch { return null; }
}
const cartCount = () => state.cart ? Object.values(state.cart.items).reduce((s, i) => s + i.qty, 0) : 0;
const cartTotal = () => state.cart ? Object.values(state.cart.items).reduce((s, i) => s + i.qty * i.price, 0) : 0;
const initials = (name = '') => name.split(' ').map((p) => p[0]).slice(0, 2).join('').toUpperCase();

// ---------- boot ----------
async function start() {
  if (!session.token) return startGuest();
  try {
    state.me = await api('/me');
    if (state.me.role !== 'customer') throw new Error('wrong role');
    if (state.me.status === 'suspended') throw Object.assign(new Error('This account is suspended. Please contact Pahaliw support.'), { show: true });
  } catch (e) {
    if (e.show) setNotice(e.message);
    stopEvents?.();
    session.clear();
    return startGuest();
  }
  stopEvents?.();
  stopEvents = connectEvents(session, {
    order: (o) => onOrderUpdate(o),
    rider_location: (p) => onRiderLocation(p),
    account: () => start(),
  });
  // Only ask the browser for location without a tap if the user already allowed it.
  if (await permissionState() === 'granted') locate({ quiet: true });
  await loadCatalog();
  const orders=await api('/orders');
  state.orders.clear();
  for (const o of orders) state.orders.set(o.id, o);
  const ref=new URLSearchParams(location.search).get('checkout');
  if(ref){
    history.replaceState(null,'',location.pathname);
    try{
      const result=await api('/checkout/'+encodeURIComponent(ref)+'/verify',{method:'POST'});
      if(result.status==='paid'){if(!result.order.special_request){state.cart=null;saveCart();}state.orders.set(result.order.id,result.order);return go('track',{orderId:result.order.id});}
      toast(result.status==='expired'?'Checkout expired. You can try again.':'Payment pending. Check your account to resume.','red');
    }catch(e){toast(e.message,'red');}
  }
  const destination=state.authReturn;state.authReturn=null;
  if(destination==='checkout' && state.cart)return go('checkout');
  if(destination==='special')return go('special');
  if(destination==='requests')return openRequests();
  if(destination==='orders'||destination==='account')return go(destination);
  go('home');
}

async function loadCatalog(){
  state.catalogError=null;
  try{
    const [stores,products]=await Promise.all([api('/catalog/merchants'),api('/catalog/products')]);
    state.merchants=stores;state.products=products;
  }catch(e){state.catalogError=e.message;state.merchants=[];state.products=[];}
}
async function startGuest(){
  stopEvents?.();state.me=null;state.orders.clear();
  await loadCatalog();go(state.cart&&state.authReturn==='checkout'?'cart':'home');
}
function showAuth(destination='account',mode='login'){
  state.authReturn=destination;
  mount(root,authScreen({
    app:'customer',api,session,onReady:()=>start().catch(showBootError),
    initialMode:mode,onBack:()=>go(destination==='checkout'?'cart':destination==='special'?'special':'home'),
    title:destination==='checkout'?'Sign up or log in to checkout':destination==='special'?'Sign up to submit your request':'Welcome to PAHALIW',
    tagline:'Shop local, pay online and track your deliveries. Your cart stays with you.',
  }));
}
function showBootError(e){
  mount(root,h('main.page',h('h1','Unable to load PAHALIW'),h('p.muted',e.message),h('button.btn.primary',{onclick:()=>start().catch(showBootError)},'Try again')));
}

async function resumePayment(){
  await busy(null,async()=>{
    const c=await api('/checkout/pending');
    if(!c)return toast('No pending payment');
    const r=await api('/checkout/'+encodeURIComponent(c.reference)+'/verify',{method:'POST'});
    if(r.status==='paid'){if(!r.order.special_request){state.cart=null;saveCart();}state.orders.set(r.order.id,r.order);go('track',{orderId:r.order.id});}
    else if(r.status==='expired')toast('Checkout expired. Please start again.');
    else if(r.checkout_url)window.location.assign(r.checkout_url);
    else toast('Payment session could not be confirmed. Contact support.','red');
  });
}
function logout() {
  stopEvents?.();
  session.clear();
  state.orders.clear();state.me=null;state.authReturn=null;state.location=null;state.here=null;state.specialDraft=null;state.specialRequests=[];
  localStorage.removeItem('hatid.location');
  go('home');
}

function go(view, params = {}) {
  if(view==='checkout'&&!state.me){go('cart');return;}
  Object.assign(state, params, { view });
  if (['home','search','cart','orders','account'].includes(view)) state.tab = view;
  trackMap = null;
  render();
  window.scrollTo(0, 0);
}

// ---------- live updates ----------
function onOrderUpdate(o) {
  const prev = state.orders.get(o.id);
  state.orders.set(o.id, o);
  if (prev && prev.status !== o.status) {
    const msg = {
      accepted: `${o.rider_name} accepted your order`,
      picked_up: `${o.rider_name} picked up your order`,
      in_transit: 'Your order is on the way!',
      delivered: 'Delivered. Enjoy! 🎉',
      cancelled: 'Your order was cancelled',
    }[o.status];
    if (msg) toast(msg, o.status === 'cancelled' ? 'red' : 'green');
  }
  if (state.view === 'track' && state.orderId === o.id) updateTrack();
  else if (state.view === 'orders') render();
  else renderTabbar();
}

function onRiderLocation(p) {
  const o = state.orders.get(p.order_id);
  if (!o) return;
  o.rider_lat = p.lat;
  o.rider_lng = p.lng;
  if (state.view === 'track' && state.orderId === o.id) updateTrack({ locationOnly: true });
}

// ---------- layout ----------
function shell(...content) {
  return h('div.phone.customer-shell',
    h('div.desktop-navigation',serviceBrand(),searchForm('desktop-search'),h('div.row',h('button.btn',{onclick:()=>go('cart')},'Cart'+(cartCount()?' ('+cartCount()+')':'')),state.me?h('button.btn',{onclick:()=>go('account')},'Account'):h('button.btn',{onclick:()=>showAuth('account')},'Log in'),!state.me&&h('button.btn.primary',{onclick:()=>showAuth('account','register')},'Sign up'))),
    ...content,h('footer.customer-footer',h('a.service-return',{href:'https://www.masinloc-zambales.com/connect.html'},'A Masinloc Connect service'),poweredBy()),tabbar());
}

function tabbar() {
  const activeCount = [...state.orders.values()].filter((o) => isActive(o.status)).length;
  const tab = (id, ico, label, pip) => h('button', {
    class: state.tab === id ? 'active' : '',
    onclick: () => go(id),
  }, uiIcon(ico), label, pip && h('span.pip'));
  return h('nav.tabbar', { id: 'tabbar' },
    tab('home','home','Home'),
    tab('search','search','Search'),
    tab('cart','cart','Cart',cartCount()>0),
    tab('orders','orders','Orders',activeCount>0),
    tab('account','account','Account'));
}
function renderTabbar() {
  document.getElementById('tabbar')?.replaceWith(tabbar());
}

function cartBar() {
  if (!cartCount() || ['cart','checkout', 'track'].includes(state.view)) return null;
  return h('div.cart-bar',
    h('button.btn.primary', { onclick: () => go('cart') },
      h('span', `${cartCount()} item${cartCount() > 1 ? 's' : ''} · ${state.cart.merchant_name}`),
      h('span', `View cart · ${money(cartTotal())}`)));
}

function render() {
  const views = { home:viewHome,search:viewSearch,cart:viewCart,store:viewStore,checkout:viewCheckout,track:viewTrack,orders:viewOrders,account:viewAccount,special:viewSpecial,requests:viewRequests };
  mount(root, shell(views[state.view](), cartBar()));
  if (state.view === 'track') initTrackMap();
}

// ---------- home ----------
async function locate({ quiet = false } = {}) {
  try {
    state.here = await getPosition();
    state.gpsError = null;
  } catch (e) {
    state.gpsError = e.message;
    if (!quiet) toast(e.message, 'red');
  }
  if (state.view === 'home') render();
  return state.here;
}

// Where distances are measured from: live GPS first, then the last delivery address.
const origin = () => state.here || state.location;

function storeDistance(m) {
  const o = origin();
  return o ? roadKm(o.lat, o.lng, m.lat, m.lng) : null;
}

function locationBar() {
  if (state.here) {
    return h('button.locbar', { onclick: () => locate() },
      h('span', '📍'), h('div.grow', h('b', 'Near your current location'), h('span.faint', `GPS accurate to about ${formatDistance(state.here.accuracy / 1000)}`)),
      h('span.faint', 'Refresh'));
  }
  return h('button.locbar', { onclick: (e) => { e.currentTarget.disabled = true; locate(); } },
    h('span', '📍'),
    h('div.grow', h('b', state.location ? `Showing stores near ${state.location.address}` : 'Turn on location'),
      h('span.faint', state.gpsError || 'See the stores closest to you and set your drop-off faster')),
    h('span.link', 'Use GPS'));
}

function uiIcon(name){
  const shapes={home:'<path d="m3 10 9-7 9 7v10h-6v-6H9v6H3z"/>',search:'<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',cart:'<path d="M2 3h3l3 13h11l3-10H6"/><circle cx="9" cy="21" r="1"/><circle cx="19" cy="21" r="1"/>',orders:'<path d="M5 3h14v18l-3-2-4 2-4-2-3 2zM9 8h6M9 12h6"/>',account:'<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/>',bag:'<path d="M5 7h14l2 14H3zM8 7V5a4 4 0 0 1 8 0v2"/>',food:'<path d="M5 3v8m3-8v8m3-8v8M5 8h6M8 11v10M18 3v18m0-18c-3 3-3 7 0 9"/>',drink:'<path d="M5 8h14l-2 13H7zM12 8l3-5h4"/>',health:'<path d="M9 3h6v6h6v6h-6v6H9v-6H3V9h6z"/>',grid:'<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',store:'<path d="M3 9l2-6h14l2 6M3 9v3a3 3 0 0 0 6 0 3 3 0 0 0 6 0 3 3 0 0 0 6 0V9H3m2 6v6h14v-6"/>'};
  return h('span.ui-icon',{'aria-hidden':'true',html:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'+(shapes[name]||shapes.bag)+'</svg>'});
}
function searchForm(cls=''){
  const input=h('input',{type:'search',name:'q',placeholder:'Search food, groceries, essentials…',value:state.query,'aria-label':'Search stores and products'});
  return h('form.shop-search',{class:cls,onsubmit:e=>{e.preventDefault();runSearch(input.value);}},uiIcon('search'),input,h('button.link',{type:'submit'},'Search'));
}
async function runSearch(q){
  state.query=q.trim();const seq=++state.searchSequence;
  go('search',{searchResults:null,searchError:null});
  try{const results=await api('/catalog/products?q='+encodeURIComponent(state.query));if(seq!==state.searchSequence)return;state.searchResults=results;}
  catch(e){if(seq!==state.searchSequence)return;state.searchError=e.message;}
  if(state.view==='search')render();
}
function categoryIcon(name){
  const n=name.toLowerCase();
  return /food|meal|filipino|restaurant|bakery/.test(n)?'food':/drink|coffee|beverage/.test(n)?'drink':/health|pharma/.test(n)?'health':/grocery|grocer/.test(n)?'cart':name==='All'?'grid':'bag';
}
function storeCard(m){
  const km=storeDistance(m);
  return h('button.shop-store',{onclick:()=>openStore(m.id)},
    h('div.store-visual',uiIcon('store')),
    h('div.shop-store-copy',h('h3',m.name),h('p.faint',m.category),
      h('p.faint',km!=null?formatDistance(km)+' away':'Prep ~'+m.prep_minutes+' min'),h('span.badge.tone-green','Open')));
}
function productCard(p){
  return h('article.shop-product',
    h('button.product-visual',{onclick:()=>openStore(p.merchant_id),'aria-label':'View '+p.name},uiIcon(categoryIcon(p.category||''))),
    h('div.shop-product-copy',h('h3',p.name),h('p.faint',p.merchant_name||''),h('div.row.between',h('b',money(p.price)),h('button.btn.primary.small',{onclick:()=>addFromCatalog(p),'aria-label':'Add '+p.name},'+ Add'))));
}
async function addFromCatalog(p){
  const m=await busy(null,()=>api('/catalog/merchants/'+p.merchant_id));
  if(!m)return;
  const item=m.products.find(x=>x.id===p.id);if(!item)return toast('This item is no longer available','red');
  const n=state.cart?.merchant_id===m.id?(state.cart.items[item.id]?.qty||0):0;
  if(changeQuantity(m,item,n+1))toast('Added to cart','green');
}
function viewHome(){
  const cats=['All',...new Set(state.merchants.map(m=>m.category))];
  const list=state.merchants.filter(m=>state.category==='All'||m.category===state.category).sort((a,b)=>(storeDistance(a)??0)-(storeDistance(b)??0));
  const products=state.products.filter(p=>state.category==='All'||p.category===state.category);
  const active=[...state.orders.values()].find(o=>isActive(o.status));
  return [
    h('header.topbar.customer-mobile-head',serviceBrand(),state.me?h('button.icon-btn',{onclick:()=>go('account'),'aria-label':'Account'},uiIcon('account')):h('button.link',{onclick:()=>showAuth('account')},'Log in')),
    h('main.page.shopping-page',
      h('div.mobile-search',searchForm()),
      active&&h('button.card.row',{onclick:()=>go('track',{orderId:active.id})},h('span.dot.live'),h('div.grow',h('b',STATUS[active.status].label),h('p.faint',active.merchant_name))),
      h('section.hero.shop-hero',h('div.hero-copy',h('span.hero-kicker','SHOP • ORDER • DELIVER'),h('h1','Everything you need, delivered to you.'),h('p','Food, groceries and daily essentials from our local stores.')),h('div.hero-art',uiIcon('bag')),h('div.hero-rule')),
      specialCard(),
      h('div.shop-assurance',h('span','Shop local'),h('span','Secure online payment'),h('span','No COD')),
      locationBar(),
      h('section.shop-section',h('h2','Categories'),h('div.shop-categories',cats.map(c=>h('button.category-card',{class:c===state.category?'active':'','aria-pressed':String(c===state.category),onclick:()=>{state.category=c;render();}},h('span.category-icon',uiIcon(categoryIcon(c))),h('span',c))))),
      state.catalogError?h('div.notice.bad',{role:'alert'},'Catalog unavailable. ',h('button.link',{onclick:async()=>{await loadCatalog();render();}},'Retry')):null,
      h('section.shop-section',h('div.row.between',h('h2','Local stores'),h('span.faint',list.length+' open')),h('div.shop-store-grid',list.map(storeCard)),!list.length&&!state.catalogError&&h('div.empty','No participating stores are available yet.')),
      h('section.shop-section',h('h2','Shop products'),h('div.shop-product-grid',products.map(productCard)),!products.length&&!state.catalogError&&h('div.empty','Products will appear when participating stores publish their menus.'))
    )];
}
function viewSearch(){
  const stores=state.merchants.filter(m=>!state.query||(m.name+' '+m.category).toLowerCase().includes(state.query.toLowerCase()));
  return [h('header.topbar',h('h2','Search')),h('main.page.shopping-page',searchForm(),specialCard(),h('section.shop-section',h('h2','Stores'),h('div.shop-store-grid',stores.map(storeCard)),!stores.length&&h('p.faint','No matching stores.')),h('section.shop-section',h('h2','Products'),state.searchError?h('p.notice.bad',state.searchError):state.searchResults===null?h('p.faint','Searching…'):h('div.shop-product-grid',(state.searchResults||state.products).map(productCard)),state.searchResults?.length===0&&h('p.faint','No matching products.')))];
}
async function openStore(id){
  const m=await busy(null,()=>api('/catalog/merchants/'+id));
  if(m)go('store',{store:m});
}
function changeQuantity(m,product,qty){
  if(state.cart&&state.cart.merchant_id!==m.id){
    if(!confirm('Your cart has items from '+state.cart.merchant_name+'. Start a new cart from '+m.name+'?'))return false;
    state.cart=null;
  }
  state.cart||={merchant_id:m.id,merchant_name:m.name,items:{}};
  if(qty<=0)delete state.cart.items[product.id];
  else state.cart.items[product.id]={id:product.id,name:product.name,price:product.price,qty:Math.min(qty,50)};
  saveCart();render();return true;
}
function specialCard(){
  return h('section.special-highlight',
    h('div.special-highlight-icon',uiIcon('bag')),
    h('div.grow',h('span.special-kicker','PAHALIW SPECIAL REQUEST'),h('h2','Wala sa marketplace? Pahaliw mo!'),h('p','Request a purchase from an unlisted store, or arrange a pickup and delivery. Tell us what you need.')),
    h('button.btn.primary',{onclick:()=>go('special')},'Make a request →'));
}
function viewSpecial(){
  const d=state.specialDraft||{},kind=h('select',{name:'kind',required:true},h('option',{value:'buy',selected:d.kind!=='pickup'},'Buy and deliver'),h('option',{value:'pickup',selected:d.kind==='pickup'},'Pick up and deliver'));
  const budget=h('input',{name:'budget',type:'number',min:1,max:10000,step:'0.01',value:d.budget||'',placeholder:'Maximum budget in pesos'});
  const budgetField=field('Maximum item budget (₱)',budget,'Delivery fee is quoted separately.');
  function toggleBudget(){budgetField.hidden=kind.value==='pickup';budget.required=kind.value==='buy';}
  kind.addEventListener('change',toggleBudget);toggleBudget();
  const form=h('form.card.stack',{onsubmit:async e=>{
    e.preventDefault();const v=Object.fromEntries(new FormData(form));state.specialDraft=v;
    if(!state.me)return showAuth('special','register');
    const btn=form.querySelector('button[type=submit]');
    await busy(btn,async()=>{
      await api('/special-requests',{method:'POST',body:{...v,budget:kind.value==='buy'?Math.round(Number(v.budget)*100):0,confirm_allowed:v.confirm_allowed==='on'}});
      state.specialDraft=null;toast('Request submitted for review','green');await openRequests();
    });
  }},
  h('h2','Tell us what you need'),
  field('Request type',kind),
  field('Store or pickup name',h('input',{name:'pickup_name',required:true,minlength:2,maxlength:100,value:d.pickup_name||'',placeholder:'Name of store, seller or pickup point'})),
  field('Pickup address',h('input',{name:'pickup_address',required:true,minlength:5,maxlength:200,value:d.pickup_address||'',placeholder:'Street, barangay or nearby landmark'})),
  field('Delivery address',h('input',{name:'dropoff_address',required:true,minlength:5,maxlength:200,value:d.dropoff_address||'',placeholder:'Where should we deliver?'})),
  field('Special instructions',h('textarea',{name:'instructions',required:true,minlength:5,maxlength:1200,rows:5,value:d.instructions||'',placeholder:'Items, quantity, size, preferred brand, pickup instructions, and substitutions you will accept.'})),
  budgetField,
  h('label.choice',h('input',{type:'checkbox',name:'confirm_allowed',required:true,checked:d.confirm_allowed==='on'}),h('span','I confirm this request is for permitted goods or errands. No restricted, illegal, hazardous or prescription items.')),
  h('p.faint','No payment now. We will review your request and send a quote. Approve and pay online before dispatch. No COD or rider cash advances.'),
  h('button.btn.primary.block',{type:'submit'},state.me?'Submit request':'Sign up to submit request'));
  return [h('header.topbar',h('button.back-btn',{onclick:()=>go('home')},'← Home'),h('h2','Special request')),h('main.page.special-page',specialCardIntro(),form,h('button.btn.block',{onclick:()=>openRequests()},'My special requests'))];
}
function specialCardIntro(){return h('section.hero.shop-hero.special-intro',h('div.hero-copy',h('span.hero-kicker','BEYOND THE MARKETPLACE'),h('h1','Pahaliw mo.'),h('p','Unlisted stores, pickup errands and special deliveries. One request, one confirmed quote, one cashless payment.')),h('div.hero-rule'));}
async function openRequests(){
  if(!state.me)return showAuth('requests','login');
  state.specialError=null;try{state.specialRequests=await api('/special-requests');}catch(e){state.specialError=e.message;}
  go('requests');
}
function viewRequests(){
  const labels={requested:'Under review',quoted:'Quote ready',checkout:'Payment pending',paid:'Paid — view delivery',declined:'Not available',cancelled:'Cancelled'};
  return [h('header.topbar',h('button.back-btn',{onclick:()=>go('home')},'← Home'),h('h2','My special requests')),
    h('main.page.special-page',h('button.btn.primary',{onclick:()=>go('special')},'New special request'),h('button.link',{onclick:openRequests},'Refresh requests'),
      state.specialError&&h('p.notice.bad',state.specialError),
      !state.specialRequests.length&&!state.specialError&&h('div.empty','No special requests yet.'),
      state.specialRequests.map(s=>{
        const expired=s.quote_expires_at&&new Date(s.quote_expires_at.replace(' ','T')+'Z')<=new Date();
        return h('article.card.stack',h('div.row.between',h('h3',s.pickup_name),h('span.badge.tone-blue',labels[s.state]||s.state)),
          h('p.faint','Request #'+s.id+' · '+(s.kind==='buy'?'Buy and deliver':'Pick up and deliver')),
          h('p',s.instructions),s.quote_note&&h('p.faint',s.quote_note),
          s.purchase_amount!=null&&h('div.stack',h('div.summary-line',h('span','Item cost'),h('b',money(s.purchase_amount))),h('div.summary-line',h('span','Delivery fee'),h('b',money(s.delivery_fee))),h('div.summary-line.total',h('span','Total'),h('b',money(s.purchase_amount+s.delivery_fee)))),
          s.state==='quoted'&&(expired?h('p.notice.warn','Quote expired. Request a refreshed quote from support.'):h('button.btn.primary.block',{onclick:e=>busy(e.currentTarget,async()=>{const p=await api('/special-requests/'+s.id+'/pay',{method:'POST'});location.assign(p.checkout_url);})},'Accept quote and pay')),
          s.state==='checkout'&&h('button.btn.block',{onclick:resumePayment},'Check or resume payment'),
          s.state==='paid'&&s.order_id&&h('button.btn.primary',{onclick:async()=>{const o=await busy(null,()=>api('/orders/'+s.order_id));if(o){state.orders.set(o.id,o);go('track',{orderId:o.id});}}},'Track delivery'),
          ['requested','quoted'].includes(s.state)&&h('button.btn.danger',{onclick:e=>busy(e.currentTarget,async()=>{if(confirm('Cancel this request?')){await api('/special-requests/'+s.id+'/cancel',{method:'POST'});await openRequests();}})},'Cancel request'));
      }))];
}
function viewCart(){
  const c=state.cart;
  if(!c)return [h('header.topbar',h('h2','My cart')),h('main.page',h('div.empty',uiIcon('cart'),h('p','Your cart is empty.'),h('button.btn.primary',{onclick:()=>go('home')},'Browse stores')))];
  return [h('header.topbar',h('h2','My cart')),h('main.page.cart-layout',
    h('section.card.stack',h('h2',c.merchant_name),h('p.faint','One store per order'),Object.values(c.items).map(i=>h('div.cart-item',h('div.product-placeholder',uiIcon('bag')),h('div.grow',h('h3',i.name),h('p.faint',money(i.price)+' each')),h('div.qty',h('button',{'aria-label':'Remove one',onclick:()=>changeQuantity({id:c.merchant_id,name:c.merchant_name},i,i.qty-1)},'−'),h('span',i.qty),h('button',{'aria-label':'Add one',onclick:()=>changeQuantity({id:c.merchant_id,name:c.merchant_name},i,i.qty+1)},'+')),h('b',money(i.price*i.qty))))),
    h('section.card.stack',h('h2','Order summary'),h('div.summary-line',h('span','Subtotal'),h('b',money(cartTotal()))),h('div.summary-line',h('span','Delivery fee'),h('span','Calculated at checkout')),h('p.faint','Prepaid online payment only. No COD.'),
    state.me?h('button.btn.primary.block',{onclick:()=>go('checkout')},'Proceed to checkout'):h('div.stack',h('div.notice.auth-gate',uiIcon('account'),h('div',h('b','Sign up or log in to checkout'),h('p','Your cart will be saved.'))),h('button.btn.primary.block',{onclick:()=>showAuth('checkout','register')},'Create account'),h('button.btn.block',{onclick:()=>showAuth('checkout')},'Log in')),
    h('button.link',{onclick:()=>go('home')},'Continue shopping'))
  )];
}

// ---------- store ----------
function setQty(product,qty){return changeQuantity(state.store,product,qty);}

function viewStore() {
  const m = state.store;
  const inCart = (id) => (state.cart?.merchant_id === m.id && state.cart.items[id]?.qty) || 0;
  return [
    h('header.topbar', h('button.back-btn', { onclick: () => go('home') }, '← Stores')),
    h('div.page',
      h('div.store-head',
        h('div.store-icon', m.emoji),
        h('div', h('h1', m.name), h('p.muted', `${m.category} · ${m.address}`), h('p.faint', `Prepared in about ${m.prep_minutes} min`))),
      h('div.card', h('div.list', m.products.map((p) => {
        const q = inCart(p.id);
        return h('div.product',
          h('div.grow', h('h4', p.name), p.description && h('p.faint', p.description), h('p.price', money(p.price))),
          q
            ? h('div.qty', h('button', { onclick: () => setQty(p, q - 1), 'aria-label': 'Remove one' }, '−'), h('span', q),
              h('button', { onclick: () => setQty(p, q + 1), 'aria-label': 'Add one' }, '+'))
            : h('button.btn.small', { onclick: () => setQty(p, 1) }, 'Add'));
      }))),
      !m.products.length && h('div.empty', 'This store has no items available right now.')),
  ];
}

// ---------- checkout ----------
function viewCheckout() {
  if(!state.me)return viewCart();
  if (!state.cart) return [h('header.topbar', h('button.back-btn', { onclick: () => go('home') }, '← Back')),
    h('div.page', h('div.empty', h('div.big', '🛒'), 'Your cart is empty.'))];

  // Start the pin at live GPS if we have it, else the saved address, else the city centre.
  const storePin=state.merchants.find(x=>x.id===state.cart.merchant_id);
  let pinConfirmed=Boolean(state.here||state.location);
  const loc = state.here
    ? { lat: state.here.lat, lng: state.here.lng, address: state.location?.address || '' }
    : { ...(state.location || { lat: storePin?.lat ?? 15.54, lng: storePin?.lng ?? 119.95, address: '' }) };
  const pinNote = h('p.faint', state.here
    ? `Pin set from your GPS (accurate to about ${formatDistance(state.here.accuracy / 1000)}). Tap the map to adjust.`
    : 'Tap the map to move your pin to the exact drop-off point.');
  let quote = null;
  let quoteSequence=0;
  const mapEl = h('div.map');
  const quoteEl = h('div.stack');
  const addressInput = h('input', { name: 'address', required: true, minlength: 5, placeholder: 'House no., street, building, landmark', value: loc.address || '' });
  const notesInput = h('textarea', { name: 'notes', placeholder: 'e.g. Leave at the guard house, call when outside' });
  const placeBtn = h('button.btn.primary.block.big', { type: 'submit' }, 'Continue to payment');

  const renderQuote = (error) => {
    const sub = cartTotal();
    mount(quoteEl,
      h('div.summary-line', h('span', 'Subtotal'), h('span.num', money(sub))),
      h('div.summary-line', h('span', quote ? `Delivery fee · ${quote.distance_km} km` : 'Delivery fee'), h('span.num', quote ? money(quote.delivery_fee) : '—')),
      h('div.divider'),
      h('div.summary-line.total', h('span', 'Total'), h('span.num', money(sub + (quote?.delivery_fee || 0)))),
      quote && h('p.faint', `Estimated arrival in about ${quote.eta_minutes} minutes`),
      error && h('p', { style: { color: 'var(--red)', fontSize: '14px' } }, error));
    placeBtn.disabled = !pinConfirmed || !quote || !quote.serviceable;
  };
  const refreshQuote = async () => {
    const seq=++quoteSequence;quote=null;renderQuote();
    try {
      const next=await api('/quote',{method:'POST',body:{merchant_id:state.cart.merchant_id,lat:loc.lat,lng:loc.lng}});
      if(seq!==quoteSequence)return;
      quote=next;renderQuote(quote.serviceable?null:'This pin is outside our delivery area.');
    }catch(e){if(seq===quoteSequence)renderQuote(e.message);}
  };
  const setLoc = (lat, lng) => {
    loc.lat = lat; loc.lng = lng; pinConfirmed=true;
    map.setMarker('home', lat, lng, '🏠', 'home');
    refreshQuote();
  };
  const useFix = (fix) => {
    state.here = fix;
    setLoc(fix.lat, fix.lng);
    map.setYou(fix);
    map.center(fix.lat, fix.lng, 17);
    pinNote.textContent = fix.accuracy > 100
      ? `GPS is only accurate to about ${formatDistance(fix.accuracy / 1000)} here — tap the map to put the pin exactly at your door.`
      : `Pin set from your GPS (accurate to about ${formatDistance(fix.accuracy / 1000)}). Tap the map to adjust.`;
  };
  let map;
  setTimeout(() => {
    map = createMap(mapEl, { center: [loc.lat, loc.lng], zoom: 15, onClick: setLoc, onLocate: useFix });
    if (state.here) map.setYou(state.here);
    const store = state.merchants.find((x) => x.id === state.cart.merchant_id);
    if (store) map.setMarker('store', store.lat, store.lng, store.emoji);
    map.setMarker('home', loc.lat, loc.lng, '🏠', 'home');
    map.fit(50);
  });
  refreshQuote();
  // First order with no saved address: try GPS straight away so the pin starts in the right place.
  if (!state.here && !state.location) setTimeout(() => getPosition().then(useFix).catch(() => {}), 60);

  const useGps = async (e) => {
    const btn = e.target;
    btn.disabled = true;
    try { useFix(await getPosition({ maxAge: 0 })); } catch (err) { toast(err.message, 'red'); }
    btn.disabled = false;
  };

  const items = Object.values(state.cart.items);
  const form = h('form.page', {
    onsubmit: async (e) => {
      e.preventDefault();
      if(!pinConfirmed||!quote?.serviceable)return toast('Confirm your delivery pin first','red');
      const fd = new FormData(form);
      await busy(placeBtn, async () => {
        const order = await api('/orders', {
          method: 'POST',
          body: {
            merchant_id: state.cart.merchant_id,
            items: items.map((i) => ({ product_id: i.id, qty: i.qty })),
            lat: loc.lat, lng: loc.lng,
            address: fd.get('address'),
            notes: fd.get('notes'),
            payment_method: fd.get('payment'),
          },
        });
        localStorage.setItem('hatid.location', JSON.stringify({ lat: loc.lat, lng: loc.lng, address: fd.get('address') }));
        state.location = { lat: loc.lat, lng: loc.lng, address: fd.get('address') };
        window.location.assign(order.checkout_url);
      });
    },
  },
  h('h1', 'Checkout'),
  h('div.card.stack',
    h('div.row.between', h('h3', state.cart.merchant_name), h('button.link', { type: 'button', onclick: () => openStore(state.cart.merchant_id) }, 'Edit')),
    h('div.list', items.map((i) => h('div.row.between', h('span', `${i.qty} × ${i.name}`), h('span.num', money(i.qty * i.price)))))),
  h('div.stack',
    h('div.row.between', h('h3', 'Deliver to'), h('button.link', { type: 'button', onclick: useGps }, '📍 Use my location')),
    mapEl,
    pinNote,
    field('Address details', addressInput),
    field('Note for rider (optional)', notesInput)),
  h('div.stack',
    h('h3', 'Payment'),
    h('label.choice', h('input', { type: 'radio', name: 'payment', value: 'ewallet', checked: true }), h('div.grow', h('b', 'Pay online'), h('div.faint', 'Payment must be confirmed before dispatch. No cash on delivery.')))),
  h('div.card', quoteEl),
  placeBtn);

  return [h('header.topbar', h('button.back-btn', { type: 'button', onclick: () => openStore(state.cart.merchant_id) }, '← Back to menu')), form];
}

// ---------- tracking ----------
function viewTrack() {
  return [
    h('header.topbar', h('button.back-btn', { onclick: () => go('orders') }, '← Orders'), h('span.faint', { id: 'track-code' })),
    h('div.page', h('div.map.tall', { id: 'track-map' }), h('div.stack', { id: 'track-info' })),
  ];
}

function initTrackMap() {
  const o = state.orders.get(state.orderId);
  if (!o) return;
  trackMap = createMap(document.getElementById('track-map'), { center: [o.lat, o.lng] });
  updateTrack();
}

function etaText(o) {
  if (o.status === 'in_transit' && o.rider_lat != null) {
    const km = haversine(o.rider_lat, o.rider_lng, o.lat, o.lng) * 1.3;
    const mins = Math.max(1, Math.ceil(km * 4));
    return `${mins} min`;
  }
  return null;
}
function haversine(a, b, c, d) {
  const r = (x) => (x * Math.PI) / 180;
  const s = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(s));
}

function updateTrack({ locationOnly = false } = {}) {
  const o = state.orders.get(state.orderId);
  const info = document.getElementById('track-info');
  if (!o || !info) return;

  if (trackMap) {
    trackMap.setMarker('store', o.merchant_lat, o.merchant_lng, o.merchant_emoji);
    trackMap.setMarker('home', o.lat, o.lng, '🏠', 'home');
    if (o.rider_id && isActive(o.status) && o.rider_lat != null) trackMap.setMarker('rider', o.rider_lat, o.rider_lng, '🛵', 'rider');
    else trackMap.removeMarker('rider');
    const riderPt = o.rider_lat != null && isActive(o.status) ? [o.rider_lat, o.rider_lng] : null;
    const target = ['placed', 'accepted'].includes(o.status) ? [o.merchant_lat, o.merchant_lng] : [o.lat, o.lng];
    trackMap.setRoute(riderPt ? [riderPt, target] : [[o.merchant_lat, o.merchant_lng], [o.lat, o.lng]]);
    if (!locationOnly) trackMap.fit(50);
  }
  if (locationOnly) {
    const eta = etaText(o);
    const el = document.getElementById('eta');
    if (el && eta) el.textContent = eta;
    return;
  }

  document.getElementById('track-code').textContent = o.code;
  const stepIdx = STEPS.indexOf(o.status);
  const eta = etaText(o);
  mount(info,
    h('div.track-head',
      h('div.row', isActive(o.status) && h('span.dot.live'), h('span.faint', isActive(o.status) ? 'Live' : dateTime(o.created_at))),
      h('h1', STATUS[o.status].label),
      o.status === 'in_transit' && eta && h('div', h('span.faint', 'Arriving in about '), h('span.eta', { id: 'eta' }, eta)),
      o.status === 'cancelled' && o.cancel_reason && h('p.muted', o.cancel_reason),
      o.merchant_owner_id && ['placed', 'accepted'].includes(o.status) && h('p.muted',
        { new: `Waiting for ${o.merchant_name} to confirm`, preparing: `${o.merchant_name} is preparing your order`, ready: 'Your order is packed and ready for pickup' }[o.store_status])),
    o.status !== 'cancelled' && h('div.progress', STEPS.slice(1).map((s, i) =>
      h('span', { class: i + 1 <= stepIdx ? 'done' : i === stepIdx ? 'now' : '', title: STATUS[s].short }))),

    o.status === 'placed' && h('div.card.row', h('div.avatar', '🔎'), h('div.grow', h('b', 'Looking for a nearby rider'), h('p.faint', 'This usually takes a minute or two.'))),
    o.rider_id && h('div.card.person',
      h('div.avatar.green', initials(o.rider_name)),
      h('div.grow', h('b', o.rider_name), h('p.faint', [cap(o.rider_vehicle), o.rider_plate].filter(Boolean).join(' · '))),
      isActive(o.status) && o.rider_phone && h('a.btn.small', { href: `tel:${o.rider_phone}` }, '📞 Call')),

    o.status === 'delivered' && rateCard(o),

    h('div.card.stack',
      h('div.row.between', h('h3', `${o.merchant_emoji} ${o.merchant_name}`), badge(o.status)),
      h('div.list', o.items.map((i) => h('div.row.between', h('span', `${i.qty} × ${i.name}`), h('span.num', money(i.qty * i.price))))),
      h('div.summary-line', h('span', 'Subtotal'), h('span.num', money(o.subtotal))),
      h('div.summary-line', h('span', `Delivery · ${o.distance_km} km`), h('span.num', money(o.delivery_fee))),
      h('div.summary-line.total', h('span', o.payment_method === 'cod' ? 'Cash to pay rider' : 'Paid via e-wallet'), h('span.num', money(o.total))),
      h('div.divider'),
      h('p.faint', `📍 ${o.address}`),
      o.notes && h('p.faint', `📝 ${o.notes}`)),

    h('div.stack', h('h3', 'Timeline'),
      h('div.timeline', [...o.events].reverse().map((e) => h('div.ev', { class: e.status === 'cancelled' ? 'cancel' : '' },
        h('i'), h('div', e.note), h('span.faint', time(e.created_at)))))),

    o.status === 'placed' && h('button.btn.danger.block', {
      onclick: async (e) => {
        if (!confirm('Cancel this order?')) return;
        const updated = await busy(e.target, () => api(`/orders/${o.id}/cancel`, { method: 'POST', body: {} }));
        if (updated) { state.orders.set(updated.id, updated); updateTrack(); }
      },
    }, 'Cancel order'),
    o.status === 'delivered' && h('button.btn.block', { onclick: () => reorder(o) }, 'Order again'));
}

function rateCard(o) {
  if (o.rating) {
    return h('div.card.row', h('div.grow', h('b', 'Thanks for your feedback'), o.rating_comment && h('p.faint', `“${o.rating_comment}”`)),
      h('span', '★'.repeat(o.rating)));
  }
  let rating = 0;
  const stars = h('div.stars');
  const drawStars = () => mount(stars, [1, 2, 3, 4, 5].map((n) =>
    h('button', { class: n <= rating ? 'on' : '', 'aria-label': `${n} star`, onclick: () => { rating = n; drawStars(); } }, '★')));
  drawStars();
  const comment = h('input', { placeholder: 'Anything to share? (optional)' });
  return h('div.card.stack',
    h('h3', `How was ${o.rider_name?.split(' ')[0] || 'your rider'}?`),
    stars, comment,
    h('button.btn.primary', {
      onclick: async (e) => {
        if (!rating) return toast('Tap a star to rate');
        const updated = await busy(e.target, () => api(`/orders/${o.id}/rate`, { method: 'POST', body: { rating, comment: comment.value } }));
        if (updated) { state.orders.set(updated.id, updated); toast('Salamat! Thanks for rating.', 'green'); updateTrack(); }
      },
    }, 'Submit rating'));
}

async function reorder(o) {
  const m = await busy(null, () => api(`/catalog/merchants/${o.merchant_id}`));
  if (!m) return;
  const items = {};
  for (const i of o.items) {
    const p = m.products.find((x) => x.id === i.product_id);
    if (p) items[p.id] = { id: p.id, name: p.name, price: p.price, qty: i.qty };
  }
  if (!Object.keys(items).length) return toast('Those items are no longer available', 'red');
  state.cart = { merchant_id: m.id, merchant_name: m.name, items };
  saveCart();
  go('cart');
}

// ---------- orders ----------
function viewOrders() {
  if(!state.me)return guestPanel('Orders','Log in to track your orders.','orders');
  const all = [...state.orders.values()].sort((a, b) => b.id - a.id);
  const active = all.filter((o) => isActive(o.status));
  const past = all.filter((o) => !isActive(o.status));
  const card = (o) => h('button.store', { onclick: () => go('track', { orderId: o.id }) },
    h('div.store-icon', o.merchant_emoji),
    h('div.grow',
      h('div.row.between', h('h4', o.merchant_name), badge(o.status)),
      h('p.faint', `${o.code} · ${o.items.reduce((s, i) => s + i.qty, 0)} items · ${money(o.total)}`),
      h('p.faint', ago(o.created_at))));
  return [
    h('header.topbar', h('h2', 'Your orders')),
    h('div.page',
      h('button.btn.block',{onclick:openRequests},'My special requests'),
      active.length > 0 && h('div.section-title', 'In progress'),
      active.map(card),
      past.length > 0 && h('div.section-title', 'Past orders'),
      past.map(card),
      !all.length && h('div.empty', h('div.big', '🧾'), 'No orders yet.', h('br'), h('button.link', { onclick: () => go('home') }, 'Browse stores'))),
  ];
}

// ---------- account ----------
function guestPanel(title,copy,destination){return [h('header.topbar',h('h2',title)),h('main.page',h('div.card.stack',h('h2',copy),h('button.btn.primary.block',{onclick:()=>showAuth(destination,'register')},'Create account'),h('button.btn.block',{onclick:()=>showAuth(destination)},'Log in')))];}
function viewAccount() {
  if(!state.me)return guestPanel('Account','Create an account when you are ready to order.','account');
  const me = state.me;
  const delivered = [...state.orders.values()].filter((o) => o.status === 'delivered');
  return [
    h('header.topbar', h('h2', 'Account')),
    h('div.page',
      h('div.card.person', h('div.avatar', initials(me.name)), h('div.grow', h('h3', me.name), h('p.faint', me.email), h('p.faint', me.phone))),
      h('div.kpis',
        h('div.kpi', h('div.v', delivered.length), h('div.l', 'Delivered')),
        h('div.kpi', h('div.v', money(delivered.reduce((s, o) => s + o.total, 0)).replace('.00', '')), h('div.l', 'Spent')),
        h('div.kpi', h('div.v', state.location ? '📍' : '—'), h('div.l', 'Saved address'))),
      state.location && h('div.card', h('p.faint', 'Default drop-off'), h('p', state.location.address)),
      h('button.btn.block', { onclick: () => modal('Help & support', h('p.muted', 'For order problems, open the order and call your rider, or reach our support team. Support contact details go here before launch.')) }, 'Help & support'),
      h('button.btn.block', { onclick: openRequests }, 'My special requests'),
      h('button.btn.block', { onclick: resumePayment }, 'Check or resume payment'),
      h('button.btn.danger.block', { onclick: logout }, 'Sign out')),
  ];
}

start().catch(showBootError);
