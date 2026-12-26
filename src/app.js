// ============================================================================
// app.js — Gavthan billing app (converted from monolithic index.html)
//
// This file preserves the original, battle-tested runtime logic verbatim. The
// only changes from the monolith are:
//   * ES module imports replace CDN <script> globals
//   * Globals the original code expects (React, supabase, ESCPOS, ThermalPrinter)
//     are bound below
//   * Excel, PDF, picture and drag libraries load when first used (see `lib`)
//   * The ReactDOM.render(...) call moved to main.js; Root is exported instead
//   * Config still reads window.GH_CONFIG / window.GH_ADMINS, which main.js
//     populates from Vite env vars (see .env / .env.example)
//
// google.accounts (Google Identity Services) remains a runtime global, loaded
// via the GIS <script> tag in index.html — it has no clean npm equivalent.
// ============================================================================
import './config-init.js'; // MUST be first: populates window.GH_CONFIG before app code reads it
import React from 'react';
import { createClient } from '@supabase/supabase-js';
import { rawTotal, discountAmt, adjustAmt, finalTotal, itemTimes, removalOf, stamp, kotNew, kotStarted, kotSent } from './orders.js';
import { createStore, forgetOrders } from './store.js';
import { ask, askFor, say, oops, setTranslate, openModal } from './dialogs.js';
import { ESCPOS, ThermalPrinter } from './thermal-print.js';
import { createLiquidBar } from './liquid-bar.js';
import { PIGMENTS } from './optical.js'; // also registers <theme-switch> and <color-pipette>
import { validUpiQr, payeeOf, upiLinkFor, qrModules, qrPngDataUrl, readQrFromFile } from './upi-qr.js';

// ── Bind the names the original code references as globals ──
// The monolith called window.supabase.createClient(...); expose the same shape.
if (typeof window !== 'undefined') {
  window.supabase = window.supabase || { createClient };
}
// Big libraries few people need on a given day. They load on first use, so sign-in and
// the order screen do not wait for them.
var lib={
  xlsx:function(){return import('xlsx');},
  html2canvas:function(){return import('html2canvas').then(function(m){return m.default;});},
  jsPDF:function(){return import('jspdf').then(function(m){return m.jsPDF;});},
  sortable:function(){return import('sortablejs').then(function(m){return m.default;});}
};
function libFail(e){console.error('[lib]',e);oops('Could not load this part of the app. Check the connection, reload and try again.');}
/* eslint-disable no-unused-vars */


'use strict';

// ── CONFIG ─────────────────────────────────────────
var SUPABASE_URL    = (window.GH_CONFIG||{}).supabaseUrl  || '';
var SUPABASE_KEY    = (window.GH_CONFIG||{}).supabaseKey  || '';
var UPI_ID          = (window.GH_CONFIG||{}).upiId        || '';
var HOTEL_NAME      = (window.GH_CONFIG||{}).hotelName    || 'Gavthan';
var GOOGLE_CLIENT_ID= (window.GH_CONFIG||{}).googleClientId  || '';
var ADMIN_EMAILS    = ((window.GH_ADMINS)||[]).map(function(e){return e.toLowerCase();});

// ── Google Drive backup helper (server-side refresh token) ────────────
// OAuth code flow with PKCE → Edge Function exchanges code for refresh+access tokens
// → refresh token stored encrypted server-side → all devices share one Drive connection.
var Drive=(function(){
  var ACCESS_KEY='gh_drive_access';
  var FOLDER_NAME='Gavthan Backups';
  function getAccess(){
    try{var s=sessionStorage.getItem(ACCESS_KEY);if(!s)return null;var o=JSON.parse(s);
      if(o.exp&&Date.now()>o.exp-30000)return null;return o.token;}catch(e){return null;}
  }
  function setAccess(t,expSec){
    sessionStorage.setItem(ACCESS_KEY,JSON.stringify({token:t,exp:Date.now()+(expSec||3500)*1000}));
  }
  function clearAccess(){sessionStorage.removeItem(ACCESS_KEY);}
  function configured(){return !!GOOGLE_CLIENT_ID;}
  function edgeUrl(){
    var url=(window.GH_CONFIG||{}).supabaseUrl||'';
    url=url.replace(/\/rest\/v1\/?$/,'').replace(/\/$/,'');
    return url+'/functions/v1/drive-token';
  }
  function callEdge(action,body){
    // Supabase session JWT is required so the function can verify the caller
    return supa.auth.getSession().then(function(r){
      var jwt=r&&r.data&&r.data.session&&r.data.session.access_token;
      if(!jwt) throw new Error('Sign in first.');
      var payload=Object.assign({action:action},body||{});
      return fetch(edgeUrl(),{
        method:'POST',
        headers:{'Content-Type':'application/json','Authorization':'Bearer '+jwt,'apikey':SUPABASE_KEY},
        body:JSON.stringify(payload)
      }).then(function(rs){return rs.json().then(function(j){if(!rs.ok)throw new Error(j.error||('HTTP '+rs.status));return j;});});
    });
  }
  // PKCE helpers
  function b64url(buf){return btoa(String.fromCharCode.apply(null,new Uint8Array(buf))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');}
  function genVerifier(){var a=new Uint8Array(48);crypto.getRandomValues(a);return b64url(a.buffer);}
  function challenge(v){return crypto.subtle.digest('SHA-256',new TextEncoder().encode(v)).then(b64url);}
  function authorize(){
    return new Promise(function(resolve,reject){
      if(!configured()){reject(new Error('Google Client ID not configured.'));return;}
      if(typeof google==='undefined'||!google.accounts){reject(new Error('Google Identity Services not loaded.'));return;}
      var redirectUri=window.location.origin+window.location.pathname;
      var verifier=genVerifier();
      challenge(verifier).then(function(chal){
        // Code client returns an auth code we exchange server-side (where the client secret lives)
        var client=google.accounts.oauth2.initCodeClient({
          client_id:GOOGLE_CLIENT_ID,
          scope:'https://www.googleapis.com/auth/drive.file',
          ux_mode:'popup',
          redirect_uri:redirectUri,
          access_type:'offline',  // request refresh token
          // Forces a fresh consent so Google returns a refresh_token (it won't on subsequent silent auths)
          prompt:'consent',
          code_challenge:chal,
          code_challenge_method:'S256',
          callback:function(resp){
            if(resp.error){reject(new Error(resp.error+(resp.error_description?': '+resp.error_description:'')));return;}
            callEdge('exchange',{code:resp.code,codeVerifier:verifier,redirectUri:redirectUri})
              .then(function(out){
                if(!out.access_token){reject(new Error('No access token returned. Re-try with a fresh consent.'));return;}
                setAccess(out.access_token,out.expires_in);
                resolve(out.access_token);
              })
              .catch(reject);
          },
          error_callback:function(err){
            var t=(err&&err.type)||'unknown';
            reject(new Error('OAuth failed ('+t+')'));
          }
        });
        client.requestCode();
      }).catch(reject);
    });
  }
  function ensureToken(){
    var t=getAccess();
    if(t)return Promise.resolve(t);
    // Try server-side refresh first; only re-auth if no stored credentials exist
    return callEdge('refresh',{}).then(function(out){
      if(!out.access_token)throw new Error('No token from refresh');
      setAccess(out.access_token,out.expires_in);
      return out.access_token;
    }).catch(function(e){
      // If no creds on server, the caller (UI) should prompt connect
      throw e;
    });
  }
  function api(path,opts){
    return ensureToken().then(function(tok){
      opts=opts||{};opts.headers=opts.headers||{};
      opts.headers.Authorization='Bearer '+tok;
      return fetch('https://www.googleapis.com/'+path,opts).then(function(r){
        if(r.status===401){clearAccess();throw new Error('Drive auth expired. Try again.');}
        if(!r.ok)return r.text().then(function(tx){throw new Error('Drive '+r.status+': '+tx);});
        return r;
      });
    });
  }
  function findOrCreateFolder(){
    var q="name='"+FOLDER_NAME+"' and mimeType='application/vnd.google-apps.folder' and trashed=false";
    return api('drive/v3/files?q='+encodeURIComponent(q)+'&fields=files(id,name)').then(function(r){return r.json();})
      .then(function(j){
        if(j.files&&j.files.length>0) return j.files[0].id;
        return api('drive/v3/files',{
          method:'POST',
          headers:{'Content-Type':'application/json'},
          body:JSON.stringify({name:FOLDER_NAME,mimeType:'application/vnd.google-apps.folder'})
        }).then(function(r){return r.json();}).then(function(f){return f.id;});
      });
  }
  function upload(dump){
    return findOrCreateFolder().then(function(folderId){
      var meta={name:'gavthan-backup-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json',parents:[folderId]};
      var boundary='-------'+Math.random().toString(36).slice(2);
      var body='--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify(meta)+'\r\n'+
              '--'+boundary+'\r\nContent-Type: application/json\r\n\r\n'+JSON.stringify(dump)+'\r\n--'+boundary+'--';
      return api('upload/drive/v3/files?uploadType=multipart',{
        method:'POST',
        headers:{'Content-Type':'multipart/related; boundary='+boundary},
        body:body
      }).then(function(r){return r.json();});
    });
  }
  function list(){
    return findOrCreateFolder().then(function(folderId){
      var q="'"+folderId+"' in parents and trashed=false";
      return api('drive/v3/files?q='+encodeURIComponent(q)+'&orderBy=createdTime desc&fields=files(id,name,createdTime,size)')
        .then(function(r){return r.json();}).then(function(j){return j.files||[];});
    });
  }
  function download(fileId){
    return api('drive/v3/files/'+fileId+'?alt=media').then(function(r){return r.json();});
  }
  function checkStatus(){
    return callEdge('status',{}).then(function(out){return !!out.connected;}).catch(function(){return false;});
  }
  function disconnect(){
    clearAccess();
    return callEdge('disconnect',{}).catch(function(){/* ignore */});
  }
  function deleteFile(fileId){return callEdge('delete-backup',{fileId:fileId});}
  function deleteAll(){return callEdge('delete-all-backups',{confirm:true});}
  return {
    configured:configured,authorize:authorize,upload:upload,list:list,download:download,
    clearToken:clearAccess,getToken:getAccess,checkStatus:checkStatus,disconnect:disconnect,
    deleteFile:deleteFile,deleteAll:deleteAll
  };
})();

var INIT_CATS = ['Breakfast','Veg','Non-Veg','Bhakri','Chapati','Cold Drinks','Water Bottle','Glasses'];
var INIT_MENU = [
  {id:'b1',cat:'Breakfast',name:'Poha',price:40},{id:'b2',cat:'Breakfast',name:'Upma',price:40},
  {id:'b3',cat:'Breakfast',name:'Idli Sambar',price:50},{id:'b4',cat:'Breakfast',name:'Misal Pav',price:60},
  {id:'b5',cat:'Breakfast',name:'Sabudana Khichdi',price:50},{id:'b6',cat:'Breakfast',name:'Puri Bhaji',price:60},
  {id:'b7',cat:'Breakfast',name:'Vada Pav',price:25},{id:'b8',cat:'Breakfast',name:'Sheera',price:35},
  {id:'v1',cat:'Veg',name:'Dal Fry',price:80},{id:'v2',cat:'Veg',name:'Paneer Bhaji',price:100},
  {id:'v3',cat:'Veg',name:'Usal',price:70},{id:'v4',cat:'Veg',name:'Aloo Sabzi',price:70},
  {id:'v5',cat:'Veg',name:'Dahi',price:30},{id:'v6',cat:'Veg',name:'Papad',price:15},
  {id:'n1',cat:'Non-Veg',name:'Egg Bhurji',price:70},{id:'n2',cat:'Non-Veg',name:'Omelette',price:60},
  {id:'n3',cat:'Non-Veg',name:'Chicken Curry',price:130},{id:'n4',cat:'Non-Veg',name:'Mutton Curry',price:160},
  {id:'n5',cat:'Non-Veg',name:'Fish Curry',price:120},
  {id:'k1',cat:'Bhakri',name:'Jowar Bhakri',price:15},{id:'k2',cat:'Bhakri',name:'Bajra Bhakri',price:15},
  {id:'c1',cat:'Chapati',name:'Chapati',price:10},{id:'c2',cat:'Chapati',name:'Butter Chapati',price:15},{id:'c3',cat:'Chapati',name:'Paratha',price:20},
  {id:'d1',cat:'Cold Drinks',name:'Coca Cola',price:40},{id:'d2',cat:'Cold Drinks',name:'Sprite',price:40},
  {id:'d3',cat:'Cold Drinks',name:'Maaza',price:35},{id:'d4',cat:'Cold Drinks',name:'Limca',price:40},
  {id:'w1',cat:'Water Bottle',name:'Water 1L',price:20},{id:'w2',cat:'Water Bottle',name:'Water 500ml',price:15},
  {id:'g1',cat:'Glasses',name:'Disposable Glass',price:5},{id:'g2',cat:'Glasses',name:'Tea Glass',price:3}
];

// ── SUPABASE INIT ──────────────────────────────────
// Normalize URL — strip /rest/v1/ or trailing slash if user copies wrong URL
var _rawUrl = (window.GH_CONFIG||{}).supabaseUrl || '';
SUPABASE_URL = _rawUrl.replace(/\/rest\/v1\/?$/,'').replace(/\/$/,'');
var isConfigured = !!(SUPABASE_URL && SUPABASE_KEY && SUPABASE_URL.indexOf('supabase.co')!==-1);
var supa = null;
var secSupa = null;
if(isConfigured){
  supa    = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
  secSupa = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY,
    {auth:{storageKey:'gh-sec',persistSession:false}});
}

// ── REACT ──────────────────────────────────────────
var h         = React.createElement;
var useState  = React.useState;
var useEffect = React.useEffect;
var useRef    = React.useRef;

// ── THEME (light / dark) & OKLCH PERCEPTUAL COLOUR ENGINE ──────────────────
// Persisted in localStorage; first run follows the OS preference. Applied to
// <html data-theme>; the accent and its text ink are calibrated in OKLCH so they
// stay legible in both Light & Dark.
function getTheme(){
  try{var t=localStorage.getItem('gh-theme');if(t==='dark'||t==='light')return t;}catch(e){}
  return (window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches)?'dark':'light';
}
function isDarkTheme(){return document.documentElement.getAttribute('data-theme')==='dark';}

// ── Hex / sRGB / OKLab / OKLCH math (zero-dependency, gamut-safe) ─────────
function hexRgb(h){h=(h||'').replace('#','');if(h.length===3)h=h[0]+h[0]+h[1]+h[1]+h[2]+h[2];return [parseInt(h.slice(0,2),16)||0,parseInt(h.slice(2,4),16)||0,parseInt(h.slice(4,6),16)||0];}
function rgbStr(h){var c=hexRgb(h);return c[0]+','+c[1]+','+c[2];}
function clamp01(v){return v<0?0:v>1?1:v;}
function rgbHex(r,g,b){
  return '#'+[r,g,b].map(function(x){
    var v=Math.max(0,Math.min(255,Math.round(x)));
    return ('0'+v.toString(16)).slice(-2);
  }).join('');
}
function srgbToLin(c){c/=255;return c<=0.04045?c/12.92:Math.pow((c+0.055)/1.055,2.4);}
function linToSrgb(c){c=clamp01(c);return c<=0.0031308?12.92*c:1.055*Math.pow(c,1/2.4)-0.055;}
function rgbToOklch(r,g,b){
  var R=srgbToLin(r),G=srgbToLin(g),B=srgbToLin(b);
  var l=Math.cbrt(0.4122214708*R+0.5363325363*G+0.0514459929*B);
  var m=Math.cbrt(0.2119034982*R+0.6806995451*G+0.1073969566*B);
  var s=Math.cbrt(0.0883024619*R+0.2817188376*G+0.6299787005*B);
  var L=0.2104542553*l+0.7936177850*m-0.0040720468*s;
  var a=1.9779984951*l-2.4285922050*m+0.4505937099*s;
  var b_=0.0259040371*l+0.7827717662*m-0.8086757660*s;
  var C=Math.sqrt(a*a+b_*b_);
  var H=(Math.atan2(b_,a)*180/Math.PI+360)%360;
  return [L,C,H];
}
function oklchToLinRgb(L,C,H){
  var rad=H*Math.PI/180,a=C*Math.cos(rad),b=C*Math.sin(rad);
  var l_=L+0.3963377774*a+0.2158037573*b;
  var m_=L-0.1055613458*a-0.0638541728*b;
  var s_=L-0.0894841775*a-1.2914855480*b;
  var l=l_*l_*l_,m=m_*m_*m_,s=s_*s_*s_;
  return [
    +4.0767416621*l-3.3077115913*m+0.2309699292*s,
    -1.2684380046*l+2.6097574011*m-0.3413193965*s,
    -0.0041960863*l-0.7034186147*m+1.7076147010*s
  ];
}
function inGamut(rgb){return rgb[0]>=-0.0005&&rgb[0]<=1.0005&&rgb[1]>=-0.0005&&rgb[1]<=1.0005&&rgb[2]>=-0.0005&&rgb[2]<=1.0005;}
function oklchHex(L,C,H){
  L=clamp01(L);C=Math.max(0,C);
  var rgb=oklchToLinRgb(L,C,H);
  if(!inGamut(rgb)){
    var lo=0,hi=C,mid;
    for(var i=0;i<10;i++){mid=(lo+hi)*0.5;if(inGamut(oklchToLinRgb(L,mid,H)))lo=mid;else hi=mid;}
    rgb=oklchToLinRgb(L,lo,H);
  }
  return rgbHex(linToSrgb(rgb[0])*255,linToSrgb(rgb[1])*255,linToSrgb(rgb[2])*255);
}
function relLum(c){return 0.2126*srgbToLin(c[0])+0.7152*srgbToLin(c[1])+0.0722*srgbToLin(c[2]);}
function contrastRatio(a,b){var l1=relLum(a),l2=relLum(b);return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05);}
function bestOnColor(hex,hex2){
  var rgb=hexRgb(hex),rgb2=hex2?hexRgb(hex2):rgb;
  var cw=Math.min(contrastRatio(rgb,[255,255,255]),contrastRatio(rgb2,[255,255,255]));
  var cd=Math.min(contrastRatio(rgb,[10,13,20]),contrastRatio(rgb2,[10,13,20]));
  return cw>=3.8||cw>=cd?'#ffffff':'#0a0d14';
}
function darken(h,f){var lch=rgbToOklch.apply(null,hexRgb(h));return oklchHex(Math.max(0.08,lch[0]-f*0.42),lch[1]*1.04,lch[2]);}

// ── Accent: one of four optical pigments (Sky, Violet, Coral, Amber) ───────
// Anything else saved on this device from older versions falls back to Amber.
function pigmentOf(k){for(var i=0;i<PIGMENTS.length;i++)if(PIGMENTS[i].k===k)return PIGMENTS[i];return null;}
function getAccent(){var k;try{k=localStorage.getItem('gv-accent');}catch(e){}return pigmentOf(k)?k:'amber';}
function accentHex(k){return (pigmentOf(k)||pigmentOf('amber')).hex;}

// Apply OKLCH-calibrated accent tokens and a contrast-safe ink.
function setAccentVars(hex,opts){
  opts=opts||{};
  var dark=isDarkTheme(),s=document.documentElement.style;
  var lch=rgbToOklch.apply(null,hexRgb(hex)),L=lch[0],C=lch[1],H=lch[2];
  // Calibrate primary button fill for theme polarity while keeping hue authentic.
  var btnL=dark?Math.max(0.60,Math.min(0.76,L<0.56?L+0.18:L)):Math.max(0.36,Math.min(0.80,L));
  var btnC=dark?Math.min(C,0.21):C;
  var primary=oklchHex(btnL,btnC,H);
  var p600=dark?oklchHex(Math.min(0.84,btnL+0.05),btnC,H):oklchHex(Math.max(0.26,btnL-0.06),btnC*1.03,H);
  var p700=dark?oklchHex(Math.max(0.45,btnL-0.09),btnC,H):oklchHex(Math.max(0.20,btnL-0.14),btnC*1.02,H);
  // Ink token for colored text on --surface: guaranteed legible in both modes.
  var ink=dark?oklchHex(Math.max(0.73,btnL+0.04),Math.min(0.20,C*0.95),H)
              :oklchHex(Math.min(0.50,L),Math.min(0.24,C*1.05),H);
  var rgb=rgbStr(primary),inkRgb=rgbStr(ink);
  s.setProperty('--primary',primary);
  s.setProperty('--primary-600',p600);
  s.setProperty('--primary-700',p700);
  s.setProperty('--primary-ink',ink);
  s.setProperty('--primary-rgb',rgb);
  // The accent as text on the wine cloth, which is dark in both themes.
  s.setProperty('--on-wall',oklchHex(Math.max(0.80,L),Math.min(0.16,C),H));
  s.setProperty('--primary-ink-rgb',inkRgb);
  s.setProperty('--on-primary',opts.onColor||bestOnColor(primary));
  s.setProperty('--primary-tint','rgba('+rgb+','+(dark?'.16':'.10')+')');
  s.setProperty('--primary-tint-2','rgba('+rgb+','+(dark?'.28':'.19')+')');
  s.setProperty('--ring','0 0 0 3px rgba('+rgb+','+(dark?'.32':'.22')+')');
  // Neutrals are fixed in styles.css. The accent only marks actions and selection,
  // so switching pigment never repaints the room.
  var meta=document.querySelector('meta[name="theme-color"]');
  if(meta)meta.setAttribute('content',getComputedStyle(document.documentElement).getPropertyValue('--wall').trim()||(dark?'#380922':'#4a0f2e'));
}

function applyAccent(k){setAccentVars(accentHex(k));}

function applyActivePalette(){applyAccent(getAccent());}
function applyTheme(t){
  document.documentElement.setAttribute('data-theme',t);
  applyActivePalette();
}
// Light or dark only. A device that never chose keeps what its OS showed on first run.
var _theme0=getTheme();
try{
  if(!localStorage.getItem('gh-theme'))localStorage.setItem('gh-theme',_theme0);
  ['gv-mode','gv-gradient','gv-accent-hex'].forEach(function(k){localStorage.removeItem(k);}); // retired options
}catch(e){}
applyTheme(_theme0); // run at import time before first paint

// A window over the page. <dialog> keeps focus inside, makes the page behind inert, closes
// on Escape, and hands focus back when it goes.
function Modal(props){
  var ref=React.useRef(null),close=React.useRef(null);
  close.current=props.onClose;
  React.useLayoutEffect(function(){
    var from=document.activeElement;
    openModal(ref.current);
    return function(){if(from&&from.isConnected)from.focus({preventScroll:true});};
  },[]);
  return h('dialog',{ref:ref,className:'ovl','aria-label':props.label,
      onCancel:function(e){if(e.target!==ref.current)return;e.preventDefault();close.current();},
      onClose:function(e){if(e.target===ref.current)close.current();},
      onMouseDown:function(e){if(e.target===ref.current)close.current();}},
    h('div',{className:'modal'+(props.className?' '+props.className:''),style:props.style},props.children));
}

// Appearance — optical theme switch and colour pipette, over a live preview.
function AppearanceModal(props){
  var _t=useState(getTheme());var theme=_t[0];var setTheme=_t[1];
  var _a=useState(getAccent());var accent=_a[0];var setAccent=_a[1];
  var sw=React.useRef(null),pp=React.useRef(null);
  useEffect(function(){
    var s=sw.current,p=pp.current;
    function onTheme(e){var v=e.detail.value;try{localStorage.setItem('gh-theme',v);}catch(x){}applyTheme(v);setTheme(v);}
    function onColour(e){var k=e.detail.value;try{localStorage.setItem('gv-accent',k);}catch(x){}applyAccent(k);setAccent(k);}
    s.addEventListener('change',onTheme);p.addEventListener('change',onColour);
    p.names=PIGMENTS.map(function(g){return t(g.n);});
    return function(){s.removeEventListener('change',onTheme);p.removeEventListener('change',onColour);};
  },[]);
  return h(Modal,{onClose:props.onClose,label:t('Appearance'),className:'appear-modal'},
      h('div',{className:'mhdr'},
        h('span',{className:'mhdr-t'},t('Appearance')),
        h('button',{className:'ib',onClick:props.onClose,'aria-label':t('Close')},ic('x'))),
      h('div',{className:'mbody'},
        h('div',{className:'appear-prev'},
          h('div',{className:'appear-prev-card'},
            h('div',{className:'appear-prev-top'},
              h('span',null,t("Today's Sales")),
              h('span',null,t(pigmentOf(accent).n))),
            h('div',{className:'appear-prev-v'},'₹18,450'),
            h('div',{className:'row',style:{marginTop:12}},
              h('button',{type:'button',className:'btn btn-a xs'},btn('plus','New order')),
              h('button',{type:'button',className:'btn xs'},btn('printer','KOT'))))),
        h('div',{className:'appear-row'},
          h('div',null,
            h('div',{className:'lbl',style:{margin:0}},t('Theme')),
            h('div',{className:'appear-row-v'},t(theme==='dark'?'Dark':'Light'))),
          h('theme-switch',{ref:sw,value:theme,'aria-label':t('Theme')})),
        h('div',{className:'lbl',style:{margin:0}},t('Colour')),
        h('color-pipette',{ref:pp,value:accent})
      )
  );
}

