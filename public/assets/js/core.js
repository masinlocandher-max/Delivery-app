// Shared client helpers for all three apps: API calls, session, live events, formatting, tiny DOM builder.

export function createSession(app) {
  const key = `hatid.${app}.token`;
  return {
    get token() { return localStorage.getItem(key); },
    set(token) { localStorage.setItem(key, token); },
    clear() { localStorage.removeItem(key); },
  };
}

export function createApi(session, onUnauthorized) {
  return async function api(path, { method = 'GET', body } = {}) {
    const res = await fetch(`/api${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(session.token ? { Authorization: `Bearer ${session.token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty body */ }
    if (res.status === 401 && session.token) onUnauthorized?.();
    if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
    return data;
  };
}

// Live updates over Server-Sent Events, with automatic reconnect.
export function connectEvents(session, handlers) {
  let es;
  let closed = false;
  const open = async () => {
    if (closed || !session.token) return;
    try {
      const response=await fetch('/api/events/ticket',{method:'POST',headers:{Authorization:'Bearer '+session.token}});
      if(!response.ok)throw new Error('Live updates unavailable');
      const {ticket}=await response.json();
      if(closed)return;
      es=new EventSource('/api/events?ticket='+encodeURIComponent(ticket));
    } catch {if(!closed)setTimeout(open,5000);return;}
    for (const [name, fn] of Object.entries(handlers)) {
      es.addEventListener(name, (e) => fn(JSON.parse(e.data)));
    }
    es.onerror = () => {
      es.close();
      setTimeout(open, 3000);
    };
  };
  open();
  return () => { closed = true; es?.close(); };
}

// ---------- formatting ----------
const peso = new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' });
export const money = (centavos) => peso.format((centavos || 0) / 100);

// SQLite stores UTC "YYYY-MM-DD HH:MM:SS".
export const parseDate = (s) => new Date(s.replace(' ', 'T') + 'Z');
export const time = (s) => parseDate(s).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' });
export const dateTime = (s) => parseDate(s).toLocaleString('en-PH', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
export function ago(s) {
  const sec = Math.max(0, (Date.now() - parseDate(s).getTime()) / 1000);
  if (sec < 60) return 'just now';
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} hr ago`;
  return dateTime(s);
}

export const STATUS = {
  placed: { label: 'Finding a rider', short: 'Placed', tone: 'amber' },
  accepted: { label: 'Rider heading to store', short: 'Assigned', tone: 'blue' },
  picked_up: { label: 'Order picked up', short: 'Picked up', tone: 'blue' },
  in_transit: { label: 'On the way to you', short: 'On the way', tone: 'green' },
  delivered: { label: 'Delivered', short: 'Delivered', tone: 'ink' },
  cancelled: { label: 'Cancelled', short: 'Cancelled', tone: 'red' },
};
export const STEPS = ['placed', 'accepted', 'picked_up', 'in_transit', 'delivered'];
export const cap = (s = '') => s.charAt(0).toUpperCase() + s.slice(1);
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const isActive = (s) => ['placed', 'accepted', 'picked_up', 'in_transit'].includes(s);

// ---------- DOM ----------
// h('div.card', { onclick }, child, 'text', [more children])
export function h(tag, attrs, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  // A first argument that isn't a plain object is a child (including 0, '' and null).
  if (attrs !== undefined && (attrs === null || typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className += ' ' + v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'html') el.innerHTML = v; // only used with static strings
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  const add = (c) => {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) return c.forEach(add);
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  };
  children.forEach(add);
  return el;
}

export const mount = (root, ...nodes) => { root.replaceChildren(...nodes.flat().filter(Boolean)); };

export function badge(status) {
  const s = STATUS[status] || { short: status, tone: 'ink' };
  return h(`span.badge.tone-${s.tone}`, s.short);
}

let toastTimer;
export function toast(message, tone = 'ink') {
  let el = document.getElementById('toast');
  if (!el) {
    el = h('div', { id: 'toast', role: 'status', 'aria-live': 'polite' });
    document.body.append(el);
  }
  el.textContent = message;
  el.className = `toast show tone-${tone}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 3200);
}

// Run an async action from a button, disabling it meanwhile and toasting errors.
export async function busy(button, fn) {
  if (button) button.disabled = true;
  try {
    return await fn();
  } catch (e) {
    toast(e.message, 'red');
    return undefined;
  } finally {
    if (button) button.disabled = false;
  }
}

export function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}

export function field(label, input, hint) {
  return h('label.field', h('span.field-label', label), input, hint && h('span.field-hint', hint));
}

export function modal(title, body, { onClose } = {}) {
  const close = () => { back.remove(); onClose?.(); };
  const back = h('div.modal-back', { onclick: (e) => { if (e.target === back) close(); } },
    h('div.modal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('div.modal-head', h('h3', title), h('button.icon-btn', { onclick: close, 'aria-label': 'Close' }, '✕')),
      h('div.modal-body', body)));
  document.body.append(back);
  return close;
}

// A one-time message for the sign-in screen, e.g. why the user was signed out.
export function setNotice(message) { sessionStorage.setItem('hatid.notice', message); }

// Shared sign-in / sign-up screen. `extra` lets the rider app add vehicle fields.
export function authScreen({ app, title, tagline, api, session, onReady, allowRegister = true, extraRegisterFields = () => [], demo, initialMode='login', onBack }) {
  let mode = initialMode;
  const notice = sessionStorage.getItem('hatid.notice');
  sessionStorage.removeItem('hatid.notice');
  const root = h('div.auth');
  const render = () => {
    const isReg = mode === 'register';
    const form = h('form.stack', {
      onsubmit: async (e) => {
        e.preventDefault();
        const btn = form.querySelector('button[type=submit]');
        await busy(btn, async () => {
          const data = formData(form);
          if(isReg && app==='customer'){
            if(data.password!==data.confirm_password)throw new Error('Passwords do not match');
            data.accepted_terms=data.accepted_terms==='on';
            delete data.confirm_password;
          }
          const res = isReg
            ? await api('/auth/register', { method: 'POST', body: { ...data, role: app } })
            : await api('/auth/login', { method: 'POST', body: { ...data, role: app } });
          session.set(res.token);
          onReady();
        });
      },
    },
    isReg && field('Full name', h('input', { name: 'name', required: true, autocomplete: 'name' })),
    field('Email', h('input', { name: 'email', type: 'email', required: true, autocomplete: 'email', value: mode === 'login' ? demo?.email : undefined })),
    isReg && field('Mobile number', h('input', { name: 'phone', type: 'tel', required: true, placeholder: '09XX XXX XXXX', autocomplete: 'tel' })),
    field('Password', h('input', { name: 'password', type: 'password', required: true, minlength: isReg ? 8 : undefined, autocomplete: isReg ? 'new-password' : 'current-password', value: mode === 'login' ? demo?.password : undefined }),
      isReg ? 'At least 8 characters' : null),
    isReg && app==='customer' && field('Confirm password',h('input',{name:'confirm_password',type:'password',required:true,minlength:8,autocomplete:'new-password'})),
    isReg && app==='customer' && h('label.choice',h('input',{type:'checkbox',name:'accepted_terms',required:true}),h('span','I accept the ',h('a',{href:'/terms.html',target:'_blank',rel:'noopener'},'Terms of Service'),' and ',h('a',{href:'/privacy.html',target:'_blank',rel:'noopener'},'Privacy Notice'),'.')),
    isReg && extraRegisterFields(),
    h('button.btn.primary.block', { type: 'submit' }, isReg ? 'Create account' : 'Sign in'));

    mount(root,
      h('div.auth-card',
        serviceBrand(),
        h('div.brand-rule',{'aria-hidden':'true'},h('i'),h('i'),h('i')),
        h('h1', title),
        h('p.muted', tagline),
        notice && h('div.notice.bad', { role: 'alert' }, h('span', '⚠️'), h('div', notice)),
        form,
        allowRegister && h('p.switch', isReg ? 'Already have an account? ' : 'New here? ',
          h('button.link', { type: 'button', onclick: () => { mode = isReg ? 'login' : 'register'; render(); } },
            isReg ? 'Sign in' : 'Create an account')),
        onBack && h('button.link',{type:'button',onclick:onBack},'Continue browsing'),
        h('a.service-return',{href:'https://www.masinloc-zambales.com/connect.html'},'Back to Masinloc Connect'), poweredBy()));
  };
  render();
  return root;
}

export function serviceBrand(role='') {
  return h('a.brand',{href:'/', 'aria-label':'Pahaliw, Masinloc Connect'},
    h('span.brand-mark',h('img',{src:'/assets/brand/masinloc-connect-icon.png',alt:''})),
    h('span.brand-text',h('b','PAHALIW'+(role?' · '+role:'')),h('small','Masinloc Connect')));
}
export function poweredBy(){
  return h('a.powered-by',{href:'https://senzpr.com/',target:'_blank',rel:'noopener noreferrer'},
    h('span','Powered by'),h('img',{src:'/assets/brand/senz-mark.png',alt:''}),h('b','SENZ'));
}