// ── Language (in-app Marathi dictionary) ───────────
// A real i18n layer that renders the UI chrome in Marathi from React itself —
// reliable, no flicker, no external script. (Google Translate mutated the DOM and
// React reverted it on every re-render, so only React-rendered text survived.)
// Only interface strings are translated; customer names, menu items and amounts
// stay in the original script (they're data, keyed/tagged translate="no").
function getLang(){try{var l=localStorage.getItem('gv-lang');if(l==='mr'||l==='en')return l;}catch(e){}return 'en';}
var I18N_LANG=getLang();
var MR={
  // Nav
  'Orders':'ऑर्डर','History':'इतिहास','Menu':'मेनू','Cust':'ग्राहक','Customers':'ग्राहक','Manager':'व्यवस्थापक','Settings':'सेटिंग्ज','General':'सामान्य',
  // Account / appearance
  'Language':'भाषा','Theme':'थीम','Colours':'रंग','Appearance':'स्वरूप','Admin':'अ‍ॅडमिन','Staff':'कर्मचारी',
  'Light':'उजळ','Dark':'गडद','Sky':'आकाशी','Violet':'जांभळा','Coral':'प्रवाळ','Amber':'अंबर','System':'सिस्टम','Accent colour':'ठळक रंग','Colour':'रंग','Gradient':'ग्रेडियंट','Aurora mesh':'ऑरोरा मेश','Colour scheme':'रंगसंगती','Custom colour':'स्वतःची रंगसंगती','Custom':'स्वतःची','Tap a hue or pick any exact colour.':'रंग निवडा किंवा स्वतःचा अचूक रंग निवडा.','Pick custom hue':'रंग निवडा','Primary button':'मुख्य बटण','Accent':'ठळक','Sign Out':'साइन आउट',
  // Login
  'Mobile number':'मोबाइल नंबर','Password':'पासवर्ड','Your password':'तुमचा पासवर्ड','Sign in':'साइन इन','Signing in…':'साइन इन करत आहे…',
  'Use email instead':'त्याऐवजी ईमेल वापरा','Use mobile number instead':'त्याऐवजी मोबाइल नंबर वापरा','Forgot password?':'पासवर्ड विसरलात?',
  'No account? Ask your admin to add you.':'खाते नाही? तुमच्या अ‍ॅडमिनला तुम्हाला जोडायला सांगा.','Email':'ईमेल',
  'Account temporarily locked':'खाते तात्पुरते लॉक केले','Too many attempts':'खूप प्रयत्न झाले','Use a different account':'वेगळे खाते वापरा','Back to sign in':'साइन इन कडे परत',
  // Orders / order panel
  'New order':'नवीन ऑर्डर','Add items':'आयटम जोडा','Current order':'सध्याची ऑर्डर','Search menu…':'मेनू शोधा…',
  'Search customer / room…':'ग्राहक / रूम शोधा…','No active customers. Tap New order to add.':'सक्रिय ग्राहक नाहीत. जोडण्यासाठी नवीन ऑर्डर दाबा.','No items.':'आयटम नाहीत.',
  'Bill':'बिल','Settle':'सेटल करा','Print':'प्रिंट करा','Thermal':'थर्मल','WhatsApp':'व्हॉट्सअ‍ॅप','SMS':'एसएमएस',
  'Kitchen Order (KOT)':'किचन ऑर्डर (केओटी)','Cancel':'रद्द करा','Save Changes':'बदल सेव्ह करा','Save':'सेव्ह करा','Edit':'संपादन','Rename':'नाव बदला','Delete':'हटवा','Del':'हटवा',
  'Discount':'सवलत','Adjustment':'समायोजन','Reason':'कारण','Subtotal':'उपबेरीज','Total':'एकूण','TOTAL':'एकूण','Items':'आयटम','Qty':'संख्या','Rate':'दर','Amt':'रक्कम',
  // History
  'Billing History':'बिलिंग इतिहास','By Date':'तारखेनुसार','By Month':'महिन्यानुसार','By Year':'वर्षानुसार','Export Excel':'एक्सेल एक्सपोर्ट','Clear':'साफ करा',
  'Prev':'मागील','Next':'पुढील','Today\'s Orders — Mine':'आजच्या ऑर्डर — माझ्या','My Revenue Today':'आजचे माझे उत्पन्न','My Bills Today':'आजची माझी बिले','Date':'तारीख',
  // Manager
  'This Month':'हा महिना','Avg Bill (today)':'सरासरी बिल (आज)','Best Day':'सर्वोत्तम दिवस','All-time':'एकूण काळ','Today\'s Sales':'आजची विक्री','Bills Today':'आजची बिले',
  'Top items':'अव्वल आयटम','Top staff':'अव्वल कर्मचारी','Top categories':'अव्वल श्रेणी','No sales in this period.':'या कालावधीत विक्री नाही.',
  // Config / users
  'Add staff':'कर्मचारी जोडा','Online':'ऑनलाइन','Disabled':'बंद','you':'तुम्ही','Mobile':'मोबाइल','Last seen':'शेवटचे दिसले','Not set':'दिलेला नाही','Never':'कधीच नाही',
  'Change mobile number':'मोबाइल नंबर बदला','Add mobile number':'मोबाइल नंबर जोडा','Set new password':'नवीन पासवर्ड द्या','Email a reset link':'रीसेट लिंक ईमेल करा',
  'Make admin':'अ‍ॅडमिन करा','Make staff':'कर्मचारी करा','Disable sign-in':'साइन इन बंद करा','Enable sign-in':'साइन इन सुरू करा','Delete account':'खाते हटवा',
  'Users':'वापरकर्ते','Set password':'पासवर्ड सेट करा','Reset Pwd':'पासवर्ड रीसेट','Change mobile':'मोबाइल बदला','Add mobile':'मोबाइल जोडा',
  'Download Backup':'बॅकअप डाउनलोड','Restore from File':'फाइलमधून रिस्टोअर','Backup Now':'आता बॅकअप','List Backups':'बॅकअप यादी','Delete All':'सर्व हटवा',
  // Common
  'Adjustment: 50 adds ₹50 to the bill, -50 takes ₹50 off.':'समायोजन: 50 लिहिल्यास बिलात ₹50 वाढतात, -50 लिहिल्यास ₹50 कमी होतात.','Required':'आवश्यक','Why is the bill changed?':'बिलात बदल का केला?',
  'Been here before?':'आधी आले होते का?','Search by name or phone to fill the form.':'फॉर्म भरण्यासाठी नाव किंवा फोनने शोधा.','Name or phone':'नाव किंवा फोन',"Today's customers":'आजचे ग्राहक',
  'Sun':'रवि','Mon':'सोम','Tue':'मंगळ','Wed':'बुध','Thu':'गुरु','Fri':'शुक्र','Sat':'शनि','page':'पान','to':'ते',
  'Room or table':'खोली किंवा टेबल','Phone (optional)':'फोन (ऐच्छिक)','Bill date':'बिलाची तारीख','Start order':'ऑर्डर सुरू करा',
  'My bills today':'माझी आजची बिले','Bills you settle today are listed here.':'आज पूर्ण केलेली बिले इथे दिसतात.','All staff':'सर्व कर्मचारी',
  'Every bill you settle is kept here.':'पूर्ण केलेले प्रत्येक बिल इथे राहते.','No bill matches these filters.':'या फिल्टरशी जुळणारे बिल नाही.',
  'New category':'नवीन श्रेणी','New item':'नवीन आयटम','Price':'किंमत','Drag to reorder':'क्रम बदलण्यासाठी ओढा','Items you add here appear on the order screen.':'इथे जोडलेले आयटम ऑर्डर स्क्रीनवर दिसतात.',
  'Mark out':'संपले','Back in':'उपलब्ध करा','Bills':'बिले','Revenue':'उत्पन्न','No matches.':'जुळणारे काही नाही.',
  'One row per name, with everything they have spent. Orders without a name are counted together as walk-ins.':'प्रत्येक नावासाठी एक ओळ आणि त्यांचा एकूण खर्च. नाव नसलेल्या ऑर्डर एकत्र मोजल्या जातात.',
  'Search by name or phone…':'नाव किंवा फोनने शोधा…','Latest visit first':'नवीन भेट आधी','Highest spend first':'जास्त खर्च आधी','Lowest spend first':'कमी खर्च आधी','Everyone you bill is listed here by name.':'तुम्ही बिल केलेले सर्वजण नावाने इथे दिसतात.',
  'Sign out when idle':'वापर नसताना साइन आउट','Pick from phone contacts':'फोन संपर्कांमधून निवडा','Settle your first bill and the day\'s sales show up here.':'पहिले बिल पूर्ण करा, मग दिवसाची विक्री इथे दिसेल.',
  'Close':'बंद करा','bill':'बिल','bills':'बिले','item':'आयटम','items':'आयटम','No items yet':'अजून आयटम नाहीत','Pick a table to see its order.':'ऑर्डर पाहण्यासाठी टेबल निवडा.',
  'No open tables. Tap New order when guests sit down.':'एकही टेबल सुरू नाही. पाहुणे बसले की नवीन ऑर्डर दाबा.','Tap an item above to start this order.':'ऑर्डर सुरू करण्यासाठी वरील आयटम दाबा.','Tap an item to start this order.':'ऑर्डर सुरू करण्यासाठी आयटम दाबा.',
  'Last 7 days':'मागील ७ दिवस','7 days':'७ दिवस','30 days':'३० दिवस','Last 30 days':'मागील ३० दिवस','All time':'संपूर्ण काळ','Best day':'सर्वोत्तम दिवस','Best day so far':'आतापर्यंतचा सर्वोत्तम दिवस','of best day':'सर्वोत्तम दिवसाच्या तुलनेत','average':'सरासरी',
  'Sales by staff':'कर्मचाऱ्यांनुसार विक्री','Sales by category':'श्रेणीनुसार विक्री','Busiest hours':'गर्दीचे तास','sold':'विकले',
  'Out of stock':'संपले','Back in stock':'पुन्हा उपलब्ध','Categories':'श्रेणी','Add':'जोडा','Remove one':'एक कमी करा','Add one':'एक वाढवा',
  'Staff sign in for billing':'बिलिंगसाठी कर्मचारी साइन इन','Reload':'रीलोड करा',
  'Loading…':'लोड होत आहे…','Search':'शोधा','Name':'नाव','Room':'रूम','Phone':'फोन','Today':'आज','Yesterday':'काल',
  // Messages, questions, connection, Settings > General
  'Could not load this part of the app. Check the connection, reload and try again.':'अ‍ॅपचा हा भाग उघडता आला नाही. कनेक्शन तपासा, पान पुन्हा उघडा आणि परत प्रयत्न करा.',
  'Popup blocked. The receipt was downloaded instead: open it and print from your browser.':'पॉपअप बंद आहे. पावती डाउनलोड झाली आहे; ती उघडून ब्राउझरमधून प्रिंट करा.',
  'Settings could not be saved. Try again.':'सेटिंग्ज सेव्ह झाल्या नाहीत. पुन्हा प्रयत्न करा.',
  'No connection. Nothing was changed. Try again when you are back online.':'कनेक्शन नाही. काहीही बदललेले नाही. कनेक्शन आल्यावर पुन्हा प्रयत्न करा.',
  'Someone changed this order on another device. Check the new total, then try again.':'दुसऱ्या डिव्हाइसवर ही ऑर्डर बदलली गेली. नवीन एकूण तपासा आणि पुन्हा प्रयत्न करा.',
  'Error: {e}':'त्रुटी: {e}',
  'Enter your 10-digit mobile number and password.':'तुमचा 10 अंकी मोबाइल नंबर आणि पासवर्ड टाका.',
  'Email and password required.':'ईमेल आणि पासवर्ड आवश्यक आहे.',
  'Please confirm your email first. Check your inbox for the confirmation link.':'आधी तुमचा ईमेल कन्फर्म करा. इनबॉक्समधील लिंक पहा.',
  'Ask your admin to set a new password for you (Settings → Staff).':'अ‍ॅडमिनला नवीन पासवर्ड सेट करायला सांगा (सेटिंग्ज → कर्मचारी).',
  'Type your email above first, then tap Forgot password.':'आधी वर तुमचा ईमेल टाका, मग पासवर्ड विसरलात वर टॅप करा.',
  'No connection':'कनेक्शन नाही',
  'Menu error: {e}':'मेनू त्रुटी: {e}',
  'This order':'ही ऑर्डर',
  'Could not save: {e}':'सेव्ह झाले नाही: {e}',
  'Saved.':'सेव्ह झाले.',
  'This order is already settled.':'ही ऑर्डर आधीच सेटल झाली आहे.',
  'You can only settle your own orders. Ask an admin.':'तुम्ही फक्त स्वतःच्या ऑर्डर सेटल करू शकता. अ‍ॅडमिनला सांगा.',
  'Cannot settle an empty order. Add items first.':'रिकामी ऑर्डर सेटल करता येत नाही. आधी पदार्थ जोडा.',
  'Bill total must be greater than ₹0. Check the discount / adjustment.':'बिलाची रक्कम ₹0 पेक्षा जास्त हवी. सूट / फेरफार तपासा.',
  'A Reason is required when Discount or Adjustment is applied. Please fill the Reason field.':'सूट किंवा फेरफार असल्यास कारण आवश्यक आहे. कृपया कारण लिहा.',
  'Settling needs a connection, because the bill number comes from the server. The order is safe on this device.':'बिल नंबर सर्व्हरवरून येतो, म्हणून सेटल करायला कनेक्शन लागते. ऑर्डर या डिव्हाइसवर सुरक्षित आहे.',
  'Settle {room} for {amt}?':'{room} चे {amt} चे बिल सेटल करायचे?',
  '{who}, {n}. The bill gets its number, and its items and amount are final after this.':'{who}, {n}. बिलाला नंबर मिळेल. त्यानंतर आयटम आणि रक्कम बदलता येणार नाही.',
  '{no} settled, {amt}.':'{no} सेटल झाले, {amt}.',
  'You can only delete your own orders. Ask an admin.':'तुम्ही फक्त स्वतःच्या ऑर्डर हटवू शकता. अ‍ॅडमिनला सांगा.',
  'Delete {what}?':'{what} हटवायचे?',
  '{who}, {amt}. This cannot be undone.':'{who}, {amt}. हे परत आणता येणार नाही.',
  'Deleted.':'हटवले.',
  'Mobile number for {who}':'{who} यांचा मोबाइल नंबर',
  'New password for {who}':'{who} यांच्यासाठी नवीन पासवर्ड',
  'New password set.':'नवीन पासवर्ड सेट झाला.',
  'Delete {who}?':'{who} हटवायचे?',
  'Account deleted.':'खाते हटवले.',
  'Password reset email sent to {who}.':'{who} वर पासवर्ड रीसेट ईमेल पाठवला.',
  '{n} on this device not sent yet. They are kept here and go out when you next sign in on this device.':'या डिव्हाइसवर {n} अजून पाठवायची बाकी. त्या इथे सुरक्षित राहतील आणि तुम्ही या डिव्हाइसवर पुन्हा साइन इन केल्यावर जातील.',
  'No connection. Orders are kept here and sent later. Settling has to wait.':'कनेक्शन नाही. ऑर्डर इथे राहतील आणि नंतर जातील. सेटल करायला थांबा.',
  'Not sent yet: {n}.':'अजून पाठवायचे: {n}.',
  'You will be signed out in 1 minute. Tap anywhere to stay signed in.':'1 मिनिटात साइन आउट होईल. साइन इन राहण्यासाठी कुठेही टॅप करा.',
  'Not sent yet':'अजून पाठवले नाही',
  '{who} was deleted on another device. Not saved: {what}.':'{who} दुसऱ्या डिव्हाइसवर हटवले गेले. सेव्ह झाले नाही: {what}.',
  '{who} was already settled on another device. Not saved: {what}.':'{who} दुसऱ्या डिव्हाइसवर आधीच सेटल झाले. सेव्ह झाले नाही: {what}.',
  '{who} was changed on another device while your connection was down. Check its items and discount.':'कनेक्शन नसताना {who} दुसऱ्या डिव्हाइसवर बदलले गेले. आयटम आणि सवलत तपासा.',
  '{who}: another device printed these items at the same moment. Tell the kitchen to cook them once.':'{who}: दुसऱ्या डिव्हाइसने हेच आयटम त्याच वेळी प्रिंट केले. एकदाच बनवा असे किचनला सांगा.',
  '{who}: not saved: {what}. {e}':'{who}: सेव्ह झाले नाही: {what}. {e}',
  'You are not allowed to change this order.':'ही ऑर्डर बदलण्याची तुम्हाला परवानगी नाही.','You are not allowed to settle this order.':'ही ऑर्डर सेटल करण्याची तुम्हाला परवानगी नाही.',
  'You are not allowed to delete this order.':'ही ऑर्डर हटवण्याची तुम्हाला परवानगी नाही.','This bill could not be changed.':'हे बिल बदलता आले नाही.',
  'Sign out without a connection?':'कनेक्शन नसताना साइन आउट करायचे?','You cannot sign in again until the connection is back.':'कनेक्शन परत येईपर्यंत पुन्हा साइन इन करता येणार नाही.',
  'Settling…':'सेटल होत आहे…','Deleting…':'हटवत आहे…','Checking…':'तपासत आहे…',
  'Another device has just printed these items.':'दुसऱ्या डिव्हाइसने हे आयटम आत्ताच प्रिंट केले.',
  'No connection, so another device may already have printed these. Ask before you print.':'कनेक्शन नाही, त्यामुळे दुसऱ्या डिव्हाइसने हे आधीच प्रिंट केले असू शकते. प्रिंट करण्याआधी विचारा.',
  'Name and phone filled in. Now the room or table.':'नाव आणि फोन भरले. आता खोली किंवा टेबल लिहा.','Fill in the name and the room or table.':'नाव आणि खोली किंवा टेबल भरा.',
  'The phone number needs 10 digits. You can also leave it empty.':'फोन नंबर 10 अंकी हवा. रिकामा ठेवला तरी चालेल.','Pick a bill date from {a} to {b}.':'{a} ते {b} मधील बिलाची तारीख निवडा.',
  'Order started.':'ऑर्डर सुरू झाली.','Could not save. Check the connection and try again.':'सेव्ह झाले नाही. कनेक्शन तपासून पुन्हा प्रयत्न करा.',
  'A bill can be dated back 15 days at most.':'बिलाची तारीख जास्तीत जास्त 15 दिवस मागची देता येते.','last here {when}':'शेवटची भेट {when}',
  'Customer name':'ग्राहकाचे नाव','Room 5 or Table 3':'रूम 5 किंवा टेबल 3','10 digits':'10 अंक','Chrome on Android can fill this from your contacts.':'Android वरील Chrome हे तुमच्या संपर्कांमधून भरू शकते.',
  'This bill will be dated {d}.':'या बिलावर {d} ही तारीख येईल.','Only an admin can change the bill date.':'बिलाची तारीख फक्त अ‍ॅडमिन बदलू शकतो.',
  'This account is locked after {n} failed attempts. Another staff member can still sign in on this device.':'{n} चुकीच्या प्रयत्नांनंतर हे खाते लॉक होते. दुसरा कर्मचारी या डिव्हाइसवर साइन इन करू शकतो.',
  'until this account can try again':'यानंतर हे खाते पुन्हा प्रयत्न करू शकेल',
  'Main menu':'मुख्य मेनू',
  'Pages':'पाने',
  'From date':'या तारखेपासून',
  'To date':'या तारखेपर्यंत',
  'Month':'महिना',
  'Year':'वर्ष',
  'Category name':'श्रेणीचे नाव',
  'Item name':'आयटमचे नाव',
  'Sort customers':'ग्राहकांचा क्रम',
  'visit':'भेट',
  'visits':'भेटी',
  '{n} settled':'{n} सेटल',
  'Not for this account':'या खात्यासाठी नाही',
  'Only the owner account can open these settings.':'ही सेटिंग्ज फक्त मालकाचे खाते उघडू शकते.',
  'No accounts yet. Tap + to add one.':'अजून खाते नाही. जोडण्यासाठी + दाबा.',
  'Set a new password':'नवीन पासवर्ड ठेवा',
  'Password updated. Sign in with the new one.':'पासवर्ड बदलला. नवीन पासवर्डने साइन इन करा.',
  'New password':'नवीन पासवर्ड',
  'Same password again':'तोच पासवर्ड पुन्हा',
  'At least 6 characters':'किमान 6 अक्षरे',
  'Type it once more':'पुन्हा एकदा लिहा',
  'This screen stopped working':'ही स्क्रीन बंद पडली',
  'Saved orders are safe. Reload to carry on.':'सेव्ह केलेल्या ऑर्डर सुरक्षित आहेत. पुढे जाण्यासाठी रीलोड करा.',
  'Fill in every field.':'सर्व माहिती भरा.','The password needs at least 6 characters.':'पासवर्ड किमान 6 अक्षरांचा हवा.',
  '{n} new':'{n} नवीन','New items':'नवीन पदार्थ','Whole order':'पूर्ण ऑर्डर','Print again':'पुन्हा प्रिंट करा',
  'Nothing new since the last KOT.':'शेवटच्या KOT नंतर काही नवीन नाही.',
  'Printing sends the whole order again, marked as a repeat.':'प्रिंट केल्यास पूर्ण ऑर्डर पुन्हा जाईल; त्यावर REPEAT लिहिलेले असेल.',
  'Marked as sent to the kitchen. If it did not print, open KOT and pick Whole order.':'किचनला पाठवले अशी नोंद झाली. प्रिंट झाले नसेल तर KOT उघडून पूर्ण ऑर्डर निवडा.',
  'No items to send to kitchen.':'किचनला पाठवायला पदार्थ नाहीत.',
  'Often ordered':'नेहमीचे',
  'See order':'ऑर्डर पहा',
  'Contact picker not supported on this device. Use Chrome on Android for this feature, or enter the number manually.':'या डिव्हाइसवर संपर्क निवडता येत नाही. Android वर Chrome वापरा किंवा नंबर टाइप करा.',
  'Already exists.':'आधीच आहे.',
  'Name required.':'नाव आवश्यक आहे.',
  'This also deletes its {n}. Old bills keep their items.':'यातील {n} पण हटतील. जुन्या बिलांतील पदार्थ तसेच राहतील.',
  'Valid price required.':'योग्य किंमत टाका.',
  'Valid name and price.':'योग्य नाव आणि किंमत टाका.',
  '{file} replaces the menu, categories, settings and orders that are in it. This cannot be undone. Download a backup first.':'{file} मधील मेनू, प्रकार, सेटिंग्ज आणि ऑर्डर सध्याच्या जागी येतील. हे परत फिरवता येणार नाही. आधी बॅकअप डाउनलोड करा.',
  '{file} is removed from Google Drive for good.':'{file} Google Drive मधून कायमचे हटेल.',
  'Tell them the password in person. You stay signed in.':'पासवर्ड त्यांना प्रत्यक्ष सांगा. तुम्ही साइन इन राहाल.',
  'Everyone is signed out after this many minutes without a tap.':'इतकी मिनिटे कोणी टॅप केले नाही तर सर्वजण साइन आउट होतात.',
  'Minutes':'मिनिटे',
  'minutes':'मिनिटे',
  'Now set to {n} minutes.':'सध्या {n} मिनिटे.',
  'UPI QR code on bills':'बिलावरील UPI QR कोड',
  'Printed in the payment block of every bill, on every device.':'प्रत्येक डिव्हाइसवर, प्रत्येक बिलाच्या पेमेंट भागात छापला जातो.',
  'Bills print a QR that pays {id}, with the bill amount filled in. Upload your own code to replace it.':'बिलावर {id} ला पैसे देणारा QR रकमेसह छापला जातो. बदलण्यासाठी तुमचा कोड अपलोड करा.',
  'Upload your UPI QR code and it prints on every bill. Until then, bills have no payment block.':'तुमचा UPI QR कोड अपलोड करा, तो प्रत्येक बिलावर छापला जाईल. तोपर्यंत बिलावर पेमेंट भाग नसेल.',
  'Pays to':'पैसे जातात',
  'Remove QR':'QR काढा',
  'Change QR':'QR बदला',
  'Upload QR':'QR अपलोड करा',
  'Reading…':'वाचत आहे…',
  'Shared with every device (web and phones) through the database.':'सर्व डिव्हाइसवर (वेब आणि फोन) हाच वापरला जातो.',
  'Thermal printer':'थर्मल प्रिंटर',
  'Configure how the Thermal button delivers bills to the printer. Bluetooth works on Chrome/Edge (Android, Desktop). For iOS/Safari, use the WebSocket relay.':'थर्मल बटण बिल प्रिंटरकडे कसे पाठवते ते निवडा. Bluetooth हे Chrome/Edge वर चालते (Android, डेस्कटॉप). iOS/Safari साठी WebSocket relay वापरा.',
  'Relay URL (e.g. ws://192.168.1.10:8088)':'Relay URL (उदा. ws://192.168.1.10:8088)',
  'Bluetooth':'Bluetooth',
  'WebSocket relay (iOS)':'WebSocket relay (iOS)',
  'Backup and restore':'बॅकअप आणि रिस्टोर',
  'Manual JSON backup of menu, customers, orders, users, config.':'मेनू, ग्राहक, ऑर्डर, कर्मचारी आणि सेटिंग्जचा JSON बॅकअप.',
  'Restore handles missing categories by auto-creating them. Item references in past orders are snapshots so they survive menu changes.':'रिस्टोर करताना नसलेले प्रकार आपोआप तयार होतात. जुन्या ऑर्डरमधील पदार्थ मेनू बदलला तरी तसेच राहतात.',
  'Google Drive backup':'Google Drive बॅकअप',
  'Not configured. To enable:':'सेट केलेले नाही. सुरू करण्यासाठी:',
  'Disconnect':'डिस्कनेक्ट करा',
  'Connect to Drive':'Drive जोडा',
  'Auto-backup':'ऑटो बॅकअप',
  'Last auto-backup':'शेवटचा ऑटो बॅकअप',
  'Off':'बंद',
  'Daily':'दररोज',
  'Weekly':'दर आठवड्याला',
  'Monthly':'दर महिन्याला',
  'No backups in Drive yet.':'Drive मध्ये अजून बॅकअप नाही.',
  'Restore':'रिस्टोर करा',
  'Customer name cannot be empty.':'ग्राहकाचे नाव रिकामे ठेवता येत नाही.',
  'Phone must be 10 digits (or empty).':'फोन 10 अंकी हवा (किंवा रिकामा ठेवा).',
  'Customer details updated.':'ग्राहकाची माहिती बदलली.',
  'Cannot send a zero-amount bill. Add items first.':'शून्य रकमेचे बिल पाठवता येत नाही. आधी पदार्थ जोडा.',
  'Cannot print a zero-amount bill. Add items first.':'शून्य रकमेचे बिल प्रिंट करता येत नाही. आधी पदार्थ जोडा.',
  'Cannot save a zero-amount bill. Add items first.':'शून्य रकमेचे बिल सेव्ह करता येत नाही. आधी पदार्थ जोडा.',
  'Cannot print a zero-amount bill.':'शून्य रकमेचे बिल प्रिंट करता येत नाही.',
  'Could not generate image.':'चित्र तयार झाले नाही.',
  'Password must be at least 6 characters.':'पासवर्ड किमान 6 अक्षरांचा हवा.',
  'Passwords do not match.':'पासवर्ड जुळत नाहीत.',
  'Appearance — colour & theme':'स्वरूप: रंग आणि थीम',
  'Open bill':'बिल उघडा',
  'They sign in with this number and their password. Leave it empty to remove it.':'ते हा नंबर आणि पासवर्ड वापरून साइन इन करतात. काढण्यासाठी रिकामे ठेवा.',
  'Tell them in person. It works at once.':'त्यांना प्रत्यक्ष सांगा. तो लगेच चालतो.',
  'New password, at least 6 characters':'नवीन पासवर्ड, किमान 6 अक्षरे',
  'This removes the account for good. The same email can be used to make a new one.':'खाते कायमचे हटेल. त्याच ईमेलने नवीन खाते करता येईल.',
  'Sign out with unsent orders?':'न पाठवलेल्या ऑर्डर असताना साइन आउट करायचे?',
  'Sign out':'साइन आउट',
  'Download these bills as Excel (.xlsx)':'ही बिले Excel (.xlsx) मध्ये डाउनलोड करा',
  'Restore this backup?':'हा बॅकअप रिस्टोर करायचा?',
  'Disconnect Google Drive?':'Google Drive डिस्कनेक्ट करायचे?',
  'Automatic backups stop on every device until someone connects again.':'कोणी पुन्हा जोडेपर्यंत सर्व डिव्हाइसवर ऑटो बॅकअप बंद राहतील.',
  'Delete this backup?':'हा बॅकअप हटवायचा?',
  'Delete every Drive backup?':'Drive मधील सर्व बॅकअप हटवायचे?',
  'All backup files are removed for good. If the database is ever lost, there is nothing left to restore from.':'सर्व बॅकअप फाइल्स कायमच्या हटतील. डेटाबेस गेला तर परत आणायला काहीही उरणार नाही.',
  'Delete all':'सर्व हटवा',
  'Type DELETE to confirm':'खात्रीसाठी DELETE टाइप करा',
  'Type DELETE to confirm.':'खात्रीसाठी DELETE टाइप करा.',
  'Remove the UPI QR code?':'UPI QR कोड काढायचा?',
  'Bills on every device stop showing it.':'कोणत्याही डिव्हाइसच्या बिलावर तो दिसणार नाही.',
  'Remove':'काढा',
  'Delete every backup from Drive':'Drive मधील सर्व बॅकअप हटवा',
  'Customer\'s mobile number':'ग्राहकाचा मोबाइल नंबर',
  'It is saved with this bill.':'तो या बिलासोबत सेव्ह होतो.',
  'Continue':'पुढे',
  'This order was deleted on another device.':'ही ऑर्डर दुसऱ्या डिव्हाइसवर हटवली आहे.',
  'This order was already settled on another device.':'ही ऑर्डर दुसऱ्या डिव्हाइसवर आधीच सेटल झाली आहे.',
  
  
  'Your account has been removed. Contact your admin.':'तुमचे खाते काढले आहे. अ‍ॅडमिनशी संपर्क करा.',
  'Your account has been disabled. Contact your admin.':'तुमचे खाते बंद केले आहे. अ‍ॅडमिनशी संपर्क करा.',
  'Mobile number saved.':'मोबाइल नंबर सेव्ह झाला.',
  'Mobile number removed.':'मोबाइल नंबर काढला.',
  'Mobile number must be 10 digits.':'मोबाइल नंबर 10 अंकी हवा.',
  'Phone must be a 10-digit Indian mobile number.':'फोन 10 अंकी भारतीय मोबाइल नंबर हवा.',
  'Connected':'कनेक्ट आहे',
  'Not connected':'कनेक्ट नाही',
  'Connecting…':'कनेक्ट होत आहे…',
  'Loading older bills…':'जुनी बिले उघडत आहे…',
  'Older bills show here once there is a connection.':'कनेक्शन आल्यावर जुनी बिले इथे दिसतील.',
  'Web Bluetooth works on this device.\nIf you get "globally disabled" error: open chrome://flags, search "Web Bluetooth", enable it and relaunch Chrome, or switch to the WebSocket relay.':'या डिव्हाइसवर Web Bluetooth चालते.\n"globally disabled" त्रुटी आली तर chrome://flags उघडा, "Web Bluetooth" शोधून सुरू करा आणि Chrome पुन्हा उघडा, किंवा WebSocket relay वापरा.',
  'Web Bluetooth does not work in this browser (iOS Safari, or turned off in Chrome).\nUse the WebSocket relay, a tiny helper that runs on any LAN device.':'या ब्राउझरमध्ये Web Bluetooth चालत नाही (iOS Safari, किंवा Chrome मध्ये बंद).\nWebSocket relay वापरा; तो LAN वरील कोणत्याही डिव्हाइसवर चालतो.',
  'OK':'ठीक आहे',
  'dish':'पदार्थ',
  'dishes':'पदार्थ',
  'order':'ऑर्डर',
  'orders':'ऑर्डर',
  'open table':'सुरू टेबल',
  'open tables':'सुरू टेबल',
  'Open bills':'सुरू बिले',
  'To send to the kitchen':'किचनला पाठवायचे',
  'Every item on these tables has gone to the kitchen.':'या टेबलांचे सर्व पदार्थ किचनला पाठवले आहेत.',
  '{n} new for the kitchen':'किचनसाठी {n} नवीन'
};
// Translate an interface string; unknown strings fall through unchanged.
function t(s){if(I18N_LANG!=='mr'||s==null)return s;var v=MR[s];return v!==undefined?v:s;}
// The same with values filled in: tf('Settle {room}?',{room:'Table 4'}).
function tf(s,v){return t(s).replace(/\{(\w+)\}/g,function(m,k){return v[k]===undefined?m:v[k];});}
setTranslate(t);
try{document.documentElement.lang=I18N_LANG;}catch(e){}
var tr=t; // for scopes where `t` is a local variable (BillModal's total)
function isMarathi(){return I18N_LANG==='mr';}
function setLang(l){try{localStorage.setItem('gv-lang',l);}catch(e){}I18N_LANG=l;location.reload();}
// Brand wordmark: Marathi spelling in Marathi mode, else English.
function brandMark(){return I18N_LANG==='mr'?'गावठाण':'Gavthan';}
// Language: the optical <lang-switch> (English A ⇄ Marathi अ). Switching reloads the
// page in the new language, after the thumb has landed.
function TranslateToggle(){
  var ref=React.useRef(null);
  useEffect(function(){
    var el=ref.current,timer=0;
    function on(e){var v=e.detail.value;clearTimeout(timer);timer=setTimeout(function(){setLang(v);},450);}
    el.addEventListener('change',on);
    return function(){clearTimeout(timer);el.removeEventListener('change',on);};
  },[]);
  return h('lang-switch',{ref:ref,value:I18N_LANG,size:'sm',translate:'no','aria-label':'मराठी / Marathi',title:I18N_LANG==='mr'?'Show original (English)':'मराठीत पहा'});
}

// ── HELPERS ────────────────────────────────────────
// Time alone for today's orders; the date is added only when it is not today.
function shortWhen(d){return new Date(d).toDateString()===new Date().toDateString()?timeOf(d):fmtDT(d);}
function plural(n,one,many){return n+' '+t(n===1?one:many);}
// What a typed discount or adjustment counts as. The limits on the inputs are advisory only.
function pctOf(v){return Math.max(0,Math.min(100,Number(v)||0));}
function adjOf(v){return Math.max(-1000000,Math.min(1000000,Number(v)||0));}
function itemCount(c){return (c.items||[]).reduce(function(s,i){return s+(Number(i.qty)||0);},0);}
function useWide(min){
  var q='(min-width:'+min+'px)';
  var _w=useState(function(){return window.matchMedia(q).matches;});
  useEffect(function(){
    var m=window.matchMedia(q);
    function on(){_w[1](m.matches);}
    m.addEventListener('change',on);
    return function(){m.removeEventListener('change',on);};
  },[]);
  return _w[0];
}
function todayStr(){return new Date().toLocaleDateString('en-IN',{day:'2-digit',month:'2-digit',year:'numeric'});}
function timeStr(){return new Date().toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit'});}
function fmtDT(d){return new Date(d).toLocaleString('en-IN',{day:'2-digit',month:'2-digit',year:'2-digit',hour:'2-digit',minute:'2-digit'});}
// Escape HTML special chars — prevents XSS when building bill markup from user input
function escHtml(s){
  return String(s==null?'':s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
// Mobile-safe print: open a fresh window containing ONLY the receipt and print from there.
// Avoids the broken hidden-iframe + DOM-injection paths (3rd-party Bluetooth printer apps
// re-render the parent DOM and capture the whole app). Must be called synchronously from a
// click handler so popup blockers allow it. Falls back to a download-as-HTML if blocked.
// Returns false only when nothing could be handed over.
function printInNewWindow(title,css,bodyHtml){
  var html='<!DOCTYPE html><html><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>'+escHtml(title)+'</title><style>'+css+'</style></head><body>'+bodyHtml+'<script>window.onload=function(){setTimeout(function(){try{window.focus();window.print();}catch(e){}},250);};window.onafterprint=function(){setTimeout(function(){try{window.close();}catch(e){}},300);};<\/script></body></html>';
  var w=null;
  try{w=window.open('','_blank');}catch(e){}
  if(!w){
    // Popup blocked → fallback: download the receipt as a standalone HTML file the user can open & print.
    try{
      var blob=new Blob([html],{type:'text/html'});
      var url=URL.createObjectURL(blob);
      var a=document.createElement('a');
      a.href=url;a.download=title+'.html';
      document.body.appendChild(a);a.click();document.body.removeChild(a);
      setTimeout(function(){URL.revokeObjectURL(url);},1000);
      oops('Popup blocked. The receipt was downloaded instead: open it and print from your browser.');
    }catch(e){oops('Print failed: popup blocked and download fallback errored ('+e.message+').');return false;}
    return true;
  }
  try{
    w.document.open();
    w.document.write(html);
    w.document.close();
    return true;
  }catch(e){
    try{w.close();}catch(_){}
    oops('Print failed: '+e.message);
    return false;
  }
}
// Format a bill number as INV-00001
function fmtBill(n){
  if(!n)return '';
  return 'INV-'+String(n).padStart(5,'0');
}
// Format a specific ISO timestamp (used for bill date — may be backdated)
var DOW=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
// "Today", "Yesterday", or "Tue 22/12/2026": the heading over a day's bills.
function dayName(d){
  var y=new Date();y.setDate(y.getDate()-1);
  return d.toDateString()===new Date().toDateString()?t('Today'):d.toDateString()===y.toDateString()?t('Yesterday'):t(DOW[d.getDay()])+' '+dateOf(d);
}
function dateOf(iso){return new Date(iso).toLocaleDateString('en-IN',{day:'2-digit',month:'2-digit',year:'numeric'});}
function timeOf(iso){return new Date(iso).toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit'});}
// The official, IMMUTABLE "Bill Date & Time" printed on every invoice surface
// (on-screen preview, WhatsApp/SMS text, PDF/JPEG/thermal/print, history & manager).
// settled_at is the single source of truth: frozen once at settle to the settle
// moment for normal bills, or the manually chosen backdate for backdated bills.
// Unsettled previews fall back to the order date until the bill is settled.
function billDateTime(c){return (c&&(c.settled_at||c.date))||null;}
function isAdminEmail(email){return ADMIN_EMAILS.indexOf((email||'').toLowerCase())!==-1;}
function initCap(s){return(s||'').toLowerCase().replace(/\b\w/g,function(c){return c.toUpperCase();});}
function todayCount(custs){var t=new Date().toDateString();return custs.filter(function(c){return new Date(c.date).toDateString()===t;}).length;}
function uuid(){return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,function(c){var r=Math.random()*16|0;return(c==='x'?r:r&0x3|0x8).toString(16);});}

// Each menu category carries a recognizable food image. Matched by name, with a
// generic utensils fallback. These are line icons (see FOOD_ICON below), one
// stroke, taking the text colour — not emoji, not bare dots.
function catIconName(cat){
  var c=(cat||'').toLowerCase();
  if(c.indexOf('break')!==-1) return 'egg';
  if(c.indexOf('non')!==-1&&c.indexOf('veg')!==-1) return 'drumstick';
  if(c==='veg'||c.indexOf('veg')===0) return 'leaf';
  if(c.indexOf('bhakri')!==-1||c.indexOf('chapati')!==-1||c.indexOf('roti')!==-1||c.indexOf('bread')!==-1) return 'wheat';
  if(c.indexOf('water')!==-1) return 'glass';
  if(c.indexOf('cold')!==-1||c.indexOf('drink')!==-1||c.indexOf('juice')!==-1||c.indexOf('soda')!==-1||c.indexOf('glass')!==-1) return 'cup';
  if(c.indexOf('tea')!==-1||c.indexOf('coffee')!==-1) return 'coffee';
  if(c.indexOf('dessert')!==-1||c.indexOf('sweet')!==-1||c.indexOf('cake')!==-1) return 'dessert';
  if(c.indexOf('snack')!==-1||c.indexOf('starter')!==-1) return 'snack';
  if(c.indexOf('soup')!==-1) return 'soup';
  if(c.indexOf('seafood')!==-1||c.indexOf('fish')!==-1) return 'fish';
  if(c.indexOf('egg')!==-1) return 'egg';
  if(c.indexOf('cigarette')!==-1||c.indexOf('smoke')!==-1) return 'cigarette';
  // rice, biryani, curry, thali and anything unmatched read as a cooked dish.
  return 'utensils';
}
function catIcon(cat,size){return ic(catIconName(cat),size);}
function Chip(props){return h('span',{title:props.cat,style:{display:'inline-flex',color:'var(--text-2)',flexShrink:0}},catIcon(props.cat,16));}

// ── Line icons ────────────────────────────────────
// One inline-SVG set (lucide geometry) at one stroke, taking the text colour —
// replaces the emoji that used to decorate every button and label. `ic(name)`
// returns an 18px glyph; pass a size for the few that differ.
var ICON_PATHS={
  grip:['M9 6h.01','M9 12h.01','M9 18h.01','M15 6h.01','M15 12h.01','M15 18h.01'],
  check:['M20 6 9 17l-5-5'],
  x:['M18 6 6 18','M6 6l12 12'],
  trash:['M3 6h18','M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6','M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2','M10 11v6','M14 11v6'],
  printer:['M6 9V2h12v7','M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2','M6 14h12v8H6z'],
  receipt:['M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z','M8 8h8','M8 12h8','M8 16h5'],
  chef:['M17 21a1 1 0 0 0 1-1v-5.35c0-.457.316-.844.727-1.041a4 4 0 0 0-2.134-7.589 5 5 0 0 0-9.186 0 4 4 0 0 0-2.134 7.588c.411.198.727.585.727 1.041V20a1 1 0 0 0 1 1Z','M6 17h12'],
  pencil:['M12 20h9','M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z'],
  download:['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4','M7 10l5 5 5-5','M12 15V3'],
  upload:['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4','M17 8l-5-5-5 5','M12 3v12'],
  phone:['M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92Z'],
  calendar:['M8 2v4','M16 2v4','M3 10h18','M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z'],
  image:['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z','M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z','M21 15l-5-5L5 21'],
  file:['M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z','M14 2v5h5','M9 13h6','M9 17h6'],
  message:['M7.9 20A9 9 0 1 0 4 16.1L2 22Z'],
  smartphone:['M5 4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2z','M12 18h.01'],
  key:['M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 1 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z','M16.5 7.5h.01'],
  mail:['M2 5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z','M2 7l10 6 10-6'],
  folder:['M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z'],
  power:['M12 2v10','M18.36 6.64a9 9 0 1 1-12.73 0'],
  barchart:['M3 3v18h18','M18 17V9','M13 17V5','M8 17v-3'],
  trending:['M22 7 13.5 15.5 8.5 10.5 2 17','M16 7h6v6'],
  trophy:['M6 9H4.5a2.5 2.5 0 0 1 0-5H6','M18 9h1.5a2.5 2.5 0 0 0 0-5H18','M4 22h16','M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22','M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22','M18 2H6v7a6 6 0 0 0 12 0V2Z'],
  card:['M2 5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z','M2 10h20'],
  left:['M19 12H5','M12 19l-7-7 7-7'],
  right:['M5 12h14','M12 5l7 7-7 7'],
  plus:['M12 5v14','M5 12h14'],
  save:['M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z','M17 21v-8H7v8','M7 3v5h8'],
  alert:['M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z','M12 9v4','M12 17h.01'],
  clock:['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z','M12 6v6l4 2'],
  settings:['M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z']
};
// Food images for menu categories (lucide geometry).
Object.assign(ICON_PATHS,{
  egg:['M12 22c6.23-.05 7.87-5.57 7.5-10-.36-4.34-3.95-9.96-7.5-10-3.55.04-7.14 5.66-7.5 10-.37 4.43 1.27 9.95 7.5 10z'],
  leaf:['M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z','M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12'],
  drumstick:['M15.45 15.4c-2.13.65-4.3.32-5.7-1.1-2.29-2.27-1.76-6.5 1.17-9.42 2.93-2.93 7.15-3.46 9.43-1.18 1.41 1.41 1.74 3.57 1.1 5.71-1.4-.51-3.26-.02-4.64 1.36-1.38 1.38-1.87 3.23-1.36 4.63z','M11.25 15.6l-2.16 2.16a2.5 2.5 0 1 1-4.56 1.73 2.49 2.49 0 0 1-1.41-4.24 2.5 2.5 0 0 1 3.14-.32l2.16-2.16'],
  wheat:['M2 22 16 8','M3.47 12.53 5 11l1.53 1.53a3.5 3.5 0 0 1 0 4.94L5 19l-1.53-1.53a3.5 3.5 0 0 1 0-4.94Z','M7.47 8.53 9 7l1.53 1.53a3.5 3.5 0 0 1 0 4.94L9 15l-1.53-1.53a3.5 3.5 0 0 1 0-4.94Z','M11.47 4.53 13 3l1.53 1.53a3.5 3.5 0 0 1 0 4.94L13 11l-1.53-1.53a3.5 3.5 0 0 1 0-4.94Z','M20 2h2v2a4 4 0 0 1-4 4h-2V6a4 4 0 0 1 4-4Z','M11.47 17.47 13 19l-1.53 1.53a3.5 3.5 0 0 1-4.94 0L5 19l1.53-1.53a3.5 3.5 0 0 1 4.94 0Z','M15.47 13.47 17 15l-1.53 1.53a3.5 3.5 0 0 1-4.94 0L9 15l1.53-1.53a3.5 3.5 0 0 1 4.94 0Z','M19.47 9.47 21 11l-1.53 1.53a3.5 3.5 0 0 1-4.94 0L13 11l1.53-1.53a3.5 3.5 0 0 1 4.94 0Z'],
  glass:['M5.116 4.104A1 1 0 0 1 6.11 3h11.78a1 1 0 0 1 .994 1.105L17.19 20.5a1 1 0 0 1-.994.895H7.804a1 1 0 0 1-.994-.895z','M6 12a5 5 0 0 1 6 0 5 5 0 0 0 6 0'],
  cup:['m6 8 1.75 12.28a2 2 0 0 0 2 1.72h4.54a2 2 0 0 0 2-1.72L18 8','M5 8h14','M7 15a6.47 6.47 0 0 1 5 0 6.47 6.47 0 0 0 5 0','m12 8 1-6h2'],
  coffee:['M10 2v2','M14 2v2','M6 2v2','M16 8a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1h14a4 4 0 1 1 0 8h-1'],
  dessert:['M20 21v-8a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8','M4 16s.5-1 2-1 2.5 2 4 2 2.5-2 4-2 2.5 2 4 2 2-1 2-1','M2 21h20','M7 8v3','M12 8v3','M17 8v3'],
  snack:['M18 8a2 2 0 0 0 0-4 2 2 0 0 0-4 0 2 2 0 0 0-4 0 2 2 0 0 0-4 0 2 2 0 0 0 0 4','M10 22 9 8','M14 22l1-14','M20 8c.5 0 .9.4.8 1l-2.6 12c-.1.5-.7 1-1.2 1H7c-.6 0-1.1-.5-1.2-1L3.2 9c-.1-.6.3-1 .8-1Z'],
  soup:['M3 11h18','M5 11a7 7 0 0 0 14 0','M8 22a6 6 0 0 1-3-5','M19 17a6 6 0 0 1-3 5','M12 2a2.4 2.4 0 0 0-1 2 2.4 2.4 0 0 0 1 2','M8.9 2.5a2.4 2.4 0 0 0-1 2 2.4 2.4 0 0 0 1 2','M15.1 2.5a2.4 2.4 0 0 0-1 2 2.4 2.4 0 0 0 1 2'],
  fish:['M6.5 12c.94-3.46 4.94-6 8.5-6 3.56 0 6.06 2.54 7 6-.94 3.47-3.44 6-7 6s-7.56-2.53-8.5-6Z','M18 12v.5','M16 17.93a9.77 9.77 0 0 1 0-11.86','M7 10.67C7 8 5.58 5.97 2.73 5.5c-1 1.5-1 5 .23 6.5-1.24 1.5-1.24 5-.23 6.5C5.58 18.03 7 16 7 13.33','M10.46 7.26C10.2 5.88 9.17 4.24 8 3h5.8a2 2 0 0 1 1.98 1.67l.23 1.4'],
  cigarette:['M17 12H3a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h14','M18 8c0-2.5-2-2.5-2-5','M21 16a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1','M22 8c0-2.5-2-2.5-2-5','M7 12v4'],
  utensils:['M2 12h20','M20 12v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8','m4 8 16-4','m8.86 6.78-.45-1.81a2 2 0 0 1 1.45-2.43l1.94-.48a2 2 0 0 1 2.43 1.46l.45 1.8'],
  users:['M20 21a8 8 0 0 0-16 0','M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z'],
  book:['M4 19.5A2.5 2.5 0 0 1 6.5 17H20','M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z'],
  caret:['m6 9 6 6 6-6'],
  palette:['M12 2a10 10 0 1 0 0 20h.5a2 2 0 0 0 1.5-3.35 2 2 0 0 1 1.48-3.4H18a4 4 0 0 0 4-4 10 10 0 0 0-10-9.25Z','M8.5 10.5h.01','M12 7.5h.01','M15.5 10.5h.01','M10 15.5h.01'],
  sun:['M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z','M12 2v2','M12 20v2','m4.93 4.93 1.41 1.41','m17.66 17.66 1.41 1.41','M2 12h2','M20 12h2','m6.34 17.66-1.41 1.41','m19.07 4.93-1.41 1.41'],
  moon:['M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z'],
  monitor:['M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z','M8 22h8','M12 18v4'],
  sparkles:['M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z','M20 3v4','M22 5h-4','M4 17v2','M5 18H3']
});
// Sidebar nav glyph per tab.
var NAV_ICON={orders:'receipt',history:'clock',menu:'book',customers:'users',manager:'barchart',settings:'settings',new:'plus'};
function ic(name,size){
  var ds=ICON_PATHS[name]; if(!ds) return null;
  var kids=ds.map(function(d,i){return h('path',{key:i,d:d});});
  if(name==='settings') kids.unshift(h('circle',{key:'c',cx:12,cy:12,r:3}));
  return h('svg',{width:size||18,height:size||18,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','strokeWidth':1.6,'strokeLinecap':'round','strokeLinejoin':'round','aria-hidden':'true',style:{flexShrink:0,verticalAlign:'-0.18em'}},kids);
}
// A button label: icon + text, with the text kept together so wrapping is clean.
// Icon-only button. The label is spoken and shown as a tooltip.
function ib(name,label,fn,cls){return h('button',{type:'button',className:'ib'+(cls?' '+cls:''),'aria-label':t(label),title:t(label),onClick:fn},ic(name));}
function btn(name,text){return [h('span',{key:'i',style:{display:'inline-flex'}},ic(name)),h('span',{key:'t',style:{marginLeft:6}},t(text))];}
function btnR(text,name){return [h('span',{key:'t',style:{marginRight:6}},t(text)),h('span',{key:'i',style:{display:'inline-flex'}},ic(name))];}

// ── SUPABASE DATA LAYER ───────────────────────────
function sbErr(e){return e&&(e.message||e.details||JSON.stringify(e));}
// Normalize an Indian mobile number to 10 digits (strips +91 / leading 0 / spaces).
function normPhone(raw){var d=(raw||'').replace(/\D/g,'');if(d.length===12&&d.slice(0,2)==='91')d=d.slice(2);if(d.length===11&&d.charAt(0)==='0')d=d.slice(1);return d;}
// Privacy mask for the customer number on bills: hide the first 6 digits, keep
// the last 4 (so a 10-digit mobile prints as ••••••1234). `ch` lets the thermal
// printer pass an ASCII char, since its encoder drops non-ASCII glyphs.
function maskPhone(raw,ch){var d=normPhone(raw);if(!d)return raw||'';ch=ch||'•';var n=Math.min(6,d.length);return new Array(n+1).join(ch)+d.slice(n);}
// Page through a Supabase table 1000 rows at a time — PostgREST caps a single
// select at 1000, so a plain select('*') silently truncates a growing table.
function fetchAllRows(table,shape){
  var PAGE=1000,out=[];
  function page(from){
    var qb=supa.from(table).select('*');
    if(shape)qb=shape(qb);
    return qb.range(from,from+PAGE-1).then(function(r){
      if(r.error)throw new Error(sbErr(r.error));
      var rows=r.data||[];out=out.concat(rows);
      return rows.length<PAGE?out:page(from+PAGE);
    });
  }
  return page(0);
}

// With an expired sign-in that cannot be renewed (no connection), requests go out as a
// stranger, and the database answers "no rows" instead of an error. Never act on that.
function signedIn(){return supa.auth.getSession().then(function(r){return !!(r.data&&r.data.session);},function(){return false;});}
// Who was signed in here last, to open the app with no connection.
function savedUser(){
  try{var s=JSON.parse(localStorage.getItem(supa.auth.storageKey));return s&&s.user&&s.user.id?s.user:null;}catch(e){return null;}
}
function sameJson(a,b){return JSON.stringify(a)===JSON.stringify(b);}
// The last menu seen, so the app can take orders when it is opened with no connection.
function readBase(){try{return JSON.parse(localStorage.getItem('gv-base'))||{};}catch(e){return {};}}
function saveBase(b){try{localStorage.setItem('gv-base',JSON.stringify(b));}catch(e){}}

// Change some settings and leave the rest alone. The bill counter lives in the same row and
// moves whenever anyone settles, so the write only counts if the counter has not moved
// since it was read. Otherwise it would wind the counter back and repeat a bill number.
function saveConfig(fields,tries){
  return supa.from('mh_config').select('data').eq('id','app').maybeSingle().then(function(r){
    if(r.error)throw new Error(sbErr(r.error));
    if(!r.data)return supa.from('mh_config').insert({id:'app',data:fields}).then(function(w){if(w.error)throw new Error(sbErr(w.error));});
    var cfg=r.data.data||{},no=cfg.lastBillNo;
    var q=supa.from('mh_config').update({data:Object.assign({},cfg,fields)}).eq('id','app');
    q=no==null?q.is('data->>lastBillNo',null):q.eq('data->>lastBillNo',String(no));
    return q.select('id').then(function(w){
      if(w.error)throw new Error(sbErr(w.error));
      if(w.data&&w.data.length)return;
      if((tries||0)>=5)throw new Error(t('Settings could not be saved. Try again.'));
      return saveConfig(fields,(tries||0)+1);
    });
  });
}
// What to tell staff when an order change does not go through.
// What a list of refused changes was, in words: "+1 Poha, Discount".
function lostText(list,order){
  var out=[];
  function add(s){if(s&&out.indexOf(s)===-1)out.push(s);}
  list.forEach(function(c){
    if(c.type==='add')add('+1 '+c.item.name);
    else if(c.type==='remove'){var it=(order.items||[]).find(function(i){return i.id===c.mid;});add('−1 '+(it?it.name:t('item')));}
    else if(c.type==='create')add(t('New order'));
    else if(c.type==='kot')add('KOT');
    else Object.keys(c.fields||{}).forEach(function(k){add(t(/^disc/.test(k)?'Discount':/^adj/.test(k)?'Adjustment':k==='reason'?'Reason':k==='phone'?'Phone':'Name'));});
  });
  return out.join(', ');
}
function syncText(e){
  if(e.code==='offline')return t('No connection. Nothing was changed. Try again when you are back online.');
  if(e.code==='changed')return t('Someone changed this order on another device. Check the new total, then try again.');
  if(e.code==='closed')return t(e.message==='deleted'?'This order was deleted on another device.':'This order was already settled on another device.');
  return tf('Error: {e}',{e:t(e.message)});
}

function loadMenu(){
  return supa.from('mh_menu').select('*').order('sort_order',{ascending:true,nullsFirst:false}).order('name',{ascending:true}).then(function(r){
    if(r.error)throw new Error(sbErr(r.error));
    return r.data||[];
  });
}
function loadCats(){
  return supa.from('mh_categories').select('*').eq('id','main').maybeSingle().then(function(r){
    if(r.error)throw new Error(sbErr(r.error));
    return r.data?r.data.list:INIT_CATS;
  });
}
function loadCustomers(){
  // Paginated: avoids the silent 1000-row PostgREST cap that would drop the oldest
  // orders from Orders/History/Manager and from backups once the table grows.
  return fetchAllRows('mh_customers',function(qb){return qb.order('created_at',{ascending:false});})
    .then(function(rows){return rows.map(function(c){return Object.assign({},c,{items:c.items||[]});});});
}
function loadUsers(){
  return supa.from('mh_users').select('*').then(function(r){
    if(r.error)throw new Error(sbErr(r.error));
    return r.data||[];
  });
}

// ── SETUP SCREEN ───────────────────────────────────
function SetupScreen(){
  var sql="-- Run this SQL in Supabase → SQL Editor:\n"
    +"create table if not exists mh_categories(id text primary key,list jsonb default '[]');\n"
    +"create table if not exists mh_menu(id text primary key,cat text,name text,price integer);\n"
    +"create table if not exists mh_customers(id text primary key,name text,room text,phone text default '',date timestamptz default now(),added_by text,items jsonb default '[]',status text default 'active',settled_at timestamptz,created_at timestamptz default now());\n"
    +"create table if not exists mh_users(id text primary key,email text,display_name text,role text default 'user',active boolean default true,created_at timestamptz default now());\n"
    +"create table if not exists mh_config(id text primary key,data jsonb default '{}');\n"
    +"-- Bill date columns: date=order/chosen-backdate; settled_at=IMMUTABLE official\n"
    +"-- Bill Date & Time and single source of truth (settle moment, or chosen backdate).\n"
    +"--\n"
    +"-- SECURITY: after creating the tables, run SECURITY-MIGRATION.sql from the repo\n"
    +"-- in the SQL Editor. It enables Row Level Security + policies, the atomic\n"
    +"-- next_bill_no() function, and the user-privilege guard. Do NOT disable RLS.";
  return h('div',{className:'login-wrap'},
    h('div',{className:'login-box',style:{maxWidth:440}},
      h('div',{className:'login-logo',translate:'no'},h('span',{className:'login-mr',lang:'mr'},'गावठाण'),h('em',null,'Gavthan')),
      h('div',{className:'login-sub'},'Supabase Setup Required'),
      h('div',{className:'setup-banner'},
        h('strong',null,'Step 1 — Create Supabase project:'),h('br',null),
        '1. Go to supabase.com → Sign up free',h('br',null),
        '2. New project → remember your DB password',h('br',null),
        '3. Project Settings → API → copy Project URL and anon/public key',h('br',null),
        '4. Paste into window.GH_CONFIG in this file',h('br',null),h('br',null),
        h('strong',null,'Step 2 — Create tables (run in Supabase → SQL Editor):'),h('br',null),
        h('code',{style:{display:'block',background:'var(--surface)',padding:'8px',borderRadius:4,margin:'6px 0',fontSize:12,lineHeight:1.5,whiteSpace:'pre',overflowX:'auto'}},sql)
      )
    )
  );
}

// ── LOGIN SCREEN ───────────────────────────────────
function LoginScreen(){
  var LOCK_MAX=3, LOCK_MS=60*60*1000; // 3 failed attempts → lock THAT account (per user) for 1 hour
  // localStorage helpers (fail-safe: private-mode / disabled storage must not crash login)
  function lsGet(k){try{return localStorage.getItem(k);}catch(e){return null;}}
  function lsSet(k,v){try{localStorage.setItem(k,v);}catch(e){}}
  function lsDel(k){try{localStorage.removeItem(k);}catch(e){}}
  // Lockout is keyed by email → per-user, not per-device: locking one account never
  // blocks a different staff member from signing in on the same shared machine.
  function normE(e){return (e||'').trim().toLowerCase();}
  function kFails(e){return 'gv_lf:'+e;}
  function kLock(e){return 'gv_ll:'+e;}
  function readLock(e){return e?(Number(lsGet(kLock(e)))||0):0;}

  var _email=useState('');var email=_email[0];var setEmail=_email[1];
  // Mobile number is the default way in; email is one click away.
  var _useEmail=useState(false);var useEmail=_useEmail[0];var setUseEmail=_useEmail[1];
  var _mobile=useState('');var mobile=_mobile[0];var setMobile=_mobile[1];
  var _pass=useState('');var pass=_pass[0];var setPass=_pass[1];
  var _err=useState('');var err=_err[0];var setErr=_err[1];
  var _busy=useState(false);var busy=_busy[0];var setBusy=_busy[1];
  var _confirmMsg=useState('');var confirmMsg=_confirmMsg[0];var setConfirmMsg=_confirmMsg[1];
  var _showPw=useState(false);var showPw=_showPw[0];var setShowPw=_showPw[1];
  var _lockUntil=useState(0);var lockUntil=_lockUntil[0];var setLockUntil=_lockUntil[1];
  var _lockEmail=useState('');var lockEmail=_lockEmail[0];var setLockEmail=_lockEmail[1];
  var _tick=useState(0);var setTick=_tick[1];
  var _appear=useState(false);var appearOpen=_appear[0];var setAppearOpen=_appear[1];

  var locked=lockUntil>Date.now();
  var remain=Math.max(0,lockUntil-Date.now());

  function lockNow(e,until){setLockEmail(e);setLockUntil(until);}
  // Tick while locked; on expiry clear THAT account's counters and return to the form.
  useEffect(function(){
    if(!(lockUntil>Date.now()))return;
    var id=setInterval(function(){
      if(Date.now()>=lockUntil){clearFails(lockEmail);setLockUntil(0);setLockEmail('');setErr('');}
      else setTick(function(x){return x+1;});
    },1000);
    return function(){clearInterval(id);};
  },[lockUntil,lockEmail]);

  function recordFail(e){
    var n=(Number(lsGet(kFails(e)))||0)+1;
    lsSet(kFails(e),String(n));
    var until=0;
    if(n>=LOCK_MAX){until=Date.now()+LOCK_MS;lsSet(kLock(e),String(until));}
    return {n:n,until:until};
  }
  function clearFails(e){lsDel(kFails(e));lsDel(kLock(e));}
  function fmtRemain(ms){var s=Math.ceil(ms/1000);return String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0');}

  function finishAuth(u){
    // Post-credential profile checks (RLS-provisioned accounts only).
    return supa.from('mh_users').select('*').eq('id',u.id).maybeSingle()
      .then(function(rr){
        if(rr.error) throw new Error(rr.error.message);
        if(!rr.data){
          supa.auth.signOut();
          setErr(isAdminEmail(u.email)
            ?'Admin account not initialized. Seed your mh_users row via SQL (see README) then log in.'
            :'Account not set up yet. Ask your admin to add you in Settings → Staff.');
          setBusy(false);
          return;
        }
        if(rr.data.active===false){
          supa.auth.signOut();
          setErr(rr.data.role==='deleted'
            ?'Your account has been removed. Contact admin.'
            :'Account awaiting admin approval. Please try again later.');
          setBusy(false);
        }
      });
  }

  // Mobile number + password. The phone-login Edge Function finds the account behind the
  // number and checks the password on the server (the email is never sent here), then
  // returns a refresh token that becomes this browser's session. Wrong attempts are
  // counted and locked on the server (5 → 15 min). Same profile checks as email sign-in.
  function doAuthPhone(){
    var ph=normPhone(mobile);
    if(ph.length!==10||!pass){setErr('Enter your 10-digit mobile number and password.');return;}
    setBusy(true);setErr('');setConfirmMsg('');
    var url=(SUPABASE_URL||'').replace(/\/rest\/v1\/?$/,'').replace(/\/$/,'')+'/functions/v1/phone-login';
    fetch(url,{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+SUPABASE_KEY,'apikey':SUPABASE_KEY},body:JSON.stringify({phone:ph,password:pass})})
      .then(function(rs){return rs.json().catch(function(){return {};}).then(function(j){
        if(rs.status===404)throw new Error('Sign-in with mobile number is not set up yet. Use your email instead.');
        if(!rs.ok||!j.refresh_token)throw new Error(j.error||('Sign-in failed (HTTP '+rs.status+').'));
        return supa.auth.refreshSession({refresh_token:j.refresh_token});
      });})
      .then(function(r){
        if(r.error||!r.data||!r.data.user)throw new Error((r.error&&r.error.message)||'Sign-in failed.');
        return finishAuth(r.data.user);
      })
      .catch(function(e){setErr(e.message);setBusy(false);});
  }

  function doAuth(){
    if(!useEmail){doAuthPhone();return;}
    var em=normE(email);
    if(!email.trim()||!pass){setErr('Email and password required.');return;}
    if(readLock(em)>Date.now()){lockNow(em,readLock(em));return;} // this account is locked
    setBusy(true);setErr('');setConfirmMsg('');
    // Authoritative, cross-device check first — also per-email. Degrades to the local
    // per-account lock if the rate-limit RPCs aren't installed (SECURITY-LOGIN-RATELIMIT.sql)
    // or are unreachable — the login still works, just without the server backstop.
    supa.rpc('login_attempt_status',{p_email:em})
      .then(function(st){return (st&&!st.error&&st.data&&st.data.locked)?st.data:null;},function(){return null;})
      .then(function(serverLock){
        if(serverLock){var su=new Date(serverLock.locked_until).getTime();lsSet(kLock(em),String(su));lockNow(em,su);setBusy(false);return;}
        return supa.auth.signInWithPassword({email:email.trim(),password:pass}).then(function(r){
          if(r.error){
            var m=r.error.message.toLowerCase();
            if(m.indexOf('email')!==-1&&m.indexOf('confirm')!==-1){
              // Unconfirmed email is a real account, not a brute-force guess — don't count it.
              setErr('Please confirm your email first. Check your inbox for the confirmation link.');
              setBusy(false);return;
            }
            var lf=recordFail(em); // per-account local counter
            return supa.rpc('record_login_fail',{p_email:em})
              .then(function(sr){return (sr&&!sr.error)?sr.data:null;},function(){return null;})
              .then(function(d){
                var serverUntil=(d&&d.locked&&d.locked_until)?new Date(d.locked_until).getTime():0;
                var until=Math.max(lf.until,serverUntil);
                if(until>Date.now()){if(serverUntil>Date.now())lsSet(kLock(em),String(until));lockNow(em,until);}
                else{var left=d?d.attempts_left:Math.max(0,LOCK_MAX-lf.n);setErr('Incorrect email or password. '+left+' attempt'+(left!==1?'s':'')+' left before a 1-hour lock.');}
                setBusy(false);
              });
          }
          // Correct credentials → clear this account's counters, then run profile checks.
          clearFails(em);
          supa.rpc('clear_login_fails',{p_email:em}).then(function(){},function(){});
          return finishAuth(r.data.user);
        });
      })
      .catch(function(e){setErr(e.message);setBusy(false);});
  }

  function doForgot(){
    // No SMS: with a mobile number, an admin sets a new password (free).
    if(!useEmail){setErr('');setConfirmMsg('Ask your admin to set a new password for you (Settings → Staff).');return;}
    var em=email.trim();
    if(!em){setErr('Type your email above first, then tap Forgot password.');return;}
    setBusy(true);setErr('');setConfirmMsg('');
    supa.auth.resetPasswordForEmail(em).then(function(r){
      setBusy(false);
      if(r&&r.error){setErr('Error: '+r.error.message);return;}
      setConfirmMsg('Password reset email sent to '+em+'. Check your inbox for the reset link.');
    }).catch(function(e){setBusy(false);setErr(e.message);});
  }
  function onKey(e){if(e.key==='Enter')doAuth();}

  // Inline (SVG) icons — no emoji, stroke-consistent, currentColor for theming.
  function icon(kids,extra){return h('svg',Object.assign({width:20,height:20,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:2,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':'true'},extra||{}),kids);}
  function eyeSvg(){return icon([h('path',{key:1,d:'M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z'}),h('circle',{key:2,cx:12,cy:12,r:3})]);}
  function eyeOffSvg(){return icon([h('path',{key:1,d:'M9.88 9.88a3 3 0 1 0 4.24 4.24'}),h('path',{key:2,d:'M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.2 13.2 0 0 1-1.67 2.68'}),h('path',{key:3,d:'M6.61 6.61A13.5 13.5 0 0 0 2 12s3 7 10 7a9.7 9.7 0 0 0 5.39-1.61'}),h('line',{key:4,x1:2,x2:22,y1:2,y2:22})]);}
  function lockSvg(){return icon([h('rect',{key:1,width:18,height:11,x:3,y:11,rx:2}),h('path',{key:2,d:'M7 11V7a5 5 0 0 1 10 0v4'})],{width:24,height:24});}

  // The product moment: a printed bill, the thing this app makes. Real material
  // (ink on receipt paper), quiet chrome around it. Decorative only (aria-hidden).
  function loginReceipt(){
    var lines=[['पाणी बाटली १ Ltr','×6','₹120'],['चिकन 1 KG','×1','₹400'],['नाचणी पापड','×1','₹60'],['डिस्पोजेबल ग्लास','×5','₹25']];
    return h('aside',{className:'login-aside','aria-hidden':'true',translate:'no'},
      h('div',{className:'login-mr',lang:'mr'},'गावठाण'),
      h('div',{className:'login-feed'},h('div',{className:'login-receipt receipt slip'},h('div',{className:'cur-order'},
        h('div',{className:'rc-name'},'Gavthan'),
        h('div',{className:'rc-meta'},'Table 4, 21 Nov, INV-00412'),
        h('hr',{className:'rc-rule'}),
        lines.map(function(r,i){return h('div',{className:'rc-row',key:i},h('span',null,r[0],' ',h('span',{className:'rc-q'},r[1])),h('span',null,r[2]));}),
        h('hr',{className:'rc-rule'}),
        h('div',{className:'rc-tot'},h('span',null,'Total'),h('span',null,'₹605')),
        h('div',{className:'rc-foot'},'Thank you for visiting Gavthan')
      )))
    );
  }

  return h('div',{className:'login-wrap'},
    h('button',{type:'button',className:'login-appear-btn',title:t('Appearance'),'aria-label':t('Appearance'),onClick:function(){setAppearOpen(true);}},
      ic('palette'),h('span',null,t('Colours'))),
    h('div',{className:'login-stage'},
    loginReceipt(),
    h('div',{className:'login-box'},
      h('div',{className:'login-logo',translate:'no'},h('span',{className:'login-mr',lang:'mr'},'गावठाण'),h('em',null,'Gavthan')),
      h('div',{className:'login-sub'}, locked?t('Account temporarily locked'):t('Staff sign in for billing')),
      locked
        ? h('div',{className:'lock-card',role:'alert'},
            h('div',{className:'lock-ic'},lockSvg()),
            h('div',{className:'lock-title'},t('Too many attempts')),
            h('div',{className:'lock-msg'},tf('This account is locked after {n} failed attempts. Another staff member can still sign in on this device.',{n:LOCK_MAX})),
            h('div',{className:'lock-timer'},fmtRemain(remain)),
            h('div',{className:'lock-timer-lbl'},t('until this account can try again')),
            h('button',{className:'btn',style:{width:'100%',justifyContent:'center',marginTop:16},onClick:function(){setLockUntil(0);setLockEmail('');setEmail('');setPass('');setErr('');}},t('Use a different account'))
          )
        : confirmMsg
          ? h('div',null,
              h('div',{className:'msg-ok',style:{lineHeight:1.7}},confirmMsg),
              h('button',{className:'btn btn-a',style:{width:'100%',justifyContent:'center',marginTop:8},onClick:function(){setConfirmMsg('');}},'Back to sign in')
            )
          : h('div',null,
              err&&h('div',{className:'msg-err',role:'alert'},t(err)),
              useEmail
                ? h('div',{className:'fld'},h('label',{htmlFor:'lg-email'},t('Email')),
                    h('input',{id:'lg-email',type:'email',autoComplete:'username',inputMode:'email',value:email,onChange:function(e){setEmail(e.target.value);},placeholder:'you@example.com',onKeyDown:onKey}))
                : h('div',{className:'fld'},h('label',{htmlFor:'lg-mobile'},t('Mobile number')),
                    h('input',{id:'lg-mobile',type:'tel',autoComplete:'tel-national',inputMode:'tel',value:mobile,maxLength:16,
                      onChange:function(e){setMobile(e.target.value.replace(/[^0-9+ ]/g,''));},placeholder:'98765 43210',onKeyDown:onKey})),
              h('div',{className:'fld',style:{marginBottom:18}},h('label',{htmlFor:'lg-pass'},t('Password')),
                h('div',{className:'pw-wrap'},
                  h('input',{id:'lg-pass',type:showPw?'text':'password',autoComplete:'current-password',value:pass,onChange:function(e){setPass(e.target.value);},placeholder:t('Your password'),onKeyDown:onKey}),
                  h('button',{type:'button',className:'pw-toggle','aria-label':showPw?'Hide password':'Show password',onClick:function(){setShowPw(!showPw);}},showPw?eyeOffSvg():eyeSvg())
                )
              ),
              h('button',{className:'btn btn-a',onClick:doAuth,disabled:busy},
                busy&&h('span',{className:'spin'}),t('Sign in')),
              h('div',{className:'login-links'},
                h('button',{type:'button',className:'login-link',onClick:function(){setUseEmail(!useEmail);setErr('');}},useEmail?t('Use mobile number instead'):t('Use email instead')),
                h('button',{type:'button',className:'login-link',onClick:doForgot},t('Forgot password?'))
              ),
              h('div',{className:'login-foot'},t('No account? Ask your admin to add you.'))
            )
    )
    ),
    appearOpen&&h(AppearanceModal,{onClose:function(){setAppearOpen(false);}})
  );
}

// ── MAIN APP ───────────────────────────────────────
function App(props){
  var user=props.user;
  // Dynamic admin check: prefer DB role (mh_users.role), fallback to GH_ADMINS for bootstrap
  var admin=isAdminEmail(user.email);
  var _tab=useState('orders');var tab=_tab[0];var setTab=_tab[1];
  var _base=useState(readBase)[0];
  var _cats=useState(_base.cats||INIT_CATS);var cats=_cats[0];var setCats=_cats[1];
  var _menu=useState(_base.menu||[]);var menu=_menu[0];var setMenu=_menu[1];
  // Orders come from the sync layer (store.js): server rows plus this device's unsent changes.
  var _sync=useState({orders:[],unsent:[],changes:0,online:true,ready:false,whole:false});var sync=_sync[0];var setSync=_sync[1];
  var custs=sync.orders;
  var storeRef=React.useRef(null);
  var _users=useState([]);var users=_users[0];var setUsers=_users[1];
  var _selId=useState(null);var selId=_selId[0];var setSelId=_selId[1];
  var _billId=useState(null);var billId=_billId[0];var setBillId=_billId[1];
  var _appear=useState(false);var appearOpen=_appear[0];var setAppearOpen=_appear[1];
  var _err=useState('');var appErr=_err[0];var setAppErr=_err[1];
  var _menuErr=useState('');var menuErr=_menuErr[0];var setMenuErr=_menuErr[1];
  var _myUser=useState(null);var myUser=_myUser[0];var setMyUser=_myUser[1];
  var _timeout=useState(30);var sessionTimeout=_timeout[0];var setSessionTimeout=_timeout[1];
  // UPI ID saved before the QR upload existed. No longer editable: the uploaded QR is the
  // payment method. Only read, so a shop with no QR uploaded yet still gets one drawn from it.
  var _upi=useState(UPI_ID);var upiId=_upi[0];var setUpiId=_upi[1];
  // The shop's UPI QR (its upi://pay text), shared by every device through mh_config.
  var _upiQr=useState('');var upiQrText=_upiQr[0];var setUpiQrText=_upiQr[1];
  // In-flight settle guard — prevents a double-tap (or lag) from allocating two bill numbers.
  var settlingRef=React.useRef({});
  // Orders being settled or deleted right now: their panel says so and takes no taps.
  var _busy=useState({});var busyIds=_busy[0];
  function setBusy(cid,what){_busy[1](function(p){var n=Object.assign({},p);if(what)n[cid]=what;else delete n[cid];return n;});}

  // ── Menu, categories, staff ──
  // These change a few times a day, so they are read once a minute, after a change made
  // here, and when the app comes back to the front. Orders have their own schedule.
  function fetchBase(){
    signedIn().then(function(ok){
      if(!ok)throw new Error(t('No connection'));
      return Promise.all([loadMenu(),loadCats()]);
    }).then(function(r){
      setMenuErr('');
      setMenu(function(p){return sameJson(p,r[0])?p:r[0];});
      setCats(function(p){return sameJson(p,r[1])?p:r[1];});
      saveBase({menu:r[0],cats:r[1]});
    }).catch(function(e){if(!readBase().menu)setMenuErr(tf('Menu error: {e}',{e:e.message}));});
  }
  function fetchUsers(){
    loadUsers().then(function(d){setUsers(function(p){return sameJson(p,d)?p:d;});}).catch(function(){});
  }
  function fetchAll(){fetchBase();if(admin)fetchUsers();return storeRef.current?storeRef.current.refresh(true):Promise.resolve();}
  function orderNow(cid){var v=storeRef.current&&storeRef.current.view;return v&&v.orders.find(function(c){return c.id===cid;});}

  useEffect(function(){
    var locks=navigator.locks;
    var st=storeRef.current=createStore({db:supa,signedIn:signedIn,uid:user.id,disk:window.localStorage,onChange:setSync,
      lock:locks?function(name,fn){return locks.request(name,fn);}:undefined,
      onNotice:function(n){
        var o=n.order||{},who=[o.room,o.name].filter(Boolean).join(', ')||t('This order'),what=lostText(n.lost||[],o);
        if(n.type==='closed')oops(tf(n.message==='deleted'
          ?'{who} was deleted on another device. Not saved: {what}.'
          :'{who} was already settled on another device. Not saved: {what}.',{who:who,what:what}));
        else if(n.type==='check')oops(tf('{who} was changed on another device while your connection was down. Check its items and discount.',{who:who}));
        else if(n.type==='twice')oops(tf('{who}: another device printed these items at the same moment. Tell the kitchen to cook them once.',{who:who}));
        else oops(what?tf('{who}: not saved: {what}. {e}',{who:who,what:what,e:t(n.message)}):tf('Could not save: {e}',{e:t(n.message)}));
      }});
    st.start();
    function wake(){if(!document.hidden&&navigator.onLine!==false){st.flush();st.refresh();fetchBase();}}
    document.addEventListener('visibilitychange',wake);
    window.addEventListener('online',wake);
    return function(){st.stop();document.removeEventListener('visibilitychange',wake);window.removeEventListener('online',wake);};
  },[]);

  // ── Seed default data if tables are empty ──
  function seed(){
    signedIn().then(function(ok){return ok?supa.from('mh_menu').select('id').limit(1):{error:true};}).then(function(r){
      if(!r.error&&(!r.data||r.data.length===0)){
        var rows=INIT_MENU.map(function(m){return{id:m.id,cat:m.cat,name:m.name,price:m.price};});
        supa.from('mh_menu').insert(rows).then(function(){});
        supa.from('mh_categories').upsert({id:'main',list:INIT_CATS}).then(function(){});
      }
    });
  }

  useEffect(function(){
    seed();
    fetchBase();
    // Fetch current user's record for display name + LIVE role/active enforcement.
    // Re-checked on an interval so a mid-session Disable / delete takes effect without
    // waiting for the user to sign out — closes the "no kill switch" gap.
    function refreshMe(){
      supa.from('mh_users').select('*').eq('id',user.id).maybeSingle()
        .then(function(r){
          if(!r.data)return;
          if(r.data.active===false||r.data.role==='deleted'){
            oops(r.data.role==='deleted'
              ?'Your account has been removed. Contact your admin.'
              :'Your account has been disabled. Contact your admin.');
            signOut();
            return;
          }
          setMyUser(r.data);
        },function(){});
    }
    refreshMe();
    var meT=setInterval(refreshMe,30000);
    // Fetch app config (session timeout)
    function loadConfig(){
      supa.from('mh_config').select('data').eq('id','app').maybeSingle()
        .then(function(r){
          var d=r.data&&r.data.data;
          if(d&&d.sessionTimeout)
            setSessionTimeout(Number(d.sessionTimeout)||30);
          if(d&&typeof d.upiId==='string')
            setUpiId(d.upiId);
          // Missing key = never set: leave it. An empty value = removed by an admin.
          if(d&&typeof d.upiQrText==='string')
            setUpiQrText(validUpiQr(d.upiQrText));
        },function(){});
    }
    loadConfig();
    var cfgT=setInterval(loadConfig,60000); // refresh config each minute
    // Heartbeat — update last_seen_at every 30s so admin can see who's online
    function heartbeat(){
      supa.from('mh_users').update({last_seen_at:new Date().toISOString()}).eq('id',user.id)
        .then(function(){}, function(){}); // silently ignore if column missing
    }
    heartbeat();
    var hb=setInterval(heartbeat,30000);
    var t=setInterval(function(){if(!document.hidden)fetchBase();},60000);
    return function(){clearInterval(t);clearInterval(hb);clearInterval(cfgT);clearInterval(meT);};
  },[]);

  // ── Idle auto-logout with warning ──
  var stayRef=React.useRef(false); // offline, or something is not sent yet
  var _idleWarn=useState(false);var idleWarn=_idleWarn[0];var setIdleWarn=_idleWarn[1];
  useEffect(function(){
    if(!sessionTimeout||sessionTimeout<=0)return;
    var idleMs=sessionTimeout*60*1000;
    var warnMs=Math.max(0,idleMs-60*1000); // warn 1 minute before
    var timer,wtimer;
    // Signing in needs a connection, so signing out without one would lock the waiter out,
    // away from orders that are only on this device. Wait, then give the usual minute.
    function logout(){
      if(!stayRef.current){signOut();return;}
      setIdleWarn(false);
      (function wait(){timer=setTimeout(function(){
        if(stayRef.current)return wait();
        setIdleWarn(true);timer=setTimeout(logout,60000);
      },5000);})();
    }
    function reset(){
      clearTimeout(timer);clearTimeout(wtimer);
      setIdleWarn(false);
      wtimer=setTimeout(function(){setIdleWarn(true);},warnMs);
      timer=setTimeout(logout,idleMs);
    }
    var evts=['mousemove','mousedown','keydown','touchstart','scroll','click'];
    evts.forEach(function(e){window.addEventListener(e,reset,{passive:true});});
    reset();
    return function(){
      clearTimeout(timer);clearTimeout(wtimer);
      evts.forEach(function(e){window.removeEventListener(e,reset);});
    };
  },[sessionTimeout]);

  // ── Online/offline detection ──
  var _net=useState(navigator.onLine!==false);var online=_net[0]&&sync.online;var setOnline=_net[1];
  stayRef.current=!online||sync.unsent.length>0;
  useEffect(function(){
    function up(){setOnline(true);}
    function down(){setOnline(false);}
    window.addEventListener('online',up);
    window.addEventListener('offline',down);
    return function(){window.removeEventListener('online',up);window.removeEventListener('offline',down);};
  },[]);

  function backupDatabase(silent){
    return Promise.all([
      supa.from('mh_categories').select('*'),
      supa.from('mh_menu').select('*'),
      fetchAllRows('mh_customers'),        // paginated → full history, not capped at 1000
      supa.from('mh_users').select('*'),
      supa.from('mh_config').select('*')
    ]).then(function(res){
      // res[2] is already an array (paginated); the rest are {data,error}
      [0,1,3,4].forEach(function(i){if(res[i].error)throw new Error(sbErr(res[i].error));});
      var dump={
        exportedAt:new Date().toISOString(),
        hotel:HOTEL_NAME,
        version:1,
        categories:res[0].data||[],
        menu:res[1].data||[],
        customers:res[2]||[],
        users:res[3].data||[],
        config:res[4].data||[]
      };
      if(!silent){
        var blob=new Blob([JSON.stringify(dump,null,2)],{type:'application/json'});
        var url=URL.createObjectURL(blob);
        var a=document.createElement('a');
        a.href=url;a.download='gavthan-backup-'+new Date().toISOString().slice(0,10)+'.json';
        document.body.appendChild(a);a.click();document.body.removeChild(a);
        setTimeout(function(){URL.revokeObjectURL(url);},1000);
      }
      return dump;
    });
  }

  // ── Auto Google Drive backup ──
  var _driveInterval=useState('off');var driveInterval=_driveInterval[0];var setDriveInterval=_driveInterval[1];
  var _driveLast=useState(null);var driveLast=_driveLast[0];var setDriveLast=_driveLast[1];
  // Load drive settings from config
  useEffect(function(){
    supa.from('mh_config').select('data').eq('id','app').maybeSingle().then(function(r){
      if(r.data&&r.data.data){
        if(r.data.data.driveInterval) setDriveInterval(r.data.data.driveInterval);
        if(r.data.data.driveLast) setDriveLast(r.data.data.driveLast);
      }
    },function(){});
  },[]);
  // Periodic check (every 5 minutes) — runs auto-backup if interval elapsed
  useEffect(function(){
    if(driveInterval==='off'||!Drive.configured())return;
    var intMs={daily:86400e3,weekly:7*86400e3,monthly:30*86400e3}[driveInterval]||0;
    if(!intMs)return;
    function check(){
      var last=driveLast?new Date(driveLast).getTime():0;
      if(Date.now()-last<intMs)return;
      if(!Drive.getToken())return; // skip silent run if not authorized
      backupDatabase(true).then(function(dump){return Drive.upload(dump);}).then(function(){
        var nowIso=new Date().toISOString();
        setDriveLast(nowIso);
        return saveConfig({driveLast:nowIso});
      }).catch(function(e){console.error('Auto backup failed:',e);});
    }
    check();
    var t=setInterval(check,5*60*1000);
    return function(){clearInterval(t);};
  },[driveInterval,driveLast]);

  function saveDriveInterval(iv){
    setDriveInterval(iv);
    saveConfig({driveInterval:iv}).catch(showErr);
  }

  function restoreFromBackup(dump,onLog){
    function log(msg){if(onLog)onLog(msg);console.log('[restore]',msg);}
    if(!dump||typeof dump!=='object'){return Promise.reject(new Error('Invalid backup file.'));}
    var cats=dump.categories||[];
    var menu=dump.menu||[];
    var custs=dump.customers||[];
    var usrs=dump.users||[];
    var cfg=dump.config||[];

    // Integrity: collect every category referenced by menu items; auto-add missing ones
    var catRow=cats.find(function(r){return r.id==='main';})||{id:'main',list:[]};
    var catList=Array.isArray(catRow.list)?catRow.list.slice():[];
    menu.forEach(function(m){
      if(m.cat&&catList.indexOf(m.cat)===-1){catList.push(m.cat);log('Auto-added missing category: '+m.cat);}
    });
    catRow.list=catList;

    // Integrity: customers reference items snapshot, so no FK to menu needed.
    // Sanity-fill missing fields so inserts don't fail on NOT NULL.
    custs.forEach(function(c){
      if(!c.status) c.status='settled';
      if(!c.items) c.items=[];
      if(!c.date) c.date=new Date().toISOString();
      if(!c.added_by) c.added_by='restored@backup';
    });

    log('Restoring '+catList.length+' categories, '+menu.length+' items, '+custs.length+' orders…');
    // Users are NOT restored: under RLS mh_users is service-role-only, and re-seeding
    // accounts from a file is a privilege-injection risk. Manage staff in Settings → Staff.
    if(usrs.length) log('Skipped '+usrs.length+' user rows — accounts are managed in Settings → Staff, not restore.');
    var ops=[
      supa.from('mh_categories').upsert(catRow),
      menu.length?supa.from('mh_menu').upsert(menu):Promise.resolve({error:null}),
      custs.length?supa.from('mh_customers').upsert(custs):Promise.resolve({error:null}),
      cfg.length?supa.from('mh_config').upsert(cfg):Promise.resolve({error:null})
    ];
    return Promise.all(ops).then(function(rs){
      var errs=[];
      ['categories','menu','customers','config'].forEach(function(nm,i){
        if(rs[i]&&rs[i].error){errs.push(nm+': '+sbErr(rs[i].error));}
      });
      if(errs.length){log('Errors: '+errs.join('; '));throw new Error(errs.join('\n'));}
      // Reconcile the bill counter: never let a restored/older config re-mint numbers
      // that already exist on surviving (post-backup) orders.
      return supa.from('mh_customers').select('bill_no').not('bill_no','is',null).order('bill_no',{ascending:false}).limit(1).maybeSingle()
        .then(function(rb){
          var maxBill=(rb.data&&Number(rb.data.bill_no))||0;
          return supa.from('mh_config').select('data').eq('id','app').maybeSingle().then(function(rc){
            var c=(rc.data&&rc.data.data)||{};
            var want=Math.max(Number(c.lastBillNo)||0,maxBill);
            if(want!==(Number(c.lastBillNo)||0)){c.lastBillNo=want;log('Bill counter set to '+want+'.');return supa.from('mh_config').upsert({id:'app',data:c});}
          });
        })
        .then(function(){log('Restore complete.');return fetchAll();});
    });
  }

  function saveSessionTimeout(mins){
    var m=Math.max(1,Number(mins)||30);
    setSessionTimeout(m);
    saveConfig({sessionTimeout:m}).then(function(){say('Saved.');}).catch(showErr);
  }

  // Save (or, with '', remove) the shared UPI QR.
  function saveUpiQr(text){
    var v=validUpiQr(text);
    setUpiQrText(v);
    return saveConfig({upiQrText:v});
  }

  function showErr(e){setAppErr(e.message||String(e));}

  // ── Order changes ──
  // Each shows at once, is kept on this device, and goes to the server in order.
  function addCust(name,room,phone,dateISO){
    var id=uuid(),now=new Date().toISOString();
    storeRef.current.change(id,{type:'create',row:{id:id,name:name,room:room,phone:phone,date:dateISO||now,
      added_by:user.email,items:[],status:'active',created_at:now}});
    setSelId(id);setTab('orders');
  }
  // Resolves to true once saved (or safely kept for sending), false if it was refused.
  function updateCustomer(cid,fields){
    var o=orderNow(cid);
    if(!o)return Promise.resolve(false);
    if(o.status==='active'){storeRef.current.change(cid,{type:'patch',fields:fields});return Promise.resolve(true);}
    return storeRef.current.amend(cid,fields).then(function(){return true;},function(e){oops(syncText(e));return false;});
  }
  function upsertItem(cid,mid,delta){
    var o=orderNow(cid);
    if(!o||settlingRef.current[cid])return;
    if(delta<0){var off=removalOf(o,mid);if(off)storeRef.current.change(cid,off);return;}
    var mi=(o.items||[]).find(function(i){return i.id===mid;})||menu.find(function(m){return m.id===mid;});
    if(mi)storeRef.current.change(cid,{type:'add',at:stamp(),item:{id:mi.id,name:mi.name,cat:mi.cat,price:mi.price}});
  }
  // R1 stock sync: after a successful settle, ask the DB to deduct stock for
  // this bill via mh_apply_bill_stock (atomic + idempotent — safe to re-run).
  // Fire-and-forget by design: the bill is already legally settled, so a sync
  // failure must never roll back or block the cashier. Missed/failed syncs
  // surface in mh_stock_sync_pending and are reconciled from the Inventory app.
  // Unmapped lines are logged server-side (status 'unmapped'), never deducted.
  function syncBillStock(cid){
    supa.rpc('mh_apply_bill_stock',{p_bill_id:cid})
      .then(function(r){
        if(r.error)throw new Error(sbErr(r.error));
        var res=(r.data&&r.data[0])||{};
        // Unmapped lines are logged server-side and surface in the Inventory
        // app's reconcile view. No cashier-facing alert: mapping is admin-only
        // (RLS), so the cashier cannot act on it — an alert on every bill would
        // be pure noise at service time.
        if((res.unmapped||0)>0)
          console.warn('Stock sync: '+res.unmapped+' unmapped item(s) on bill '+cid+' — logged for admin mapping.');
      })
      .catch(function(e){console.warn('Stock sync failed — bill will appear in the Inventory app pending list:',e);});
  }
  function settle(cid){
    var cust=orderNow(cid);
    if(!cust||settlingRef.current[cid])return; // in-flight guard — ignore double-taps
    if(cust.status!=='active'){oops('This order is already settled.');return;}
    if(!admin&&cust.added_by!==user.email){oops('You can only settle your own orders. Ask an admin.');return;}
    if(!cust.items||cust.items.length===0){oops('Cannot settle an empty order. Add items first.');return;}
    var total=finalTotal(cust);
    if(total<=0){oops('Bill total must be greater than ₹0. Check the discount / adjustment.');return;}
    if((cust.discount_on||cust.adjustment_on)&&!(cust.reason||'').trim()){
      oops('A Reason is required when Discount or Adjustment is applied. Please fill the Reason field.');return;
    }
    if(!online){oops('Settling needs a connection, because the bill number comes from the server. The order is safe on this device.');return;}
    settlingRef.current[cid]=true;
    ask({title:tf('Settle {room} for {amt}?',{room:cust.room,amt:inr(total)}),
      body:tf('{who}, {n}. The bill gets its number, and its items and amount are final after this.',{who:cust.name,n:plural(itemCount(cust),'item','items')}),ok:'Settle'})
      .then(function(yes){if(yes){setBusy(cid,'settle');return stampBill(cust,total);}})
      .then(function(){delete settlingRef.current[cid];setBusy(cid);},function(e){delete settlingRef.current[cid];setBusy(cid);oops(syncText(e));});
  }
  function stampBill(cust,total){
    var cid=cust.id;
    // settled_at = the official, immutable "Bill Date & Time" and single source of
    // truth. Frozen ONCE here and never recomputed:
    //   • backdated order  → lock to the manually chosen date (cust.date)
    //   • every other order → the settle moment (now)
    // "Backdated" means the order's date is an EARLIER DAY than the day it was really
    // created (created_at). The old test — "the order's date is not today" — also matched
    // an order opened in the evening and settled after midnight: bill 171, opened 15 Nov
    // 8:07 PM and settled 16 Nov 12:19 AM, was stamped with the evening before and counted
    // in the previous day's sales. Same rule as the Android app (AppViewModel.settle).
    function dayStart(v){
      if(!v)return null;
      var d=new Date(v);
      return isNaN(d.getTime())?null:new Date(d.getFullYear(),d.getMonth(),d.getDate()).getTime();
    }
    var orderDay=dayStart(cust.date),createdDay=dayStart(cust.created_at);
    var isBackdated=orderDay!==null&&createdDay!==null&&orderDay<createdDay;
    var settledAt=isBackdated?new Date(cust.date).toISOString():new Date().toISOString();
    // The number comes from next_bill_no() on the server, and is stamped only on an order that
    // is still open and still has the total the cashier agreed to (store.js).
    return storeRef.current.settle(cid,settledAt,total).then(function(row){
      syncBillStock(cid);
      setSelId(function(p){return p===cid?null:p;});
      say(tf('{no} settled, {amt}.',{no:fmtBill(row.bill_no),amt:inr(finalTotal(row))}),{action:{label:'Open bill',fn:function(){setBillId(cid);}}});
    });
  }
  function delCust(cid){
    var cust=orderNow(cid);
    if(!cust||settlingRef.current[cid])return;
    if(!admin&&cust.added_by!==user.email){oops('You can only delete your own orders. Ask an admin.');return;}
    var what=cust.bill_no?fmtBill(cust.bill_no):cust.room;
    ask({title:tf('Delete {what}?',{what:what}),danger:true,ok:'Delete',
      body:tf('{who}, {amt}. This cannot be undone.',{who:cust.name,amt:inr(finalTotal(cust))})
    }).then(function(yes){
      if(!yes)return;
      settlingRef.current[cid]=true;setBusy(cid,'delete');
      return storeRef.current.remove(cid,cust).then(function(){setSelId(function(p){return p===cid?null:p;});say('Deleted.');});
    }).catch(function(e){oops(syncText(e));})
      .then(function(){delete settlingRef.current[cid];setBusy(cid);});
  }
  function markKot(cid,ch){storeRef.current.change(cid,ch);}
  function pullOrder(cid){return storeRef.current.pull(cid);}
  function setDiscount(cid,pct){
    var p=pctOf(pct);
    patchIfNew(cid,{discount_on:p>0,discount_pct:p});
  }
  function setAdjustment(cid,amt){
    var n=adjOf(amt);
    patchIfNew(cid,{adjustment_on:n!==0,adjustment:n});
  }
  // Leaving a field without changing it is not a change.
  function patchIfNew(cid,f){
    var o=orderNow(cid);
    if(o&&Object.keys(f).some(function(k){return (o[k]||0)!=(f[k]||0);}))updateCustomer(cid,f);
  }

  // ── Menu ops ──
  function addMenuItem(cat,name,price){
    var row={id:uuid(),cat:cat,name:name,price:parseInt(price)};
    supa.from('mh_menu').insert(row)
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));return fetchBase();})
      .catch(showErr);
  }
  function updateMenuItem(id,name,price){
    supa.from('mh_menu').update({name:name,price:parseInt(price)}).eq('id',id)
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));return fetchBase();})
      .catch(showErr);
  }
  function deleteMenuItem(id){
    supa.from('mh_menu').delete().eq('id',id)
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));return fetchBase();})
      .catch(showErr);
  }
  function toggleMenuAvail(id,avail){
    supa.from('mh_menu').update({available:avail}).eq('id',id)
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));return fetchBase();})
      .catch(showErr);
  }
  function saveCats(newCats,oldCat,newCat){
    supa.from('mh_categories').upsert({id:'main',list:newCats})
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));return fetchBase();})
      .catch(showErr);
    if(oldCat&&newCat&&oldCat!==newCat){
      supa.from('mh_menu').update({cat:newCat}).eq('cat',oldCat)
        .then(function(){fetchBase();}).catch(showErr);
    }
    if(!newCat&&oldCat){
      supa.from('mh_menu').delete().eq('cat',oldCat)
        .then(function(){fetchBase();}).catch(showErr);
    }
  }
  // Batch-update sort_order for a list of item ids in the given order. Issues one update
  // per row (Supabase has no bulk-conditional-update); refreshes once at the end.
  function reorderItems(orderedIds){
    if(!orderedIds||!orderedIds.length){return;}
    var ps=orderedIds.map(function(id,idx){
      return supa.from('mh_menu').update({sort_order:idx}).eq('id',id);
    });
    Promise.all(ps).then(function(rs){
      for(var i=0;i<rs.length;i++){if(rs[i]&&rs[i].error)throw new Error(sbErr(rs[i].error));}
      return fetchBase();
    }).catch(showErr);
  }

  // ── User management ──
  function addUser(newEmail,newPass,newName,cb,newPhone){
    var phone=normPhone(newPhone||'');
    if(phone&&phone.length!==10){cb('Mobile number must be 10 digits (or leave it empty).');return;}
    var email=(newEmail||'').trim();
    var pass=newPass||'';
    var name=(newName||'').trim();
    if(!email||!pass||!name){cb('Email, password, and name are all required.');return;}
    var role=isAdminEmail(email)?'admin':'user';
    // Server-side atomic creation via user-admin Edge Function: handles dangling auth users,
    // missing mh_users rows, and rolls back on partial failure so retry is always safe.
    supa.auth.getSession().then(function(r){
      var jwt=r&&r.data&&r.data.session&&r.data.session.access_token;
      if(!jwt) throw new Error('Not signed in.');
      var url=((window.GH_CONFIG||{}).supabaseUrl||'').replace(/\/rest\/v1\/?$/,'').replace(/\/$/,'')+'/functions/v1/user-admin';
      return fetch(url,{
        method:'POST',
        headers:{'Content-Type':'application/json','Authorization':'Bearer '+jwt,'apikey':SUPABASE_KEY},
        body:JSON.stringify({action:'create-user',email:email,password:pass,displayName:name,role:role,phone:phone})
      }).then(function(rs){return rs.json().then(function(j){
        if(!rs.ok) throw new Error(j.error||('HTTP '+rs.status));
        return j;
      });});
    }).then(function(j){
      fetchUsers();
      var note=j.reused?' (linked to an existing auth account that was missing its app profile)':'';
      cb(null,'User "'+name+'" added!'+note);
    }).catch(function(e){console.error('[addUser]',e);cb(e.message);});
  }
  // All privileged mh_users mutations go through the service-role user-admin Edge
  // Function. Direct client updates of role/active are now blocked by the DB trigger
  // (SECURITY-MIGRATION.sql), so these MUST route through the function.
  function callUserAdmin(payload){
    return supa.auth.getSession().then(function(r){
      var jwt=r&&r.data&&r.data.session&&r.data.session.access_token;
      if(!jwt) throw new Error('Not signed in.');
      var url=((window.GH_CONFIG||{}).supabaseUrl||'').replace(/\/rest\/v1\/?$/,'').replace(/\/$/,'')+'/functions/v1/user-admin';
      return fetch(url,{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+jwt,'apikey':SUPABASE_KEY},body:JSON.stringify(payload)})
        .then(function(rs){return rs.json().then(function(j){if(!rs.ok)throw new Error(j.error||('HTTP '+rs.status));return j;});});
    });
  }
  // Mobile number the user signs in with ('' removes it). Admin only, through user-admin.
  function setUserPhone(u){
    askFor({title:tf('Mobile number for {who}',{who:u.display_name||u.email}),body:'They sign in with this number and their password. Leave it empty to remove it.',
      label:'Mobile number',type:'tel',value:u.phone||'',ok:'Save',
      check:function(v){return v.trim()&&normPhone(v).length!==10?'Mobile number must be 10 digits.':'';}
    }).then(function(v){
      if(v===null)return;
      var ph=normPhone(v);
      return callUserAdmin({action:'set-phone',userId:u.id,phone:ph})
        .then(function(){fetchUsers();say(ph?'Mobile number saved.':'Mobile number removed.');});
    }).catch(function(e){oops(tf('Error: {e}',{e:e.message}));});
  }
  // A new password for someone who forgot theirs. Free: no SMS or email involved.
  function setUserPassword(u){
    askFor({title:tf('New password for {who}',{who:u.display_name||u.email}),body:'Tell them in person. It works at once.',
      label:'New password, at least 6 characters',type:'password',ok:'Set password',
      check:function(v){return v.length<6?'Password must be at least 6 characters.':'';}
    }).then(function(pw){
      if(pw===null)return;
      return callUserAdmin({action:'set-password',userId:u.id,password:pw}).then(function(){say('New password set.');});
    }).catch(function(e){oops(tf('Error: {e}',{e:e.message}));});
  }
  function toggleUserActive(id,current){
    callUserAdmin({action:'set-active',userId:id,active:!current})
      .then(function(){fetchUsers();}).catch(showErr);
  }
  function changeUserRole(id,newRole){
    callUserAdmin({action:'set-role',userId:id,role:newRole})
      .then(function(){fetchUsers();}).catch(showErr);
  }
  function deleteUser(id,email){
    ask({title:tf('Delete {who}?',{who:email}),body:'This removes the account for good. The same email can be used to make a new one.',danger:true,ok:'Delete account'})
      .then(function(yes){
        if(!yes)return;
        return callUserAdmin({action:'delete-user',userId:id}).then(function(){fetchUsers();say('Account deleted.');});
      }).catch(showErr);
  }
  function sendReset(email){
    supa.auth.resetPasswordForEmail(email)
      .then(function(){say(tf('Password reset email sent to {who}.',{who:email}));})
      .catch(function(e){oops(tf('Error: {e}',{e:e.message}));});
  }
  function logout(){
    var n=sync.unsent.length;
    (n?ask({title:'Sign out with unsent orders?',body:tf('{n} on this device not sent yet. They are kept here and go out when you next sign in on this device.',{n:plural(n,'order','orders')}),danger:true,ok:'Sign out'}):
      !online?ask({title:'Sign out without a connection?',body:'You cannot sign in again until the connection is back.',danger:true,ok:'Sign out'}):Promise.resolve(true))
      .then(function(yes){if(yes)signOutNow();});
  }
  function signOutNow(){
    signOut().then(function(){setTab('orders');setSelId(null);setBillId(null);});
  }

  // Resolve effective admin status BEFORE computing the visible orders list.
  // DB role (mh_users.role) takes precedence over the hardcoded GH_ADMINS list so
  // that ALL admins — seeded admins AND role-promoted admins — see every active
  // order, not just their own. (Without this ordering, a role-promoted admin would
  // fall through to the staff filter below because `admin` was still false here.)
  if(myUser&&myUser.role==='admin') admin=true;
  if(myUser&&myUser.role==='user') admin=false;

  // The dishes on the most settled bills of the last 60 days, for the first tab of the order
  // screen. Open orders do not count, so tapping cannot change the list. Until the history is
  // in, last time's list is used.
  var popular=React.useMemo(function(){
    if(!sync.whole){try{return JSON.parse(localStorage.getItem('gv-pop'))||[];}catch(e){return [];}}
    var n={},since=Date.now()-60*86400000;
    custs.forEach(function(c){if(c.status==='settled'&&new Date(c.date)>=since)(c.items||[]).forEach(function(i){n[i.id]=(n[i.id]||0)+(Number(i.qty)||0);});});
    return menu.map(function(m){return m.id;}).filter(function(id){return n[id];}).sort(function(a,b){return n[b]-n[a];}).slice(0,10);
  },[custs,menu,sync.whole]);
  useEffect(function(){if(sync.whole)try{localStorage.setItem('gv-pop',JSON.stringify(popular));}catch(e){}},[popular.join(),sync.whole]);

  // Desk keys: / jumps to search, N starts an order.
  useEffect(function(){
    function key(e){
      if(e.ctrlKey||e.metaKey||e.altKey||document.querySelector('dialog[open]')||/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName))return;
      if(e.key==='/'){var el=document.querySelector('.op-pick input[type=search]')||document.querySelector('.body [data-search]');if(el){e.preventDefault();el.focus();el.select();}}
      else if(e.key==='n'||e.key==='N'){e.preventDefault();setTab('new');}
    }
    window.addEventListener('keydown',key);
    return function(){window.removeEventListener('keydown',key);};
  },[]);

  useEffect(function(){
    if(!admin)return;
    fetchUsers();
    var iv=setInterval(function(){if(!document.hidden)fetchUsers();},30000);
    return function(){clearInterval(iv);};
  },[admin]);

  var active=admin
    ? custs.filter(function(c){return c.status==='active';})
    : custs.filter(function(c){return c.status==='active'&&c.added_by===user.email;});
  var settled=custs.filter(function(c){return c.status==='settled';});
  var todaySett=settled.filter(function(c){return c.settled_at&&new Date(c.settled_at).toDateString()===new Date().toDateString();});
  var todayRev=todaySett.reduce(function(s,c){return s+finalTotal(c);},0);
  var billCust=billId?custs.find(function(c){return c.id===billId;}):null;
  var displayName=initCap(
    (myUser&&myUser.display_name) ||
    (user.user_metadata&&user.user_metadata.display_name) ||
    user.email.split('@')[0]
  );
  // Four tabs for admins, two for staff. Customers and Manager live inside Settings.
  // admin = role-based (includes promoted admins) → Menu, Settings (Manager, Customers)
  // superAdmin = strictly GH_ADMINS seeded emails → also Settings (Staff, General)
  var superAdmin=isAdminEmail(user.email);
  var tabs=[['orders','Orders'],['history','History']];
  if(admin){tabs.push(['menu','Menu']);tabs.push(['settings','Settings']);}
  var sections=[['manager','Manager'],['customers','Customers']];
  if(superAdmin){sections.push(['users','Staff']);sections.push(['general','General']);}
  var inSettings=sections.some(function(s){return s[0]===tab;});
  // Settings reopens on the section last used.
  var lastSection=React.useRef('manager');
  if(inSettings)lastSection.current=tab;
  var navId=inSettings?'settings':tab==='new'?'orders':tab;
  function goNav(id){setTab(id==='settings'?lastSection.current:id);}

  return h('div',{className:'wrap'},
    !online&&h('div',{className:'note off',role:'alert'},
      ic('alert'),' '+t('No connection. Orders are kept here and sent later. Settling has to wait.')
        +(sync.unsent.length?' '+tf('Not sent yet: {n}.',{n:plural(sync.unsent.length,'order','orders')}):'')),
    idleWarn&&online&&h('div',{className:'note idle',role:'alert'},
      ic('clock'),' '+t('You will be signed out in 1 minute. Tap anywhere to stay signed in.')),
    h('div',{className:'shell'},
    h('div',{className:'hdr'},
      h('div',{className:'logo'},h('em',{translate:'no'},brandMark())),
      h('div',{className:'nav'},tabs.map(function(tb){
        return h('button',{key:tb[0],className:'nb'+(navId===tb[0]?' on':''),onClick:function(){goNav(tb[0]);}},
          h('span',{className:'nb-ic'},ic(NAV_ICON[tb[0]]||'receipt')),h('span',{className:'nb-tx'},t(tb[1])));
      })),
      h('div',{className:'hdr-side'},
        h('div',{className:'acct'},
          h('span',{className:'acct-dot',title:t(!online?'No connection':sync.ready?'Connected':'Connecting…'),
            style:{background:!online?'#ef4444':sync.ready?'#22c55e':'#d1d5db'}}),
          h('span',{className:'acct-name'},h('strong',{translate:'no'},displayName)),
          h('span',{className:admin?'badge-admin':'badge-user'},t(admin?'Admin':'Staff'))),
        h('div',{className:'side-tools'},
          h('span',{className:'side-tool'},h(TranslateToggle,null),h('span',{className:'side-lbl'},t('Language'))),
          h('span',{className:'side-tool'},
            h('button',{className:'theme-toggle',title:t('Appearance'),'aria-label':t('Appearance'),onClick:function(){setAppearOpen(true);}},ic('palette')),
            h('span',{className:'side-lbl'},t('Colours')))),
        h('button',{className:'side-signout','aria-label':t('Sign Out'),title:t('Sign Out'),onClick:logout},ic('power'),h('span',{className:'so-tx'},t('Sign Out')))
      )
    ),
    h('div',{className:'body'},
      appErr&&h('div',{className:'msg-err row bw',role:'alert'},h('span',null,appErr),ib('x','Close',function(){setAppErr('');})),
      !sync.whole&&['history','manager','customers'].indexOf(tab)!==-1&&h('div',{className:'msg-ok row',role:'status'},online&&h('span',{className:'spin'}),
        h('span',null,t(online?'Loading older bills…':'Older bills show here once there is a connection.'))),
      tab==='orders'  &&h(OrdersTab,  {active,popular,unsent:sync.unsent,online:online,ready:sync.ready,menu,cats,selId,setSelId,upsertItem,settle,delCust,setBillId,markKot,pullOrder,busyIds,menuErr,setDiscount,setAdjustment,updateCustomer,onNew:function(){setTab('new');}}),
      tab==='new'     &&h(NewTab,     {addCust,todayCnt:todayCount(custs),allCusts:custs,admin}),
      tab==='history' &&h(HistoryTab, {settled,todayRev,todaySett,cats,setBillId,delCust,admin,userEmail:user.email,users}),
      tab==='menu'    &&admin&&h(MenuTab,{cats,saveCats,menu,addMenuItem,updateMenuItem,deleteMenuItem,toggleMenuAvail,reorderItems}),
      admin&&inSettings&&h('div',{className:'seg set-seg'},sections.map(function(sc){
        return h('button',{key:sc[0],type:'button',className:'seg-b'+(tab===sc[0]?' on':''),'aria-current':tab===sc[0]?'page':null,onClick:function(){setTab(sc[0]);}},t(sc[1]));
      })),
      tab==='customers'&&admin&&h(CustomersTab,{custs}),
      tab==='manager' &&admin&&h(ManagerTab,{custs,cats,users}),
      (tab==='users'||tab==='general')&&superAdmin&&h(UsersTab,{view:tab,users,currentUid:user.id,currentEmail:user.email,superAdmin:superAdmin,addUser,toggleUserActive,changeUserRole,sendReset,deleteUser,setUserPhone,setUserPassword,sessionTimeout,saveSessionTimeout,upiId,upiQrText,saveUpiQr,backupDatabase,restoreFromBackup,driveInterval,saveDriveInterval,driveLast})
    )),
    // Phones and tablets. Outside .hdr: its frosted backdrop-filter would capture position:fixed.
    h(LiquidBar,{tabs:tabs,active:navId,onSelect:goNav,onSearch:focusSearch}),
    billCust&&h(BillModal,{cust:billCust,cats,upiId:upiId,upiQrText:upiQrText,onClose:function(){setBillId(null);},
      updateCustomer:updateCustomer,
      onSavePhone:function(ph){updateCustomer(billCust.id,{phone:ph});}
    }),
    appearOpen&&h(AppearanceModal,{onClose:function(){setAppearOpen(false);}})
  );
}

// ── BOTTOM TAB BAR (phones/tablets) ────────────────
// Thin React wrapper; the bar and its motion live in liquid-bar.js.
var BAR_ICON={orders:'receipt',history:'history',menu:'menu',settings:'settings'};
// The search orb jumps to the current page's own search field (inputs marked data-search).
function focusSearch(){
  var el=document.querySelector('.body [data-search]');
  if(!el)return;
  el.focus({preventScroll:true});
  window.scrollTo({top:0,behavior:'smooth'});
}
function LiquidBar(props){
  var host=React.useRef(null),bar=React.useRef(null),live=React.useRef(props);
  live.current=props;
  var ids=props.tabs.map(function(tb){return tb[0];});
  var active=Math.max(0,ids.indexOf(props.active));
  useEffect(function(){
    bar.current=createLiquidBar(host.current,{
      active:active,searchLabel:t('Search'),
      tabs:props.tabs.map(function(tb){return {label:t(tb[1]),icon:BAR_ICON[tb[0]]};}),
      onChange:function(i){live.current.onSelect(live.current.tabs[i][0]);},
      onSearch:function(){live.current.onSearch();}
    });
    return function(){bar.current.destroy();bar.current=null;};
  },[ids.join()]);
  useEffect(function(){bar.current.select(active,{silent:true});},[active]);
  // The orb only appears on pages that have a search field.
  useEffect(function(){if(bar.current)bar.current.setSearch(!!document.querySelector('.body [data-search]'));});
  return h('nav',{ref:host,'aria-label':t('Main menu')});
}

// ── ORDERS TAB ─────────────────────────────────────
var laidOut=false;
function OrdersTab(props){
  var active=props.active,menu=props.menu,cats=props.cats,selId=props.selId,setSelId=props.setSelId;
  var upsertItem=props.upsertItem,settle=props.settle,delCust=props.delCust,setBillId=props.setBillId,menuErr=props.menuErr||'',unsent=props.unsent;
  var _q=useState('');var q=_q[0];var setQ=_q[1];
  var onNew=props.onNew;
  var wide=useWide(1024);
  // The tables are laid out one after another once, when the app opens.
  var _boot=useState(!laidOut);var boot=_boot[0];
  useEffect(function(){
    if(!boot||!active.length)return;
    laidOut=true;
    var T=setTimeout(function(){_boot[1](false);},1200);
    return function(){clearTimeout(T);};
  },[boot,active.length>0]);
  var list=active.filter(function(c){return (c.name||'').toLowerCase().indexOf(q.toLowerCase())!==-1||(c.room||'').toLowerCase().indexOf(q.toLowerCase())!==-1;});
  var open=selId?active.find(function(c){return c.id===selId;}):null;
  // key=c.id → switching orders remounts the panel, resetting its local
  // discount/adjustment/reason inputs instead of carrying over stale values.
  function panel(c){return h(OrderPanel,{key:c.id,popular:props.popular,wide:wide,cust:c,menu,cats,upsertItem,settle,delCust,setBillId,markKot:props.markKot,pullOrder:props.pullOrder,online:props.online,busy:props.busyIds[c.id],setDiscount:props.setDiscount,setAdjustment:props.setAdjustment,updateCustomer:props.updateCustomer});}
  // On a phone the open table moves to the top, so its menu is not left below the fold.
  useEffect(function(){
    var el=!wide&&selId&&document.querySelector('.ccard.sel');
    if(el)el.scrollIntoView({block:'start',behavior:window.matchMedia('(prefers-reduced-motion:reduce)').matches?'auto':'smooth'});
  },[selId]);
  return h('div',null,
    menuErr&&h('div',{className:'msg-err'},menuErr),
    h('div',{className:'tools'},
      onNew&&h('button',{className:'btn btn-a',onClick:onNew},btn('plus','New order')),
      h('input',{'data-search':'',type:'search','aria-label':t('Search customer / room…'),placeholder:t('Search customer / room…'),value:q,onChange:function(e){setQ(e.target.value);}})),
    active.length===0?h('div',{className:'empty card'},!props.ready?h('span',{className:'spin'}):t('No open tables. Tap New order when guests sit down.')):
    h('div',{className:'floor'+(boot?' boot':'')},
      h('div',null,
        list.length===0&&h('div',{className:'empty'},t('No matches.')),
        list.map(function(c,i){
          var on=c.id===selId,n=itemCount(c),k=unitsNew(c);
          return h('div',{key:c.id,className:'ccard'+(on?' sel':''),style:boot?{'--i':Math.min(i,10)}:null},
            h('button',{type:'button',className:'tk',translate:'no','aria-expanded':on,onClick:function(){setSelId(on?null:c.id);}},
              h('span',{className:'tk-room'},c.room,k>0&&h('span',{className:'tk-new',title:tf('{n} new for the kitchen',{n:k})},ic('chef',16),tf('{n} new',{n:k}))),
              n?h('span',{className:'tk-amt'},inr(finalTotal(c))):h('span',{className:'tk-amt none'},t('No items yet')),
              h('span',{className:'tk-who'},c.name+(c.phone?', '+fmtPhone(c.phone):'')),
              unsent.indexOf(c.id)!==-1&&!props.online?h('span',{className:'tk-when wait'},t('Not sent yet')):h('span',{className:'tk-when'},(n?plural(n,'item','items')+', ':'')+shortWhen(c.date))),
            on&&!wide&&panel(c));
        })),
      wide&&h('div',{className:'floor-pane'+(open?'':' idle')},open?panel(open):h(FloorSummary,{active:active})))
  );
}
// How many units on this order the kitchen has not had.
function unitsNew(c){return kotNew(c).reduce(function(s,i){return s+i.qty;},0);}
// Beside the tables while none is open: what is owed, and what still has to go to the kitchen.
// Reading only. A button here would sit where the menu appears, and a double tap would add a dish.
function FloorSummary(props){
  var active=props.active;
  var waiting=active.map(function(c){return {c:c,items:kotNew(c)};}).filter(function(w){return w.items.length;});
  return h('div',{className:'fs'},
    h('div',{className:'fs-top'},
      h('div',null,
        h('div',{className:'ttl',style:{margin:0}},t('Open bills')),
        h('div',{className:'day-v'},inr(active.reduce(function(s,c){return s+finalTotal(c);},0))),
        h('div',{className:'day-s'},plural(active.length,'open table','open tables'))),
      h('div',{className:'fs-tip'},t('Pick a table to see its order.'),
        h('div',{className:'keys'},h('kbd',null,'/'),' '+t('Search'),h('kbd',null,'N'),' '+t('New order')))),
    waiting.length?h('section',null,
      h('div',{className:'ttl fs-h'},t('To send to the kitchen')),
      h('div',{className:'fs-list'},waiting.map(function(w){
        return h('div',{key:w.c.id,className:'fs-t',translate:'no'},
          h('b',null,w.c.room),
          h('ul',null,w.items.map(function(i){return h('li',{key:i.id},h('span',null,i.name),h('span',null,'×'+i.qty));})));
      }))):
      active.some(function(c){return itemCount(c);})&&h('div',{className:'fs-done'},ic('check'),h('span',null,t('Every item on these tables has gone to the kitchen.'))));
}

// A count that nods when it changes: up for one more, down for one less.
function Qty(props){
  var ref=React.useRef(null),was=React.useRef(props.n);
  useEffect(function(){
    var d=props.n-was.current;was.current=props.n;
    if(!d||!ref.current.animate||window.matchMedia('(prefers-reduced-motion:reduce)').matches)return;
    ref.current.animate([{transform:'translateY('+(d>0?'60%':'-60%')+')',opacity:0},{transform:'none',opacity:1}],{duration:180,easing:'cubic-bezier(.2,.9,.25,1)'});
  },[props.n]);
  return h('span',{ref:ref,className:'qty'},props.n);
}
var POPULAR='*popular';
function OrderPanel(props){
  var cust=props.cust,menu=props.menu,cats=props.cats,upsertItem=props.upsertItem;
  var settle=props.settle,delCust=props.delCust,setBillId=props.setBillId;
  var setDiscount=props.setDiscount,setAdjustment=props.setAdjustment;
  var updateCustomer=props.updateCustomer;
  // The list as it was when this order was opened: a dish must not move under a finger.
  var popIds=useState(props.popular||[])[0];
  var popular=popIds.map(function(id){return menu.find(function(m){return m.id===id&&m.available!==false;});}).filter(Boolean);
  if(popular.length<4)popular=null; // too few to be worth a tab
  var _cat=useState(popular?POPULAR:cats[0]||'');var cat=_cat[0];var setCat=_cat[1];
  var _q=useState('');var q=_q[0];var setQ=_q[1];
  // Only what is being typed lives here; otherwise the fields show the order itself, so a
  // change from another device is seen, and leaving a field untouched saves nothing.
  var _typed=useState({});var typed=_typed[0];
  function type(k,v){_typed[1](function(p){var n=Object.assign({},p);if(v===undefined)delete n[k];else n[k]=v;return n;});}
  var disc=typed.disc!==undefined?typed.disc:cust.discount_on&&cust.discount_pct?String(cust.discount_pct):'';
  var adj=typed.adj!==undefined?typed.adj:cust.adjustment_on&&cust.adjustment?String(cust.adjustment):'';
  var reason=typed.reason!==undefined?typed.reason:cust.reason||'';
  function saveTyped(k){
    if(typed[k]===undefined)return;
    if(k==='disc')setDiscount(cust.id,disc);
    else if(k==='adj')setAdjustment(cust.id,adj);
    else if(reason.trim()!==(cust.reason||''))updateCustomer(cust.id,{reason:reason.trim()});
    type(k);
  }
  // The order with the typed amounts in it. The total follows the typing, and nothing on the
  // screen moves when the field is left, so the next tap lands where it was aimed.
  var draft=Object.assign({},cust,{discount_on:pctOf(disc)>0,discount_pct:pctOf(disc),adjustment_on:adjOf(adj)!==0,adjustment:adjOf(adj)});
  var _kot=useState(false);var kotOpen=_kot[0];var setKotOpen=_kot[1];
  // A KOT carries only what the kitchen has not had. The whole order can be printed again,
  // for a lost ticket or a print that failed; that ticket says it is a repeat.
  var _kotAll=useState(false);var kotAll=_kotAll[0];var setKotAll=_kotAll[1];
  var kotFresh=kotNew(cust),kotAgain=kotStarted(cust);
  var kotCount=kotFresh.reduce(function(s,i){return s+i.qty;},0);
  var kotItems=kotAll?cust.items:kotFresh;
  // Another device may have printed since the last refresh, so ask before the first print and
  // keep asking while the window is open.
  var _kotOk=useState(false);var kotOk=_kotOk[0];var setKotOk=_kotOk[1];
  useEffect(function(){
    if(!kotOpen)return;
    var on=true,T=0;
    function ok(){if(on)setKotOk(true);}
    (function look(){props.pullOrder(cust.id).then(function(){ok();if(on)T=setTimeout(look,2000);});})();
    var late=setTimeout(ok,3000); // a slow line must not stop the kitchen
    return function(){on=false;clearTimeout(T);clearTimeout(late);};
  },[kotOpen]);
  function openKot(){
    if(!cust.items.length){oops('No items to send to kitchen.');return;}
    setKotAll(kotCount===0);setKotOk(false);setKotOpen(true);
  }
  var billRef=React.useRef(null),catsRef=React.useRef(null),listRef=React.useRef(null);
  var twoCol=useWide(1240);
  // One or the other: the bar over the menu, until Settle, Bill and KOT are on the screen and
  // clear of the bottom bar.
  var actsRef=React.useRef(null);
  var _acts=useState(!window.IntersectionObserver);var actsSeen=_acts[0];
  useEffect(function(){
    if(!window.IntersectionObserver)return;
    var io=new IntersectionObserver(function(e){_acts[1](e[e.length-1].isIntersecting);},{threshold:.98,rootMargin:props.wide?'0px':'0px 0px -72px 0px'});
    io.observe(actsRef.current);
    return function(){io.disconnect();};
  },[props.wide]);
  function pickCat(c,e){
    setCat(c);setQ('');
    if(props.wide)return;
    var row=catsRef.current,b=e.currentTarget;
    row.scrollTo({left:b.offsetLeft-(row.clientWidth-b.offsetWidth)/2,behavior:'smooth'});
    // Far down a long category: show the new one from its first dish.
    requestAnimationFrame(function(){
      var up=listRef.current?listRef.current.getBoundingClientRect().top-row.parentNode.getBoundingClientRect().bottom:0;
      if(up<0)window.scrollBy(0,up);
    });
  }
  // Reason is needed (enabled + mandatory) whenever a discount % or a non-zero adjustment is entered.
  // Derived from live input state so it toggles instantly as the user types.
  var reasonNeeded=(Number(disc)||0)>0||(Number(adj)||0)!==0;
  // Item filter: when a search query is present, search ALL categories (global);
  // when the box is empty, show only the selected category. Each result row shows
  // its own category chip (mi-pick markup) so cross-category hits are clear.
  var qq=q.trim().toLowerCase();
  var filtered=!qq&&cat===POPULAR&&popular?popular:menu.filter(function(m){
    if(m.available===false)return false;
    var matchesQ=qq?m.name.toLowerCase().indexOf(qq)!==-1:true;
    if(!matchesQ)return false;
    return qq?true:m.cat===cat;
  });
  var raw=rawTotal(draft);
  var dAmt=discountAmt(draft);
  var aAmt=adjustAmt(draft);
  var grand=finalTotal(draft);
  function printKOT(){
    if(!kotItems.length){oops('Nothing new since the last KOT.');return;}
    var tag=!kotAgain?'':kotAll?'REPEAT - WHOLE ORDER':'ADDED ITEMS ONLY';
    var css='*{box-sizing:border-box}body{font-family:"Courier New","Liberation Mono",Consolas,monospace;font-size:12pt;padding:3mm;max-width:74mm;margin:0 auto;-webkit-print-color-adjust:exact;print-color-adjust:exact;-webkit-text-size-adjust:none;text-size-adjust:none}h2{text-align:center;font-size:17px;margin:0 0 2px}.sub{text-align:center;font-size:11px;color:#444;margin-bottom:8px;border-bottom:1px dashed #999;padding-bottom:6px}.inf{font-size:12px;margin-bottom:2px}.it{display:flex;justify-content:space-between;font-size:15px;font-weight:bold;padding:5px 0;border-bottom:1px dotted #ccc}.q{min-width:36px;text-align:right}.tm{font-size:9px;color:#777;font-weight:normal}.foot{text-align:center;font-size:10px;color:#777;margin-top:10px}.tag{text-align:center;font-size:14px;font-weight:bold;border:2px solid #000;padding:3px;margin-bottom:6px}';
    var rows=kotItems.map(function(i){
      var tms=itemTimes(i);
      var tStr=tms.length?'<br/><span class="tm">'+escHtml(tms.map(timeOf).join(' · '))+'</span>':'';
      return'<div class="it"><span>'+escHtml(i.name)+tStr+'</span><span class="q">x'+(Number(i.qty)||0)+'</span></div>';
    }).join('');
    var bodyHtml='<h2>KITCHEN ORDER</h2><div class="sub">Gavthan — KOT</div>'+(tag?'<div class="tag">'+tag+'</div>':'')+'<div class="inf"><b>'+escHtml(cust.name)+'</b> &nbsp; Room/Table: <b>'+escHtml(cust.room)+'</b></div><div class="inf">'+escHtml(dateOf(cust.date))+' &nbsp; '+escHtml(timeStr())+'</div><hr/>'+rows+'<div class="foot">--- Prepare above items ---</div>';
    var title='KOT_'+(cust.name||'').replace(/[^a-zA-Z0-9]/g,'');
    var fullCss='@page{size:80mm auto;margin:3mm}'+css;
    if(printInNewWindow(title,fullCss,bodyHtml)===false)return;
    if(kotCount)props.markKot(cust.id,kotSent(cust));
    say('Marked as sent to the kitchen. If it did not print, open KOT and pick Whole order.',{ms:6000});
  }
  return h('div',{className:'op','aria-busy':!!props.busy,inert:props.busy?'':undefined},
    props.wide&&h('div',{className:'op-head',translate:'no'},h('h2',null,cust.room),h('span',null,cust.name+(cust.phone?', '+fmtPhone(cust.phone):''))),
    h('section',{className:'op-pick','aria-label':t('Add items')},
      h('input',{type:'search','aria-label':t('Search menu…'),placeholder:t('Search menu…'),value:q,onChange:function(e){setQ(e.target.value);},enterKeyHint:'done',
        // Enter adds the first dish found, ready for the next name.
        onKeyDown:function(e){if(e.key==='Enter'&&qq&&filtered[0]){e.preventDefault();upsertItem(cust.id,filtered[0].id,1);e.target.select();}}}),
      h('div',{className:'cats-bar'},h('div',{className:'cats',ref:catsRef},popular&&h('button',{type:'button',className:!qq&&cat===POPULAR?'on':'','aria-pressed':!qq&&cat===POPULAR,onClick:function(e){pickCat(POPULAR,e);}},ic('trending',16),t('Often ordered')),cats.map(function(c){var on=!qq&&cat===c;return h('button',{key:c,type:'button',className:on?'on':'','aria-pressed':on,onClick:function(e){pickCat(c,e);},translate:'no'},catIcon(c,16),c);}))),
      filtered.length===0?h('div',{className:'empty'},t('No items.')):
      h('div',{ref:listRef},filtered.map(function(mi){
        var inO=cust.items.find(function(i){return i.id===mi.id;});
        return h('div',{key:mi.id,className:'mi-pick'+(inO?' in':''),onClick:function(){upsertItem(cust.id,mi.id,1);}},
          (qq||cat===POPULAR)&&h(Chip,{cat:mi.cat}),
          h('span',{className:'mi-name',translate:'no'},mi.name),
          h('span',{className:'mi-price'},inr(mi.price)),
          inO&&h('button',{type:'button',className:'qb','aria-label':t('Remove one')+': '+mi.name,onClick:function(e){e.stopPropagation();upsertItem(cust.id,mi.id,-1);}},'−'),
          inO&&h(Qty,{n:inO.qty}),
          h('button',{type:'button',className:'qb qb-add','aria-label':t('Add one')+': '+mi.name,onClick:function(e){e.stopPropagation();upsertItem(cust.id,mi.id,1);}},'+')
        );
      })),
      // One column: the running total and the kitchen ticket stay in reach while the menu scrolls.
      !twoCol&&cust.items.length>0&&h('div',{className:'op-peek-at'},h('div',{className:'op-peek'+(actsSeen?' off':'')},
        h('button',{type:'button',className:'op-peek-go','aria-label':t('See order')+', '+plural(itemCount(cust),'item','items')+', '+inr(grand),onClick:function(){
          billRef.current.scrollIntoView({block:'start',behavior:window.matchMedia('(prefers-reduced-motion:reduce)').matches?'auto':'smooth'});}},
          h('span',null,plural(itemCount(cust),'item','items')),h('b',null,inr(grand)),ic('caret',16)),
        kotCount>0&&h('button',{type:'button',className:'op-peek-kot',onClick:openKot},ic('chef',18),h('span',null,'KOT, '+tf('{n} new',{n:kotCount})))))
    ),
    h('section',{ref:billRef,className:'op-bill','aria-label':t('Current order')},
      h('div',{className:'slip'},h('div',{className:'cur-order'},
        h('div',{className:'ttl',style:{margin:0}},t('Current order')),
        cust.items.length===0?h('div',{className:'muted',style:{padding:'12px 0'}},t(props.wide?'Tap an item to start this order.':'Tap an item above to start this order.')):
        cust.items.map(function(it){
          var tms=itemTimes(it);
          return h('div',{key:it.id,className:'li'},
            h('div',{className:'ord',translate:'no'},
              h('div',{className:'ord-n'},it.name),
              tms.length>0&&h('div',{className:'ord-t'},
                tms.length<=3
                  ? tms.map(timeOf).join(', ')
                  : timeOf(tms[0])+' to '+timeOf(tms[tms.length-1])+' ('+tms.length+'×)')
            ),
            h('button',{type:'button',className:'qb','aria-label':t('Remove one')+': '+it.name,onClick:function(){upsertItem(cust.id,it.id,-1);}},'−'),
            h(Qty,{n:it.qty}),
            h('button',{type:'button',className:'qb','aria-label':t('Add one')+': '+it.name,onClick:function(){upsertItem(cust.id,it.id,1);}},'+'),
            h('span',{className:'ord-a'},inr(it.price*it.qty))
          );
        }),
        // Working breakdown (staff screen only)
        cust.items.length>0&&grand!==raw&&h('div',{className:'sum',style:{paddingTop:8}},h('span',null,t('Subtotal')),h('span',null,inr(raw))),
        cust.items.length>0&&dAmt>0&&h('div',{className:'sum off'},h('span',null,t('Discount')+' ('+draft.discount_pct+'%)'),h('span',null,'−'+inr(dAmt))),
        cust.items.length>0&&aAmt!==0&&h('div',{className:'sum '+(aAmt<0?'off':'add')},h('span',null,t('Adjustment')),h('span',null,(aAmt>0?'+':'−')+inr(Math.abs(aAmt)))),
        cust.items.length>0&&h('div',{className:'sum tot'},h('span',null,t('Total')),h('span',null,inr(grand)))
      )),
      // Discount % and Adjustment are value-driven (no checkbox). Any non-zero value applies.
      h('div',{className:'op-adj'},
        h('label',null,h('span',{className:'lbl'},t('Discount')+' %'),
          h('input',{type:'number',inputMode:'decimal',value:disc,placeholder:'0',min:0,max:100,
            onChange:function(e){type('disc',e.target.value);},
            onBlur:function(){saveTyped('disc');},
            onKeyDown:function(e){if(e.key==='Enter')saveTyped('disc');}})),
        h('label',null,h('span',{className:'lbl'},t('Adjustment')+' ₹'),
          h('input',{type:'number',value:adj,placeholder:'0',
            onChange:function(e){type('adj',e.target.value);},
            onBlur:function(){saveTyped('adj');},
            onKeyDown:function(e){if(e.key==='Enter')saveTyped('adj');}}))
      ),
      h('div',{className:'hint'},t('Adjustment: 50 adds ₹50 to the bill, -50 takes ₹50 off.')),
      // Reason: mandatory when a discount/adjustment value is entered, hidden when there is none.
      (reasonNeeded||reason)&&h('label',{className:'op-why'},
        h('span',{className:'lbl'},t('Reason')+' ',reasonNeeded&&!reason.trim()&&h('span',{className:'need'},t('Required'))),
        h('input',{value:reason,disabled:!reasonNeeded,placeholder:t('Why is the bill changed?'),
          onChange:function(e){type('reason',e.target.value);},
          onBlur:function(){saveTyped('reason');},
          onKeyDown:function(e){if(e.key==='Enter')saveTyped('reason');}})),
      h('div',{className:'op-acts'+(!twoCol&&cust.items.length>0&&!actsSeen?' off':''),ref:actsRef},
        h('button',{type:'button',className:'btn btn-g settle',disabled:!!props.busy,onClick:function(){settle(cust.id);}},props.busy?h('span',{className:'spin'}):ic('check'),h('span',{role:props.busy?'status':null},props.busy?t(props.busy==='delete'?'Deleting…':'Settling…'):t('Settle')+(cust.items.length?' '+inr(grand):''))),
        h('button',{type:'button',className:'btn',onClick:function(){setBillId(cust.id);}},btn('receipt','Bill')),
        h('button',{type:'button',className:'btn',translate:'no',onClick:openKot},btn('chef','KOT'),kotCount>0&&h('span',{className:'kot-new'},tf('{n} new',{n:kotCount}))),
        ib('trash','Delete',function(){delCust(cust.id);},'del')
      )
    ),
    // KOT confirmation modal (mirrors the Bill button's modal workflow): preview
    // the kitchen ticket, then Print or Cancel — no direct-to-printer send.
    kotOpen&&h(Modal,{onClose:function(){setKotOpen(false);},label:t('Kitchen Order (KOT)'),style:{maxWidth:400}},
        h('div',{className:'mhdr'},
          h('span',{className:'mhdr-t'},t('Kitchen Order (KOT)')),
          ib('x','Close',function(){setKotOpen(false);})
        ),
        h('div',{className:'mbody'},
          kotAgain&&(kotCount>0||!kotAll)&&h('div',{className:'seg kot-seg'},[[false,'New items'],[true,'Whole order']].map(function(o){
            return h('button',{key:o[1],type:'button',className:'seg-b'+(kotAll===o[0]?' on':''),'aria-pressed':kotAll===o[0],onClick:function(){setKotAll(o[0]);}},t(o[1]));
          })),
          kotCount===0&&h('div',{className:'hint'},t(kotAll?'Nothing new since the last KOT.':'Another device has just printed these items.')+(kotAll?' '+t('Printing sends the whole order again, marked as a repeat.'):'')),
          kotCount>0&&!props.online&&h('div',{className:'hint'},t('No connection, so another device may already have printed these. Ask before you print.')),
          // Actual kitchen-ticket preview (item names + every add-time + count) —
          // the real KOT content, not a copy of the order panel. translate:'no' keeps
          // it exactly as entered (names + the ticket format) like the printed KOT.
          h('div',{className:'slip'},h('div',{className:'cur-order',translate:'no'},
            h('div',{className:'kot-room'},cust.room||'—'),
            h('div',null,cust.name||'—'),
            h('div',{className:'kot-when muted'},dateOf(cust.date)+', '+timeStr()),
            kotItems.map(function(it){
              var tms=itemTimes(it);
              return h('div',{key:it.id,className:'kot-li'},
                h('div',{className:'kot-n'},
                  h('span',null,it.name),
                  h('span',{style:{flexShrink:0}},'×'+(Number(it.qty)||0))
                ),
                tms.length>0&&h('div',{className:'ord-t'},tms.map(timeOf).join(', '))
              );
            })
          )),
          h('div',{className:'two'},
            h('button',{className:'btn',onClick:function(){setKotOpen(false);}},t('Cancel')),
            h('button',{className:'btn btn-a',disabled:!kotOk||!kotItems.length,onClick:function(){setKotOpen(false);printKOT();}},kotOk?btn('printer',kotAll&&kotAgain?'Print again':'Print'):[h('span',{key:'s',className:'spin'}),h('span',{key:'t'},t('Checking…'))])
          )
        )
    )
  );
}

// ── NEW CUSTOMER TAB ───────────────────────────────
function NewTab(props){
  var addCust=props.addCust,todayCnt=props.todayCnt,allCusts=props.allCusts||[];
  var admin=props.admin;
  var _name=useState('Cust '+(todayCnt+1));var name=_name[0];var setName=_name[1];
  var _room=useState('');var room=_room[0];var setRoom=_room[1];
  var _phone=useState('');var phone=_phone[0];var setPhone=_phone[1];
  var _msg=useState('');var msg=_msg[0];var _good=useState(false);var good=_good[0];
  function setMsg(s,ok){_msg[1](s);_good[1](!!ok);}
  var wide=useWide(1024);
  var _busy=useState(false);var busy=_busy[0];var setBusy=_busy[1];
  var _search=useState('');var search=_search[0];var setSearch=_search[1];
  // Bill date — default today, allow up to 15 days back
  function ymd(d){return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');} // LOCAL date (toISOString is UTC → wrong before 05:30 IST)
  var todayYMD=ymd(new Date());
  var minYMD=ymd(new Date(Date.now()-15*86400000));
  var _date=useState(todayYMD);var billDate=_date[0];var setBillDate=_date[1];
  useEffect(function(){setName(function(p){return /^(Cust \d+)?$/.test(p)?'Cust '+(todayCnt+1):p;});},[todayCnt]);

  // Deduplicate past customers by name+phone
  var pastCustomers=[];var seen={};
  allCusts.forEach(function(c){
    var k=(c.name||'').toLowerCase()+'|'+(c.phone||'');
    if(!seen[k]&&c.name&&c.name.indexOf('Cust ')!==0){seen[k]=true;pastCustomers.push(c);}
  });
  var matches=search.trim().length>=2?pastCustomers.filter(function(c){
    var q=search.toLowerCase();
    return (c.name||'').toLowerCase().indexOf(q)!==-1||(c.phone||'').indexOf(q)!==-1;
  }).slice(0,5):[];

  function pickCustomer(c){
    setName(c.name);setPhone(c.phone||'');setSearch('');
    setMsg(t('Name and phone filled in. Now the room or table.'),true);
    setTimeout(function(){setMsg('');},3000);
  }

  function pickFromContacts(){
    if(!navigator.contacts||!navigator.contacts.select){
      oops('Contact picker not supported on this device. Use Chrome on Android for this feature, or enter the number manually.');
      return;
    }
    navigator.contacts.select(['name','tel'],{multiple:false}).then(function(cs){
      if(!cs||cs.length===0)return;
      var c=cs[0];
      var tel=c.tel&&c.tel[0]&&c.tel[0].replace(/\D/g,'');
      if(tel){setPhone(tel.slice(-10));}
      if(c.name&&c.name[0]&&(name.indexOf('Cust ')===0)){setName(c.name[0]);}
    }).catch(function(e){oops(tf('Error: {e}',{e:e.message}));});
  }

  function submit(){
    if(busy)return; // guard against double-submit creating duplicate customers
    if(!name.trim()||!room.trim()){setMsg(t('Fill in the name and the room or table.'));return;}
    var ph=normPhone(phone);
    if(ph && ph.length!==10){
      setMsg(t('The phone number needs 10 digits. You can also leave it empty.'));return;
    }
    // Validate the bill date is within the allowed window (admin only — staff is locked)
    if(admin&&billDate!==todayYMD){
      if(billDate<minYMD||billDate>todayYMD){
        setMsg(tf('Pick a bill date from {a} to {b}.',{a:minYMD,b:todayYMD}));
        setBillDate(todayYMD);return;
      }
    }
    // Build ISO date: staff always use now(); admin may backdate within window
    var dateISO;
    if(!admin||billDate===todayYMD){
      dateISO=new Date().toISOString();
    } else {
      var now=new Date();
      var parts=billDate.split('-');
      var d=new Date(Number(parts[0]),Number(parts[1])-1,Number(parts[2]),
        now.getHours(),now.getMinutes(),now.getSeconds());
      dateISO=d.toISOString();
    }
    setBusy(true);setMsg('');
    Promise.resolve(addCust(name.trim(),room.trim(),ph,dateISO))
      .then(function(){
        setRoom('');setPhone('');setBillDate(todayYMD);setMsg(t('Order started.'),true);
        setTimeout(function(){setMsg('');},3000);
      },function(){
        setMsg(t('Could not save. Check the connection and try again.'));
      })
      .then(function(){setBusy(false);},function(){setBusy(false);});
  }

  var hasContacts=!!(navigator.contacts&&navigator.contacts.select);

  // Phones: the search first, because it fills the form. Computers: the form, with the search beside it.
  var again=pastCustomers.length>0&&h('div',{key:'again',className:'card'},
      h('div',{className:'ttl'},t('Been here before?')),
      h('div',{className:'hint'},t('Search by name or phone to fill the form.')),
      h('input',{'data-search':'',type:'search',placeholder:t('Name or phone'),'aria-label':t('Name or phone'),value:search,onChange:function(e){setSearch(e.target.value);}}),
      matches.length>0&&h('div',{style:{marginTop:8}},
        matches.map(function(c){
          return h('button',{key:c.id,type:'button',className:'past',onClick:function(){pickCustomer(c);}},
            h('b',null,c.name),
            h('span',null,(c.phone?fmtPhone(c.phone)+', ':'')+tf('last here {when}',{when:fmtDT(c.date)}))
          );
        })
      ),
      search.length>=2&&matches.length===0&&h('div',{className:'hint'},t('No matches.'))
    );
  var form=h('div',{key:'form',className:'card'},
      h('div',{className:'ttl'},t('New order')),
      h('div',{className:'hint'},t("Today's customers")+': '+todayCnt),
      h('div',{className:'form-two'},
        h('div',{className:'fld'},
          h('span',{className:'lbl'},t('Name')),
          h('input',{value:name,onChange:function(e){setName(e.target.value);},'aria-label':t('Name'),placeholder:t('Customer name'),onKeyDown:function(e){if(e.key==='Enter')submit();}})
        ),
        h('div',{className:'fld'},
          h('span',{className:'lbl'},t('Room or table')),
          h('input',{value:room,onChange:function(e){setRoom(e.target.value);},'aria-label':t('Room or table'),placeholder:t('Room 5 or Table 3'),onKeyDown:function(e){if(e.key==='Enter')submit();}})
        ),
        h('div',{className:'fld'},
          h('span',{className:'lbl'},t('Phone (optional)')),
          h('div',{className:'row',style:{gap:4}},
            h('input',{value:phone,onChange:function(e){setPhone(e.target.value);},'aria-label':t('Phone'),type:'tel',placeholder:t('10 digits'),onKeyDown:function(e){if(e.key==='Enter')submit();},style:{flex:1}}),
            hasContacts&&ib('smartphone','Pick from phone contacts',pickFromContacts)
          ),
          !hasContacts&&h('div',{className:'hint'},t('Chrome on Android can fill this from your contacts.'))
        ),
        h('div',{className:'fld'},
          h('span',{className:'lbl'},t('Bill date')),
          admin
            ? h('div',null,
                h('input',{type:'date',value:billDate,min:minYMD,max:todayYMD,
                  onChange:function(e){
                    var v=e.target.value||todayYMD;
                    // Hard-clamp — browsers' native min/max are advisory; typed/pasted dates can escape them
                    if(v>todayYMD) v=todayYMD;
                    else if(v<minYMD){setMsg(t('A bill can be dated back 15 days at most.'));v=minYMD;setTimeout(function(){setMsg('');},3000);}
                    setBillDate(v);
                  }}),
                billDate!==todayYMD&&h('div',{className:'say bad'},tf('This bill will be dated {d}.',{d:billDate}))
              )
            : h('div',null,
                h('input',{type:'date',value:todayYMD,disabled:true}),
                h('div',{className:'hint'},t('Only an admin can change the bill date.'))
              )
        )
      ),
      h('button',{className:'btn btn-a',style:{width:'100%'},onClick:submit,disabled:busy},busy&&h('span',{className:'spin'}),t('Start order')),
      msg&&h('div',{className:'say '+(good?'ok':'bad'),role:'status'},msg)
    );
  return h('div',null,h('div',{className:'form-col'},wide?[form,again]:[again,form]));
}

// ── HISTORY TAB ────────────────────────────────────
function Pager(props){
  var page=props.page,total=props.total,go=props.go,nums=[];
  var shown=Math.min(7,total),start=Math.max(0,Math.min(page-3,total-shown));
  for(var p=start;p<start+shown;p++)nums.push(p);
  return h('nav',{className:'pager','aria-label':t('Pages')},
    h('button',{className:'btn xs',onClick:function(){go(Math.max(0,page-1));},disabled:page<=0},btn('left','Prev')),
    // Page numbers stay on ONE row; overflow scrolls horizontally instead of wrapping.
    h('div',{className:'pager-n'},nums.map(function(p){
      return h('button',{key:p,className:'btn xs'+(p===page?' on':''),'aria-current':p===page?'page':null,onClick:function(){go(p);}},p+1);
    })),
    h('button',{className:'btn xs',onClick:function(){go(Math.min(total-1,page+1));},disabled:page>=total-1},btnR('Next','right')));
}
// One settled bill. `by` is the staff name; `onDel` is admin-only.
function billRow(c,by,onBill,onDel){
  var items=c.items||[];
  return h('div',{key:c.id,className:'led'},
    h('div',{className:'led-who',translate:'no'},c.name+' ',h('span',null,c.room)),
    h('div',{className:'led-ref'},
      c.bill_no&&h('span',null,fmtBill(c.bill_no)),
      c.settled_at&&h('span',null,timeOf(billDateTime(c))),
      by&&h('span',{translate:'no'},by)),
    h('div',{className:'led-what',translate:'no'},
      items.slice(0,3).map(function(i){return i.name+' ×'+i.qty;}).join(', ')+(items.length>3?' +'+(items.length-3):''),
      (c.discount_on||c.adjustment_on)&&c.reason&&h('span',{className:'why'},t('Reason')+': '+c.reason)),
    h('div',{className:'led-amt'},inr(finalTotal(c))),
    h('div',{className:'led-act'},ib('receipt','Bill',onBill),onDel&&ib('trash','Delete',onDel,'del')));
}

function HistoryTab(props){
  var settled=props.settled,todayRev=props.todayRev,todaySett=props.todaySett;
  var cats=props.cats,setBillId=props.setBillId,delCust=props.delCust;
  var admin=props.admin,userEmail=props.userEmail,users=props.users||[];

  // Hooks must run unconditionally, BEFORE the non-admin early return — otherwise the
  // hook count changes when `admin` flips (role resolves ~1s after login) and React
  // crashes the whole app with "rendered more hooks than during the previous render".
  var now=new Date();
  var _mode=useState('date');var filterMode=_mode[0];var setFilterMode=_mode[1];
  var _sn=useState('');var searchName=_sn[0];var setSearchName=_sn[1];
  var _sf=useState('');var dateFrom=_sf[0];var setDateFrom=_sf[1];
  var _st=useState('');var dateTo=_st[0];var setDateTo=_st[1];
  var _sm=useState(String(now.getMonth()+1).padStart(2,'0'));var selMonth=_sm[0];var setSelMonth=_sm[1];
  var _sy=useState(String(now.getFullYear()));var selYear=_sy[0];var setSelYear=_sy[1];
  var _ss=useState('all');var selStaff=_ss[0];var setSelStaff=_ss[1];
  var _page=useState(0);var page=_page[0];var setPage=_page[1];
  var PAGE_SIZE=10;
  useEffect(function(){setPage(0);},[searchName,dateFrom,dateTo,selMonth,selYear,selStaff,filterMode]);

  if(!admin){
    var todayStr2=new Date().toDateString();
    var mine=settled.filter(function(c){return c.added_by===userEmail&&c.settled_at&&new Date(c.settled_at).toDateString()===todayStr2;})
      .sort(function(a,b){return new Date(b.settled_at)-new Date(a.settled_at);});
    var myRev=mine.reduce(function(s,c){return s+finalTotal(c);},0);
    return h('div',null,
      h('div',{className:'metrics'},
        h('div',null,h('div',{className:'ml'},t('My Revenue Today')),h('div',{className:'mv'},inr(myRev))),
        h('div',null,h('div',{className:'ml'},t('My Bills Today')),h('div',{className:'mv'},mine.length)),
        h('div',null,h('div',{className:'ml'},t('Date')),h('div',{className:'mv sm'},todayStr()))
      ),
      h('div',{className:'card'},
        h('div',{className:'ttl'},t('My bills today')),
        mine.length===0?h('div',{className:'empty'},t('Bills you settle today are listed here.')):
        mine.map(function(c){return billRow(c,'',function(){setBillId(c.id);});})
      )
    );
  }

  var staffList=users.filter(function(u){return u.active!==false;});
  var shown=settled.filter(function(c){
    if(selStaff!=='all'&&(c.added_by||'')!==selStaff)return false;
    if(searchName){var n=searchName.toLowerCase();if((c.name||'').toLowerCase().indexOf(n)===-1&&(c.room||'').toLowerCase().indexOf(n)===-1)return false;}
    // Bucket by settled_at (the canonical bill date) so History ties out exactly
    // to the Manager dashboard, which uses settled_at||date. Fall back to date
    // for legacy bills with no settled_at.
    var dt=c.settled_at?new Date(c.settled_at):(c.date?new Date(c.date):null);
    if(!dt)return true;
    if(filterMode==='date'){if(dateFrom&&dt<new Date(dateFrom+'T00:00:00'))return false;if(dateTo&&dt>new Date(dateTo+'T23:59:59'))return false;}
    else if(filterMode==='month'){if(String(dt.getMonth()+1).padStart(2,'0')!==selMonth)return false;if(String(dt.getFullYear())!==selYear)return false;}
    else if(filterMode==='year'){if(String(dt.getFullYear())!==selYear)return false;}
    return true;
  }).sort(function(a,b){return new Date(b.settled_at||b.date)-new Date(a.settled_at||a.date);});
  var shownRev=shown.reduce(function(s,c){return s+finalTotal(c);},0);
  var totalPages=Math.max(1,Math.ceil(shown.length/PAGE_SIZE));
  var safePage=Math.min(page,totalPages-1);
  var pageItems=shown.slice(safePage*PAGE_SIZE,(safePage+1)*PAGE_SIZE);
  // A day's heading counts every bill of that day that matches the filters, on this page or not.
  function dayKey(c){var d=billDateTime(c);return d?new Date(d).toDateString():'';}
  var dayTot={};shown.forEach(function(c){var k=dayKey(c),d=dayTot[k]||(dayTot[k]={n:0,rev:0});d.n++;d.rev+=finalTotal(c);});

  function exportCSV(){lib.xlsx().then(writeSheet).catch(libFail);}
  function writeSheet(XLSX){
    // ── 1) Build filter-parameters block (top-left of the sheet) ──
    var modeLabel='All time';
    if(filterMode==='month') modeLabel='Month: '+monthNames[Number(selMonth)-1]+' '+selYear;
    else if(filterMode==='year') modeLabel='Year: '+selYear;
    else if(dateFrom||dateTo) modeLabel='Date range: '+(dateFrom||'…')+' to '+(dateTo||'…');
    var staffLabel=(selStaff==='all')?'All staff':selStaff;
    var nameFilter=searchName||'(none)';
    var generatedAt=new Date().toLocaleString('en-IN');

    var aoa=[]; // array of arrays, becomes the sheet
    aoa.push(['Gavthan — Sales Report']);
    aoa.push([]);
    aoa.push(['Generated:', generatedAt]);
    aoa.push(['Filter — period:', modeLabel]);
    aoa.push(['Filter — staff:', staffLabel]);
    aoa.push(['Filter — customer/room search:', nameFilter]);
    aoa.push(['Bills in report:', shown.length]);
    aoa.push(['Revenue total:', shownRev]);
    aoa.push([]); // spacer
    var headerRowIdx=aoa.length;
    aoa.push(['Bill No','Settled At','Customer','Room/Table','Phone','Item','Qty','Rate','Item Amt','Bill Subtotal','Discount %','Discount Amt','Adjustment','Reason','Bill Total','Staff']);

    // ── 2) Body rows: one row per ITEM (so qty/rate are real cells) ──
    var grandQty=0, grandAmt=0;
    shown.forEach(function(c){
      var sub=rawTotal(c), dA=discountAmt(c), aA=adjustAmt(c), tot=finalTotal(c);
      var items=(c.items||[]);
      if(items.length===0){
        // Bill with no items still appears once
        aoa.push([
          c.bill_no?fmtBill(c.bill_no):'', c.settled_at||c.date||'', c.name||'', c.room||'', c.phone||'',
          '(no items)','','','', sub,
          c.discount_on?(Number(c.discount_pct)||0):'', dA||'',
          c.adjustment_on?aA:'', (c.discount_on||c.adjustment_on)?(c.reason||''):'',
          tot, c.added_by||''
        ]);
      } else {
        items.forEach(function(it,idx){
          var q=Number(it.qty)||0, r=Number(it.price)||0, amt=q*r;
          grandQty+=q; grandAmt+=amt;
          aoa.push([
            idx===0?(c.bill_no?fmtBill(c.bill_no):''):'',
            idx===0?(c.settled_at||c.date||''):'',
            idx===0?(c.name||''):'',
            idx===0?(c.room||''):'',
            idx===0?(c.phone||''):'',
            it.name||'', q, r, amt,
            idx===0?sub:'',
            idx===0?(c.discount_on?(Number(c.discount_pct)||0):''):'',
            idx===0?(dA||''):'',
            idx===0?(c.adjustment_on?aA:''):'',
            idx===0?((c.discount_on||c.adjustment_on)?(c.reason||''):''):'',
            idx===0?tot:'',
            idx===0?(c.added_by||''):''
          ]);
        });
      }
    });

    // ── 3) Totals row at the bottom ──
    aoa.push([]);
    aoa.push(['TOTAL','','','','','', grandQty,'', grandAmt,'','','','','', shownRev,'']);

    // ── 4) Build worksheet with styles + column widths ──
    var ws=XLSX.utils.aoa_to_sheet(aoa);
    // Column widths
    ws['!cols']=[
      {wch:11},{wch:18},{wch:18},{wch:10},{wch:13},{wch:24},{wch:6},{wch:8},{wch:10},
      {wch:11},{wch:10},{wch:11},{wch:11},{wch:22},{wch:10},{wch:24}
    ];
    // Merge title cell across the header columns
    if(!ws['!merges']) ws['!merges']=[];
    ws['!merges'].push({s:{r:0,c:0},e:{r:0,c:15}}); // title row spans all cols

    // ── 5) Workbook ──
    var wb=XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb,ws,'Sales Report');

    var fname='gavthan-sales-'+new Date().toISOString().slice(0,10)+'.xlsx';
    XLSX.writeFile(wb,fname);
  }
  var months=['01','02','03','04','05','06','07','08','09','10','11','12'];
  var monthNames=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  var years=[];for(var y=now.getFullYear();y>=now.getFullYear()-4;y--)years.push(String(y));
  var hasFilter=searchName||dateFrom||dateTo||selStaff!=='all'||(filterMode==='month')||(filterMode==='year');

  // Revenue totals and the daily closing summary live in the Manager tab; History
  // stays focused on browsing/searching past bills (no duplicated figures here).
  return h('div',null,
    h('div',{className:'card'},
      h('div',{className:'row bw',style:{marginBottom:12,minHeight:40}},
        h('div',{className:'ttl',style:{margin:0}},t('Billing History')),
        h('div',{className:'row'},
          hasFilter&&h('button',{className:'btn xs',onClick:function(){setSearchName('');setDateFrom('');setDateTo('');setSelStaff('all');setFilterMode('date');}},btn('x','Clear')),
          shown.length>0&&h('button',{className:'btn xs',onClick:exportCSV,title:t('Export Excel')},btn('download','Export Excel'))
        )
      ),
      h('div',{className:'filters'},
        h('div',{className:'seg'},['date','month','year'].map(function(m){
          return h('button',{key:m,type:'button',className:'seg-b'+(filterMode===m?' on':''),'aria-pressed':filterMode===m,onClick:function(){setFilterMode(m);}},t({date:'By Date',month:'By Month',year:'By Year'}[m]));
        })),
        h('div',{className:'span'},
          filterMode==='date'&&h('input',{type:'date','aria-label':t('From date'),value:dateFrom,onChange:function(e){setDateFrom(e.target.value);}}),
          filterMode==='date'&&h('span',{className:'muted'},t('to')),
          filterMode==='date'&&h('input',{type:'date','aria-label':t('To date'),value:dateTo,onChange:function(e){setDateTo(e.target.value);}}),
          filterMode==='month'&&h('select',{value:selMonth,'aria-label':t('Month'),onChange:function(e){setSelMonth(e.target.value);}},
            months.map(function(m,i){return h('option',{key:m,value:m},monthNames[i]);})),
          filterMode!=='date'&&h('select',{value:selYear,'aria-label':t('Year'),onChange:function(e){setSelYear(e.target.value);}},
            years.map(function(y){return h('option',{key:y,value:y},y);}))),
        h('input',{'data-search':'',type:'search','aria-label':t('Search customer / room…'),placeholder:t('Search customer / room…'),value:searchName,onChange:function(e){setSearchName(e.target.value);}}),
        staffList.length>0&&h('select',{value:selStaff,'aria-label':t('Staff'),onChange:function(e){setSelStaff(e.target.value);}},
          h('option',{value:'all'},t('All staff')),
          staffList.map(function(u){return h('option',{key:u.id,value:u.email},initCap(u.display_name||u.email.split('@')[0]));})
        )
      ),
      h('div',{className:'led-sum'},
        h('span',null,plural(shown.length,'bill','bills')+(shown.length>PAGE_SIZE?', '+t('page')+' '+(safePage+1)+'/'+totalPages:'')),
        shown.length>0&&h('span',null,t('Total')+' ',h('b',null,inr(shownRev)))
      ),
      shown.length===0?h('div',{className:'empty'},t(settled.length===0?'Every bill you settle is kept here.':'No bill matches these filters.')):
      pageItems.map(function(c,i){
        var k=dayKey(c),first=k&&(i===0||dayKey(pageItems[i-1])!==k);
        var su=staffList.find(function(u){return u.email===c.added_by;});
        return h(React.Fragment,{key:c.id},
          first&&h('h3',{className:'led-day'},h('span',null,dayName(new Date(k))),h('span',null,plural(dayTot[k].n,'bill','bills')+', '+inr(dayTot[k].rev))),
          billRow(c,initCap(su?(su.display_name||su.email.split('@')[0]):(c.added_by||'')),
          function(){setBillId(c.id);},function(){delCust(c.id);}));
      }),
      shown.length>PAGE_SIZE&&h(Pager,{page:safePage,total:totalPages,go:setPage})
    )
  );
}

// ── MENU TAB ───────────────────────────────────────
function MenuTab(props){
  var cats=props.cats,saveCats=props.saveCats,menu=props.menu;
  var addMenuItem=props.addMenuItem,updateMenuItem=props.updateMenuItem,deleteMenuItem=props.deleteMenuItem;
  var toggleMenuAvail=props.toggleMenuAvail;
  var reorderItems=props.reorderItems;
  var _sel=useState(cats[0]||'');var selCat=_sel[0];var setSelCat=_sel[1];
  var _nc=useState('');var newCat=_nc[0];var setNewCat=_nc[1];
  var _eci=useState(null);var editCatId=_eci[0];var setEditCatId=_eci[1];
  var _ecv=useState('');var editCatVal=_ecv[0];var setEditCatVal=_ecv[1];
  var _nn=useState('');var newN=_nn[0];var setNewN=_nn[1];
  var _np=useState('');var newP=_np[0];var setNewP=_np[1];
  var _ei=useState(null);var editId=_ei[0];var setEditId=_ei[1];
  var _en=useState('');var editN=_en[0];var setEditN=_en[1];
  var _ep=useState('');var editP=_ep[0];var setEditP=_ep[1];
  var catListRef=useRef(null);
  var itemListRef=useRef(null);

  function doAddCat(){var n=newCat.trim();if(!n)return;if(cats.indexOf(n)!==-1){oops('Already exists.');return;}saveCats(cats.concat([n]),null,null);setSelCat(n);setNewCat('');}
  function doSaveCat(){var n=editCatVal.trim();if(!n){oops('Name required.');return;}saveCats(cats.map(function(c){return c===editCatId?n:c;}),editCatId,n);if(selCat===editCatId)setSelCat(n);setEditCatId(null);}
  function doDelCat(cat){var n=menu.filter(function(m){return m.cat===cat;}).length;
    ask({title:tf('Delete {what}?',{what:cat}),body:n?tf('This also deletes its {n}. Old bills keep their items.',{n:plural(n,'dish','dishes')}):'',danger:true,ok:'Delete'}).then(function(yes){if(!yes)return;saveCats(cats.filter(function(c){return c!==cat;}),cat,null);var rem=cats.filter(function(c){return c!==cat;});setSelCat(rem[0]||'');if(editCatId===cat)setEditCatId(null);});}
  function doAddItem(){var n=newN.trim();var p=parseInt(newP);if(!n){oops('Name required.');return;}if(isNaN(p)||p<0){oops('Valid price required.');return;}addMenuItem(selCat,n,p);setNewN('');setNewP('');}
  function doSaveItem(){var n=editN.trim();var p=parseInt(editP);if(!n||isNaN(p)||p<0){oops('Valid name and price.');return;}updateMenuItem(editId,n,p);setEditId(null);}
  var selItems=menu.filter(function(m){return m.cat===selCat;});

  // ── Drag-and-drop wiring (SortableJS — works on mobile touch out of the box) ──
  // handle:'.dh' restricts drag activation to the grip icon. filter+preventOnFilter:false ensures
  // taps on inputs/buttons inside rows pass through to React (otherwise Sortable swallows them).
  useEffect(function(){
    var s=null,over=false;
    lib.sortable().then(function(Sortable){
    if(over||!catListRef.current)return;
    s=Sortable.create(catListRef.current,{
      animation:150,
      handle:'.dh',
      draggable:'[data-cat]',
      filter:'button, input, .editrow',
      preventOnFilter:false,
      ghostClass:'sort-ghost',
      onEnd:function(evt){
        if(evt.oldIndex===evt.newIndex)return;
        var nodes=Array.prototype.slice.call(catListRef.current.querySelectorAll('[data-cat]'));
        var newOrder=nodes.map(function(n){return n.getAttribute('data-cat');});
        // Defensive: keep only cats that actually exist (filter renamed/deleted from stale DOM)
        var valid=newOrder.filter(function(c){return cats.indexOf(c)!==-1;});
        if(valid.length===cats.length) saveCats(valid,null,null);
      }
    });
    }).catch(function(e){console.error('[drag]',e);});
    return function(){over=true;try{if(s)s.destroy();}catch(e){}};
  },[cats.join('|')]);

  useEffect(function(){
    var s=null,over=false;
    lib.sortable().then(function(Sortable){
    if(over||!itemListRef.current)return;
    s=Sortable.create(itemListRef.current,{
      animation:150,
      handle:'.dh',
      draggable:'[data-itemid]',
      filter:'button, input, .editrow',
      preventOnFilter:false,
      ghostClass:'sort-ghost',
      onEnd:function(evt){
        if(evt.oldIndex===evt.newIndex)return;
        var nodes=Array.prototype.slice.call(itemListRef.current.querySelectorAll('[data-itemid]'));
        var ids=nodes.map(function(n){return n.getAttribute('data-itemid');});
        if(ids.length) reorderItems(ids);
      }
    });
    }).catch(function(e){console.error('[drag]',e);});
    return function(){over=true;try{if(s)s.destroy();}catch(e){}};
  },[selCat,selItems.map(function(i){return i.id;}).join('|')]);

  return h('div',null,h('div',{className:'duo'},
    h('div',{className:'card'},
      h('div',{className:'ttl'},t('Categories')),
      h('div',{className:'addbx'},
        h('input',{placeholder:t('New category'),'aria-label':t('New category'),value:newCat,onChange:function(e){setNewCat(e.target.value);},onKeyDown:function(e){if(e.key==='Enter')doAddCat();}}),
        h('button',{className:'btn',onClick:doAddCat},btn('plus','Add'))
      ),
      h('div',{ref:catListRef},cats.map(function(cat){
        var cnt=menu.filter(function(m){return m.cat===cat;}).length;
        if(editCatId===cat)return h('div',{key:cat,'data-cat':cat},h('div',{className:'editrow'},
          h('input',{value:editCatVal,'aria-label':t('Category name'),onChange:function(e){setEditCatVal(e.target.value);},autoFocus:true,onKeyDown:function(e){if(e.key==='Enter')doSaveCat();if(e.key==='Escape')setEditCatId(null);}}),
          h('button',{className:'btn btn-a',onClick:doSaveCat},t('Save')),
          h('button',{className:'btn',onClick:function(){setEditCatId(null);}},t('Cancel'))
        ));
        return h('div',{key:cat,'data-cat':cat},
          h('div',{className:'cat-row'+(cat===selCat?' on':''),onClick:function(){setSelCat(cat);}},
            h('span',{className:'dh',title:t('Drag to reorder'),onClick:function(e){e.stopPropagation();}},ic('grip')),
            h(Chip,{cat:cat}),
            h('span',{className:'cat-n',translate:'no'},cat),
            h('span',{className:'cat-c'},plural(cnt,'item','items')),
            h('span',{className:'acts'},
              ib('pencil','Rename',function(e){e.stopPropagation();setEditCatId(cat);setEditCatVal(cat);}),
              ib('trash','Delete',function(e){e.stopPropagation();doDelCat(cat);},'del'))
          )
        );
      }))
    ),
    selCat&&h('div',{className:'card'},
      h('div',{className:'ttl',translate:'no'},selCat),
      h('div',{className:'addbx'},
        h('input',{placeholder:t('New item'),'aria-label':t('New item'),value:newN,onChange:function(e){setNewN(e.target.value);},onKeyDown:function(e){if(e.key==='Enter')doAddItem();}}),
        h('input',{className:'price',placeholder:'₹','aria-label':t('Price'),type:'number',min:0,value:newP,onChange:function(e){setNewP(e.target.value);},onKeyDown:function(e){if(e.key==='Enter')doAddItem();}}),
        h('button',{className:'btn',onClick:doAddItem},btn('plus','Add'))
      ),
      selItems.length===0&&h('div',{className:'empty'},t('Items you add here appear on the order screen.')),
      h('div',{ref:itemListRef},
        selItems.map(function(it){
          if(editId===it.id)return h('div',{key:it.id,'data-itemid':it.id,className:'editrow'},
            h('input',{value:editN,'aria-label':t('Item name'),onChange:function(e){setEditN(e.target.value);},autoFocus:true,onKeyDown:function(e){if(e.key==='Enter')doSaveItem();}}),
            h('input',{className:'price',value:editP,'aria-label':t('Price'),type:'number',min:0,onChange:function(e){setEditP(e.target.value);}}),
            h('button',{className:'btn btn-a',onClick:doSaveItem},t('Save')),
            h('button',{className:'btn',onClick:function(){setEditId(null);}},t('Cancel'))
          );
          var avail=it.available!==false;
          return h('div',{key:it.id,'data-itemid':it.id,className:'menu-li'+(avail?'':' out')},
            h('span',{className:'dh',title:t('Drag to reorder'),onClick:function(e){e.stopPropagation();}},ic('grip')),
            h('span',{className:'menu-name',translate:'no'},it.name,!avail&&h('small',null,t('Out of stock'))),
            h('span',{className:'menu-p'},inr(it.price)),
            h('button',{className:'btn xs',onClick:function(){toggleMenuAvail(it.id,!avail);}},t(avail?'Mark out':'Back in')),
            h('span',{className:'acts'},
              ib('pencil','Edit',function(){setEditId(it.id);setEditN(it.name);setEditP(''+it.price);}),
              ib('trash','Delete',function(){deleteMenuItem(it.id);},'del'))
          );
        })
      )
    )
  ));
}

// ── CUSTOMERS TAB (Admin) ──────────────────────────
function CustomersTab(props){
  var custs=props.custs||[];
  var _q=useState('');var q=_q[0];var setQ=_q[1];
  var _page=useState(0);var page=_page[0];var setPage=_page[1];
  var _sort=useState('recent');var sortBy=_sort[0];var setSortBy=_sort[1];
  var PAGE_SIZE=10;

  // Group STRICTLY by customer name — one row per name, nothing else considered.
  // The key used to be the phone number (falling back to name+room), which split a
  // single person across several rows whenever their orders carried different phone
  // numbers or table/room values, so their lifetime total was never visible in one
  // place. Name is normalised (trimmed, case-insensitive, whitespace collapsed) so
  // "Ravi", "ravi" and "Ravi  " are one customer.
  //
  // Placeholder names (Cust 1, cust12, …) AND blank names collate into a single
  // "Walk-in / unnamed" row. Blank-name orders were previously dropped outright,
  // which silently removed their revenue from this tab's total.
  var GENERIC=/^cust\s*\d*$/i;
  var map={};
  custs.forEach(function(c){
    var raw=(c.name||'').trim();
    var generic=!raw||GENERIC.test(raw);
    var key=generic?'__generic__':raw.toLowerCase().replace(/\s+/g,' ');
    var spent=c.status==='settled'?finalTotal(c):0;
    if(!map[key]){
      map[key]={name:generic?'Walk-in / unnamed':raw,phone:generic?'':(c.phone||''),generic:generic,visits:0,settled:0,totalSpent:0,lastVisit:c.date};
    }
    var r=map[key];
    r.visits++;
    if(c.status==='settled'){r.settled++;r.totalSpent+=spent;}
    if(new Date(c.date)>new Date(r.lastVisit)){
      r.lastVisit=c.date;
      // Show the most recent spelling/phone the customer was booked under.
      if(!generic){r.name=raw;if(c.phone)r.phone=c.phone;}
    }
    if(!generic&&!r.phone&&c.phone)r.phone=c.phone;
  });
  var rows=Object.keys(map).map(function(k){return map[k];})
    .sort(function(a,b){
      if(sortBy==='rev-desc')return b.totalSpent-a.totalSpent;
      if(sortBy==='rev-asc') return a.totalSpent-b.totalSpent;
      return new Date(b.lastVisit)-new Date(a.lastVisit);
    });

  var filtered=q.trim()?rows.filter(function(r){
    var s=q.toLowerCase();
    return r.name.toLowerCase().indexOf(s)!==-1||(r.phone||'').indexOf(s)!==-1;
  }):rows;

  // Pagination — same pattern as the History tab (numbered page buttons)
  var totalPages=Math.max(1,Math.ceil(filtered.length/PAGE_SIZE));
  var safePage=Math.min(page,totalPages-1);
  var pageItems=filtered.slice(safePage*PAGE_SIZE,(safePage+1)*PAGE_SIZE);
  // Reset to page 0 when the search or sort changes
  useEffect(function(){setPage(0);},[q,sortBy]);

  var totalRev=rows.reduce(function(s,r){return s+r.totalSpent;},0);

  return h('div',null,
    h('div',{className:'metrics'},
      h('div',null,h('div',{className:'ml'},t('Customers')),h('div',{className:'mv'},rows.length)),
      h('div',null,h('div',{className:'ml'},t('Bills')),h('div',{className:'mv'},rows.reduce(function(s,r){return s+r.settled;},0))),
      h('div',null,h('div',{className:'ml'},t('Revenue')),h('div',{className:'mv'},inr(totalRev)))
    ),
    h('div',{className:'card'},
      h('div',{className:'hint'},t('One row per name, with everything they have spent. Orders without a name are counted together as walk-ins.')),
      h('div',{className:'tools by'},
        h('input',{'data-search':'',type:'search','aria-label':t('Search by name or phone…'),placeholder:t('Search by name or phone…'),value:q,onChange:function(e){setQ(e.target.value);}}),
        h('select',{className:'sortby',value:sortBy,onChange:function(e){setSortBy(e.target.value);},'aria-label':t('Sort customers')},
          h('option',{value:'recent'},t('Latest visit first')),
          h('option',{value:'rev-desc'},t('Highest spend first')),
          h('option',{value:'rev-asc'},t('Lowest spend first'))
        )
      ),
      filtered.length===0?h('div',{className:'empty'},t(rows.length===0?'Everyone you bill is listed here by name.':'No matches.')):
      pageItems.map(function(r,i){
        return h('div',{key:safePage*PAGE_SIZE+i,className:'led cu'},
          h('div',{className:'led-who',translate:'no'},r.name),
          h('div',{className:'led-ref'},
            r.phone&&h('span',null,fmtPhone(r.phone)),
            h('span',null,plural(r.visits,'visit','visits')+' ('+tf('{n} settled',{n:r.settled})+')'),
            h('span',null,tf('last here {when}',{when:fmtDT(r.lastVisit)}))),
          h('div',{className:'led-amt'},inr(r.totalSpent))
        );
      }),
      filtered.length>PAGE_SIZE&&h(Pager,{page:safePage,total:totalPages,go:setPage})
    )
  );
}

// "5 min ago" for the staff list.
function ago(iso){
  var m=Math.floor((Date.now()-new Date(iso).getTime())/60000);
  if(m<1)return 'just now';
  if(m<60)return m+' min ago';
  if(m<1440)return Math.floor(m/60)+' h ago';
  if(m<43200)return Math.floor(m/1440)+' d ago';
  return dateOf(iso);
}
function fmtPhone(p){p=String(p||'');return p.slice(0,5)+' '+p.slice(5);}

// ── SETTINGS: STAFF + GENERAL (seeded admins) ──────
// props.view: 'users' = staff list, 'general' = session, QR, printer, backups.
function UsersTab(props){
  // Defense-in-depth: refuse to render if the caller isn't a seeded super-admin
  if(!props.superAdmin||!isAdminEmail(props.currentEmail)){
    return h('div',{className:'card'},
      h('div',{className:'ttl'},t('Not for this account')),
      h('div',{className:'muted',style:{fontSize:13}},t('Only the owner account can open these settings.'))
    );
  }
  var users=props.users,currentUid=props.currentUid,addUser=props.addUser;
  var toggleUserActive=props.toggleUserActive,changeUserRole=props.changeUserRole;
  var sendReset=props.sendReset,deleteUser=props.deleteUser;
  var sessionTimeout=props.sessionTimeout,saveSessionTimeout=props.saveSessionTimeout;
  var upiId=props.upiId||'';
  var upiQrText=props.upiQrText||'',saveUpiQr=props.saveUpiQr;
  var setUserPhone=props.setUserPhone,setUserPassword=props.setUserPassword;
  var backupDatabase=props.backupDatabase;
  var restoreFromBackup=props.restoreFromBackup;
  var driveInterval=props.driveInterval||'off',saveDriveInterval=props.saveDriveInterval,driveLast=props.driveLast;
  var _restoreMsg=useState('');var restoreMsg=_restoreMsg[0];var setRestoreMsg=_restoreMsg[1];
  var _driveMsg=useState('');var driveMsg=_driveMsg[0];var setDriveMsg=_driveMsg[1];
  var _driveFiles=useState(null);var driveFiles=_driveFiles[0];var setDriveFiles=_driveFiles[1];
  var _driveAuth=useState(!!Drive.getToken());var driveAuth=_driveAuth[0];var setDriveAuth=_driveAuth[1];
  // Check the server-side connection status on mount (a refresh token may exist even on a new device)
  useEffect(function(){
    if(!Drive.configured())return;
    Drive.checkStatus().then(function(connected){if(connected)setDriveAuth(true);});
  },[]);
  function doRestoreFile(e){
    var f=e.target.files&&e.target.files[0];if(!f)return;
    e.target.value='';
    ask({title:'Restore this backup?',body:tf('{file} replaces the menu, categories, settings and orders that are in it. This cannot be undone. Download a backup first.',{file:f.name}),danger:true,ok:'Restore'})
      .then(function(yes){if(yes)readBackup(f);});
  }
  function readBackup(f){
    var rd=new FileReader();
    rd.onload=function(){
      try{
        var dump=JSON.parse(rd.result);
        setRestoreMsg('Restoring…');
        restoreFromBackup(dump,setRestoreMsg).then(function(){setRestoreMsg('✓ Restore complete.');}).catch(function(er){setRestoreMsg('Error: '+er.message);});
      }catch(er){setRestoreMsg('Invalid JSON file: '+er.message);}
    };
    rd.readAsText(f);
  }
  function driveConnect(){
    setDriveMsg('Connecting to Google Drive…');
    Drive.authorize().then(function(){setDriveAuth(true);setDriveMsg('✓ Connected to Drive.');}).catch(function(e){setDriveMsg('Error: '+e.message);});
  }
  function driveDisconnect(){
    ask({title:'Disconnect Google Drive?',body:'Automatic backups stop on every device until someone connects again.',danger:true,ok:'Disconnect'}).then(function(yes){
      if(!yes)return;
      setDriveMsg('Disconnecting…');
      return Drive.disconnect().then(function(){setDriveAuth(false);setDriveFiles(null);setDriveMsg('Disconnected.');});
    }).catch(function(e){setDriveMsg('Error: '+e.message);});
  }
  function driveBackupNow(){
    setDriveMsg('Backing up to Drive…');
    backupDatabase(true).then(function(d){return Drive.upload(d);}).then(function(){
      setDriveMsg('✓ Uploaded to Google Drive.');setDriveFiles(null);
    }).catch(function(e){setDriveMsg('Error: '+e.message);});
  }
  function driveListBackups(){
    setDriveMsg('Loading backup list…');
    Drive.list().then(function(fs){setDriveFiles(fs);setDriveMsg(fs.length+' backup'+(fs.length!==1?'s':'')+' found.');}).catch(function(e){setDriveMsg('Error: '+e.message);});
  }
  function driveRestore(file){
    ask({title:'Restore this backup?',body:tf('{file} replaces the menu, categories, settings and orders that are in it. This cannot be undone. Download a backup first.',{file:file.name}),danger:true,ok:'Restore'}).then(function(yes){
    if(!yes)return;
    setDriveMsg('Downloading and restoring…');
    return Drive.download(file.id).then(function(dump){return restoreFromBackup(dump,setDriveMsg);}).then(function(){setDriveMsg('✓ Restored from '+file.name);});}).catch(function(e){setDriveMsg('Error: '+e.message);});
  }
  function driveDeleteFile(file){
    ask({title:'Delete this backup?',body:tf('{file} is removed from Google Drive for good.',{file:file.name}),danger:true,ok:'Delete'}).then(function(yes){
    if(!yes)return;
    setDriveMsg('Deleting…');
    return Drive.deleteFile(file.id).then(function(){setDriveMsg('✓ Deleted '+file.name);driveListBackups();});}).catch(function(e){setDriveMsg('Error: '+e.message);});
  }
  function driveDeleteAll(){
    askFor({title:'Delete every Drive backup?',body:'All backup files are removed for good. If the database is ever lost, there is nothing left to restore from.',danger:true,ok:'Delete all',
      label:'Type DELETE to confirm',check:function(v){return v.trim().toUpperCase()==='DELETE'?'':'Type DELETE to confirm.';}}).then(function(v){
    if(v===null)return;
    setDriveMsg('Deleting all backups…');
    return Drive.deleteAll().then(function(r){setDriveMsg('✓ Deleted '+r.deleted+' of '+(r.total||r.deleted)+' backups.');driveListBackups();});}).catch(function(e){setDriveMsg('Error: '+e.message);});
  }
  var _to=useState(String(sessionTimeout||30));var toVal=_to[0];var setToVal=_to[1];
  var _open=useState(null);var openId=_open[0];var setOpenId=_open[1];
  var _add=useState(false);var addOpen=_add[0];var setAddOpen=_add[1];
  var _qrMsg=useState('');var qrMsg=_qrMsg[0];var setQrMsg=_qrMsg[1];
  var _qrBusy=useState(false);var qrBusy=_qrBusy[0];var setQrBusy=_qrBusy[1];
  var _nph=useState('');var newPhone=_nph[0];var setNewPhone=_nph[1];
  var qrPreview=React.useMemo(function(){return upiQrText?qrPngDataUrl(upiQrText,480):null;},[upiQrText]);
  function onQrFile(e){
    var f=e.target.files&&e.target.files[0];
    e.target.value='';
    if(!f)return;
    setQrBusy(true);setQrMsg('Reading…');
    // The code is read out of the picture; what is saved and shared is its text.
    readQrFromFile(f).then(function(raw){
      var link=validUpiQr(raw);
      if(raw==null){setQrMsg('No QR code found in that picture. Use a clear, straight picture of the code.');return;}
      if(!link){setQrMsg('That QR code is not a UPI payment code.');return;}
      return saveUpiQr(link).then(function(){setQrMsg('✓ QR code saved for all devices.');});
    }).catch(function(err){setQrMsg('Error: '+err.message);})
      .then(function(){setQrBusy(false);});
  }
  // Thermal printer settings
  var _thermSettings=useState(ThermalPrinter.settings());var thermSettings=_thermSettings[0];var setThermSettingsState=_thermSettings[1];
  function saveThermSettings(s){ThermalPrinter.saveSettings(s);setThermSettingsState(s);}
  useEffect(function(){setToVal(String(sessionTimeout||30));},[sessionTimeout]);
  var _ne=useState('');var newEmail=_ne[0];var setNewEmail=_ne[1];
  var _np=useState('');var newPass=_np[0];var setNewPass=_np[1];
  var _nn=useState('');var newName=_nn[0];var setNewName=_nn[1];
  var _msg=useState('');var msg=_msg[0];var setMsg=_msg[1];
  var _busy=useState(false);var busy=_busy[0];var setBusy=_busy[1];
  function doAdd(){
    if(!newEmail.trim()||!newPass||!newName.trim()){setMsg(t('Fill in every field.'));return;}
    if(newPass.length<6){setMsg(t('The password needs at least 6 characters.'));return;}
    setBusy(true);setMsg('');
    addUser(newEmail.trim(),newPass,newName.trim(),function(err,ok){
      setBusy(false);
      if(err){setMsg('Error: '+err);}else{setMsg(ok||'Added');setAddOpen(false);setNewEmail('');setNewPass('');setNewName('');setNewPhone('');}
    },newPhone);
  }
  function isOnline(u){
    if(!u.last_seen_at) return false;
    return (Date.now()-new Date(u.last_seen_at).getTime()) < 2*60*1000; // active if last seen within 2 min
  }
  var activeCount=users.filter(isOnline).length;
  function openAdd(){setMsg('');setAddOpen(true);}
  function act(icon,label,fn,danger){
    return h('button',{key:label,type:'button',className:'stf-act'+(danger?' danger':''),onClick:fn},ic(icon,16),h('span',null,t(label)));
  }
  if(props.view==='users'){
    // Admins first, disabled accounts last, then by name.
    var sorted=users.slice().sort(function(a,b){
      return (a.active===false)-(b.active===false)
        ||(b.role==='admin')-(a.role==='admin')
        ||(a.display_name||a.email||'').localeCompare(b.display_name||b.email||'');
    });
    return h('div',null,
      h('div',{className:'card stf'},
        h('div',{className:'stf-head'},
          h('div',null,
            h('div',{className:'ttl',style:{margin:0}},t('Staff')),
            h('div',{className:'muted',style:{fontSize:13}},users.length+' account'+(users.length!==1?'s':'')+', '+activeCount+' online')),
          h('button',{type:'button',className:'btn btn-a stf-add','aria-label':t('Add staff'),title:t('Add staff'),onClick:openAdd},ic('plus'))),
        msg&&!addOpen&&h('div',{className:'msg-ok',style:{margin:'0 16px 12px'},role:'status'},msg),
        users.length===0&&h('div',{className:'empty'},t('No accounts yet. Tap + to add one.')),
        sorted.map(function(u){
          var isSelf=u.id===currentUid,online=isOnline(u),off=!u.active,open=openId===u.id;
          var when=off?t('Disabled'):online?t('Online'):u.last_seen_at?ago(u.last_seen_at):'';
          return h('div',{key:u.id,className:'stf-item'+(open?' open':'')},
            h('button',{type:'button',className:'stf-row','aria-expanded':open,onClick:function(){setOpenId(open?null:u.id);}},
              h('span',{className:'stf-who'},
                h('span',{className:'stf-name',translate:'no'},u.display_name||u.email,isSelf&&h('span',{className:'stf-you'},' ('+t('you')+')')),
                h('span',{className:'stf-sub'},t(u.role==='admin'?'Admin':'Staff')+(u.phone?', '+fmtPhone(u.phone):''))),
              h('span',{className:'stf-when'+(online&&!off?' on':'')},when),
              h('span',{className:'stf-caret'},ic('caret',16))),
            open&&h('div',{className:'stf-more'},
              h('dl',null,
                h('dt',null,t('Email')),h('dd',{translate:'no'},u.email),
                h('dt',null,t('Mobile')),h('dd',null,u.phone?fmtPhone(u.phone):t('Not set')),
                h('dt',null,t('Last seen')),h('dd',null,u.last_seen_at?fmtDT(u.last_seen_at):t('Never'))),
              h('div',{className:'stf-acts'},
                setUserPhone&&act('smartphone',u.phone?'Change mobile number':'Add mobile number',function(){setUserPhone(u);}),
                setUserPassword&&act('key','Set new password',function(){setUserPassword(u);}),
                !isSelf&&act('mail','Email a reset link',function(){sendReset(u.email);}),
                !isSelf&&act('users',u.role==='admin'?'Make staff':'Make admin',function(){changeUserRole(u.id,u.role==='admin'?'user':'admin');}),
                !isSelf&&act('power',u.active?'Disable sign-in':'Enable sign-in',function(){toggleUserActive(u.id,u.active);}),
                !isSelf&&deleteUser&&act('trash','Delete account',function(){deleteUser(u.id,u.email);},true))));
        })
      ),
      addOpen&&h(Modal,{onClose:function(){setAddOpen(false);setMsg('');},label:t('Add staff')},
          h('div',{className:'mhdr'},
            h('span',{className:'mhdr-t'},t('Add staff')),
            ib('x','Close',function(){setAddOpen(false);setMsg('');})),
          h('div',{className:'mbody'},
            [['nm','Name','Full name',newName,setNewName,'text'],['em','Email','staff@hotel.com',newEmail,setNewEmail,'email'],['ph','Mobile number, for sign-in (optional)','98765 43210',newPhone,setNewPhone,'tel'],['pw','Temporary password','At least 6 characters',newPass,setNewPass,'password']].map(function(f){
              return h('div',{key:f[0],className:'fld'},
                h('label',{htmlFor:'ns-'+f[0]},t(f[1])),
                h('input',{id:'ns-'+f[0],value:f[3],onChange:function(e){f[4](e.target.value);},placeholder:f[2],type:f[5],autoComplete:f[5]==='password'?'new-password':'off',onKeyDown:function(e){if(e.key==='Enter'&&!busy)doAdd();}}));
            }),
            msg&&h('div',{className:'msg-err',role:'alert'},msg),
            h('button',{className:'btn btn-a',style:{width:'100%',minHeight:46},onClick:doAdd,disabled:busy},busy&&h('span',{className:'spin'}),t('Add staff')),
            h('div',{className:'muted',style:{fontSize:13,marginTop:10}},t('Tell them the password in person. You stay signed in.'))))
    );
  }
  return h('div',null,h('div',{className:'gen'},
    h('div',{className:'card'},
      h('div',{className:'ttl'},t('Sign out when idle')),
      h('div',{className:'hint'},t('Everyone is signed out after this many minutes without a tap.')),
      h('div',{className:'row',style:{gap:6}},
        h('input',{type:'number',min:1,max:480,value:toVal,'aria-label':t('Minutes'),style:{width:88},
          onChange:function(e){setToVal(e.target.value);}}),
        h('span',{style:{fontSize:13}},t('minutes')),
        h('button',{className:'btn',onClick:function(){saveSessionTimeout(toVal);}},t('Save'))
      ),
      h('div',{className:'hint'},tf('Now set to {n} minutes.',{n:sessionTimeout||30}))
    ),
    // UPI QR card — shared by every device; printed in the payment block of every bill
    h('div',{className:'card'},
      h('div',{className:'ttl'},t('UPI QR code on bills')),
      h('div',{className:'hint'},
        upiQrText?t('Printed in the payment block of every bill, on every device.')
          :upiId?tf('Bills print a QR that pays {id}, with the bill amount filled in. Upload your own code to replace it.',{id:upiId})
          :t('Upload your UPI QR code and it prints on every bill. Until then, bills have no payment block.')),
      qrPreview&&h('div',{style:{display:'flex',alignItems:'center',gap:12,marginBottom:8,flexWrap:'wrap'}},
        h('img',{src:qrPreview.url,alt:'UPI QR code',width:160,height:160,style:{imageRendering:'pixelated',background:'#fff',padding:4,borderRadius:6,border:'1px solid var(--border)'}}),
        h('div',{style:{fontSize:13}},t('Pays to')+': ',h('b',{translate:'no'},payeeOf(upiQrText)||'(not stated in the code)'))
      ),
      h('div',{className:'row',style:{gap:6,flexWrap:'wrap'}},
        h('label',{className:'btn',style:{cursor:qrBusy?'wait':'pointer',opacity:qrBusy?0.6:1}},t(qrBusy?'Reading…':upiQrText?'Change QR':'Upload QR'),
          h('input',{type:'file',accept:'image/*',style:{display:'none'},disabled:qrBusy,onChange:onQrFile})),
        upiQrText&&h('button',{className:'btn btn-r',onClick:function(){
          ask({title:'Remove the UPI QR code?',body:'Bills on every device stop showing it.',danger:true,ok:'Remove'}).then(function(yes){if(!yes)return;
          return saveUpiQr('').then(function(){setQrMsg('✓ QR code removed.');});}).catch(function(err){setQrMsg('Error: '+err.message);});
        }},t('Remove QR'))
      ),
      h('div',{className:'hint'},t('Shared with every device (web and phones) through the database.')),
      qrMsg&&h('div',{style:{marginTop:6,fontSize:13,color:qrMsg.indexOf('✓')!==-1?'var(--green)':(qrMsg==='Reading…'?'var(--text-2)':'var(--red)')}},t(qrMsg))
    ),
    // Thermal Printer Settings card
    h('div',{className:'card'},
      h('div',{className:'ttl'},t('Thermal printer')),
      h('div',{className:'hint'},t('Configure how the Thermal button delivers bills to the printer. Bluetooth works on Chrome/Edge (Android, Desktop). For iOS/Safari, use the WebSocket relay.')),
      h('div',{className:'row',style:{gap:8,marginBottom:6,flexWrap:'wrap'}},
        h('label',{className:'row',style:{gap:4,cursor:'pointer',fontSize:13}},
          h('input',{type:'radio',name:'thtr',checked:(thermSettings.transport||'bt')==='bt',
            onChange:function(){saveThermSettings(Object.assign({},thermSettings,{transport:'bt'}));}}),
          h('span',null,'Bluetooth')),
        h('label',{className:'row',style:{gap:4,cursor:'pointer',fontSize:13}},
          h('input',{type:'radio',name:'thtr',checked:thermSettings.transport==='ws',
            onChange:function(){saveThermSettings(Object.assign({},thermSettings,{transport:'ws'}));}}),
          h('span',null,'WebSocket relay (iOS)'))
      ),
      thermSettings.transport==='ws'&&h('div',{style:{marginBottom:6}},
        h('div',{className:'hint'},t('Relay URL (e.g. ws://192.168.1.10:8088)')),
        h('input',{value:thermSettings.wsUrl||'',placeholder:'ws://lan-ip:8088',
          onChange:function(e){saveThermSettings(Object.assign({},thermSettings,{wsUrl:e.target.value}));}})
      ),
      h('div',{className:'hint',style:{whiteSpace:'pre-line'}},
        t(ThermalPrinter.isBTSupported()
          ? 'Web Bluetooth works on this device.\nIf you get "globally disabled" error: open chrome://flags, search "Web Bluetooth", enable it and relaunch Chrome, or switch to the WebSocket relay.'
          : 'Web Bluetooth does not work in this browser (iOS Safari, or turned off in Chrome).\nUse the WebSocket relay, a tiny helper that runs on any LAN device.')
      )
    ),
    // Backup & Restore card
    h('div',{className:'card'},
      h('div',{className:'ttl'},t('Backup and restore')),
      h('div',{className:'hint'},t('Manual JSON backup of menu, customers, orders, users, config.')),
      h('div',{className:'row',style:{gap:6,flexWrap:'wrap'}},
        h('button',{className:'btn',onClick:function(){backupDatabase().catch(function(e){setRestoreMsg('Error: '+e.message);});}},btn('download','Download Backup')),
        h('label',{className:'btn btn-r',style:{cursor:'pointer'}},btn('upload','Restore from File'),
          h('input',{type:'file',accept:'.json,application/json',style:{display:'none'},onChange:doRestoreFile}))
      ),
      restoreMsg&&h('div',{style:{marginTop:6,fontSize:13,color:restoreMsg.indexOf('✓')===0?'var(--green)':(restoreMsg.indexOf('Error')!==-1?'var(--red)':'var(--text-2)'),whiteSpace:'pre-wrap'}},t(restoreMsg)),
      h('div',{className:'hint'},t('Restore handles missing categories by auto-creating them. Item references in past orders are snapshots so they survive menu changes.'))
    ),
    // Google Drive sync card
    h('div',{className:'card'},
      h('div',{className:'ttl'},t('Google Drive backup')),
      !Drive.configured()
        ? h('div',{className:'hint'},
            h('div',{style:{marginBottom:6}},t('Not configured. To enable:')),
            h('ol',{style:{paddingLeft:18,margin:0,fontSize:13}},
              h('li',null,'Create OAuth Client ID at Google Cloud Console (Web application type)'),
              h('li',null,'Add your app URL (e.g. https://you.github.io/...) to Authorized JavaScript origins'),
              h('li',null,'Enable Google Drive API for the project'),
              h('li',null,'Paste the Client ID into ',h('code',null,'window.GH_CONFIG.googleClientId'),' in the HTML')
            )
          )
        : h('div',null,
            h('div',{className:'row bw',style:{marginBottom:8}},
              h('span',{style:{fontSize:13,fontWeight:600,color:driveAuth?'var(--green)':'var(--red)'}},
                t(driveAuth?'Connected':'Not connected')),
              driveAuth
                ? h('button',{className:'btn',onClick:driveDisconnect},t('Disconnect'))
                : h('button',{className:'btn',onClick:driveConnect},t('Connect to Drive'))
            ),
            driveAuth&&h('div',null,
              h('div',{className:'row',style:{gap:6,marginBottom:8,flexWrap:'wrap'}},
                h('span',{style:{fontSize:13}},t('Auto-backup')+':'),
                h('select',{value:driveInterval,onChange:function(e){saveDriveInterval(e.target.value);},'aria-label':t('Auto-backup'),style:{width:'auto'}},
                  ['off','daily','weekly','monthly'].map(function(o){return h('option',{key:o,value:o},t(o.charAt(0).toUpperCase()+o.slice(1)));})
                ),
                h('button',{className:'btn',onClick:driveBackupNow},btn('upload','Backup Now')),
                h('button',{className:'btn',onClick:driveListBackups},btn('folder','List Backups')),
                h('button',{className:'btn btn-r',onClick:driveDeleteAll,title:t('Delete every Drive backup?')},btn('trash','Delete All'))
              ),
              driveLast&&h('div',{className:'hint'},t('Last auto-backup')+': '+fmtDT(driveLast)),
              driveFiles&&h('div',{style:{maxHeight:200,overflowY:'auto',border:'1px solid var(--border)',borderRadius:6,padding:4}},
                driveFiles.length===0
                  ? h('div',{className:'muted',style:{fontSize:13,padding:6}},t('No backups in Drive yet.'))
                  : driveFiles.map(function(f){
                      return h('div',{key:f.id,className:'row bw',style:{padding:'5px 6px',fontSize:13,borderBottom:'1px dotted var(--border)'}},
                        h('div',{style:{flex:1,minWidth:0}},
                          h('div',{style:{fontWeight:600,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}},f.name),
                          h('div',{className:'hint'},fmtDT(f.createdTime)+(f.size?', '+Math.round(f.size/1024)+' KB':''))
                        ),
                        h('div',{className:'row',style:{gap:4}},
                          h('button',{className:'btn',onClick:function(){driveRestore(f);}},t('Restore')),
                          h('button',{className:'btn btn-r',onClick:function(){driveDeleteFile(f);}},t('Delete'))
                        )
                      );
                    })
              )
            ),
            driveMsg&&h('div',{style:{marginTop:6,fontSize:13,color:driveMsg.indexOf('✓')!==-1?'var(--green)':(driveMsg.indexOf('Error')!==-1?'var(--red)':'var(--text-2)'),whiteSpace:'pre-wrap'}},t(driveMsg))
          )
    )
  ));
}

// ── MANAGER TAB (admin-only analytics dashboard) ───
// Pure read-only view computed from settled bills (mh_customers, status==='settled').
// finalTotal()/rawTotal() are the same helpers the rest of the app bills with, so
// every figure here ties out exactly to History/receipts.
function inr(n){return '₹'+Math.round(n||0).toLocaleString('en-IN');}
function ManagerTab(props){
  var custs=props.custs||[],users=props.users||[];
  var _per=useState('30d');var per=_per[0];var setPer=_per[1];

  var settled=custs.filter(function(c){return c.status==='settled';});
  function billDate(c){return new Date(c.settled_at||c.date);}
  var now=new Date();
  var todayKey=now.toDateString();

  // ── KPIs (fixed windows) ──
  var today=settled.filter(function(c){return billDate(c).toDateString()===todayKey;});
  var todayRev=today.reduce(function(s,c){return s+finalTotal(c);},0);
  var todayAvg=today.length?Math.round(todayRev/today.length):0;
  var month=settled.filter(function(c){var d=billDate(c);return d.getMonth()===now.getMonth()&&d.getFullYear()===now.getFullYear();});
  var monthRev=month.reduce(function(s,c){return s+finalTotal(c);},0);

  // ── Today against your best-ever day ──
  var byDay={};settled.forEach(function(c){var k=billDate(c).toDateString();byDay[k]=(byDay[k]||0)+finalTotal(c);});
  var dayVals=Object.keys(byDay).map(function(k){return byDay[k];});
  var bestDay=Math.max.apply(null,[1].concat(dayVals));
  var gaugePct=Math.min(1,bestDay?todayRev/bestDay:0);

  // ── Last 7 days ──
  var days=[];
  for(var i=6;i>=0;i--){var d=new Date();d.setHours(0,0,0,0);d.setDate(d.getDate()-i);days.push({d:d,key:d.toDateString(),rev:0,bills:0});}
  settled.forEach(function(c){var k=billDate(c).toDateString();var slot=null;for(var j=0;j<days.length;j++)if(days[j].key===k){slot=days[j];break;}if(slot){slot.rev+=finalTotal(c);slot.bills++;}});
  var maxDay=Math.max.apply(null,[1].concat(days.map(function(x){return x.rev;})));

  // ── Period-filtered breakdowns ──
  function inPeriod(c){
    if(per==='all')return true;
    var d=billDate(c);
    if(per==='today')return d.toDateString()===todayKey;
    var diff=(now-d)/86400000;
    return per==='7d'?diff<7:diff<30;
  }
  var pbills=settled.filter(inPeriod);
  var perRev=pbills.reduce(function(s,c){return s+finalTotal(c);},0);

  // Top items by quantity
  var itemMap={};
  pbills.forEach(function(c){(c.items||[]).forEach(function(it){
    var m=itemMap[it.name]||(itemMap[it.name]={name:it.name,qty:0,rev:0,cat:it.cat});
    m.qty+=it.qty;m.rev+=it.price*it.qty;
  });});
  var topItems=Object.keys(itemMap).map(function(k){return itemMap[k];}).sort(function(a,b){return b.qty-a.qty;}).slice(0,8);
  var maxItemQty=Math.max.apply(null,[1].concat(topItems.map(function(x){return x.qty;})));

  // Sales by staff
  function staffName(email){var u=users.filter(function(x){return x.email===email;})[0];return (u&&u.display_name)?u.display_name:initCap((email||'—').split('@')[0]);}
  var staffMap={};
  pbills.forEach(function(c){var k=c.added_by||'—';var m=staffMap[k]||(staffMap[k]={email:k,rev:0,bills:0});m.rev+=finalTotal(c);m.bills++;});
  var topStaff=Object.keys(staffMap).map(function(k){return staffMap[k];}).sort(function(a,b){return b.rev-a.rev;}).slice(0,6);
  var maxStaffRev=Math.max.apply(null,[1].concat(topStaff.map(function(x){return x.rev;})));

  // Sales by category
  var catMap={};
  pbills.forEach(function(c){(c.items||[]).forEach(function(it){var k=it.cat||'Other';catMap[k]=(catMap[k]||0)+it.price*it.qty;});});
  var topCats=Object.keys(catMap).map(function(k){return{cat:k,rev:catMap[k]};}).sort(function(a,b){return b.rev-a.rev;}).slice(0,8);
  var maxCatRev=Math.max.apply(null,[1].concat(topCats.map(function(x){return x.rev;})));

  // Busiest hours (by bill count)
  var hours=[];for(var hh=0;hh<24;hh++)hours.push(0);
  pbills.forEach(function(c){hours[billDate(c).getHours()]++;});
  var maxHour=Math.max.apply(null,[1].concat(hours));
  // Only the hours with bills, and at least eight so one sale is not a wall.
  var h0=hours.findIndex(Boolean),h1=23;while(h1>h0&&!hours[h1])h1--;
  h0=Math.max(0,h0);while(h1-h0<7){if(h1<23)h1++;else h0--;}
  var open=hours.slice(h0,h1+1),every=open.length>12?3:2;
  function hour12(x){return (x%12||12)+(x<12?' am':' pm');}

  var perLabel={today:'Today','7d':'Last 7 days','30d':'Last 30 days',all:'All time'}[per];

  if(settled.length===0)
    return h('div',{className:'empty card'},t('Settle your first bill and the day\'s sales show up here.'));

  var isBest=todayRev>0&&gaugePct>=1;
  function panel(title,note,body){
    return h('div',{className:'panel'},h('div',{className:'panel-h'},h('span',null,t(title)),h('span',{className:'muted'},note)),
      body||h('div',{className:'empty'},t('No sales in this period.')));
  }
  function ranked(list,row){return list.length?h('div',{className:'rank'},list.map(row)):null;}
  function rankRow(key,name,share,value){
    return h('div',{key:key,className:'rank-row'},
      h('div',{className:'rank-l'},h('div',{className:'rank-name',translate:'no'},name),h('div',{className:'rank-val'},value)),
      h('div',{className:'rank-bar'},h('i',{style:{width:(share*100)+'%'}})));
  }

  return h('div',{className:'dash'},
    // ── Today, and how it compares ──
    h('div',{className:'panel day'},
      h('div',{className:'ttl',style:{margin:0}},t("Today's Sales")),
      h('div',{className:'day-v'},inr(todayRev)),
      h('div',{className:'day-s'},plural(today.length,'bill','bills')+(today.length?', '+t('average')+' '+inr(todayAvg):'')),
      h('div',{className:'day-best'},
        h('p',null,h('span',null,isBest?t('Best day so far'):Math.round(gaugePct*100)+'% '+t('of best day')),!isBest&&h('span',null,t('Best day')+' '+inr(bestDay))),
        h('div',{className:'track'},h('i',{style:{width:(gaugePct*100)+'%'}}))),
      h('dl',{className:'day-more'},
        h('div',null,h('dt',null,t('This Month')),h('dd',null,inr(monthRev),h('small',null,plural(month.length,'bill','bills')))),
        h('div',null,h('dt',null,t('All time')),h('dd',null,inr(settled.reduce(function(s,c){return s+finalTotal(c);},0)),h('small',null,plural(settled.length,'bill','bills')))))
    ),
    // ── 7-day bar chart: today is the bar being watched ──
    h('div',{className:'panel week'},
      h('div',{className:'panel-h'},h('span',null,t('Last 7 days')),h('span',{className:'muted'},t('Total')+' '+inr(days.reduce(function(s,x){return s+x.rev;},0)))),
      h('div',{className:'bars'},days.map(function(x,idx){
        return h('div',{key:x.key,className:'bar-col'+(idx===6?' now':''),title:plural(x.bills,'bill','bills')},
          h('div',{className:'bar-track'},
            h('div',{className:'bar-v'},x.rev?('₹'+(x.rev>=1000?(Math.round(x.rev/100)/10)+'k':Math.round(x.rev))):'0'),
            h('div',{className:'bar-fill',style:{'--i':idx,height:(x.rev/maxDay*84)+'%'}})),
          h('div',{className:'bar-x'},t(idx===6?'Today':DOW[x.d.getDay()]))
        );
      }))
    ),
    // ── Period selector (drives the breakdown panels below) ──
    h('div',{className:'seg'},
      [['today','Today'],['7d','7 days'],['30d','30 days'],['all','All time']].map(function(p){
        return h('button',{key:p[0],type:'button',className:'seg-b'+(per===p[0]?' on':''),'aria-pressed':per===p[0],onClick:function(){setPer(p[0]);}},t(p[1]));
      })
    ),
    panel('Top items',t(perLabel),ranked(topItems,function(it){
      return rankRow(it.name,it.name,it.qty/maxItemQty,it.qty+' '+t('sold'));
    })),
    panel('Sales by category',t(perLabel),ranked(topCats,function(ct){
      return rankRow(ct.cat,h(React.Fragment,null,h(Chip,{cat:ct.cat}),ct.cat),ct.rev/maxCatRev,inr(ct.rev));
    })),
    panel('Sales by staff',t('Total')+' '+inr(perRev),ranked(topStaff,function(st){
      return rankRow(st.email,h(React.Fragment,null,staffName(st.email),h('small',null,plural(st.bills,'bill','bills'))),st.rev/maxStaffRev,inr(st.rev));
    })),
    panel('Busiest hours',t(perLabel),pbills.length>0&&h('div',null,
      h('div',{className:'hrs'},open.map(function(v,i){
        return h('i',{key:i,className:v===maxHour?'top':'',title:hour12(h0+i)+', '+plural(v,'bill','bills'),style:{height:(v/maxHour*100)+'%'}});
      })),
      h('div',{className:'hrs-x'},open.map(function(v,i){return h('span',{key:i},i%every===0?hour12(h0+i):'');}))))
  );
}

// ── BILL MODAL ─────────────────────────────────────
function BillModal(props){
  var cust=props.cust,onClose=props.onClose,onSavePhone=props.onSavePhone;
  var updateCustomer=props.updateCustomer;
  // UPI ID from live config (falls back to the build-time constant for older callers)
  var upiId=props.upiId!=null?props.upiId:UPI_ID;
  // Payment QR: the uploaded one, else one made from the UPI ID with this bill's amount.
  var shopQr=validUpiQr(props.upiQrText);
  // Account for the tappable link in text bills (a QR can't be sent as text): always the one
  // inside the uploaded QR, so the link and the printed code can't pay different people.
  var payee=shopQr?payeeOf(shopQr):upiId;
  if(!/^[a-zA-Z0-9.\-_]{2,}@[a-zA-Z][a-zA-Z0-9.\-_]{1,}$/.test(payee||''))payee='';
  var payLink=shopQr||(upiId&&finalTotal(cust)>0?upiLinkFor(upiId,finalTotal(cust),HOTEL_NAME):'');
  // Only show a bill number once it is actually assigned at settle. Printing the
  // preview (lastBillNo+1) on an unsettled order risked handing two customers the
  // same INV number if another order settled first.
  var displayBillNo=cust.bill_no||null;
  var t=finalTotal(cust);
  var _editN=useState(cust.name||'');var editName=_editN[0];var setEditName=_editN[1];
  var _editP=useState(cust.phone||'');var editPhone=_editP[0];var setEditPhone=_editP[1];
  var _edited=useState(false);var edited=_edited[0];var setEdited=_edited[1];
  var billRef=React.useRef(null);

  function saveEdits(){
    var nm=editName.trim();
    var ph=editPhone.trim().replace(/\D/g,'');
    if(!nm){oops('Customer name cannot be empty.');return;}
    if(ph&&ph.length!==10){oops('Phone must be 10 digits (or empty).');return;}
    updateCustomer(cust.id,{name:nm,phone:ph}).then(function(ok){if(ok){setEdited(false);say('Customer details updated.');}});
  }

  function pad(s,n){s=String(s);while(s.length<n)s+=' ';return s;}
  function padL(s,n){s=String(s);while(s.length<n)s=' '+s;return s;}

  function billText(){
    var lines=[];
    // Header
    lines.push('*GAVTHAN*');
    lines.push('_Receipt / Bill'+(displayBillNo?' '+fmtBill(displayBillNo):'')+'_');
    lines.push('');
    lines.push('Customer: *'+cust.name+'*');
    lines.push('Room/Table: *'+cust.room+'*');
    var billTs=billDateTime(cust)||cust.date;
    lines.push('Date: '+dateOf(billTs)+'   Time: '+timeOf(billTs));
    if(cust.phone) lines.push('Phone: '+maskPhone(cust.phone));
    lines.push('');
    // Monospace table — WhatsApp renders triple-backtick blocks in fixed-width font
    lines.push('```');
    lines.push('Item             Qty  Rate    Amt');
    lines.push('----------------------------------');
    cust.items.forEach(function(i){
      var nm=i.name.length>16?i.name.substring(0,15)+'.':i.name;
      lines.push(pad(nm,17)+padL(i.qty,3)+'  '+padL('Rs'+i.price,6)+'  '+padL('Rs'+(i.price*i.qty),6));
    });
    lines.push('----------------------------------');
    var dA=discountAmt(cust),aA=adjustAmt(cust);
    if(dA>0||cust.adjustment_on&&aA!==0){
      lines.push(pad('Subtotal',24)+padL('Rs'+rawTotal(cust),8));
      if(dA>0) lines.push(pad('Discount ('+cust.discount_pct+'%)',24)+padL('-Rs'+dA,8));
      if(cust.adjustment_on&&aA!==0) lines.push(pad('Adjustment',24)+padL((aA>0?'+':'')+'Rs'+aA,8));
    }
    lines.push(pad('TOTAL',24)+padL('Rs'+t,8));
    lines.push('```');
    if((cust.discount_on||cust.adjustment_on)&&cust.reason){
      lines.push('Reason: '+cust.reason);
    }
    // UPI payment link (UPI VPA must NOT be URL-encoded; @ is literal)
    if(payee){
      var amt=Math.round(Number(t)); // integer rupees, no decimals
      // Standard NPCI UPI deep link spec — pa unencoded, pn/tn encoded
      var upiLink='upi://pay?pa='+payee
        +'&pn='+encodeURIComponent(HOTEL_NAME)
        +'&am='+amt
        +'&cu=INR'
        +'&tn='+encodeURIComponent(HOTEL_NAME+' bill');
      lines.push('');
      lines.push('💳 *PAY ₹'+amt+' INSTANTLY*');
      lines.push('Tap the link below — your UPI app opens with ₹'+amt+' pre-filled:');
      lines.push(upiLink);
    }
    lines.push('');
    lines.push('_Thank you for visiting Gavthan!_');
    return lines.join('\n');
  }

  // Ask for phone if not already saved (or invalid), and persist it to customer DB
  function ensurePhone(cb){
    var ph=normPhone(cust.phone);
    if(ph.length===10){cb(ph);return;}
    askFor({title:"Customer's mobile number",body:'It is saved with this bill.',label:'Mobile number',type:'tel',value:cust.phone||'',ok:'Continue',
      check:function(v){return normPhone(v).length===10?'':'Phone must be a 10-digit Indian mobile number.';} // tolerates +91 / leading 0 / spaces
    }).then(function(v){
      if(v===null)return;
      var clean=normPhone(v);
      if(onSavePhone)onSavePhone(clean);
      cb(clean);
    });
  }

  // Send the properly formatted text bill to the customer on WhatsApp. Uses the
  // number from the bill window (ensurePhone) to open a direct chat — no manual
  // contact picking — and pre-fills billText() (bold header, itemised table, UPI
  // pay link, thank-you).
  function sendWhatsApp(){
    if(t===0){oops('Cannot send a zero-amount bill. Add items first.');return;}
    ensurePhone(function(phone){
      var waPhone=phone.length===10?'91'+phone:phone;
      var url='https://wa.me/'+waPhone+'?text='+encodeURIComponent(billText());
      window.open(url,'_blank');
    });
  }

  function sendSMS(){
    if(t===0){oops('Cannot send a zero-amount bill. Add items first.');return;}
    ensurePhone(function(phone){
      // Strip WhatsApp-only markup (*, _, ```), otherwise SMS shows literal asterisks/backticks.
      var body=billText().replace(/```/g,'').replace(/[*_]/g,'');
      var url='sms:+91'+phone+'?body='+encodeURIComponent(body);
      window.location.href=url;
    });
  }
  function printBill(){
    if(t===0){oops('Cannot print a zero-amount bill. Add items first.');return;}
    var bill=buildBillHTML();
    var title=(cust.name||'Bill').replace(/[^a-zA-Z0-9]/g,'')+'_'+t;
    // Strip @page/@media print from the embedded css — we re-apply @page at the top of fullCss.
    var cleanCss=bill.css
      .replace(/@page\s*\{[^}]*\}/g,'')
      .replace(/@media\s+print\s*\{[^}]*\}/g,'');
    var fullCss='@page{size:80mm auto;margin:3mm}'+cleanCss;
    printInNewWindow(title,fullCss,bill.body);
  }
  // Payment block: the QR, drawn dot-for-dot, never a resized photo. No "Amount" line.
  // The UPI ID is printed only if the code is too dense to draw, so the bill stays payable.
  function payBlock(){
    var qr=payLink?qrPngDataUrl(payLink,240):null;
    if(!payee&&!qr)return '';
    return '<hr><div style="text-align:center;font-size:11px;margin-top:6px"><b>'+(qr?'Scan to pay (UPI)':'Pay via UPI')+'</b>'
      +(qr?'<br/><img src="'+qr.url+'" width="150" height="150" style="image-rendering:pixelated;image-rendering:crisp-edges;margin:4px auto;display:block" alt="UPI QR"/>':'')
      +(qr?'':'<br/>'+escHtml(payee))+'</div>';
  }
  // Builds the receipt HTML used by both Print and JPEG export (identical layout)
  function buildBillHTML(){
    var css='*{box-sizing:border-box}body{font-family:"Courier New",monospace;font-size:12px;padding:14px;max-width:320px;margin:0 auto}h2{text-align:center;font-size:18px;letter-spacing:3px;margin-bottom:2px}.sub{text-align:center;font-size:11px;color:#666;margin-bottom:12px;border-bottom:1px dashed #ccc;padding-bottom:8px}.inf{display:flex;justify-content:space-between;font-size:11px;margin-bottom:2px}hr{border:1px dashed #bbb;margin:7px 0}table{width:100%;border-collapse:collapse;font-size:12px}th{padding:3px 0;border-bottom:1px solid #999;text-align:left;font-weight:bold}th:not(:first-child),td:not(:first-child){text-align:right}td{padding:3px 0;border-bottom:1px dotted #eee}.sl{display:flex;justify-content:space-between;font-size:11px;margin:2px 0}.tot{display:flex;justify-content:space-between;font-size:15px;font-weight:bold;padding-top:8px;border-top:2px solid #333;margin-top:6px}.foot{text-align:center;font-size:11px;color:#666;margin-top:14px;border-top:1px dashed #ccc;padding-top:8px}';
    var rows=cust.items.map(function(i){return'<tr><td>'+escHtml(i.name)+'</td><td>'+(Number(i.qty)||0)+'</td><td>&#8377;'+(Number(i.price)||0)+'</td><td>&#8377;'+((Number(i.price)||0)*(Number(i.qty)||0))+'</td></tr>';}).join('');
    var dA=discountAmt(cust),aA=adjustAmt(cust);
    var breakdown='';
    if(dA>0||cust.adjustment_on&&aA!==0){
      breakdown+='<div class="sl"><span>Subtotal</span><span>&#8377;'+rawTotal(cust)+'</span></div>';
      if(dA>0) breakdown+='<div class="sl"><span>Discount ('+(Number(cust.discount_pct)||0)+'%)</span><span>-&#8377;'+dA+'</span></div>';
      if(cust.adjustment_on&&aA!==0) breakdown+='<div class="sl"><span>Adjustment</span><span>'+(aA>0?'+':'')+'&#8377;'+aA+'</span></div>';
      if(cust.reason) breakdown+='<div class="sl" style="color:#666;font-style:italic"><span>Reason:</span><span>'+escHtml(cust.reason)+'</span></div>';
    }
    // Date/time shown on the bill = the immutable official Bill Date & Time (see billDateTime)
    var billTs=billDateTime(cust)||cust.date;
    var body='<h2>GAVTHAN</h2><div class="sub">Receipt / Bill'+(displayBillNo?' '+fmtBill(displayBillNo):'')+'</div><div class="inf"><span><b>'+escHtml(cust.name)+'</b></span><span>'+escHtml(dateOf(billTs))+'</span></div><div class="inf"><span>Room/Table: <b>'+escHtml(cust.room)+'</b></span><span>'+escHtml(timeOf(billTs))+'</span></div>'+(cust.phone?'<div class="inf"><span>Ph: '+escHtml(maskPhone(cust.phone))+'</span></div>':'')+'<hr><table><thead><tr><th>Item</th><th>Qty</th><th>Rate</th><th>Amt</th></tr></thead><tbody>'+rows+'</tbody></table><hr>'+breakdown+'<div class="tot"><span>TOTAL</span><span>&#8377;'+t+'</span></div>'+payBlock()+'<div class="foot">Thank you for visiting Gavthan!<br>Please come again.</div>';
    return {css:css,body:body};
  }

  function saveJPEG(){
    if(t===0){oops('Cannot save a zero-amount bill. Add items first.');return;}
    renderBillCanvas(function(canvas){
      var fname=(cust.name||'Bill').replace(/[^a-zA-Z0-9]/g,'')+'_'+t+'.jpg';
      canvas.toBlob(function(blob){
        if(!blob){oops('Could not generate image.');return;}
        var url=URL.createObjectURL(blob);
        var a=document.createElement('a');
        a.href=url;a.download=fname;
        document.body.appendChild(a);a.click();document.body.removeChild(a);
        setTimeout(function(){URL.revokeObjectURL(url);},1000);
      },'image/jpeg',0.9);
    },function(e){oops('Image export failed: '+e.message);});
  }
  function savePDF(){lib.jsPDF().then(writePDF).catch(libFail);}
  function writePDF(jsPDF){
    if(t===0){oops('Cannot save a zero-amount bill. Add items first.');return;}
    renderBillCanvas(function(canvas){
      try{
        // Page width fixed at 80mm (thermal receipt width); height scales to content so the
        // whole bill lands on ONE page with no clipping. mm units, portrait.
        var pageWmm=80;
        var pageHmm=pageWmm*(canvas.height/canvas.width);
        var pdf=new jsPDF({orientation:'portrait',unit:'mm',format:[pageWmm,pageHmm]});
        var img=canvas.toDataURL('image/jpeg',0.92);
        pdf.addImage(img,'JPEG',0,0,pageWmm,pageHmm);
        var fname=(cust.name||'Bill').replace(/[^a-zA-Z0-9]/g,'')+'_'+t+'.pdf';
        pdf.save(fname);
      }catch(e){oops('PDF export failed: '+e.message);}
    },function(e){oops('PDF export failed: '+e.message);});
  }
  // Shared renderer: writes the bill HTML into an offscreen iframe (identical markup to
  // print/JPEG), rasterizes via html2canvas, hands the canvas to onDone. Used by both
  // saveJPEG and savePDF so the two outputs are pixel-identical.
  function renderBillCanvas(onDone,onErr){
    lib.html2canvas().then(function(html2canvas){drawBill(html2canvas,onDone,onErr);},libFail);
  }
  function drawBill(html2canvas,onDone,onErr){
    var bill=buildBillHTML();
    var iframe=document.createElement('iframe');
    iframe.style.cssText='position:fixed;left:-9999px;top:0;width:380px;height:1200px;border:0;background:#fff';
    document.body.appendChild(iframe);
    var doc=iframe.contentDocument||iframe.contentWindow.document;
    var fullHtml='<!DOCTYPE html><html><head><meta charset="UTF-8"/><style>'+bill.css+'</style></head><body>'+bill.body+'</body></html>';
    doc.open();doc.write(fullHtml);doc.close();
    setTimeout(function(){
      var body=doc.body;
      html2canvas(body,{backgroundColor:'#ffffff',scale:2,width:body.scrollWidth,height:body.scrollHeight,windowWidth:body.scrollWidth,windowHeight:body.scrollHeight}).then(function(canvas){
        if(iframe.parentNode) document.body.removeChild(iframe);
        try{onDone(canvas);}catch(e){if(onErr)onErr(e);}
      }).catch(function(e){
        if(iframe.parentNode) document.body.removeChild(iframe);
        if(onErr)onErr(e);
      });
    },200);
  }
  function thermalPrint(){
    if(t===0){oops('Cannot print a zero-amount bill.');return;}
    try{
      var bytes=ESCPOS.encodeBill(cust,{hotel:HOTEL_NAME,upi:payee,previewBillNo:displayBillNo,qrModules:payLink?qrModules(payLink):null});
      ThermalPrinter.print(bytes).catch(function(e){
        oops('Thermal print failed: '+e.message+'\n\nTip: Choose the connection in Settings → General → Thermal Printer, or use PDF/JPEG instead.');
      });
    }catch(e){
      oops('Encode error: '+e.message);
    }
  }
  return h(Modal,{onClose:onClose,label:tr('Bill')+': '+cust.name},
      h('div',{className:'mhdr'},h('span',{className:'mhdr-t',translate:'no'},tr('Bill')+': '+cust.name),ib('x','Close',onClose)),
      h('div',{className:'share'},
        h('button',{type:'button',onClick:thermalPrint},btn('receipt','Thermal')),
        h('button',{type:'button',onClick:sendWhatsApp},btn('message','WhatsApp')),
        h('button',{type:'button',onClick:sendSMS},btn('smartphone','SMS')),
        h('button',{type:'button',onClick:savePDF},btn('file','PDF')),
        h('button',{type:'button',onClick:saveJPEG},btn('image','JPEG'))
      ),
      h('div',{className:'mbody'},
        // Editable customer details at checkout
        h('div',{className:'op-adj',style:{margin:'0 0 16px'}},
          h('label',null,h('span',{className:'lbl'},tr('Name')),
            h('input',{value:editName,onChange:function(e){setEditName(e.target.value);setEdited(true);},placeholder:tr('Customer name')})),
          h('label',null,h('span',{className:'lbl'},tr('Phone')),
            h('input',{value:editPhone,onChange:function(e){setEditPhone(e.target.value);setEdited(true);},placeholder:tr('10 digits'),type:'tel'})),
          edited&&h('button',{className:'btn btn-a',style:{gridColumn:'1/-1'},onClick:saveEdits},btn('save','Save Changes'))
        ),
        // White paper in both themes: it has to look like the printed bill.
        h('div',{className:'slip'},h('div',{ref:billRef,className:'receipt cur-order',translate:'no'},
        h('div',{style:{textAlign:'center',marginBottom:12}},h('div',{style:{fontSize:18,fontWeight:600,letterSpacing:3}},'GAVTHAN'),h('div',{style:{fontSize:13,color:'var(--text-2)'}},'Receipt / Bill')),
        h('div',{style:{display:'flex',justifyContent:'space-between',fontSize:13,marginBottom:2}},h('b',null,cust.name),h('span',null,dateOf(billDateTime(cust)||cust.date))),
        h('div',{style:{fontSize:13,marginBottom:2}},'Room/Table: ',h('b',null,cust.room)),
        cust.phone&&h('div',{style:{fontSize:13,marginBottom:4}},'Ph: ',h('b',null,maskPhone(cust.phone))),
        h('div',{className:'hr'}),
        h('table',{style:{width:'100%',fontSize:13,borderCollapse:'collapse'}},
          h('thead',null,h('tr',null,['Item','Qty','Rate','Amt'].map(function(hd,i){return h('th',{key:hd,style:{textAlign:i===0?'left':'right',padding:'3px 0',borderBottom:'1px solid var(--border)',fontWeight:600}},hd);}))),
          h('tbody',null,cust.items.map(function(it){return h('tr',{key:it.id},h('td',{style:{padding:'4px 0'}},it.name),h('td',{style:{textAlign:'right',padding:'4px 0'}},it.qty),h('td',{style:{textAlign:'right',padding:'4px 0'}},'₹'+it.price),h('td',{style:{textAlign:'right',padding:'4px 0',fontWeight:600}},'₹'+(it.price*it.qty)));}))
        ),
        h('div',{className:'hr'}),
        (function(){
          var dA=discountAmt(cust),aA=adjustAmt(cust);
          if(!(dA>0||cust.adjustment_on&&aA!==0)) return null;
          var rowsB=[h('div',{key:'s',style:{display:'flex',justifyContent:'space-between',fontSize:13,marginBottom:2}},
            h('span',{style:{color:'var(--text-2)'}},'Subtotal'),h('span',null,'₹'+rawTotal(cust)))];
          if(dA>0) rowsB.push(h('div',{key:'d',style:{display:'flex',justifyContent:'space-between',fontSize:13,marginBottom:2,color:'var(--green)'}},
            h('span',null,'Discount ('+cust.discount_pct+'%)'),h('span',null,'-₹'+dA)));
          if(cust.adjustment_on&&aA!==0) rowsB.push(h('div',{key:'a',style:{display:'flex',justifyContent:'space-between',fontSize:13,marginBottom:2,color:aA<0?'var(--green)':'var(--red)'}},
            h('span',null,'Adjustment'),h('span',null,(aA>0?'+':'')+'₹'+aA)));
          if((cust.discount_on||cust.adjustment_on)&&cust.reason) rowsB.push(h('div',{key:'r',style:{fontSize:13,color:'var(--text-2)',fontStyle:'italic',marginBottom:2}},'Reason: '+cust.reason));
          return h('div',{style:{marginBottom:6}},rowsB);
        })(),
        h('div',{style:{display:'flex',justifyContent:'space-between',fontWeight:600,fontSize:16}},h('span',null,'Total'),h('span',{style:{color:'var(--primary-ink)'}},'₹'+t)),
        h('div',{style:{textAlign:'center',fontSize:13,color:'var(--text-2)',marginTop:12}},'Thank you for visiting Gavthan!')
        )),
        // Bottom actions — same Cancel/Print pattern as the KOT modal.
        h('div',{className:'two'},
          h('button',{className:'btn',onClick:onClose},tr('Cancel')),
          h('button',{className:'btn btn-a',onClick:printBill},btn('printer','Print'))
        )
      )
  );
}

// ── RESET PASSWORD SCREEN ──────────────────────────
function ResetPasswordScreen(props){
  var _p1=useState('');var p1=_p1[0];var setP1=_p1[1];
  var _p2=useState('');var p2=_p2[0];var setP2=_p2[1];
  var _err=useState('');var err=_err[0];var setErr=_err[1];
  var _ok=useState(false);var ok=_ok[0];var setOk=_ok[1];
  var _busy=useState(false);var busy=_busy[0];var setBusy=_busy[1];
  function submit(){
    if(p1.length<6){setErr('Password must be at least 6 characters.');return;}
    if(p1!==p2){setErr('Passwords do not match.');return;}
    setBusy(true);setErr('');
    supa.auth.updateUser({password:p1}).then(function(r){
      setBusy(false);
      if(r.error){setErr(r.error.message);return;}
      setOk(true);
      signOut();
    }).catch(function(e){setBusy(false);setErr(e.message);});
  }
  return h('div',{className:'login-wrap'},
    h('div',{className:'login-box'},
      h('div',{className:'login-logo',translate:'no'},h('span',{className:'login-mr',lang:'mr'},'गावठाण'),h('em',null,'Gavthan')),
      h('div',{className:'login-sub'},t('Set a new password')),
      ok
        ? h('div',null,
            h('div',{className:'msg-ok',style:{lineHeight:1.7}},t('Password updated. Sign in with the new one.')),
            h('button',{className:'btn btn-a',style:{width:'100%',justifyContent:'center',marginTop:8},onClick:props.onDone},t('Back to sign in'))
          )
        : h('div',null,
            err&&h('div',{className:'msg-err',role:'alert'},t(err)),
            h('div',{className:'fld'},h('label',null,t('New password')),
              h('input',{type:'password',value:p1,onChange:function(e){setP1(e.target.value);},placeholder:t('At least 6 characters')})),
            h('div',{className:'fld',style:{marginBottom:16}},h('label',null,t('Same password again')),
              h('input',{type:'password',value:p2,onChange:function(e){setP2(e.target.value);},placeholder:t('Type it once more'),
                onKeyDown:function(e){if(e.key==='Enter')submit();}})),
            h('button',{className:'btn btn-a',style:{width:'100%',justifyContent:'center'},onClick:submit,disabled:busy},
              busy&&h('span',{className:'spin'}),t('Set password'))
          )
    )
  );
}

// ── ERROR BOUNDARY ─────────────────────────────────
// Last-resort guard: any render/runtime error is caught here so a single bad
// row or state bug shows a recoverable "Reload" card instead of a blank screen.
function ErrorBoundary(props){return h(ErrorBoundaryClass,props);}
var ErrorBoundaryClass=(function(){
  function EB(p){React.Component.call(this,p);this.state={err:null};}
  EB.prototype=Object.create(React.Component.prototype);
  EB.prototype.constructor=EB;
  EB.getDerivedStateFromError=function(err){return {err:err};};
  EB.prototype.componentDidCatch=function(err,info){try{console.error('[ErrorBoundary]',err,info);}catch(e){}};
  EB.prototype.render=function(){
    if(this.state.err){
      return h('div',{className:'login-wrap'},
        h('div',{className:'login-box',style:{maxWidth:420,textAlign:'center'}},
          h('div',{className:'login-logo',translate:'no'},h('span',{className:'login-mr',lang:'mr'},'गावठाण'),h('em',null,'Gavthan')),
          h('div',{className:'ttl',style:{marginTop:16}},t('This screen stopped working')),
          h('div',{className:'hint'},t('Saved orders are safe. Reload to carry on.')),
          h('button',{className:'btn btn-a',style:{width:'100%',justifyContent:'center'},onClick:function(){window.location.reload();}},t('Reload'))
        )
      );
    }
    return this.props.children;
  };
  return EB;
})();

// ── ROOT ───────────────────────────────────────────
// Sign out. With no connection the server cannot be told, so the sign-in kept on this
// device is removed here; otherwise "Sign out" would do nothing.
function signOut(){
  return supa.auth.signOut().then(function(r){
    if(!r||!noNet(r.error))return;
    try{localStorage.removeItem(supa.auth.storageKey);}catch(e){}
    forgetOrders(window.localStorage);
    window.location.reload();
  });
}
function noNet(e){return navigator.onLine===false||!!(e&&e.name==='AuthRetryableFetchError');}
function Root(){
  var _user=useState(undefined);var user=_user[0];var setUser=_user[1];
  var _recovery=useState(false);var recovery=_recovery[0];var setRecovery=_recovery[1];
  useEffect(function(){
    if(!isConfigured)return;
    // Detect password recovery link (Supabase appends #type=recovery to URL)
    if((window.location.hash||'').indexOf('type=recovery')!==-1){
      setRecovery(true);
    }
    var unsub=supa.auth.onAuthStateChange(function(event,session){
      if(event==='PASSWORD_RECOVERY'){setRecovery(true);return;}
      if(session&&session.user){setUser(session.user);}
      else if(event==='SIGNED_OUT'){forgetOrders(window.localStorage);setUser(null);}
      // Any other event without a session: getSession below decides, it knows why.
    });
    supa.auth.getSession().then(function(r){
      setUser(r.data&&r.data.session?r.data.session.user:noNet(r.error)?savedUser():null);
    });
    return function(){unsub.data&&unsub.data.subscription&&unsub.data.subscription.unsubscribe();};
  },[]);
  if(!isConfigured)return h(SetupScreen,null);
  if(recovery)return h(ResetPasswordScreen,{onDone:function(){
    setRecovery(false);
    // Clean the recovery hash from URL
    if(window.history&&window.history.replaceState){
      window.history.replaceState(null,'',window.location.pathname+window.location.search);
    }
  }});
  if(user===undefined)return h('div',{style:{display:'flex',alignItems:'center',justifyContent:'center',minHeight:'100vh'}},h('span',{className:'spin'}));
  if(!user)return h(LoginScreen,null);
  // key=user.id → a different user signing in on the same device fully remounts
  // App, so no stale orders/selection/bill-modal/role from the previous session
  // linger on screen while data re-fetches.
  return h(ErrorBoundary,null,h(App,{key:user.id,user:user}));
}

// Mounted from main.js entry (App root exported below)



export { Root };
