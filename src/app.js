// ============================================================================
// app.js — Gavthan billing app (converted from monolithic index.html)
//
// This file preserves the original, battle-tested runtime logic verbatim. The
// only changes from the monolith are:
//   * ES module imports replace CDN <script> globals
//   * Globals the original code expects (React, ReactDOM, supabase, Sortable,
//     html2canvas, XLSX, ESCPOS, ThermalPrinter) are bound below so the body
//     needs no edits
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
import Sortable from 'sortablejs';
import html2canvas from 'html2canvas';
import { jsPDF } from 'jspdf';
import * as XLSX from 'xlsx';
import { ESCPOS, ThermalPrinter } from './thermal-print.js';
import { createLiquidBar } from './liquid-bar.js';
import { validUpiQr, payeeOf, upiLinkFor, qrModules, qrPngDataUrl, readQrFromFile } from './upi-qr.js';

// ── Bind the names the original code references as globals ──
// The monolith called window.supabase.createClient(...); expose the same shape.
if (typeof window !== 'undefined') {
  window.supabase = window.supabase || { createClient };
}
// These are referenced bare (e.g. `Sortable.create`, `XLSX.utils`, `typeof html2canvas`).
/* eslint-disable no-unused-vars */


'use strict';

// ── CONFIG ─────────────────────────────────────────
var SUPABASE_URL    = (window.GH_CONFIG||{}).supabaseUrl  || '';
var SUPABASE_KEY    = (window.GH_CONFIG||{}).supabaseKey  || '';
var UPI_ID          = (window.GH_CONFIG||{}).upiId        || '';
var HOTEL_NAME      = (window.GH_CONFIG||{}).hotelName    || 'Gavthan';
var PARTNER_DISCOUNT= Number((window.GH_CONFIG||{}).partnerDiscount)||0;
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
var PALETTE   = [['#FAEEDA','#412402'],['#EAF3DE','#27500A'],['#FAECE7','#4A1B0C'],['#E6F1FB','#042C53'],['#EEEDFE','#26215C'],['#E1F5EE','#04342C'],['#FBEAF0','#4B1528'],['#FAE8E0','#3B1005']];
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
// <html data-theme> and calibrated dynamically in OKLCH so accents, tinted
// neutrals, ambient meshes, and text contrast stay crisp in both Light & Dark.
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

// ── Curated 2026 Solid Palettes & Spectrum ─────────────────────────────────
var ACCENTS=[
  {k:'terracotta',n:'Terracotta',p:'#c2591b'},
  {k:'indigo',n:'Indigo',p:'#5b61f6'},
  {k:'forest',n:'Forest',p:'#15804b'},
  {k:'ocean',n:'Ocean',p:'#0284c7'},
  {k:'plum',n:'Plum',p:'#8b5cf6'},
  {k:'rose',n:'Rose',p:'#e11d48'},
  {k:'crimson',n:'Crimson',p:'#c81e32'},
  {k:'amber',n:'Amber',p:'#d97706'},
  {k:'lime',n:'Lime',p:'#65a30d'},
  {k:'teal',n:'Teal',p:'#0d9488'},
  {k:'blue',n:'Blue',p:'#2563eb'},
  {k:'slate',n:'Slate',p:'#475569'}
];
// 12 perceptual spectrum stops for quick custom colour selection (plus native picker).
var SPECTRUM=[
  '#e11d48','#f97316','#eab308','#65a30d',
  '#10b981','#0d9488','#06b6d4','#2563eb',
  '#6366f1','#8b5cf6','#d946ef','#475569'
];
function swatchPreviewCss(p){
  var lch=rgbToOklch.apply(null,hexRgb(p));
  var hi=oklchHex(Math.min(0.84,lch[0]+0.16),Math.max(0.04,lch[1]*0.82),(lch[2]+18)%360);
  var lo=oklchHex(Math.max(0.28,lch[0]-0.16),lch[1]*0.95,(lch[2]+344)%360);
  return 'radial-gradient(circle at 30% 26%, '+hi+' 0%, '+p+' 54%, '+lo+' 100%)';
}
function findAccent(k){for(var i=0;i<ACCENTS.length;i++)if(ACCENTS[i].k===k)return ACCENTS[i];return ACCENTS[0];}
function getAccent(){try{return localStorage.getItem('gv-accent')||'terracotta';}catch(e){return 'terracotta';}}
function getCustomHex(){try{return (localStorage.getItem('gv-accent-hex')||'#2563eb').toLowerCase();}catch(e){return '#2563eb';}}
function accentHex(k){return k==='custom'?getCustomHex():findAccent(k).p;}

// Apply OKLCH-calibrated accent tokens + subtle hue-tinted neutrals + contrast-safe ink.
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
  s.setProperty('--primary-ink-rgb',inkRgb);
  s.setProperty('--on-primary',opts.onColor||bestOnColor(primary));
  s.setProperty('--primary-tint','rgba('+rgb+','+(dark?'.16':'.10')+')');
  s.setProperty('--primary-tint-2','rgba('+rgb+','+(dark?'.28':'.19')+')');
  s.setProperty('--ring','0 0 0 3px rgba('+rgb+','+(dark?'.32':'.22')+')');
  // Subtle perceptual tinted neutrals (2026 editorial depth — no sterile grey slabs).
  var tc=C<0.028?0.004:Math.min(0.013,C*0.075);
  var bgHex=dark?oklchHex(0.135,tc*0.9,H):oklchHex(0.983,tc*0.85,H);
  var surfHex=dark?oklchHex(0.178,tc*1.0,H):'#ffffff';
  var surf2Hex=dark?oklchHex(0.220,tc*1.15,H):oklchHex(0.959,tc*1.05,H);
  var surf3Hex=dark?oklchHex(0.266,tc*1.25,H):oklchHex(0.928,tc*1.2,H);
  var brdHex=dark?'rgba(255,255,255,.09)':oklchHex(0.910,tc*1.1,H);
  var brdStrongHex=dark?'rgba(255,255,255,.16)':oklchHex(0.842,tc*1.25,H);
  s.setProperty('--bg',bgHex);
  s.setProperty('--surface',surfHex);
  s.setProperty('--surface-2',surf2Hex);
  s.setProperty('--surface-3',surf3Hex);
  s.setProperty('--border',brdHex);
  s.setProperty('--border-strong',brdStrongHex);
  s.setProperty('--glass',dark?'rgba('+rgbStr(surfHex)+',.76)':'rgba(255,255,255,.78)');
  var meta=document.querySelector('meta[name="theme-color"]');
  if(meta)meta.setAttribute('content',bgHex);
  return {primary:primary,H:H,C:C,dark:dark,rgb:rgb};
}

function applyAccent(k){
  var base=accentHex(k),s=document.documentElement.style;
  var res=setAccentVars(base);
  var analog=oklchHex(res.dark?0.64:0.58,Math.min(0.18,res.C*0.9),(res.H+28)%360);
  s.removeProperty('--accent-grad');
  s.setProperty('--page-grad',
    'radial-gradient(960px 640px at 96% -8%, rgba('+res.rgb+','+(res.dark?'.13':'.075')+'), transparent 58%),'
    +'radial-gradient(820px 560px at -8% 104%, rgba('+rgbStr(analog)+','+(res.dark?'.09':'.05')+'), transparent 58%),'
    +'var(--bg)');
}

// ── 2026 Aurora Mesh Gradients (20 curated harmonic palettes) ─────────────
// Each entry defines 3 aurora stops (s) + a vivid primary accent (a) + a crisp
// 2-stop button gradient (b). Rendered as soft multi-point mesh backdrops.
var GRADIENTS=[
  {k:'rose',n:'Rose',a:'#e11d74',s:['#241654','#9d3091','#ff8fab'],b:['#be185d','#e11d48']},
  {k:'dusk',n:'Dusk',a:'#6d4ce8',s:['#1b236b','#6d4ce8','#ff8c69'],b:['#5b3fe0','#7c3aed']},
  {k:'sunset',n:'Sunset',a:'#ea580c',s:['#431458','#c2410c','#fbbf24'],b:['#dc2626','#ea580c']},
  {k:'tangerine',n:'Tangerine',a:'#ea580c',s:['#c2410c','#f97316','#fde047'],b:['#c2410c','#ea580c']},
  {k:'amber',n:'Amber',a:'#d97706',s:['#78350f','#d97706','#fde68a'],b:['#b45309','#d97706']},
  {k:'candy',n:'Candy',a:'#a855f7',s:['#7e22ce','#ec4899','#fbcfe8'],b:['#7e22ce','#db2777']},
  {k:'blush',n:'Blush',a:'#4f46e5',s:['#3730a3','#60a5fa','#f5d0fe'],b:['#4338ca','#4f46e5']},
  {k:'reef',n:'Reef',a:'#0d9488',s:['#0f4c75','#14b8a6','#a5f3fc'],b:['#0369a1','#0d9488']},
  {k:'lagoon',n:'Lagoon',a:'#0284c7',s:['#0c2d6b','#0284c7','#67e8f9'],b:['#1d4ed8','#0284c7']},
  {k:'neon',n:'Neon',a:'#7c3aed',s:['#13112b','#7c3aed','#22d3ee'],b:['#6d28d9','#c026d3']},
  {k:'ember',n:'Ember',a:'#dc2626',s:['#450a0a','#dc2626','#fb923c'],b:['#b91c1c','#dc2626']},
  {k:'peach',n:'Peach',a:'#e11d48',s:['#881337','#fb7185','#fed7aa'],b:['#be123c','#e11d48']},
  {k:'sky',n:'Sky',a:'#2563eb',s:['#1e3a8a','#3b82f6','#bae6fd'],b:['#1d4ed8','#0284c7']},
  {k:'mint',n:'Mint',a:'#059669',s:['#064e3b','#10b981','#a7f3d0'],b:['#047857','#059669']},
  {k:'horizon',n:'Horizon',a:'#2563eb',s:['#0f172a','#2563eb','#f59e0b'],b:['#1e40af','#0284c7']},
  {k:'lime',n:'Lime',a:'#65a30d',s:['#1a2e05','#65a30d','#d9f99d'],b:['#3f6212','#4d7c0f']},
  {k:'orchid',n:'Orchid',a:'#c026d3',s:['#4a044e','#db2777','#f9a8d4'],b:['#a21caf','#db2777']},
  {k:'citrus',n:'Citrus',a:'#0284c7',s:['#1e3a8a','#06b6d4','#fde047'],b:['#0369a1','#0284c7']},
  {k:'absinthe',n:'Absinthe',a:'#0d9488',s:['#042f2e','#0d9488','#bef264'],b:['#0f766e','#0d9488']},
  {k:'ultraviolet',n:'Ultraviolet',a:'#7c3aed',s:['#2e1065','#7c3aed','#f472b6'],b:['#6d28d9','#9333ea']}
];
function gradMeshCss(s){
  return 'radial-gradient(circle at 18% 18%, '+s[2]+' 0%, transparent 62%),'
    +'radial-gradient(circle at 86% 84%, '+s[0]+' 0%, transparent 64%),'
    +'linear-gradient(145deg, '+s[0]+' 0%, '+s[1]+' 55%, '+s[2]+' 100%)';
}
function findGradient(k){for(var i=0;i<GRADIENTS.length;i++)if(GRADIENTS[i].k===k)return GRADIENTS[i];return GRADIENTS[0];}
function getMode(){try{return localStorage.getItem('gv-mode')==='gradient'?'gradient':'colour';}catch(e){return 'colour';}}
function getGradientKey(){try{return localStorage.getItem('gv-gradient')||'rose';}catch(e){return 'rose';}}

function applyGradient(k){
  var g=findGradient(k),s=document.documentElement.style;
  var dark=isDarkTheme();
  var b0=g.b[0],b1=g.b[1];
  if(dark){
    var l0=rgbToOklch.apply(null,hexRgb(b0)),l1=rgbToOklch.apply(null,hexRgb(b1));
    b0=oklchHex(Math.max(0.48,Math.min(0.76,l0[0]<0.48?l0[0]+0.10:l0[0])),Math.min(0.21,l0[1]),l0[2]);
    b1=oklchHex(Math.max(0.52,Math.min(0.80,l1[0]<0.52?l1[0]+0.10:l1[0])),Math.min(0.21,l1[1]),l1[2]);
  }
  setAccentVars(g.a,{onColor:bestOnColor(b0,b1)});
  s.setProperty('--accent-grad','linear-gradient(135deg, '+b0+' 0%, '+b1+' 100%)');
  var c0=g.s[0],c1=g.s[1],c2=g.s[2];
  s.setProperty('--page-grad',
    'radial-gradient(980px 660px at 96% -8%, rgba('+rgbStr(c1)+','+(dark?'.22':'.13')+'), transparent 58%),'
    +'radial-gradient(880px 620px at -6% 106%, rgba('+rgbStr(c2)+','+(dark?'.16':'.11')+'), transparent 58%),'
    +'radial-gradient(760px 520px at 50% 45%, rgba('+rgbStr(c0)+','+(dark?'.18':'.04')+'), transparent 66%),'
    +'var(--bg)');
}
function applyActivePalette(){
  if(getMode()==='gradient')applyGradient(getGradientKey());
  else applyAccent(getAccent());
}
function applyTheme(t){
  document.documentElement.setAttribute('data-theme',t);
  applyActivePalette();
}
applyTheme(getTheme()); // run at import time before first paint
if(window.matchMedia){
  try{
    var _mq=window.matchMedia('(prefers-color-scheme: dark)');
    var _onMq=function(){if(getThemePref()==='system')applyTheme(_mq.matches?'dark':'light');};
    if(_mq.addEventListener)_mq.addEventListener('change',_onMq);
    else if(_mq.addListener)_mq.addListener(_onMq);
  }catch(e){}
}

// Theme preference: light | dark | system (system follows the OS, stored as "no key").
function getThemePref(){try{var v=localStorage.getItem('gh-theme');if(v==='dark'||v==='light')return v;}catch(e){}return 'system';}
function osTheme(){return (window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches)?'dark':'light';}

// Appearance picker — contemporary 2026 studio with live stage preview,
// Light/Dark/System polarity, curated perceptual palettes, custom hue studio,
// and aurora mesh gradients. Persisted in localStorage.
function AppearanceModal(props){
  var _t=useState(getThemePref());var theme=_t[0];var setTheme=_t[1];
  var _a=useState(getAccent());var accent=_a[0];var setAccent=_a[1];
  var _h=useState(getCustomHex());var customHex=_h[0];var setCustomHex=_h[1];
  var _m=useState(getMode());var mode=_m[0];var setMode=_m[1];
  var _gk=useState(getGradientKey());var gkey=_gk[0];var setGkey=_gk[1];
  var _tab=useState(getMode());var tab=_tab[0];var setTab=_tab[1];
  function pickTheme(nx){
    try{if(nx==='system')localStorage.removeItem('gh-theme');else localStorage.setItem('gh-theme',nx);}catch(e){}
    applyTheme(nx==='system'?osTheme():nx);setTheme(nx);
  }
  function pickAccent(k){try{localStorage.setItem('gv-accent',k);localStorage.setItem('gv-mode','colour');}catch(e){}applyAccent(k);setAccent(k);setMode('colour');}
  function pickCustom(hx){
    var norm=(hx||'#2563eb').toLowerCase();
    try{localStorage.setItem('gv-accent-hex',norm);localStorage.setItem('gv-accent','custom');localStorage.setItem('gv-mode','colour');}catch(e){}
    setCustomHex(norm);applyAccent('custom');setAccent('custom');setMode('colour');
  }
  function pickGradient(k){try{localStorage.setItem('gv-gradient',k);localStorage.setItem('gv-mode','gradient');}catch(e){}applyGradient(k);setGkey(k);setMode('gradient');}
  var activeLabel=mode==='gradient'?findGradient(gkey).n:(accent==='custom'?customHex.toUpperCase():t(findAccent(accent).n));
  function accCard(key,name,hex){
    var on=mode==='colour'&&accent===key;
    return h('button',{key:key,type:'button',className:'acc-card'+(on?' on':''),onClick:function(){pickAccent(key);}},
      h('span',{className:'acc-orb',style:{background:swatchPreviewCss(hex)}},
        on?h('span',{className:'acc-ck'},ic('check',13)):null),
      h('span',{className:'acc-nm'},t(name)));
  }
  return h('div',{className:'ovl',onClick:props.onClose},
    h('div',{className:'modal appear-modal',style:{maxWidth:480},onClick:function(e){e.stopPropagation();}},
      h('div',{className:'mhdr'},
        h('div',{style:{display:'flex',alignItems:'center',gap:8}},
          h('span',{className:'appear-hdr-ic'},ic('palette',15)),
          h('span',{style:{fontWeight:600,fontSize:14,fontFamily:'var(--font-display)'}},t('Appearance'))),
        h('button',{className:'btn xs',onClick:props.onClose,'aria-label':'Close'},ic('x'))),
      h('div',{className:'mbody'},
        // Live stage preview — shows canvas wash, card elevation, ink contrast & button sheen
        h('div',{className:'appear-prev'},
          h('div',{className:'appear-prev-card'},
            h('div',{className:'appear-prev-top'},
              h('span',{className:'appear-prev-l'},t("Today's Sales")),
              h('span',{className:'appear-prev-chip'},activeLabel)),
            h('div',{className:'appear-prev-v'},'₹18,450'),
            h('div',{style:{display:'flex',alignItems:'center',gap:8,marginTop:11}},
              h('button',{type:'button',className:'btn btn-a xs'},btn('plus','New order')),
              h('button',{type:'button',className:'btn xs'},btn('printer','KOT')),
              h('span',{className:'appear-prev-pill'},t('Orders'))))),
        h('div',{className:'addbx-lbl',style:{marginTop:16}},t('Theme')),
        h('div',{className:'seg'},[
          ['light','Light','sun'],
          ['dark','Dark','moon'],
          ['system','System','monitor']
        ].map(function(o){
          return h('button',{key:o[0],type:'button',className:'seg-b'+(theme===o[0]?' on':''),onClick:function(){pickTheme(o[0]);}},
            ic(o[2],14),h('span',null,t(o[1])));
        })),
        // Colour / Gradient tabs
        h('div',{className:'seg',style:{marginTop:14}},[
          ['colour','Colour','palette'],
          ['gradient','Gradient','sparkles']
        ].map(function(o){
          return h('button',{key:o[0],type:'button',className:'seg-b'+(tab===o[0]?' on':''),onClick:function(){setTab(o[0]);}},
            ic(o[2],14),h('span',null,t(o[1])));
        })),
        tab==='colour'&&h('div',null,
          h('div',{className:'addbx-lbl',style:{marginTop:15}},t('Colour scheme')),
          h('div',{className:'acc-grid'},ACCENTS.map(function(a){return accCard(a.k,a.n,a.p);})),
          h('div',{className:'appear-custom-hdr'},
            h('div',null,
              h('div',{className:'addbx-lbl',style:{marginBottom:2}},t('Custom colour')),
              h('div',{className:'muted',style:{fontSize:11}},t('Tap a hue or pick any exact colour.'))),
            h('label',{className:'color-pick-pill'+(mode==='colour'&&accent==='custom'?' on':''),title:t('Pick custom hue')},
              h('span',{className:'color-pick-dot',style:{background:customHex}}),
              h('span',{className:'color-pick-hex'},customHex.toUpperCase()),
              h('input',{type:'color',value:customHex,onChange:function(e){pickCustom(e.target.value);},'aria-label':t('Pick custom hue')}))),
          h('div',{className:'mat-grid'},SPECTRUM.map(function(hx){
            var on=mode==='colour'&&accent==='custom'&&customHex===hx;
            return h('button',{key:hx,type:'button',className:'mat'+(on?' on':''),style:{background:hx,color:bestOnColor(hx)},title:hx,
              onClick:function(){pickCustom(hx);}}, on?ic('check',13):null);
          }))),
        tab==='gradient'&&h('div',null,
          h('div',{className:'addbx-lbl',style:{marginTop:15}},t('Aurora mesh')),
          h('div',{className:'grad-grid'},GRADIENTS.map(function(g){
            var on=mode==='gradient'&&gkey===g.k;
            return h('button',{key:g.k,type:'button',className:'grad-card'+(on?' on':''),onClick:function(){pickGradient(g.k);}},
              h('span',{className:'grad-prev',style:{background:gradMeshCss(g.s)}}, on?h('span',{className:'acc-ck'},ic('check',14)):null),
              h('span',{className:'acc-nm'},g.n));
          })))
      )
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
  'Light':'उजळ','Dark':'गडद','System':'सिस्टम','Accent colour':'ठळक रंग','Colour':'रंग','Gradient':'ग्रेडियंट','Aurora mesh':'ऑरोरा मेश','Colour scheme':'रंगसंगती','Custom colour':'स्वतःची रंगसंगती','Custom':'स्वतःची','Tap a hue or pick any exact colour.':'रंग निवडा किंवा स्वतःचा अचूक रंग निवडा.','Pick custom hue':'रंग निवडा','Primary button':'मुख्य बटण','Accent':'ठळक','Sign Out':'साइन आउट',
  // Login
  'Mobile number':'मोबाइल नंबर','Password':'पासवर्ड','Your password':'तुमचा पासवर्ड','Sign in':'साइन इन','Signing in…':'साइन इन करत आहे…',
  'Use email instead':'त्याऐवजी ईमेल वापरा','Use mobile number instead':'त्याऐवजी मोबाइल नंबर वापरा','Forgot password?':'पासवर्ड विसरलात?',
  'Restaurant billing · staff sign in':'रेस्टॉरंट बिलिंग · कर्मचारी साइन इन','No account? Ask your admin to add you.':'खाते नाही? तुमच्या अ‍ॅडमिनला तुम्हाला जोडायला सांगा.','Email':'ईमेल',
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
  'Revenue · last 7 days':'उत्पन्न · मागील ७ दिवस','Top items':'अव्वल आयटम','Top staff':'अव्वल कर्मचारी','Top categories':'अव्वल श्रेणी','No sales in this period.':'या कालावधीत विक्री नाही.',
  // Config / users
  'Add staff':'कर्मचारी जोडा','Online':'ऑनलाइन','Disabled':'बंद','you':'तुम्ही','Mobile':'मोबाइल','Last seen':'शेवटचे दिसले','Not set':'दिलेला नाही','Never':'कधीच नाही',
  'Change mobile number':'मोबाइल नंबर बदला','Add mobile number':'मोबाइल नंबर जोडा','Set new password':'नवीन पासवर्ड द्या','Email a reset link':'रीसेट लिंक ईमेल करा',
  'Make admin':'अ‍ॅडमिन करा','Make staff':'कर्मचारी करा','Disable sign-in':'साइन इन बंद करा','Enable sign-in':'साइन इन सुरू करा','Delete account':'खाते हटवा',
  'Users':'वापरकर्ते','Set password':'पासवर्ड सेट करा','Reset Pwd':'पासवर्ड रीसेट','Change mobile':'मोबाइल बदला','Add mobile':'मोबाइल जोडा',
  'Download Backup':'बॅकअप डाउनलोड','Restore from File':'फाइलमधून रिस्टोअर','Backup Now':'आता बॅकअप','List Backups':'बॅकअप यादी','Delete All':'सर्व हटवा',
  // Common
  'Loading…':'लोड होत आहे…','Search':'शोधा','Name':'नाव','Room':'रूम','Phone':'फोन','Today':'आज','Yesterday':'काल'
};
// Translate an interface string; unknown strings fall through unchanged.
function t(s){if(I18N_LANG!=='mr'||s==null)return s;var v=MR[s];return v!==undefined?v:s;}
function isMarathi(){return I18N_LANG==='mr';}
function setLang(l){try{localStorage.setItem('gv-lang',l);}catch(e){}I18N_LANG=l;location.reload();}
// Brand wordmark: Marathi spelling in Marathi mode, else English.
function brandMark(){return I18N_LANG==='mr'?'गावठाण':'Gavthan';}
function TranslateToggle(){
  var on=I18N_LANG==='mr';
  return h('button',{className:'theme-toggle tr'+(on?' on':''),translate:'no',
    title:on?'Show original (English)':'मराठीत पहा','aria-label':'Toggle language',
    onClick:function(){setLang(on?'en':'mr');}},
    h('svg',{width:16,height:16,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:2,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':'true'},
      h('path',{key:1,d:'m5 8 6 6'}),h('path',{key:2,d:'m4 14 6-6 2-3'}),h('path',{key:3,d:'M2 5h12'}),
      h('path',{key:4,d:'M7 2h1'}),h('path',{key:5,d:'m22 22-5-10-5 10'}),h('path',{key:6,d:'M14 18h6'})));
}

// ── HELPERS ────────────────────────────────────────
function tot(items){return items.reduce(function(s,i){return s+i.price*i.qty;},0);}
// Raw items total
function rawTotal(cust){return tot(cust.items||[]);}
// Discount amount = % of raw total, only if discount checkbox on
function discountAmt(cust){
  if(cust.discount_on&&Number(cust.discount_pct)>0)
    return Math.round(rawTotal(cust)*Number(cust.discount_pct)/100);
  return 0;
}
// Flat adjustment, only if adjustment checkbox on
function adjustAmt(cust){
  return cust.adjustment_on?(Number(cust.adjustment)||0):0;
}
// Grand total = items − discount + adjustment
function finalTotal(cust){
  return rawTotal(cust)-discountAmt(cust)+adjustAmt(cust);
}
function clr(cat,cats){var i=cats.indexOf(cat);var p=PALETTE[(i<0?0:i)%PALETTE.length];return{bg:p[0],tx:p[1]};}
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
      alert('Popup blocked. Receipt downloaded as HTML — open it and print from your browser.');
    }catch(e){alert('Print failed: popup blocked and download fallback errored ('+e.message+').');}
    return;
  }
  try{
    w.document.open();
    w.document.write(html);
    w.document.close();
  }catch(e){
    try{w.close();}catch(_){}
    alert('Print failed: '+e.message);
  }
}
// Format a bill number as INV-00001
function fmtBill(n){
  if(!n)return '';
  return 'INV-'+String(n).padStart(5,'0');
}
// Normalize an item's timestamps array (handles legacy data with just addedAt)
function itemTimes(it){
  if(Array.isArray(it.times)) return it.times;
  if(it.addedAt) return [it.addedAt];
  return [];
}
// Format a specific ISO timestamp (used for bill date — may be backdated)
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
function Chip(props){return h('span',{title:props.cat,style:{display:'inline-flex',color:clr(props.cat,props.cats).tx,flexShrink:0}},catIcon(props.cat,16));}

// ── Line icons ────────────────────────────────────
// One inline-SVG set (lucide geometry) at one stroke, taking the text colour —
// replaces the emoji that used to decorate every button and label. `ic(name)`
// returns an 18px glyph; pass a size for the few that differ.
var ICON_PATHS={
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
      h('div',{className:'login-logo'},h('em',null,'Gavthan')),
      h('div',{className:'login-sub'},'Supabase Setup Required'),
      h('div',{className:'setup-banner'},
        h('strong',null,'Step 1 — Create Supabase project:'),h('br',null),
        '1. Go to supabase.com → Sign up free',h('br',null),
        '2. New project → remember your DB password',h('br',null),
        '3. Project Settings → API → copy Project URL and anon/public key',h('br',null),
        '4. Paste into window.GH_CONFIG in this file',h('br',null),h('br',null),
        h('strong',null,'Step 2 — Create tables (run in Supabase → SQL Editor):'),h('br',null),
        h('code',{style:{display:'block',background:'var(--surface)',padding:'8px',borderRadius:4,margin:'6px 0',fontSize:10,lineHeight:1.5,whiteSpace:'pre',overflowX:'auto'}},sql)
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
    var em=(email.trim()||prompt('Enter your registered email:')||'').trim();
    if(!em)return;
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
      h('div',{className:'login-receipt'},
        h('div',{className:'rc-name'},'GAVTHAN'),
        h('div',{className:'rc-meta'},'Table 4 · 21 Nov · INV-00412'),
        h('hr',{className:'rc-rule'}),
        lines.map(function(r,i){return h('div',{className:'rc-row',key:i},h('span',null,r[0],' ',h('span',{className:'rc-q'},r[1])),h('span',null,r[2]));}),
        h('hr',{className:'rc-rule'}),
        h('div',{className:'rc-tot'},h('span',null,'Total'),h('span',null,'₹605')),
        h('div',{className:'rc-foot'},'Thank you for visiting Gavthan')
      )
    );
  }

  return h('div',{className:'login-wrap'},
    h('button',{type:'button',className:'login-appear-btn',title:'Appearance — colour & theme','aria-label':t('Appearance'),onClick:function(){setAppearOpen(true);}},
      ic('palette',15),h('span',null,t('Colours'))),
    h('div',{className:'login-stage'},
    loginReceipt(),
    h('div',{className:'login-box'},
      h('div',{className:'login-logo'},h('em',null,'Gavthan')),
      h('div',{className:'login-sub'}, locked?t('Account temporarily locked'):t('Restaurant billing · staff sign in')),
      locked
        ? h('div',{className:'lock-card',role:'alert'},
            h('div',{className:'lock-ic'},lockSvg()),
            h('div',{className:'lock-title'},'Too many attempts'),
            h('div',{className:'lock-msg'},'This account is locked after '+LOCK_MAX+' failed attempts. Another staff member can still sign in on this device.'),
            h('div',{className:'lock-timer'},fmtRemain(remain)),
            h('div',{className:'lock-timer-lbl'},'until this account can try again'),
            h('button',{className:'btn',style:{width:'100%',justifyContent:'center',marginTop:16},onClick:function(){setLockUntil(0);setLockEmail('');setEmail('');setPass('');setErr('');}},'Use a different account')
          )
        : confirmMsg
          ? h('div',null,
              h('div',{className:'msg-ok',style:{lineHeight:1.7}},confirmMsg),
              h('button',{className:'btn btn-a',style:{width:'100%',justifyContent:'center',marginTop:8},onClick:function(){setConfirmMsg('');}},'Back to sign in')
            )
          : h('div',null,
              err&&h('div',{className:'msg-err',role:'alert'},err),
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
              h('button',{className:'btn btn-a',style:{width:'100%',justifyContent:'center',marginBottom:10},onClick:doAuth,disabled:busy},
                busy&&h('span',{className:'spin'}),t('Sign in')),
              h('div',{style:{textAlign:'center',fontSize:11.5,marginBottom:8,display:'flex',justifyContent:'center',gap:16,flexWrap:'wrap'}},
                h('span',{className:'login-link',onClick:function(){setUseEmail(!useEmail);setErr('');}},useEmail?t('Use mobile number instead'):t('Use email instead')),
                h('span',{className:'login-link',onClick:doForgot},t('Forgot password?'))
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
  var _cats=useState(INIT_CATS);var cats=_cats[0];var setCats=_cats[1];
  var _menu=useState([]);var menu=_menu[0];var setMenu=_menu[1];
  var _custs=useState([]);var custs=_custs[0];var setCusts=_custs[1];
  var _users=useState([]);var users=_users[0];var setUsers=_users[1];
  var _selId=useState(null);var selId=_selId[0];var setSelId=_selId[1];
  var _billId=useState(null);var billId=_billId[0];var setBillId=_billId[1];
  var _appear=useState(false);var appearOpen=_appear[0];var setAppearOpen=_appear[1];
  // Preview bill number — peeks at lastBillNo+1 from config; only used for unsettled previews
  var _previewBN=useState(null);var previewBillNo=_previewBN[0];var setPreviewBillNo=_previewBN[1];
  var _dbOk=useState(null);var dbOk=_dbOk[0];var setDbOk=_dbOk[1];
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
  // Per-order write queue — serializes +/- item taps so a fast burst can't read the
  // same snapshot and lose increments.
  var itemQueueRef=React.useRef({});

  // ── Fetch all data from Supabase ──
  function fetchAll(silent){
    loadMenu()
      .then(function(d){setMenuErr('');setMenu(d);setDbOk(true);})
      .catch(function(e){setMenuErr('Menu error: '+e.message);setDbOk(false);});
    loadCats().then(setCats).catch(function(){});
    loadCustomers().then(setCusts).catch(function(e){setAppErr('Customers: '+e.message);});
    if(admin) loadUsers().then(setUsers).catch(function(){});
  }

  // ── Seed default data if tables are empty ──
  function seed(){
    supa.from('mh_menu').select('id').limit(1).then(function(r){
      if(!r.error&&(!r.data||r.data.length===0)){
        var rows=INIT_MENU.map(function(m){return{id:m.id,cat:m.cat,name:m.name,price:m.price};});
        supa.from('mh_menu').insert(rows).then(function(){});
        supa.from('mh_categories').upsert({id:'main',list:INIT_CATS}).then(function(){});
      }
    });
  }

  useEffect(function(){
    seed();
    fetchAll(true);
    // Fetch current user's record for display name + LIVE role/active enforcement.
    // Re-checked on an interval so a mid-session Disable / delete takes effect without
    // waiting for the user to sign out — closes the "no kill switch" gap.
    function refreshMe(){
      supa.from('mh_users').select('*').eq('id',user.id).maybeSingle()
        .then(function(r){
          if(!r.data)return;
          if(r.data.active===false||r.data.role==='deleted'){
            alert(r.data.role==='deleted'
              ?'Your account has been removed. Contact your admin.'
              :'Your account has been disabled. Contact your admin.');
            supa.auth.signOut();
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
    // Poll every 5s for live updates across devices
    var t=setInterval(fetchAll,5000);
    return function(){clearInterval(t);clearInterval(hb);clearInterval(cfgT);clearInterval(meT);};
  },[]);

  // ── Idle auto-logout with warning ──
  var _idleWarn=useState(false);var idleWarn=_idleWarn[0];var setIdleWarn=_idleWarn[1];
  useEffect(function(){
    if(!sessionTimeout||sessionTimeout<=0)return;
    var idleMs=sessionTimeout*60*1000;
    var warnMs=Math.max(0,idleMs-60*1000); // warn 1 minute before
    var timer,wtimer;
    function logout(){
      supa.auth.signOut();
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
  var _online=useState(navigator.onLine!==false);var online=_online[0];var setOnline=_online[1];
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
        return supa.from('mh_config').select('data').eq('id','app').maybeSingle().then(function(r){
          var cfg=(r.data&&r.data.data)||{};cfg.driveLast=nowIso;
          return supa.from('mh_config').upsert({id:'app',data:cfg});
        });
      }).catch(function(e){console.error('Auto backup failed:',e);});
    }
    check();
    var t=setInterval(check,5*60*1000);
    return function(){clearInterval(t);};
  },[driveInterval,driveLast]);

  function saveDriveInterval(iv){
    setDriveInterval(iv);
    supa.from('mh_config').select('data').eq('id','app').maybeSingle().then(function(r){
      var cfg=(r.data&&r.data.data)||{};cfg.driveInterval=iv;
      return supa.from('mh_config').upsert({id:'app',data:cfg});
    }).catch(showErr);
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
    // Merge into existing config so other keys (lastBillNo) aren't wiped
    supa.from('mh_config').select('data').eq('id','app').maybeSingle()
      .then(function(r){
        var cfg=(r.data&&r.data.data)||{};
        cfg.sessionTimeout=m;
        return supa.from('mh_config').upsert({id:'app',data:cfg});
      })
      .then(function(r){if(r&&r.error)showErr(new Error(sbErr(r.error)));})
      .catch(showErr);
  }

  // Save (or, with '', remove) the shared UPI QR. Read-merge-write so no other setting is lost.
  function saveUpiQr(text){
    var v=validUpiQr(text);
    setUpiQrText(v);
    return supa.from('mh_config').select('data').eq('id','app').maybeSingle()
      .then(function(r){
        if(r.error)throw new Error(sbErr(r.error));
        var cfg=(r.data&&r.data.data)||{};
        cfg.upiQrText=v;
        return supa.from('mh_config').upsert({id:'app',data:cfg});
      })
      .then(function(r){if(r&&r.error)throw new Error(sbErr(r.error));});
  }

  function showErr(e){setAppErr(e.message||String(e));}

  // ── Customer ops ──
  function addCust(name,room,phone,dateISO){
    var id=uuid();
    var d=dateISO||new Date().toISOString();
    var row={id:id,name:name,room:room,phone:phone,date:d,
      added_by:user.email,items:[],status:'active',created_at:new Date().toISOString()};
    // Return the promise (and rethrow) so the caller can keep the form open + show a
    // real error instead of a fake "added!" when the write fails offline.
    return supa.from('mh_customers').insert(row)
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));return fetchAll();})
      .then(function(){setSelId(id);setTab('orders');})
      .catch(function(e){showErr(e);throw e;});
  }
  function updateCustomer(cid,fields){
    setCusts(function(prev){return prev.map(function(c){return c.id===cid?Object.assign({},c,fields):c;});});
    supa.from('mh_customers').update(fields).eq('id',cid)
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));})
      .catch(function(e){showErr(e);fetchAll();});
  }
  function upsertItem(cid,mid,delta){
    // Chain each op after the previous one for the SAME order, so a rapid +/- burst
    // (or this device's own concurrent taps) can't read the same snapshot and lose
    // increments. Each op re-fetches the latest row before writing.
    var prev=itemQueueRef.current[cid]||Promise.resolve();
    var next=prev.then(function(){
    return supa.from('mh_customers').select('items').eq('id',cid).maybeSingle()
      .then(function(r){
        var live=(r.data&&r.data.items)||[];
        var items=live.slice();
        var idx=items.findIndex(function(i){return i.id===mid;});
        var nowIso=new Date().toISOString();
        if(idx!==-1){
          var ex=items[idx];
          var times=itemTimes(ex).slice();
          if(delta>0){ for(var k=0;k<delta;k++) times.push(nowIso); }
          else { for(var j=0;j<-delta;j++) times.pop(); }
          items[idx]=Object.assign({},ex,{qty:times.length,times:times});
          delete items[idx].addedAt; // drop legacy field
          items=items.filter(function(i){return (i.qty||0)>0;});
        } else {
          var mi=menu.find(function(m){return m.id===mid;});
          if(!mi||delta<1)return;
          items.push({id:mi.id,name:mi.name,cat:mi.cat,price:mi.price,qty:delta,times:Array.apply(null,{length:delta}).map(function(){return nowIso;})});
        }
        setCusts(function(p){return p.map(function(c){return c.id===cid?Object.assign({},c,{items:items}):c;});});
        return supa.from('mh_customers').update({items:items,updated_at:nowIso}).eq('id',cid);
      })
      .then(function(r){if(r&&r.error)throw new Error(sbErr(r.error));})
      .catch(function(e){showErr(e);fetchAll();});
    });
    itemQueueRef.current[cid]=next.catch(function(){}); // keep the chain alive on error
    return next;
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
    var cust=custs.find(function(c){return c.id===cid;});
    if(!cust)return;
    if(cust.status!=='active'){alert('This order is already settled.');return;}
    if(!admin&&cust.added_by!==user.email){alert('You can only settle your own orders. Ask an admin.');return;}
    if(!cust.items||cust.items.length===0){alert('Cannot settle an empty order. Add items first.');return;}
    var total=finalTotal(cust);
    if(total<=0){alert('Bill total must be greater than ₹0. Check the discount / adjustment.');return;}
    if((cust.discount_on||cust.adjustment_on)&&!(cust.reason||'').trim()){
      alert('A Reason is required when Discount or Adjustment is applied. Please fill the Reason field.');return;
    }
    if(settlingRef.current[cid])return; // in-flight guard — ignore double-taps
    if(!confirm('Settle this customer?'))return;
    settlingRef.current[cid]=true;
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
    // Atomic, server-side bill-number allocation (next_bill_no RPC from SECURITY-MIGRATION.sql).
    // .eq('status','active') makes the stamp idempotent: a concurrent settle updates 0 rows
    // and the DB's unique index on bill_no guarantees numbers can never collide.
    supa.rpc('next_bill_no')
      .then(function(r){
        if(r.error)throw new Error(sbErr(r.error));
        return supa.from('mh_customers').update({status:'settled',settled_at:settledAt,bill_no:r.data}).eq('id',cid).eq('status','active');
      })
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));syncBillStock(cid);return fetchAll();})
      .then(function(){if(selId===cid)setSelId(null);})
      .catch(showErr)
      .then(function(){delete settlingRef.current[cid];},function(){delete settlingRef.current[cid];});
  }
  function delCust(cid){
    var cust=custs.find(function(c){return c.id===cid;});
    if(!cust)return;
    if(!admin&&cust.added_by!==user.email){alert('You can only delete your own orders. Ask an admin.');return;}
    if(!confirm('Delete this record?'))return;
    supa.from('mh_customers').delete().eq('id',cid)
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));return fetchAll();})
      .then(function(){if(selId===cid)setSelId(null);})
      .catch(showErr);
  }
  function setDiscount(cid,pct){
    var p=Math.max(0,Math.min(100,Number(pct)||0)); // clamp 0–100% (input max is advisory only)
    var on=p>0;
    setCusts(function(prev){return prev.map(function(c){return c.id===cid?Object.assign({},c,{discount_on:on,discount_pct:p}):c;});});
    supa.from('mh_customers').update({discount_on:on,discount_pct:p}).eq('id',cid)
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));})
      .catch(function(e){showErr(e);fetchAll();});
  }
  function setAdjustment(cid,amt){
    var n=Math.max(-1000000,Math.min(1000000,Number(amt)||0)); // clamp to a sane ±10L range
    var on=n!==0;
    setCusts(function(prev){return prev.map(function(c){return c.id===cid?Object.assign({},c,{adjustment_on:on,adjustment:n}):c;});});
    supa.from('mh_customers').update({adjustment_on:on,adjustment:n}).eq('id',cid)
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));})
      .catch(function(e){showErr(e);fetchAll();});
  }

  // ── Menu ops ──
  function addMenuItem(cat,name,price){
    var row={id:uuid(),cat:cat,name:name,price:parseInt(price)};
    supa.from('mh_menu').insert(row)
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));return fetchAll();})
      .catch(showErr);
  }
  function updateMenuItem(id,name,price){
    supa.from('mh_menu').update({name:name,price:parseInt(price)}).eq('id',id)
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));return fetchAll();})
      .catch(showErr);
  }
  function deleteMenuItem(id){
    supa.from('mh_menu').delete().eq('id',id)
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));return fetchAll();})
      .catch(showErr);
  }
  function toggleMenuAvail(id,avail){
    supa.from('mh_menu').update({available:avail}).eq('id',id)
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));return fetchAll();})
      .catch(showErr);
  }
  function saveCats(newCats,oldCat,newCat){
    supa.from('mh_categories').upsert({id:'main',list:newCats})
      .then(function(r){if(r.error)throw new Error(sbErr(r.error));return fetchAll();})
      .catch(showErr);
    if(oldCat&&newCat&&oldCat!==newCat){
      supa.from('mh_menu').update({cat:newCat}).eq('cat',oldCat)
        .then(function(){fetchAll();}).catch(showErr);
    }
    if(!newCat&&oldCat){
      supa.from('mh_menu').delete().eq('cat',oldCat)
        .then(function(){fetchAll();}).catch(showErr);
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
      return fetchAll();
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
      fetchAll();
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
    var cur=u.phone||'';
    var input=prompt('Mobile number for '+(u.display_name||u.email)+'\n(they sign in with this number and their password; leave empty to remove):',cur);
    if(input===null)return;
    var ph=normPhone(input);
    if(input.trim()&&ph.length!==10){alert('Mobile number must be 10 digits.');return;}
    callUserAdmin({action:'set-phone',userId:u.id,phone:ph})
      .then(function(){fetchAll();alert(ph?'Mobile number saved.':'Mobile number removed.');})
      .catch(function(e){alert('Error: '+e.message);});
  }
  // A new password for someone who forgot theirs. Free: no SMS or email involved.
  function setUserPassword(u){
    var pw=prompt('New password for '+(u.display_name||u.email)+' (at least 6 characters).\nTell them in person; it works at once:','');
    if(pw===null)return;
    if(pw.length<6){alert('Password must be at least 6 characters.');return;}
    callUserAdmin({action:'set-password',userId:u.id,password:pw})
      .then(function(){alert('New password set.');})
      .catch(function(e){alert('Error: '+e.message);});
  }
  function toggleUserActive(id,current){
    callUserAdmin({action:'set-active',userId:id,active:!current})
      .then(function(){fetchAll();}).catch(showErr);
  }
  function changeUserRole(id,newRole){
    callUserAdmin({action:'set-role',userId:id,role:newRole})
      .then(function(){fetchAll();}).catch(showErr);
  }
  function deleteUser(id,email){
    if(!confirm('Delete user "'+email+'" PERMANENTLY?\n\nThis fully removes them from Supabase Auth and the app. The same email can re-signup afterwards.'))return;
    supa.auth.getSession().then(function(r){
      var jwt=r&&r.data&&r.data.session&&r.data.session.access_token;
      if(!jwt) throw new Error('Not signed in.');
      var url=((window.GH_CONFIG||{}).supabaseUrl||'').replace(/\/rest\/v1\/?$/,'').replace(/\/$/,'')+'/functions/v1/user-admin';
      return fetch(url,{
        method:'POST',
        headers:{'Content-Type':'application/json','Authorization':'Bearer '+jwt,'apikey':SUPABASE_KEY},
        body:JSON.stringify({action:'delete-user',userId:id})
      }).then(function(rs){return rs.json().then(function(j){if(!rs.ok) throw new Error(j.error||('HTTP '+rs.status)); return j;});});
    }).then(function(){
      fetchAll();
      alert('User fully removed. The email can now be used to re-signup.');
    }).catch(showErr);
  }
  function sendReset(email){
    supa.auth.resetPasswordForEmail(email)
      .then(function(){alert('Password reset email sent to '+email);})
      .catch(function(e){alert('Error: '+e.message);});
  }
  function logout(){
    supa.auth.signOut().then(function(){setTab('orders');setSelId(null);setBillId(null);});
  }

  // Resolve effective admin status BEFORE computing the visible orders list.
  // DB role (mh_users.role) takes precedence over the hardcoded GH_ADMINS list so
  // that ALL admins — seeded admins AND role-promoted admins — see every active
  // order, not just their own. (Without this ordering, a role-promoted admin would
  // fall through to the staff filter below because `admin` was still false here.)
  if(myUser&&myUser.role==='admin') admin=true;
  if(myUser&&myUser.role==='user') admin=false;

  var active=admin
    ? custs.filter(function(c){return c.status==='active';})
    : custs.filter(function(c){return c.status==='active'&&c.added_by===user.email;});
  var settled=custs.filter(function(c){return c.status==='settled';});
  var todaySett=settled.filter(function(c){return c.settled_at&&new Date(c.settled_at).toDateString()===new Date().toDateString();});
  var todayRev=todaySett.reduce(function(s,c){return s+finalTotal(c);},0);
  var billCust=billId?custs.find(function(c){return c.id===billId;}):null;
  // Fetch preview bill number whenever the bill modal opens for an unsettled order
  useEffect(function(){
    if(!billId){setPreviewBillNo(null);return;}
    var c=custs.find(function(x){return x.id===billId;});
    if(c&&(c.bill_no||c.status==='settled')){setPreviewBillNo(null);return;} // settled = locked, never preview
    supa.from('mh_config').select('data').eq('id','app').maybeSingle()
      .then(function(r){
        var cfg=(r.data&&r.data.data)||{};
        setPreviewBillNo((Number(cfg.lastBillNo)||0)+1);
      },function(){setPreviewBillNo(null);});
  },[billId]);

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
    !online&&h('div',{style:{background:'#991B1B',color:'#fff',padding:'6px 12px',fontSize:12,fontWeight:600,textAlign:'center'}},
      ic('alert'),' You are offline — changes will not be saved until the connection returns.'),
    idleWarn&&online&&h('div',{style:{background:'var(--primary)',color:'var(--on-primary,#fff)',padding:'6px 12px',fontSize:12,fontWeight:600,textAlign:'center'}},
      ic('clock'),' You will be logged out in 1 minute due to inactivity. Move the mouse or tap to stay signed in.'),
    h('div',{className:'shell'},
    h('div',{className:'hdr'},
      h('div',{className:'logo'},h('em',{translate:'no'},brandMark())),
      h('div',{className:'nav'},tabs.map(function(tb){
        return h('button',{key:tb[0],className:'nb'+(navId===tb[0]?' on':''),onClick:function(){goNav(tb[0]);}},
          h('span',{className:'nb-ic'},ic(NAV_ICON[tb[0]]||'receipt')),h('span',{className:'nb-tx'},t(tb[1])));
      })),
      h('div',{className:'hdr-side'},
        h('div',{className:'acct'},
          h('span',{className:'acct-dot',title:dbOk===null?'Connecting…':dbOk?'DB Connected':'DB Error',
            style:{background:dbOk===null?'#d1d5db':dbOk?'#22c55e':'#ef4444'}}),
          h('span',{className:'acct-name'},h('strong',{translate:'no'},displayName)),
          h('span',{className:admin?'badge-admin':'badge-user'},t(admin?'Admin':'Staff'))),
        h('div',{className:'side-tools'},
          h('span',{className:'side-tool'},h(TranslateToggle,null),h('span',{className:'side-lbl'},t('Language'))),
          h('span',{className:'side-tool'},
            h('button',{className:'theme-toggle',title:'Appearance — colour & theme','aria-label':'Appearance',onClick:function(){setAppearOpen(true);}},ic('palette',16)),
            h('span',{className:'side-lbl'},t('Colours')))),
        h('button',{className:'btn xs btn-r side-signout',onClick:logout},btn('power','Sign Out'))
      )
    ),
    h('div',{className:'body'},
      appErr&&h('div',{style:{background:'#FEF2F2',color:'#991B1B',border:'1px solid #FECACA',borderRadius:8,padding:'10px 12px',marginBottom:8,fontSize:12,lineHeight:1.7},onClick:function(){setAppErr('');}},
        h('strong',null,'Error — '),appErr,h('span',{style:{float:'right',cursor:'pointer',fontWeight:700}},ic('x'))),
      tab==='orders'  &&h(OrdersTab,  {active,menu,cats,selId,setSelId,upsertItem,settle,delCust,setBillId,menuErr,setDiscount,setAdjustment,updateCustomer,onNew:function(){setTab('new');}}),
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
    billCust&&h(BillModal,{cust:billCust,cats,previewBillNo:previewBillNo,upiId:upiId,upiQrText:upiQrText,onClose:function(){setBillId(null);},
      updateCustomer:updateCustomer,
      onSavePhone:function(ph){
        supa.from('mh_customers').update({phone:ph}).eq('id',billCust.id)
          .then(function(r){if(r.error)showErr(new Error(sbErr(r.error)));else fetchAll();});
      }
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
  return h('nav',{ref:host,'aria-label':'Main'});
}

// ── ORDERS TAB ─────────────────────────────────────
function OrdersTab(props){
  var active=props.active,menu=props.menu,cats=props.cats,selId=props.selId,setSelId=props.setSelId;
  var upsertItem=props.upsertItem,settle=props.settle,delCust=props.delCust,setBillId=props.setBillId,menuErr=props.menuErr||'';
  var _q=useState('');var q=_q[0];var setQ=_q[1];
  var onNew=props.onNew;
  var list=active.filter(function(c){return (c.name||'').toLowerCase().indexOf(q.toLowerCase())!==-1||(c.room||'').toLowerCase().indexOf(q.toLowerCase())!==-1;});
  return h('div',null,
    menuErr&&h('div',{style:{background:'#FEF2F2',color:'#991B1B',border:'1px solid #FECACA',borderRadius:8,padding:'10px 12px',marginBottom:8,fontSize:12}},menuErr),
    onNew&&h('button',{className:'btn btn-a',style:{marginBottom:8},onClick:onNew},btn('plus','New order')),
    h('input',{'data-search':'',type:'search',placeholder:t('Search customer / room…'),value:q,onChange:function(e){setQ(e.target.value);},style:{marginBottom:8}}),
    list.length===0&&h('div',{className:'empty card'},t('No active customers. Tap New order to add.')),
    list.map(function(c){
      return h('div',{key:c.id,className:'ccard'+(c.id===selId?' sel':''),onClick:function(){setSelId(c.id===selId?null:c.id);}},
        h('div',{className:'row bw',translate:'no'},
          h('div',null,h('div',{style:{fontWeight:700}},c.name),h('div',{className:'muted',style:{fontSize:11}},c.room+(c.phone?' · '+c.phone:''))),
          h('div',{style:{textAlign:'right'}},h('div',{style:{fontWeight:700,color:'var(--primary)'}},'₹'+finalTotal(c)),h('div',{className:'muted',style:{fontSize:10}},fmtDT(c.date)))
        ),
        // key=c.id → switching orders remounts the panel, resetting its local
        // discount/adjustment/reason inputs instead of carrying over stale values.
        c.id===selId&&h(OrderPanel,{key:c.id,cust:c,menu,cats,upsertItem,settle,delCust,setBillId,setDiscount:props.setDiscount,setAdjustment:props.setAdjustment,updateCustomer:props.updateCustomer})
      );
    })
  );
}

function OrderPanel(props){
  var cust=props.cust,menu=props.menu,cats=props.cats,upsertItem=props.upsertItem;
  var settle=props.settle,delCust=props.delCust,setBillId=props.setBillId;
  var setDiscount=props.setDiscount,setAdjustment=props.setAdjustment;
  var updateCustomer=props.updateCustomer;
  var _cat=useState(cats[0]||'');var cat=_cat[0];var setCat=_cat[1];
  var _q=useState('');var q=_q[0];var setQ=_q[1];
  var _disc=useState(String(cust.discount_pct||''));var disc=_disc[0];var setDisc=_disc[1];
  var _adj=useState(String(cust.adjustment||''));var adj=_adj[0];var setAdj=_adj[1];
  var _reason=useState(cust.reason||'');var reason=_reason[0];var setReason=_reason[1];
  var _kot=useState(false);var kotOpen=_kot[0];var setKotOpen=_kot[1];
  // Reason is needed (enabled + mandatory) whenever a discount % or a non-zero adjustment is entered.
  // Derived from live input state so it toggles instantly as the user types.
  var reasonNeeded=(Number(disc)||0)>0||(Number(adj)||0)!==0;
  // Item filter: when a search query is present, search ALL categories (global);
  // when the box is empty, show only the selected category. Each result row shows
  // its own category chip (mi-pick markup) so cross-category hits are clear.
  var qq=q.trim().toLowerCase();
  var filtered=menu.filter(function(m){
    if(m.available===false)return false;
    var matchesQ=qq?m.name.toLowerCase().indexOf(qq)!==-1:true;
    if(!matchesQ)return false;
    return qq?true:m.cat===cat;
  });
  var raw=rawTotal(cust);
  var dAmt=discountAmt(cust);
  var aAmt=adjustAmt(cust);
  var grand=finalTotal(cust);
  function printKOT(){
    if(!cust.items.length){alert('No items to send to kitchen.');return;}
    var css='*{box-sizing:border-box}body{font-family:"Courier New","Liberation Mono",Consolas,monospace;font-size:12pt;padding:3mm;max-width:74mm;margin:0 auto;-webkit-print-color-adjust:exact;print-color-adjust:exact;-webkit-text-size-adjust:none;text-size-adjust:none}h2{text-align:center;font-size:17px;margin:0 0 2px}.sub{text-align:center;font-size:11px;color:#444;margin-bottom:8px;border-bottom:1px dashed #999;padding-bottom:6px}.inf{font-size:12px;margin-bottom:2px}.it{display:flex;justify-content:space-between;font-size:15px;font-weight:bold;padding:5px 0;border-bottom:1px dotted #ccc}.q{min-width:36px;text-align:right}.tm{font-size:9px;color:#777;font-weight:normal}.foot{text-align:center;font-size:10px;color:#777;margin-top:10px}';
    var rows=cust.items.map(function(i){
      var tms=itemTimes(i);
      var tStr=tms.length?'<br/><span class="tm">'+escHtml(tms.map(timeOf).join(' · '))+'</span>':'';
      return'<div class="it"><span>'+escHtml(i.name)+tStr+'</span><span class="q">x'+(Number(i.qty)||0)+'</span></div>';
    }).join('');
    var bodyHtml='<h2>KITCHEN ORDER</h2><div class="sub">Gavthan — KOT</div><div class="inf"><b>'+escHtml(cust.name)+'</b> &nbsp; Room/Table: <b>'+escHtml(cust.room)+'</b></div><div class="inf">'+escHtml(dateOf(cust.date))+' &nbsp; '+escHtml(timeStr())+'</div><hr/>'+rows+'<div class="foot">--- Prepare above items ---</div>';
    var title='KOT_'+(cust.name||'').replace(/[^a-zA-Z0-9]/g,'');
    var fullCss='@page{size:80mm auto;margin:3mm}'+css;
    printInNewWindow(title,fullCss,bodyHtml);
  }
  return h('div',{onClick:function(e){e.stopPropagation();}},
    h('div',{className:'hr'}),
    h('div',{style:{fontSize:11,color:'var(--primary)',fontWeight:600,marginBottom:4}},t('Add items')),
    h('input',{placeholder:t('Search menu…'),value:q,onChange:function(e){setQ(e.target.value);},style:{marginBottom:6}}),
    h('div',{className:'cats'},cats.map(function(c){return h('button',{key:c,className:cat===c?'on':'',title:c,onClick:function(){setCat(c);},style:{fontSize:12,padding:'6px 12px',lineHeight:1,display:'flex',alignItems:'center',gap:6},translate:'no'},catIcon(c,16),c);})),
    h('div',{className:'sb'},filtered.length===0?h('div',{style:{fontSize:12,color:'var(--text-2)',padding:8}},t('No items.')):
      filtered.map(function(mi){
        var inO=cust.items.find(function(i){return i.id===mi.id;});
        return h('div',{key:mi.id,className:'mi-pick'+(inO?' in':''),onClick:function(){upsertItem(cust.id,mi.id,1);}},
          h(Chip,{cat:mi.cat,cats}),
          h('span',{className:'mi-name',translate:'no'},mi.name),
          h('span',{className:'mi-price'},'₹'+mi.price),
          inO&&h('button',{className:'qb',onClick:function(e){e.stopPropagation();upsertItem(cust.id,mi.id,-1);}},'−'),
          inO&&h('span',{className:'mi-qty'},inO.qty),
          h('button',{className:'qb qb-add',onClick:function(e){e.stopPropagation();upsertItem(cust.id,mi.id,1);}},'+')
        );
      })
    ),
    // ── Visible section divider between menu picker and current bill ──
    cust.items.length>0&&h('div',{style:{borderTop:'2px dashed var(--primary)',marginTop:10,marginBottom:6,paddingTop:8}}),
    cust.items.length>0&&h('div',{className:'cur-order'},
      h('div',{style:{fontSize:11,color:'var(--green)',fontWeight:600,marginBottom:6}},t('Current order')),
      h('div',{className:'sb'},cust.items.map(function(it){
        var tms=itemTimes(it);
        return h('div',{key:it.id,className:'li'},
          h(Chip,{cat:it.cat,cats}),
          h('div',{style:{flex:1,minWidth:0},translate:'no'},
            h('div',{style:{overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}},it.name),
            tms.length>0&&h('div',{style:{fontSize:9,color:'var(--text-3)'}},
              tms.length<=3
                ? tms.map(timeOf).join(' · ')
                : timeOf(tms[0])+' … '+timeOf(tms[tms.length-1])+' ('+tms.length+'×)')
          ),
          h('button',{className:'qb',onClick:function(){upsertItem(cust.id,it.id,-1);}},'-'),
          h('span',{style:{minWidth:14,textAlign:'center'}},it.qty),
          h('button',{className:'qb',onClick:function(){upsertItem(cust.id,it.id,1);}},'+'),
          h('span',{style:{minWidth:44,textAlign:'right',fontWeight:700}},'₹'+(it.price*it.qty))
        );
      })),
      // Working breakdown (staff screen only)
      h('div',{style:{paddingTop:5,fontSize:12}},
        h('div',{className:'row bw'},h('span',{className:'muted'},'Items subtotal'),h('span',null,'₹'+raw)),
        dAmt>0&&h('div',{className:'row bw',style:{color:'var(--green)'}},
          h('span',null,'Discount ('+cust.discount_pct+'%)'),h('span',null,'-₹'+dAmt)
        ),
        cust.adjustment_on&&aAmt!==0&&h('div',{className:'row bw',style:{color:(aAmt<0?'var(--green)':'var(--red)')}},
          h('span',null,'Adjustment'),h('span',null,(aAmt>0?'+':'')+'₹'+aAmt)
        ),
        h('div',{className:'row bw',style:{fontWeight:700,fontSize:14,paddingTop:3,borderTop:'1px solid var(--border)',marginTop:3}},
          h('span',null,'Total'),
          h('span',{style:{color:grand===0?'var(--red)':'var(--primary)'}},'₹'+grand)
        )
      )
    ),
    h('div',{className:'hr'}),
    // Discount % — value-driven (no checkbox). Any value > 0 applies it.
    h('div',{className:'row',style:{marginBottom:6,gap:6}},
      h('span',{style:{fontSize:12,fontWeight:600,flex:1}},'Discount %'),
      h('input',{type:'number',value:disc,placeholder:'0',min:0,max:100,style:{width:70},
        onChange:function(e){setDisc(e.target.value);},
        onBlur:function(){setDiscount(cust.id,disc);},
        onKeyDown:function(e){if(e.key==='Enter')setDiscount(cust.id,disc);}}),
      h('span',{className:'muted',style:{fontSize:12}},'%')
    ),
    // Adjustment — value-driven (no checkbox). Any non-zero value applies it.
    h('div',{className:'row',style:{marginBottom:4,gap:6}},
      h('span',{style:{fontSize:12,fontWeight:600,flex:1}},'Adjustment'),
      h('span',{className:'muted',style:{fontSize:12}},'₹'),
      h('input',{type:'number',value:adj,placeholder:'0',style:{width:70},
        onChange:function(e){setAdj(e.target.value);},
        onBlur:function(){setAdjustment(cust.id,adj);},
        onKeyDown:function(e){if(e.key==='Enter')setAdjustment(cust.id,adj);}})
    ),
    h('div',{className:'muted',style:{fontSize:10,marginBottom:6}},'Adjustment: + amount for extra charge, - amount to deduct.'),
    // Reason field — auto-enabled & mandatory when a discount/adjustment value is entered.
    h('div',{style:{marginBottom:4}},
      h('div',{className:'row bw',style:{marginBottom:3}},
        h('span',{style:{fontSize:12,fontWeight:600,color:reasonNeeded?'var(--primary)':'var(--text-3)'}},
          'Reason'+(reasonNeeded?' *':'')),
        reasonNeeded&&!reason.trim()&&h('span',{style:{fontSize:10,color:'#991B1B',fontWeight:700}},'Required')
      ),
      h('input',{value:reason,disabled:!reasonNeeded,
        placeholder:reasonNeeded?'Why is discount/adjustment applied?':'Enter a discount or adjustment first',
        style:{background:reasonNeeded?'var(--surface)':'var(--surface-2)',borderColor:reasonNeeded&&!reason.trim()?'#991B1B':undefined},
        onChange:function(e){setReason(e.target.value);},
        onBlur:function(){if(updateCustomer)updateCustomer(cust.id,{reason:reason.trim()});},
        onKeyDown:function(e){if(e.key==='Enter'&&updateCustomer)updateCustomer(cust.id,{reason:reason.trim()});}})
    ),
    h('div',{className:'hr'}),
    h('div',{className:'row',style:{gap:5}},
      h('button',{className:'btn xs',onClick:function(){setBillId(cust.id);}},btn('receipt','Bill')),
      h('button',{className:'btn xs',translate:'no',onClick:function(){if(!cust.items.length){alert('No items to send to kitchen.');return;}setKotOpen(true);}},btn('chef','KOT')),
      h('button',{className:'btn btn-g xs',onClick:function(){settle(cust.id);}},btn('check','Settle')),
      h('button',{className:'btn btn-r xs',onClick:function(){delCust(cust.id);}},ic('trash'))
    ),
    // KOT confirmation modal (mirrors the Bill button's modal workflow): preview
    // the kitchen ticket, then Print or Cancel — no direct-to-printer send.
    kotOpen&&h('div',{className:'ovl',onClick:function(){setKotOpen(false);}},
      h('div',{className:'modal',style:{maxWidth:380},onClick:function(e){e.stopPropagation();}},
        h('div',{className:'mhdr'},
          h('span',{style:{fontWeight:700,fontSize:13}},[ic('chef'),' Kitchen Order (KOT)']),
          h('button',{className:'btn xs',onClick:function(){setKotOpen(false);}},ic('x'))
        ),
        h('div',{className:'mbody'},
          // Actual kitchen-ticket preview (item names + every add-time + count) —
          // the real KOT content, not a copy of the order panel. translate:'no' keeps
          // it exactly as entered (names + the ticket format) like the printed KOT.
          h('div',{className:'cur-order',translate:'no',style:{fontSize:13}},
            h('div',{style:{textAlign:'center',borderBottom:'1px dashed var(--border)',paddingBottom:8,marginBottom:8}},
              h('div',{style:{fontSize:16,fontWeight:800,letterSpacing:2}},'KITCHEN ORDER'),
              h('div',{style:{fontSize:11,color:'var(--text-2)'}},HOTEL_NAME+' — KOT')
            ),
            h('div',{style:{fontSize:12}},h('strong',null,cust.name||'—'),'   Room/Table: ',h('strong',null,cust.room||'—')),
            h('div',{style:{fontSize:11,color:'var(--text-2)',borderBottom:'1px dashed var(--border)',paddingBottom:8,marginBottom:6}},dateOf(cust.date)+'   '+timeStr()),
            cust.items.map(function(it){
              var tms=itemTimes(it);
              return h('div',{key:it.id,style:{padding:'6px 0',borderBottom:'1px dotted var(--border)'}},
                h('div',{style:{display:'flex',justifyContent:'space-between',gap:8,fontWeight:700,fontSize:14}},
                  h('span',null,it.name),
                  h('span',{style:{flexShrink:0}},'×'+(Number(it.qty)||0))
                ),
                tms.length>0&&h('div',{style:{fontSize:9,color:'var(--text-3)',marginTop:2,lineHeight:1.5}},tms.map(timeOf).join(' · '))
              );
            }),
            h('div',{style:{textAlign:'center',fontSize:10,color:'var(--text-2)',marginTop:10}},'--- Prepare above items ---')
          ),
          h('div',{className:'row',style:{gap:6,marginTop:12}},
            h('button',{className:'btn',style:{flex:1,justifyContent:'center'},onClick:function(){setKotOpen(false);}},'Cancel'),
            h('button',{className:'btn btn-a',style:{flex:1,justifyContent:'center'},onClick:function(){setKotOpen(false);printKOT();}},btn('printer','Print'))
          )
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
  var _msg=useState('');var msg=_msg[0];var setMsg=_msg[1];
  var _busy=useState(false);var busy=_busy[0];var setBusy=_busy[1];
  var _search=useState('');var search=_search[0];var setSearch=_search[1];
  // Bill date — default today, allow up to 15 days back
  function ymd(d){return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');} // LOCAL date (toISOString is UTC → wrong before 05:30 IST)
  var todayYMD=ymd(new Date());
  var minYMD=ymd(new Date(Date.now()-15*86400000));
  var _date=useState(todayYMD);var billDate=_date[0];var setBillDate=_date[1];
  useEffect(function(){setName('Cust '+(todayCnt+1));},[todayCnt]);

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
    setMsg('✓ Loaded repeat customer. Enter room number to continue.');
    setTimeout(function(){setMsg('');},3000);
  }

  function pickFromContacts(){
    if(!navigator.contacts||!navigator.contacts.select){
      alert('Contact picker not supported on this device. Use Chrome on Android for this feature, or enter the number manually.');
      return;
    }
    navigator.contacts.select(['name','tel'],{multiple:false}).then(function(cs){
      if(!cs||cs.length===0)return;
      var c=cs[0];
      var tel=c.tel&&c.tel[0]&&c.tel[0].replace(/\D/g,'');
      if(tel){setPhone(tel.slice(-10));}
      if(c.name&&c.name[0]&&(name.indexOf('Cust ')===0)){setName(c.name[0]);}
    }).catch(function(e){alert('Contact picker error: '+e.message);});
  }

  function submit(){
    if(busy)return; // guard against double-submit creating duplicate customers
    if(!name.trim()||!room.trim()){setMsg('Name and room required.');return;}
    var ph=normPhone(phone);
    if(ph && ph.length!==10){
      setMsg('Phone must be a 10-digit mobile number (or leave empty).');return;
    }
    // Validate the bill date is within the allowed window (admin only — staff is locked)
    if(admin&&billDate!==todayYMD){
      if(billDate<minYMD||billDate>todayYMD){
        setMsg('Bill date must be between '+minYMD+' and '+todayYMD+'.');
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
        setRoom('');setPhone('');setBillDate(todayYMD);setMsg('Customer added!');
        setTimeout(function(){setMsg('');},3000);
      },function(){
        setMsg('Could not save — check your connection and try again.');
      })
      .then(function(){setBusy(false);},function(){setBusy(false);});
  }

  var hasContacts=!!(navigator.contacts&&navigator.contacts.select);

  return h('div',null,
    // Repeat-customer search card
    pastCustomers.length>0&&h('div',{className:'card'},
      h('div',{className:'ttl'},'Repeat Customer?'),
      h('div',{className:'muted',style:{fontSize:11,marginBottom:6}},'Search by name or phone — fills the form automatically.'),
      h('input',{'data-search':'',type:'search',placeholder:'Type name or phone (min 2 chars)…',value:search,onChange:function(e){setSearch(e.target.value);}}),
      matches.length>0&&h('div',{style:{marginTop:6,maxHeight:160,overflowY:'auto',border:'1px solid var(--border)',borderRadius:6}},
        matches.map(function(c){
          return h('div',{key:c.id,style:{padding:'6px 10px',borderBottom:'1px solid var(--surface-2)',cursor:'pointer',fontSize:12},onClick:function(){pickCustomer(c);}},
            h('div',{style:{fontWeight:700}},c.name),
            h('div',{className:'muted',style:{fontSize:10}},(c.phone||'no phone')+' · last visit '+fmtDT(c.date))
          );
        })
      ),
      search.length>=2&&matches.length===0&&h('div',{className:'muted',style:{fontSize:11,marginTop:6}},'No matches.')
    ),
    h('div',{className:'card'},
      h('div',{className:'ttl'},'New Customer'),
      h('div',{className:'muted',style:{fontSize:11,marginBottom:10}},"Today's customers: "+todayCnt),
      h('div',{style:{marginBottom:8}},
        h('div',{className:'muted',style:{fontSize:11,marginBottom:3}},'Name *'),
        h('input',{value:name,onChange:function(e){setName(e.target.value);},placeholder:'Customer name',onKeyDown:function(e){if(e.key==='Enter')submit();}})
      ),
      h('div',{style:{marginBottom:8}},
        h('div',{className:'muted',style:{fontSize:11,marginBottom:3}},'Room / Table *'),
        h('input',{value:room,onChange:function(e){setRoom(e.target.value);},placeholder:'Room 5 or Table 3',onKeyDown:function(e){if(e.key==='Enter')submit();}})
      ),
      h('div',{style:{marginBottom:8}},
        h('div',{className:'muted',style:{fontSize:11,marginBottom:3}},'Phone (optional)'),
        h('div',{className:'row',style:{gap:4}},
          h('input',{value:phone,onChange:function(e){setPhone(e.target.value);},placeholder:'10 digits',onKeyDown:function(e){if(e.key==='Enter')submit();},style:{flex:1}}),
          hasContacts&&h('button',{className:'btn xs',style:{flexShrink:0},onClick:pickFromContacts,title:'Pick from device contacts (Chrome Android only)'},ic('smartphone'))
        ),
        !hasContacts&&h('div',{className:'muted',style:{fontSize:10,marginTop:2}},'Tip: Use Chrome on Android to pick from contacts.')
      ),
      h('div',{style:{marginBottom:8}},
        h('div',{className:'muted',style:{fontSize:11,marginBottom:3}},'Bill Date'),
        admin
          ? h('div',null,
              h('input',{type:'date',value:billDate,min:minYMD,max:todayYMD,
                onChange:function(e){
                  var v=e.target.value||todayYMD;
                  // Hard-clamp — browsers' native min/max are advisory; typed/pasted dates can escape them
                  if(v>todayYMD) v=todayYMD;
                  else if(v<minYMD){setMsg('Backdated bills are limited to the past 15 days.');v=minYMD;setTimeout(function(){setMsg('');},3000);}
                  setBillDate(v);
                }}),
              billDate!==todayYMD&&h('div',{style:{fontSize:10,color:'var(--primary)',marginTop:2,fontWeight:600}},'⚠ Backdated bill — '+billDate)
            )
          : h('div',null,
              h('input',{type:'date',value:todayYMD,disabled:true,style:{background:'var(--surface-2)'}}),
              h('div',{style:{fontSize:10,color:'var(--text-2)',marginTop:2}},'Backdated bills are admin-only.')
            )
      ),
      h('button',{className:'btn btn-a',style:{width:'100%',marginTop:4,justifyContent:'center'},onClick:submit,disabled:busy},busy&&h('span',{className:'spin'}),'Add Customer'),
      msg&&h('div',{style:{marginTop:6,fontSize:12,color:msg.indexOf('!')!==-1||msg.indexOf('✓')!==-1?'#166534':'#991B1B',textAlign:'center'}},msg)
    )
  );
}

// ── HISTORY TAB ────────────────────────────────────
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
        h('div',{className:'met'},h('div',{className:'ml'},'My Revenue Today'),h('div',{className:'mv'},'₹'+myRev)),
        h('div',{className:'met'},h('div',{className:'ml'},'My Bills Today'),h('div',{className:'mv'},mine.length)),
        h('div',{className:'met'},h('div',{className:'ml'},'Date'),h('div',{style:{fontSize:12,fontWeight:700,marginTop:2}},todayStr()))
      ),
      h('div',{className:'card'},
        h('div',{className:'ttl'},"Today's Orders — Mine"),
        h('div',{className:'muted',style:{fontSize:11,marginBottom:8}},'Your settled orders from today only.'),
        mine.length===0?h('div',{className:'empty'},'No settled orders yet today.'):
        mine.map(function(c){
          var t=finalTotal(c);
          return h('div',{key:c.id,className:'li',style:{flexDirection:'column',alignItems:'stretch',gap:3,paddingBottom:6}},
            h('div',{className:'row bw'},
              h('span',{style:{fontWeight:700}},c.name+' · '+c.room),
              h('div',{className:'row',style:{gap:4}},h('span',{style:{fontWeight:700,color:'var(--primary)'}},'₹'+t),
                h('button',{className:'btn xs',onClick:function(){setBillId(c.id);}},btn('receipt','Bill')))
            ),
            h('div',{className:'row',style:{gap:5}},h('span',{className:'muted',style:{fontSize:10}},fmtDT(billDateTime(c))),h('span',{className:'tag-s'},'Settled'),c.bill_no&&h('span',{style:{fontSize:10,fontWeight:700,color:'var(--primary)'}},fmtBill(c.bill_no))),
            h('div',{style:{fontSize:11,color:'var(--text-2)'}},c.items.slice(0,3).map(function(i){return i.name+'×'+i.qty;}).join(', ')+(c.items.length>3?', …':'')),
            (c.discount_on||c.adjustment_on)&&c.reason&&h('div',{style:{fontSize:11,color:'var(--primary)',fontStyle:'italic'}},'Reason: '+c.reason)
          );
        })
      )
    );
  }

  var allRev=settled.reduce(function(s,c){return s+finalTotal(c);},0);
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

  function exportCSV(){
    if(typeof XLSX==='undefined'){alert('Excel library not loaded. Check your internet connection and reload.');return;}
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
      h('div',{className:'row bw',style:{marginBottom:10,flexWrap:'wrap',gap:6}},
        h('div',{className:'ttl',style:{margin:0}},'Billing History'),
        h('div',{className:'row',style:{gap:4}},
          shown.length>0&&h('button',{className:'btn xs btn-g',onClick:exportCSV,title:'Download filtered orders as Excel (.xlsx)'},btn('download','Export Excel')),
          hasFilter&&h('button',{className:'btn xs btn-r',onClick:function(){setSearchName('');setDateFrom('');setDateTo('');setSelStaff('all');setFilterMode('date');}},btn('x','Clear'))
        )
      ),
      h('div',{className:'cats',style:{marginBottom:8}},['date','month','year'].map(function(m){
        return h('button',{key:m,className:filterMode===m?'on':'',onClick:function(){setFilterMode(m);}},{date:'By Date',month:'By Month',year:'By Year'}[m]);
      })),
      filterMode==='date'&&h('div',{className:'search-row'},
        h('input',{type:'date',value:dateFrom,onChange:function(e){setDateFrom(e.target.value);},style:{flex:1}}),
        h('span',{className:'muted',style:{flexShrink:0,fontSize:11}},'to'),
        h('input',{type:'date',value:dateTo,onChange:function(e){setDateTo(e.target.value);},style:{flex:1}})
      ),
      filterMode==='month'&&h('div',{className:'search-row'},
        h('select',{value:selMonth,onChange:function(e){setSelMonth(e.target.value);},style:{flex:1}},
          months.map(function(m,i){return h('option',{key:m,value:m},monthNames[i]);})),
        h('select',{value:selYear,onChange:function(e){setSelYear(e.target.value);},style:{flex:1}},
          years.map(function(y){return h('option',{key:y,value:y},y);}))
      ),
      filterMode==='year'&&h('div',{className:'search-row'},
        h('select',{value:selYear,onChange:function(e){setSelYear(e.target.value);},style:{flex:2}},
          years.map(function(y){return h('option',{key:y,value:y},y);}))
      ),
      h('div',{className:'search-row',style:{marginTop:6}},
        h('input',{'data-search':'',type:'search',placeholder:t('Search customer / room…'),value:searchName,onChange:function(e){setSearchName(e.target.value);},style:{flex:2}}),
        staffList.length>0&&h('select',{value:selStaff,onChange:function(e){setSelStaff(e.target.value);},style:{flex:1,minWidth:0}},
          h('option',{value:'all'},'All Staff'),
          staffList.map(function(u){return h('option',{key:u.id,value:u.email},initCap(u.display_name||u.email.split('@')[0]));})
        )
      ),
      h('div',{className:'row bw',style:{fontSize:11,color:'var(--text-2)',margin:'6px 0 8px'}},
        h('span',null,shown.length+' record'+(shown.length!==1?'s':'')+(hasFilter?' (filtered)':'')+(shown.length>PAGE_SIZE?' — page '+(safePage+1)+'/'+totalPages:'')),
        shown.length>0&&h('span',{style:{fontWeight:700,color:'var(--primary)'}},'Total: ₹'+shownRev)
      ),
      shown.length===0?h('div',{className:'empty'},'No records found.'):
      pageItems.map(function(c){
        var t=finalTotal(c);
        var su=staffList.find(function(u){return u.email===c.added_by;});
        var sn=initCap(su?(su.display_name||su.email.split('@')[0]):(c.added_by||''));
        return h('div',{key:c.id,className:'li',style:{flexDirection:'column',alignItems:'stretch',gap:3,paddingBottom:6}},
          h('div',{className:'row bw'},
            h('span',{style:{fontWeight:700}},c.name+' · '+c.room),
            h('div',{className:'row',style:{gap:4}},
              h('span',{style:{fontWeight:700,color:'var(--primary)'}},'₹'+t),
              h('button',{className:'btn xs',onClick:function(){setBillId(c.id);}},btn('receipt','Bill')),
              h('button',{className:'btn btn-r xs',onClick:function(){delCust(c.id);}},ic('trash'))
            )
          ),
          h('div',{className:'row',style:{gap:5,flexWrap:'wrap'}},
            c.settled_at&&h('span',{className:'muted',style:{fontSize:10}},fmtDT(billDateTime(c))),c.bill_no&&h('span',{style:{fontSize:10,fontWeight:700,color:'var(--primary)'}},fmtBill(c.bill_no)),
            h('span',{className:'tag-s'},'Settled'),
            sn&&h('span',{style:{fontSize:10,color:'var(--text-2)'}},'by '+sn)
          ),
          h('div',{style:{fontSize:11,color:'var(--text-2)'}},c.items.slice(0,3).map(function(i){return i.name+'×'+i.qty;}).join(', ')+(c.items.length>3?', …':'')),
          (c.discount_on||c.adjustment_on)&&c.reason&&h('div',{style:{fontSize:11,color:'var(--primary)',fontStyle:'italic'}},'Reason: '+c.reason)
        );
      }),
      // Pagination controls
      shown.length>PAGE_SIZE&&h('div',{className:'row bw',style:{marginTop:10,paddingTop:8,borderTop:'1px solid var(--border)'}},
        h('button',{className:'btn xs',onClick:function(){setPage(Math.max(0,safePage-1));},disabled:!(safePage>0),style:{flexShrink:0,opacity:safePage>0?1:0.4}},btn('left','Prev')),
        // Page numbers stay on ONE row; overflow scrolls horizontally instead of wrapping.
        h('div',{style:{display:'flex',gap:3,flexWrap:'nowrap',justifyContent:'center',overflowX:'auto',minWidth:0,flex:1,scrollbarWidth:'none'}},
          (function(){
            var btns=[];
            var maxBtns=Math.min(7,totalPages);
            var start=Math.max(0,Math.min(safePage-3,totalPages-maxBtns));
            for(var p=start;p<start+maxBtns;p++){
              (function(pp){
                btns.push(h('button',{key:pp,className:'btn xs'+(pp===safePage?' btn-a':''),style:{minWidth:28,padding:'4px 6px',flexShrink:0},onClick:function(){setPage(pp);}},pp+1));
              })(p);
            }
            return btns;
          })()
        ),
        h('button',{className:'btn xs',onClick:function(){setPage(Math.min(totalPages-1,safePage+1));},disabled:!(safePage<totalPages-1),style:{flexShrink:0,opacity:safePage<totalPages-1?1:0.4}},btnR('Next','right'))
      )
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

  function doAddCat(){var n=newCat.trim();if(!n)return;if(cats.indexOf(n)!==-1){alert('Already exists.');return;}saveCats(cats.concat([n]),null,null);setSelCat(n);setNewCat('');}
  function doSaveCat(){var n=editCatVal.trim();if(!n){alert('Name required.');return;}saveCats(cats.map(function(c){return c===editCatId?n:c;}),editCatId,n);if(selCat===editCatId)setSelCat(n);setEditCatId(null);}
  function doDelCat(cat){if(!confirm('Delete "'+cat+'"?'))return;saveCats(cats.filter(function(c){return c!==cat;}),cat,null);var rem=cats.filter(function(c){return c!==cat;});setSelCat(rem[0]||'');if(editCatId===cat)setEditCatId(null);}
  function doAddItem(){var n=newN.trim();var p=parseInt(newP);if(!n){alert('Name required.');return;}if(isNaN(p)||p<0){alert('Valid price required.');return;}addMenuItem(selCat,n,p);setNewN('');setNewP('');}
  function doSaveItem(){var n=editN.trim();var p=parseInt(editP);if(!n||isNaN(p)||p<0){alert('Valid name and price.');return;}updateMenuItem(editId,n,p);setEditId(null);}
  var selItems=menu.filter(function(m){return m.cat===selCat;});

  // ── Drag-and-drop wiring (SortableJS — works on mobile touch out of the box) ──
  // handle:'.dh' restricts drag activation to the ⋮⋮ grip. filter+preventOnFilter:false ensures
  // taps on inputs/buttons inside rows pass through to React (otherwise Sortable swallows them).
  useEffect(function(){
    if(typeof Sortable==='undefined'||!catListRef.current)return;
    var s=Sortable.create(catListRef.current,{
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
    return function(){try{s.destroy();}catch(e){}};
  },[cats.join('|')]);

  useEffect(function(){
    if(typeof Sortable==='undefined'||!itemListRef.current||!reorderItems)return;
    var s=Sortable.create(itemListRef.current,{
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
    return function(){try{s.destroy();}catch(e){}};
  },[selCat,selItems.map(function(i){return i.id;}).join('|')]);

  return h('div',null,
    h('div',{className:'card'},
      h('div',{className:'ttl'},'Categories'),
      h('div',{className:'muted',style:{fontSize:11,marginBottom:8}},'Drag the ⋮⋮ handle to reorder.'),
      h('div',{className:'addbx',style:{marginBottom:10}},
        h('div',{className:'addbx-lbl'},'Add Category'),
        h('div',{className:'row'},
          h('input',{placeholder:'Category name…',value:newCat,onChange:function(e){setNewCat(e.target.value);},onKeyDown:function(e){if(e.key==='Enter')doAddCat();}}),
          h('button',{className:'btn btn-a xs',style:{flexShrink:0},onClick:doAddCat},'+ Add')
        )
      ),
      h('div',{ref:catListRef},cats.map(function(cat){
        var cnt=menu.filter(function(m){return m.cat===cat;}).length;
        if(editCatId===cat)return h('div',{key:cat,'data-cat':cat,style:{marginBottom:6}},h('div',{className:'editrow row'},
          h('input',{value:editCatVal,onChange:function(e){setEditCatVal(e.target.value);},autoFocus:true,style:{flex:1,fontSize:12},onKeyDown:function(e){if(e.key==='Enter')doSaveCat();if(e.key==='Escape')setEditCatId(null);}}),
          h('button',{className:'btn btn-a xs',onClick:doSaveCat},btn('check','Save')),
          h('button',{className:'btn xs',onClick:function(){setEditCatId(null);}},'Cancel')
        ));
        return h('div',{key:cat,'data-cat':cat,style:{marginBottom:6}},
          h('div',{className:'row bw',style:{background:cat===selCat?'var(--surface-2)':'var(--surface)',border:'1px solid var(--border)',borderRadius:8,padding:'7px 10px',cursor:'pointer'},onClick:function(){setSelCat(cat);}},
            h('div',{className:'row',style:{gap:6,flex:1,minWidth:0}},
              h('span',{className:'dh',title:'Drag to reorder',onClick:function(e){e.stopPropagation();},style:{cursor:'grab',touchAction:'none',userSelect:'none',color:'var(--text-3)',padding:'0 4px',fontSize:14,fontWeight:700}},'⋮⋮'),
              h(Chip,{cat,cats}),
              h('span',{style:{fontWeight:cat===selCat?700:400,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}},cat),
              h('span',{className:'muted',style:{fontSize:11}},cnt+' item'+(cnt!==1?'s':''))
            ),
            h('div',{className:'row',style:{gap:4}},
              h('button',{className:'btn xs',onClick:function(e){e.stopPropagation();setEditCatId(cat);setEditCatVal(cat);}},btn('pencil','Rename')),
              h('button',{className:'btn btn-r xs',onClick:function(e){e.stopPropagation();doDelCat(cat);}},btn('trash','Delete'))
            )
          )
        );
      }))
    ),
    selCat&&h('div',{className:'card'},
      h('div',{className:'row bw',style:{marginBottom:10}},h('div',{className:'ttl',style:{margin:0}},'Items in:'),h(Chip,{cat:selCat,cats})),
      selItems.length===0&&h('div',{className:'muted',style:{fontSize:12,marginBottom:8}},'No items. Add below.'),
      selItems.length>0&&h('div',{className:'muted',style:{fontSize:11,marginBottom:8}},'Drag the ⋮⋮ handle to reorder.'),
      h('div',{ref:itemListRef,className:'sb',style:{marginBottom:8}},
        selItems.map(function(it){
          if(editId===it.id)return h('div',{key:it.id,'data-itemid':it.id,className:'editrow',style:{marginBottom:4}},
            h('div',{className:'muted',style:{fontSize:11,marginBottom:6}},'Editing: ',h('strong',null,it.name)),
            h('div',{className:'row',style:{marginBottom:6}},
              h('input',{value:editN,onChange:function(e){setEditN(e.target.value);},style:{flex:2},autoFocus:true,onKeyDown:function(e){if(e.key==='Enter')doSaveItem();}}),
              h('input',{value:editP,type:'number',min:0,onChange:function(e){setEditP(e.target.value);},style:{flex:1,maxWidth:72}})
            ),
            h('div',{className:'row',style:{gap:4}},h('button',{className:'btn btn-a xs',onClick:doSaveItem},btn('check','Save')),h('button',{className:'btn xs',onClick:function(){setEditId(null);}},'Cancel'))
          );
          var avail=it.available!==false;
          return h('div',{key:it.id,'data-itemid':it.id,className:'li menu-li',style:{opacity:avail?1:0.55}},
            h('span',{className:'dh',title:'Drag to reorder',style:{cursor:'grab',touchAction:'none',userSelect:'none',color:'var(--text-3)',padding:'0 4px',fontSize:14,fontWeight:700,flexShrink:0}},'⋮⋮'),
            h('span',{className:'menu-name'},it.name,!avail&&h('span',{style:{fontSize:10,color:'#991B1B',fontWeight:700,marginLeft:5}},'OUT OF STOCK')),
            h('span',{style:{fontWeight:700,color:'var(--primary)',minWidth:40,textAlign:'right'}},'₹'+it.price),
            h('button',{className:'btn xs '+(avail?'btn-r':'btn-g'),style:{marginLeft:8},onClick:function(){toggleMenuAvail(it.id,!avail);}},avail?'Mark Out':'Mark In'),
            h('button',{className:'btn xs',onClick:function(){setEditId(it.id);setEditN(it.name);setEditP(''+it.price);}},btn('pencil','Edit')),
            h('button',{className:'btn btn-r xs',onClick:function(){deleteMenuItem(it.id);}},btn('trash','Del'))
          );
        })
      ),
      h('div',{className:'addbx'},
        h('div',{className:'addbx-lbl'},'Add Item to '+selCat),
        h('div',{className:'row',style:{marginBottom:6}},
          h('input',{placeholder:'Item name',value:newN,onChange:function(e){setNewN(e.target.value);},onKeyDown:function(e){if(e.key==='Enter')doAddItem();},style:{flex:2}}),
          h('input',{placeholder:'₹',type:'number',min:0,value:newP,onChange:function(e){setNewP(e.target.value);},onKeyDown:function(e){if(e.key==='Enter')doAddItem();},style:{flex:1,maxWidth:80}})
        ),
        h('button',{className:'btn btn-a xs',style:{width:'100%',justifyContent:'center'},onClick:doAddItem},'+ Add Item')
      )
    )
  );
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
      h('div',{className:'met'},h('div',{className:'ml'},'Unique'),h('div',{className:'mv'},rows.length)),
      h('div',{className:'met'},h('div',{className:'ml'},'Bills'),h('div',{className:'mv'},rows.reduce(function(s,r){return s+r.settled;},0))),
      h('div',{className:'met'},h('div',{className:'ml'},'Revenue'),h('div',{className:'mv'},'₹'+totalRev))
    ),
    h('div',{className:'card'},
      h('div',{className:'ttl'},'Customers'),
      h('div',{className:'muted',style:{fontSize:11,marginBottom:8}},'Grouped by customer name — one row per customer showing their total lifetime business. Unnamed / placeholder orders are grouped into a single walk-in row.'),
      h('input',{'data-search':'',type:'search',placeholder:'Search by name or phone…',value:q,onChange:function(e){setQ(e.target.value);},style:{marginBottom:8}}),
      h('div',{className:'row',style:{gap:6,marginBottom:8}},
        h('span',{className:'muted',style:{fontSize:11,flexShrink:0}},'Sort by'),
        h('select',{value:sortBy,onChange:function(e){setSortBy(e.target.value);},'aria-label':'Sort customers'},
          h('option',{value:'recent'},'Most recent visit'),
          h('option',{value:'rev-desc'},'Revenue — high to low'),
          h('option',{value:'rev-asc'},'Revenue — low to high')
        )
      ),
      filtered.length>PAGE_SIZE&&h('div',{className:'muted',style:{fontSize:11,marginBottom:6}},
        'Page '+(safePage+1)+' of '+totalPages+' — '+filtered.length+' customers'),
      filtered.length===0?h('div',{className:'empty'},rows.length===0?'No customers yet.':'No matches.'):
      pageItems.map(function(r,i){
        return h('div',{key:safePage*PAGE_SIZE+i,className:'li',style:{flexDirection:'column',alignItems:'stretch',gap:4,paddingBottom:8}},
          h('div',{className:'row bw'},
            h('span',{style:{fontWeight:700,fontSize:13}},r.name),
            h('span',{style:{fontWeight:700,color:'var(--primary)'}},'₹'+r.totalSpent)
          ),
          h('div',{className:'row',style:{gap:6,flexWrap:'wrap',fontSize:11,color:'var(--text-2)'}},
            r.phone&&h('span',null,ic('phone'),' '+r.phone),
            h('span',null,ic('calendar'),' '+r.visits+' visit'+(r.visits!==1?'s':'')+' ('+r.settled+' settled)'),
            h('span',null,'Last: '+fmtDT(r.lastVisit))
          )
        );
      }),
      // Pagination controls — mirrors HistoryTab: ← Prev · numbered pages · Next →
      filtered.length>PAGE_SIZE&&h('div',{className:'row bw',style:{marginTop:10,paddingTop:8,borderTop:'1px solid var(--border)'}},
        h('button',{className:'btn xs',onClick:function(){setPage(Math.max(0,safePage-1));},disabled:!(safePage>0),style:{flexShrink:0,opacity:safePage>0?1:0.4}},btn('left','Prev')),
        // Page numbers stay on ONE row; overflow scrolls horizontally instead of wrapping.
        h('div',{style:{display:'flex',gap:3,flexWrap:'nowrap',justifyContent:'center',overflowX:'auto',minWidth:0,flex:1,scrollbarWidth:'none'}},
          (function(){
            var btns=[];
            var maxBtns=Math.min(7,totalPages);
            var start=Math.max(0,Math.min(safePage-3,totalPages-maxBtns));
            for(var p=start;p<start+maxBtns;p++){
              (function(pp){
                btns.push(h('button',{key:pp,className:'btn xs'+(pp===safePage?' btn-a':''),style:{minWidth:28,padding:'4px 6px',flexShrink:0},onClick:function(){setPage(pp);}},pp+1));
              })(p);
            }
            return btns;
          })()
        ),
        h('button',{className:'btn xs',onClick:function(){setPage(Math.min(totalPages-1,safePage+1));},disabled:!(safePage<totalPages-1),style:{flexShrink:0,opacity:safePage<totalPages-1?1:0.4}},btnR('Next','right'))
      )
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
      h('div',{className:'ttl'},'Access Denied'),
      h('div',{className:'muted',style:{fontSize:12}},'These settings are restricted to the seeded admin(s) listed in GH_ADMINS.')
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
    if(!confirm('Restoring will OVERWRITE current data with the backup file contents. Continue?')){e.target.value='';return;}
    var rd=new FileReader();
    rd.onload=function(){
      try{
        var dump=JSON.parse(rd.result);
        setRestoreMsg('Restoring…');
        restoreFromBackup(dump,setRestoreMsg).then(function(){setRestoreMsg('✓ Restore complete.');}).catch(function(er){setRestoreMsg('Error: '+er.message);});
      }catch(er){setRestoreMsg('Invalid JSON file: '+er.message);}
    };
    rd.readAsText(f);e.target.value='';
  }
  function driveConnect(){
    setDriveMsg('Connecting to Google Drive…');
    Drive.authorize().then(function(){setDriveAuth(true);setDriveMsg('✓ Connected to Drive.');}).catch(function(e){setDriveMsg('Error: '+e.message);});
  }
  function driveDisconnect(){
    if(!confirm('Disconnect Google Drive? This removes the stored refresh token from the server — all devices will need to reconnect.'))return;
    setDriveMsg('Disconnecting…');
    Drive.disconnect().then(function(){setDriveAuth(false);setDriveFiles(null);setDriveMsg('Disconnected.');});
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
    if(!confirm('Restore from "'+file.name+'"?\nThis OVERWRITES current data.'))return;
    setDriveMsg('Downloading and restoring…');
    Drive.download(file.id).then(function(dump){return restoreFromBackup(dump,setDriveMsg);}).then(function(){setDriveMsg('✓ Restored from '+file.name);}).catch(function(e){setDriveMsg('Error: '+e.message);});
  }
  function driveDeleteFile(file){
    if(!confirm('Permanently delete "'+file.name+'" from Google Drive?\nThis cannot be undone.'))return;
    setDriveMsg('Deleting…');
    Drive.deleteFile(file.id).then(function(){setDriveMsg('✓ Deleted '+file.name);driveListBackups();}).catch(function(e){setDriveMsg('Error: '+e.message);});
  }
  function driveDeleteAll(){
    if(!confirm('DELETE ALL Drive backups? This permanently removes every backup file. Cannot be undone.'))return;
    if(!confirm('Are you absolutely sure? Click OK to delete all backups.'))return;
    setDriveMsg('Deleting all backups…');
    Drive.deleteAll().then(function(r){setDriveMsg('✓ Deleted '+r.deleted+' of '+(r.total||r.deleted)+' backups.');driveListBackups();}).catch(function(e){setDriveMsg('Error: '+e.message);});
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
    if(!newEmail.trim()||!newPass||!newName.trim()){setMsg('All fields required.');return;}
    if(newPass.length<6){setMsg('Password min 6 chars.');return;}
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
            h('div',{className:'muted',style:{fontSize:12}},users.length+' account'+(users.length!==1?'s':'')+', '+activeCount+' online')),
          h('button',{type:'button',className:'btn btn-a stf-add','aria-label':t('Add staff'),title:t('Add staff'),onClick:openAdd},ic('plus'))),
        msg&&!addOpen&&h('div',{className:'msg-ok',style:{margin:'0 16px 12px'},role:'status'},msg),
        users.length===0&&h('div',{className:'empty'},'No accounts yet. Tap + to add one.'),
        sorted.map(function(u){
          var isSelf=u.id===currentUid,online=isOnline(u),off=!u.active,open=openId===u.id;
          var when=off?t('Disabled'):online?t('Online'):u.last_seen_at?ago(u.last_seen_at):'';
          return h('div',{key:u.id,className:'stf-item'+(open?' open':'')},
            h('button',{type:'button',className:'stf-row','aria-expanded':open,onClick:function(){setOpenId(open?null:u.id);}},
              h('span',{className:'stf-who'},
                h('span',{className:'stf-name',translate:'no'},u.display_name||u.email,isSelf&&h('span',{className:'stf-you'},' ('+t('you')+')')),
                h('span',{className:'stf-sub'},t(u.role==='admin'?'Admin':'Staff')+(u.phone?' · '+fmtPhone(u.phone):''))),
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
      addOpen&&h('div',{className:'ovl',onClick:function(){setAddOpen(false);setMsg('');}},
        h('div',{className:'modal',role:'dialog','aria-modal':'true','aria-label':t('Add staff'),onClick:function(e){e.stopPropagation();}},
          h('div',{className:'mhdr'},
            h('span',{style:{fontWeight:600,fontSize:15}},t('Add staff')),
            h('button',{type:'button',className:'btn xs','aria-label':'Close',onClick:function(){setAddOpen(false);setMsg('');}},ic('x'))),
          h('div',{className:'mbody'},
            [['nm','Name','Full name',newName,setNewName,'text'],['em','Email','staff@hotel.com',newEmail,setNewEmail,'email'],['ph','Mobile number, for sign-in (optional)','98765 43210',newPhone,setNewPhone,'tel'],['pw','Temporary password','At least 6 characters',newPass,setNewPass,'password']].map(function(f){
              return h('div',{key:f[0],className:'fld'},
                h('label',{htmlFor:'ns-'+f[0]},t(f[1])),
                h('input',{id:'ns-'+f[0],value:f[3],onChange:function(e){f[4](e.target.value);},placeholder:f[2],type:f[5],autoComplete:f[5]==='password'?'new-password':'off',onKeyDown:function(e){if(e.key==='Enter'&&!busy)doAdd();}}));
            }),
            msg&&h('div',{className:'msg-err',role:'alert'},msg),
            h('button',{className:'btn btn-a',style:{width:'100%',minHeight:46},onClick:doAdd,disabled:busy},busy&&h('span',{className:'spin'}),t('Add staff')),
            h('div',{className:'muted',style:{fontSize:12,marginTop:10}},'Tell them the password in person. You stay signed in.'))))
    );
  }
  return h('div',null,
    h('div',{className:'card'},
      h('div',{className:'ttl'},'Session Settings'),
      h('div',{className:'muted',style:{fontSize:11,marginBottom:8}},'Auto-logout users after this many minutes of inactivity.'),
      h('div',{className:'row',style:{gap:6}},
        h('span',{style:{fontSize:12}},'Timeout:'),
        h('input',{type:'number',min:1,max:480,value:toVal,style:{width:80},
          onChange:function(e){setToVal(e.target.value);}}),
        h('span',{style:{fontSize:12}},'minutes'),
        h('button',{className:'btn btn-a xs',onClick:function(){saveSessionTimeout(toVal);}},'Save')
      ),
      h('div',{className:'muted',style:{fontSize:10,marginTop:4}},'Currently: '+(sessionTimeout||30)+' min. Applies to all users.')
    ),
    // UPI QR card — shared by every device; printed in the payment block of every bill
    h('div',{className:'card'},
      h('div',{className:'ttl'},'UPI QR code on bills'),
      h('div',{className:'muted',style:{fontSize:11,marginBottom:8}},
        upiQrText?'Printed in the payment block of every bill, on every device.'
          :upiId?'No QR uploaded yet. Until then bills print a QR that pays '+upiId+', with the bill amount filled in.'
          :'No QR code yet. Bills print without a payment block.'),
      qrPreview&&h('div',{style:{display:'flex',alignItems:'center',gap:12,marginBottom:8,flexWrap:'wrap'}},
        h('img',{src:qrPreview.url,alt:'UPI QR code',width:160,height:160,style:{imageRendering:'pixelated',background:'#fff',padding:4,borderRadius:6,border:'1px solid var(--border)'}}),
        h('div',{style:{fontSize:12}},'Pays to: ',h('b',{translate:'no'},payeeOf(upiQrText)||'(not stated in the code)'))
      ),
      h('div',{className:'row',style:{gap:6,flexWrap:'wrap'}},
        h('label',{className:'btn btn-a xs',style:{cursor:qrBusy?'wait':'pointer',opacity:qrBusy?0.6:1}},qrBusy?'Reading…':(upiQrText?'Change QR':'Upload QR'),
          h('input',{type:'file',accept:'image/*',style:{display:'none'},disabled:qrBusy,onChange:onQrFile})),
        upiQrText&&h('button',{className:'btn btn-r xs',onClick:function(){
          if(!confirm('Remove the UPI QR code from all bills?'))return;
          saveUpiQr('').then(function(){setQrMsg('✓ QR code removed.');}).catch(function(err){setQrMsg('Error: '+err.message);});
        }},'Remove QR')
      ),
      h('div',{className:'muted',style:{fontSize:10,marginTop:4}},'Shared with every device (web and phones) through the database.'),
      qrMsg&&h('div',{style:{marginTop:6,fontSize:12,color:qrMsg.indexOf('✓')!==-1?'#166534':(qrMsg==='Reading…'?'var(--text-2)':'#991B1B')}},qrMsg)
    ),
    // Thermal Printer Settings card
    h('div',{className:'card'},
      h('div',{className:'ttl'},'Thermal Printer (ESC/POS)'),
      h('div',{className:'muted',style:{fontSize:11,marginBottom:8}},'Configure how the Thermal button delivers bills to the printer. Bluetooth works on Chrome/Edge (Android, Desktop). For iOS/Safari, use the WebSocket relay.'),
      h('div',{className:'row',style:{gap:8,marginBottom:6,flexWrap:'wrap'}},
        h('label',{className:'row',style:{gap:4,cursor:'pointer',fontSize:12}},
          h('input',{type:'radio',name:'thtr',checked:(thermSettings.transport||'bt')==='bt',style:{width:'auto'},
            onChange:function(){saveThermSettings(Object.assign({},thermSettings,{transport:'bt'}));}}),
          h('span',null,'Bluetooth')),
        h('label',{className:'row',style:{gap:4,cursor:'pointer',fontSize:12}},
          h('input',{type:'radio',name:'thtr',checked:thermSettings.transport==='ws',style:{width:'auto'},
            onChange:function(){saveThermSettings(Object.assign({},thermSettings,{transport:'ws'}));}}),
          h('span',null,'WebSocket relay (iOS)'))
      ),
      thermSettings.transport==='ws'&&h('div',{style:{marginBottom:6}},
        h('div',{className:'muted',style:{fontSize:10,marginBottom:3}},'Relay URL (e.g. ws://192.168.1.10:8088)'),
        h('input',{value:thermSettings.wsUrl||'',placeholder:'ws://lan-ip:8088',
          onChange:function(e){saveThermSettings(Object.assign({},thermSettings,{wsUrl:e.target.value}));}})
      ),
      h('div',{className:'muted',style:{fontSize:10,whiteSpace:'pre-line'}},
        ThermalPrinter.isBTSupported()
          ? '✓ Web Bluetooth available on this device.\nIf you get "globally disabled" error: open chrome://flags, search "Web Bluetooth", enable it, then relaunch Chrome — OR switch to WebSocket relay.'
          : '⚠ Web Bluetooth NOT available on this browser (iOS Safari / disabled Chrome).\nUse the WebSocket relay option — runs a tiny helper on any LAN device.'
      )
    ),
    // Backup & Restore card
    h('div',{className:'card'},
      h('div',{className:'ttl'},'Backup & Restore'),
      h('div',{className:'muted',style:{fontSize:11,marginBottom:8}},'Manual JSON backup of menu, customers, orders, users, config.'),
      h('div',{className:'row',style:{gap:6,flexWrap:'wrap'}},
        h('button',{className:'btn btn-a xs',onClick:function(){backupDatabase().catch(function(e){setRestoreMsg('Error: '+e.message);});}},btn('download','Download Backup')),
        h('label',{className:'btn btn-r xs',style:{cursor:'pointer'}},btn('upload','Restore from File'),
          h('input',{type:'file',accept:'.json,application/json',style:{display:'none'},onChange:doRestoreFile}))
      ),
      restoreMsg&&h('div',{style:{marginTop:6,fontSize:11,color:restoreMsg.indexOf('✓')===0?'#166534':(restoreMsg.indexOf('Error')!==-1?'#991B1B':'var(--text-2)'),whiteSpace:'pre-wrap'}},restoreMsg),
      h('div',{className:'muted',style:{fontSize:10,marginTop:6}},'Restore handles missing categories by auto-creating them. Item references in past orders are snapshots so they survive menu changes.')
    ),
    // Google Drive sync card
    h('div',{className:'card'},
      h('div',{className:'ttl'},'Google Drive Auto-Backup'),
      !Drive.configured()
        ? h('div',{className:'muted',style:{fontSize:11}},
            h('div',{style:{marginBottom:6}},'Not configured. To enable:'),
            h('ol',{style:{paddingLeft:18,margin:0,fontSize:11}},
              h('li',null,'Create OAuth Client ID at Google Cloud Console (Web application type)'),
              h('li',null,'Add your app URL (e.g. https://you.github.io/...) to Authorized JavaScript origins'),
              h('li',null,'Enable Google Drive API for the project'),
              h('li',null,'Paste the Client ID into ',h('code',null,'window.GH_CONFIG.googleClientId'),' in the HTML')
            )
          )
        : h('div',null,
            h('div',{className:'row bw',style:{marginBottom:8}},
              h('span',{style:{fontSize:12,fontWeight:600,color:driveAuth?'#166534':'#991B1B'}},
                driveAuth?'● Connected':'○ Not connected'),
              driveAuth
                ? h('button',{className:'btn xs',onClick:driveDisconnect},'Disconnect')
                : h('button',{className:'btn btn-a xs',onClick:driveConnect},'Connect to Drive')
            ),
            driveAuth&&h('div',null,
              h('div',{className:'row',style:{gap:6,marginBottom:8,flexWrap:'wrap'}},
                h('span',{style:{fontSize:12}},'Auto-backup:'),
                h('select',{value:driveInterval,onChange:function(e){saveDriveInterval(e.target.value);},style:{padding:'4px 6px',fontSize:12}},
                  ['off','daily','weekly','monthly'].map(function(o){return h('option',{key:o,value:o},o.charAt(0).toUpperCase()+o.slice(1));})
                ),
                h('button',{className:'btn btn-g xs',onClick:driveBackupNow},btn('upload','Backup Now')),
                h('button',{className:'btn xs',onClick:driveListBackups},btn('folder','List Backups')),
                h('button',{className:'btn xs btn-r',onClick:driveDeleteAll,title:'Delete every backup from Drive'},btn('trash','Delete All'))
              ),
              driveLast&&h('div',{className:'muted',style:{fontSize:10,marginBottom:6}},'Last auto-backup: '+fmtDT(driveLast)),
              driveFiles&&h('div',{style:{maxHeight:200,overflowY:'auto',border:'1px solid var(--border)',borderRadius:6,padding:4}},
                driveFiles.length===0
                  ? h('div',{className:'muted',style:{fontSize:11,padding:6}},'No backups in Drive yet.')
                  : driveFiles.map(function(f){
                      return h('div',{key:f.id,className:'row bw',style:{padding:'5px 6px',fontSize:11,borderBottom:'1px dotted var(--border)'}},
                        h('div',{style:{flex:1,minWidth:0}},
                          h('div',{style:{fontWeight:600,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}},f.name),
                          h('div',{className:'muted',style:{fontSize:10}},fmtDT(f.createdTime)+(f.size?' · '+Math.round(f.size/1024)+' KB':''))
                        ),
                        h('div',{className:'row',style:{gap:4}},
                          h('button',{className:'btn xs',onClick:function(){driveRestore(f);}},'Restore'),
                          h('button',{className:'btn xs btn-r',onClick:function(){driveDeleteFile(f);}},'Delete')
                        )
                      );
                    })
              )
            ),
            driveMsg&&h('div',{style:{marginTop:6,fontSize:11,color:driveMsg.indexOf('✓')!==-1?'#166534':(driveMsg.indexOf('Error')!==-1?'#991B1B':'var(--text-2)'),whiteSpace:'pre-wrap'}},driveMsg)
          )
    )
  );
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

  // ── Gauge: today vs your best-ever day ──
  var byDay={};settled.forEach(function(c){var k=billDate(c).toDateString();byDay[k]=(byDay[k]||0)+finalTotal(c);});
  var dayVals=Object.keys(byDay).map(function(k){return byDay[k];});
  var bestDay=Math.max.apply(null,[1].concat(dayVals));
  var gaugePct=Math.min(1,bestDay?todayRev/bestDay:0);
  var R=42,C=2*Math.PI*R,ARC=C*0.75;            // 270° dial, gap at the bottom
  var off=ARC*(1-gaugePct);

  // ── Last 7 days ──
  var days=[];
  for(var i=6;i>=0;i--){var d=new Date();d.setHours(0,0,0,0);d.setDate(d.getDate()-i);days.push({d:d,key:d.toDateString(),rev:0,bills:0});}
  settled.forEach(function(c){var k=billDate(c).toDateString();var slot=null;for(var j=0;j<days.length;j++)if(days[j].key===k){slot=days[j];break;}if(slot){slot.rev+=finalTotal(c);slot.bills++;}});
  var maxDay=Math.max.apply(null,[1].concat(days.map(function(x){return x.rev;})));
  var peakIdx=0;days.forEach(function(x,idx){if(x.rev>days[peakIdx].rev)peakIdx=idx;});
  var DOW=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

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
  var topItems=Object.keys(itemMap).map(function(k){return itemMap[k];}).sort(function(a,b){return b.qty-a.qty;}).slice(0,6);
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

  var perLabel={today:'Today','7d':'Last 7 days','30d':'Last 30 days',all:'All time'}[per];

  if(settled.length===0)
    return h('div',{className:'empty'},'No settled bills yet. Settle some orders and your sales analytics appear here.');

  return h('div',{className:'dash'},
    // ── Hero gauge ──
    h('div',{className:'gauge-card'},
      h('div',{className:'gauge-wrap'},
        h('svg',{className:'gauge-svg',viewBox:'0 0 100 100'},
          h('defs',null,h('linearGradient',{id:'gaugeGrad',x1:'0',y1:'0',x2:'1',y2:'1'},
            h('stop',{offset:'0%',style:{stopColor:'var(--primary)'}}),
            h('stop',{offset:'100%',style:{stopColor:'var(--primary-700)'}}))),
          h('circle',{className:'gauge-arc-bg',cx:50,cy:50,r:R,strokeWidth:9,strokeDasharray:ARC+' '+C}),
          h('circle',{className:'gauge-arc-fg',cx:50,cy:50,r:R,strokeWidth:9,strokeDasharray:ARC+' '+C,strokeDashoffset:off})
        ),
        h('div',{className:'gauge-center'},
          h('div',{className:'gauge-cap'},"Today's Sales"),
          h('div',{className:'gauge-val'},inr(todayRev)),
          h('div',{className:'gauge-sub'},today.length+' bill'+(today.length===1?'':'s')+' · '+Math.round(gaugePct*100)+'% of best day')
        )
      )
    ),
    // ── KPI cards ──
    h('div',{className:'kpis'},
      h('div',{className:'kpi'},h('div',{className:'kpi-l'},ic('trending'),' This Month'),h('div',{className:'kpi-v'},inr(monthRev)),h('div',{className:'kpi-sub'},month.length+' bills')),
      h('div',{className:'kpi'},h('div',{className:'kpi-l'},ic('receipt'),' Avg Bill (today)'),h('div',{className:'kpi-v'},inr(todayAvg))),
      h('div',{className:'kpi'},h('div',{className:'kpi-l'},ic('trophy'),' Best Day'),h('div',{className:'kpi-v'},inr(bestDay))),
      h('div',{className:'kpi'},h('div',{className:'kpi-l'},'∑ All-time'),h('div',{className:'kpi-v'},inr(settled.reduce(function(s,c){return s+finalTotal(c);},0))),h('div',{className:'kpi-sub'},settled.length+' bills'))
    ),
    // ── 7-day bar chart ──
    h('div',{className:'panel'},
      h('div',{className:'panel-h'},h('span',null,'Revenue · last 7 days'),h('span',{className:'muted'},inr(days.reduce(function(s,x){return s+x.rev;},0)))),
      h('div',{className:'bars'},days.map(function(x,idx){
        return h('div',{key:x.key,className:'bar-col'+(idx===peakIdx&&x.rev>0?' peak':'')},
          h('div',{className:'bar-v'},x.rev?('₹'+(x.rev>=1000?(Math.round(x.rev/100)/10)+'k':Math.round(x.rev))):''),
          h('div',{className:'bar-track'},h('div',{className:'bar-fill',style:{height:(x.rev/maxDay*100)+'%'}})),
          h('div',{className:'bar-x'},DOW[x.d.getDay()])
        );
      }))
    ),
    // ── Period selector (drives the breakdown panels below) ──
    h('div',{className:'cats',style:{marginBottom:0,marginTop:2}},
      [['today','Today'],['7d','7 days'],['30d','30 days'],['all','All time']].map(function(p){
        return h('button',{key:p[0],className:per===p[0]?'on':'',onClick:function(){setPer(p[0]);}},p[1]);
      })
    ),
    // ── Top items ──
    h('div',{className:'panel'},
      h('div',{className:'panel-h'},h('span',null,'Top items'),h('span',{className:'muted'},perLabel)),
      topItems.length?h('div',{className:'rank'},topItems.map(function(it,idx){
        return h('div',{key:it.name,className:'rank-row'},
          h('div',{className:'rank-rank'},idx+1),
          h('div',{className:'rank-main'},
            h('div',{className:'rank-name'},it.name),
            h('div',{className:'rank-bar'},h('div',{className:'rank-bar-fill',style:{width:(it.qty/maxItemQty*100)+'%'}}))
          ),
          h('div',{className:'rank-val'},it.qty,h('small',null,' sold'))
        );
      })):h('div',{className:'empty'},'No sales in this period.')
    ),
    // ── Sales by staff ──
    h('div',{className:'panel'},
      h('div',{className:'panel-h'},h('span',null,'Sales by staff'),h('span',{className:'muted'},inr(perRev))),
      topStaff.length?h('div',{className:'rank'},topStaff.map(function(st,idx){
        return h('div',{key:st.email,className:'rank-row'},
          h('div',{className:'rank-rank'},idx+1),
          h('div',{className:'rank-main'},
            h('div',{className:'rank-name'},staffName(st.email),h('span',{className:'muted',style:{fontWeight:600}},'· '+st.bills)),
            h('div',{className:'rank-bar'},h('div',{className:'rank-bar-fill',style:{width:(st.rev/maxStaffRev*100)+'%'}}))
          ),
          h('div',{className:'rank-val'},inr(st.rev))
        );
      })):h('div',{className:'empty'},'No sales in this period.')
    ),
    // ── Sales by category ──
    h('div',{className:'panel'},
      h('div',{className:'panel-h'},h('span',null,'Sales by category'),h('span',{className:'muted'},perLabel)),
      topCats.length?h('div',{className:'rank'},topCats.map(function(ct,idx){
        return h('div',{key:ct.cat,className:'rank-row'},
          h('div',{className:'rank-main'},
            h('div',{className:'rank-name',style:{display:'flex',alignItems:'center',gap:7},translate:'no'},catIcon(ct.cat,16),ct.cat),
            h('div',{className:'rank-bar'},h('div',{className:'rank-bar-fill',style:{width:(ct.rev/maxCatRev*100)+'%'}}))
          ),
          h('div',{className:'rank-val'},inr(ct.rev))
        );
      })):h('div',{className:'empty'},'No sales in this period.')
    ),
    // ── Busiest hours ──
    h('div',{className:'panel'},
      h('div',{className:'panel-h'},h('span',null,'Busiest hours'),h('span',{className:'muted'},'by bills · '+perLabel)),
      h('div',{className:'heat'},hours.map(function(v,hr){
        var op=v?(0.18+0.82*(v/maxHour)):0.12;
        return h('div',{key:hr,className:'heat-cell',title:hr+':00 — '+v+' bills',
          style:{background:'rgba(var(--primary-rgb),'+op.toFixed(2)+')'}});
      })),
      h('div',{className:'row bw',style:{marginTop:2}},['12a','6a','12p','6p','11p'].map(function(l,idx){
        return h('div',{key:idx,className:'heat-x',style:{flex:'none'}},l);
      }))
    ),
    h('div',{style:{height:4}})
  );
}

// ── BILL MODAL ─────────────────────────────────────
function BillModal(props){
  var cust=props.cust,onClose=props.onClose,onSavePhone=props.onSavePhone;
  var updateCustomer=props.updateCustomer;
  var previewBillNo=props.previewBillNo;
  // UPI ID from live config (falls back to the build-time constant for older callers)
  var upiId=props.upiId!=null?props.upiId:UPI_ID;
  // Payment QR: the uploaded one, else one made from the UPI ID with this bill's amount.
  var shopQr=validUpiQr(props.upiQrText);
  // Account for the tappable link in text bills (a QR can't be sent as text): always the one
  // inside the uploaded QR, so the link and the printed code can't pay different people.
  var payee=shopQr?payeeOf(shopQr):upiId;
  if(!/^[a-zA-Z0-9.\-_]{2,}@[a-zA-Z][a-zA-Z0-9.\-_]{1,}$/.test(payee||''))payee='';
  var payLink=shopQr||(upiId&&finalTotal(cust)>0?upiLinkFor(upiId,finalTotal(cust),HOTEL_NAME):'');
  // Displayed bill number = locked one if settled, else current preview (lastBillNo+1)
  // STRICT: settled bills lock to their stored bill_no immutably; preview only used for unsettled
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
    if(!nm){alert('Customer name cannot be empty.');return;}
    if(ph&&ph.length!==10){alert('Phone must be 10 digits (or empty).');return;}
    if(updateCustomer) updateCustomer(cust.id,{name:nm,phone:ph});
    setEdited(false);
    alert('Customer details updated.');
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
    var input=prompt('Enter customer 10-digit mobile number\n(will be saved to customer record):',cust.phone||'');
    if(input===null)return;
    var clean=normPhone(input); // tolerates +91 / leading 0 / spaces
    if(clean.length!==10){alert('Phone must be a 10-digit Indian mobile number.');return;}
    if(onSavePhone) onSavePhone(clean);
    cb(clean);
  }

  // Send the properly formatted text bill to the customer on WhatsApp. Uses the
  // number from the bill window (ensurePhone) to open a direct chat — no manual
  // contact picking — and pre-fills billText() (bold header, itemised table, UPI
  // pay link, thank-you).
  function sendWhatsApp(){
    if(t===0){alert('Cannot send a zero-amount bill. Add items first.');return;}
    ensurePhone(function(phone){
      var waPhone=phone.length===10?'91'+phone:phone;
      var url='https://wa.me/'+waPhone+'?text='+encodeURIComponent(billText());
      window.open(url,'_blank');
    });
  }

  function sendSMS(){
    if(t===0){alert('Cannot send a zero-amount bill. Add items first.');return;}
    ensurePhone(function(phone){
      // Strip WhatsApp-only markup (*, _, ```), otherwise SMS shows literal asterisks/backticks.
      var body=billText().replace(/```/g,'').replace(/[*_]/g,'');
      var url='sms:+91'+phone+'?body='+encodeURIComponent(body);
      window.location.href=url;
    });
  }
  function printBill(){
    if(t===0){alert('Cannot print a zero-amount bill. Add items first.');return;}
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
    if(t===0){alert('Cannot save a zero-amount bill. Add items first.');return;}
    if(typeof html2canvas==='undefined'){alert('Image library not loaded. Check your internet connection and reload.');return;}
    renderBillCanvas(function(canvas){
      var fname=(cust.name||'Bill').replace(/[^a-zA-Z0-9]/g,'')+'_'+t+'.jpg';
      canvas.toBlob(function(blob){
        if(!blob){alert('Could not generate image.');return;}
        var url=URL.createObjectURL(blob);
        var a=document.createElement('a');
        a.href=url;a.download=fname;
        document.body.appendChild(a);a.click();document.body.removeChild(a);
        setTimeout(function(){URL.revokeObjectURL(url);},1000);
      },'image/jpeg',0.9);
    },function(e){alert('Image export failed: '+e.message);});
  }
  function savePDF(){
    if(t===0){alert('Cannot save a zero-amount bill. Add items first.');return;}
    if(typeof html2canvas==='undefined'){alert('Image library not loaded. Check your internet connection and reload.');return;}
    if(typeof jsPDF==='undefined'){alert('PDF library not loaded. Check your internet connection and reload.');return;}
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
      }catch(e){alert('PDF export failed: '+e.message);}
    },function(e){alert('PDF export failed: '+e.message);});
  }
  // Shared renderer: writes the bill HTML into an offscreen iframe (identical markup to
  // print/JPEG), rasterizes via html2canvas, hands the canvas to onDone. Used by both
  // saveJPEG and savePDF so the two outputs are pixel-identical.
  function renderBillCanvas(onDone,onErr){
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
    if(t===0){alert('Cannot print a zero-amount bill.');return;}
    try{
      var bytes=ESCPOS.encodeBill(cust,{hotel:HOTEL_NAME,upi:payee,previewBillNo:displayBillNo,qrModules:payLink?qrModules(payLink):null});
      ThermalPrinter.print(bytes).catch(function(e){
        alert('Thermal print failed: '+e.message+'\n\nTip: Choose the connection in Settings → General → Thermal Printer, or use PDF/JPEG instead.');
      });
    }catch(e){
      alert('Encode error: '+e.message);
    }
  }
  return h('div',{className:'ovl',onClick:onClose},
    h('div',{className:'modal',onClick:function(e){e.stopPropagation();}},
      h('div',{className:'mhdr'},h('span',{style:{fontWeight:700,fontSize:13}},'Bill — '+cust.name),h('div',{className:'row',style:{gap:5,flexWrap:'wrap'}},
        h('button',{className:'btn xs',onClick:saveJPEG},btn('image','JPEG')),
        h('button',{className:'btn xs',style:{background:'#B91C1C',color:'#fff',borderColor:'#B91C1C'},onClick:savePDF},btn('file','PDF')),
        h('button',{className:'btn xs',style:{background:'#0F766E',color:'#fff',borderColor:'#0F766E'},onClick:thermalPrint},btn('receipt','Thermal')),
        h('button',{className:'btn xs',style:{background:'#25D366',color:'#fff',borderColor:'#25D366'},onClick:sendWhatsApp},btn('message','WhatsApp')),
        h('button',{className:'btn xs',style:{background:'#2563eb',color:'#fff',borderColor:'#2563eb'},onClick:sendSMS},btn('smartphone','SMS')),
        h('button',{className:'btn xs',onClick:onClose},ic('x'))
      )),
      h('div',{className:'mbody'},
        // Editable customer details at checkout
        // Uniform theme: same panel treatment as the Order Details section (.cur-order)
        // instead of a one-off cream slab that clashed in dark mode.
        h('div',{className:'cur-order',style:{marginBottom:10}},
          h('div',{style:{fontSize:11,fontWeight:700,color:'var(--primary)',marginBottom:5}},'Customer Details (editable)'),
          h('div',{style:{marginBottom:5}},
            h('div',{className:'muted',style:{fontSize:10,marginBottom:2}},'Name'),
            h('input',{value:editName,onChange:function(e){setEditName(e.target.value);setEdited(true);},placeholder:'Customer name'})
          ),
          h('div',{style:{marginBottom:edited?6:0}},
            h('div',{className:'muted',style:{fontSize:10,marginBottom:2}},'Phone (10 digits)'),
            h('input',{value:editPhone,onChange:function(e){setEditPhone(e.target.value);setEdited(true);},placeholder:'Optional',type:'tel'})
          ),
          edited&&h('button',{className:'btn btn-a xs',style:{width:'100%',justifyContent:'center'},onClick:saveEdits},btn('save','Save Changes'))
        ),
        // Deliberate "paper card" in both themes: horizontal padding + border so the
        // white receipt no longer sits flush/cropped against a dark modal background.
        h('div',{ref:billRef,className:'receipt',translate:'no',style:{background:'#fff',padding:'12px 14px',borderRadius:10,border:'1px solid var(--border)'}},
        h('div',{style:{textAlign:'center',marginBottom:12}},h('div',{style:{fontSize:18,fontWeight:700,letterSpacing:3}},'GAVTHAN'),h('div',{style:{fontSize:11,color:'var(--text-2)'}},'Receipt / Bill')),
        h('div',{style:{display:'flex',justifyContent:'space-between',fontSize:12,marginBottom:2}},h('b',null,cust.name),h('span',null,dateOf(billDateTime(cust)||cust.date))),
        h('div',{style:{fontSize:12,marginBottom:2}},'Room/Table: ',h('b',null,cust.room)),
        cust.phone&&h('div',{style:{fontSize:12,marginBottom:4}},'Ph: ',h('b',null,maskPhone(cust.phone))),
        h('div',{className:'hr'}),
        h('table',{style:{width:'100%',fontSize:12,borderCollapse:'collapse'}},
          h('thead',null,h('tr',null,['Item','Qty','Rate','Amt'].map(function(hd,i){return h('th',{key:hd,style:{textAlign:i===0?'left':'right',padding:'3px 0',borderBottom:'1px solid var(--border)',fontWeight:700}},hd);}))),
          h('tbody',null,cust.items.map(function(it){return h('tr',{key:it.id},h('td',{style:{padding:'4px 0'}},it.name),h('td',{style:{textAlign:'right',padding:'4px 0'}},it.qty),h('td',{style:{textAlign:'right',padding:'4px 0'}},'₹'+it.price),h('td',{style:{textAlign:'right',padding:'4px 0',fontWeight:700}},'₹'+(it.price*it.qty)));}))
        ),
        h('div',{className:'hr'}),
        (function(){
          var dA=discountAmt(cust),aA=adjustAmt(cust);
          if(!(dA>0||cust.adjustment_on&&aA!==0)) return null;
          var rowsB=[h('div',{key:'s',style:{display:'flex',justifyContent:'space-between',fontSize:12,marginBottom:2}},
            h('span',{style:{color:'var(--text-2)'}},'Subtotal'),h('span',null,'₹'+rawTotal(cust)))];
          if(dA>0) rowsB.push(h('div',{key:'d',style:{display:'flex',justifyContent:'space-between',fontSize:12,marginBottom:2,color:'#166534'}},
            h('span',null,'Discount ('+cust.discount_pct+'%)'),h('span',null,'-₹'+dA)));
          if(cust.adjustment_on&&aA!==0) rowsB.push(h('div',{key:'a',style:{display:'flex',justifyContent:'space-between',fontSize:12,marginBottom:2,color:aA<0?'#166534':'#991B1B'}},
            h('span',null,'Adjustment'),h('span',null,(aA>0?'+':'')+'₹'+aA)));
          if((cust.discount_on||cust.adjustment_on)&&cust.reason) rowsB.push(h('div',{key:'r',style:{fontSize:11,color:'var(--text-2)',fontStyle:'italic',marginBottom:2}},'Reason: '+cust.reason));
          return h('div',{style:{marginBottom:6}},rowsB);
        })(),
        h('div',{style:{display:'flex',justifyContent:'space-between',fontWeight:700,fontSize:16}},h('span',null,'Total'),h('span',{style:{color:'var(--primary)'}},'₹'+t)),
        h('div',{style:{textAlign:'center',fontSize:11,color:'var(--text-2)',marginTop:12}},'Thank you for visiting Gavthan!')
        ),
        // Bottom actions — same Cancel/Print pattern as the KOT modal.
        h('div',{className:'row',style:{gap:6,marginTop:12}},
          h('button',{className:'btn',style:{flex:1,justifyContent:'center'},onClick:onClose},'Cancel'),
          h('button',{className:'btn btn-a',style:{flex:1,justifyContent:'center'},onClick:printBill},btn('printer','Print'))
        )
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
      supa.auth.signOut();
    }).catch(function(e){setBusy(false);setErr(e.message);});
  }
  return h('div',{className:'login-wrap'},
    h('div',{className:'login-box'},
      h('div',{className:'login-logo'},h('em',null,'Gavthan')),
      h('div',{className:'login-sub'},'Set New Password'),
      ok
        ? h('div',null,
            h('div',{className:'msg-ok',style:{lineHeight:1.7}},'✓ Password updated successfully! Please login with your new password.'),
            h('button',{className:'btn btn-a',style:{width:'100%',justifyContent:'center',marginTop:8},onClick:props.onDone},'Go to Login')
          )
        : h('div',null,
            err&&h('div',{className:'msg-err'},err),
            h('div',{className:'fld'},h('label',null,'New Password'),
              h('input',{type:'password',value:p1,onChange:function(e){setP1(e.target.value);},placeholder:'Min 6 characters'})),
            h('div',{className:'fld',style:{marginBottom:16}},h('label',null,'Confirm Password'),
              h('input',{type:'password',value:p2,onChange:function(e){setP2(e.target.value);},placeholder:'Re-enter password',
                onKeyDown:function(e){if(e.key==='Enter')submit();}})),
            h('button',{className:'btn btn-a',style:{width:'100%',justifyContent:'center'},onClick:submit,disabled:busy},
              busy&&h('span',{className:'spin'}),'Update Password')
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
          h('div',{className:'login-logo'},h('em',null,'Gavthan')),
          h('div',{style:{fontSize:14,fontWeight:700,margin:'10px 0 6px'}},'Something went wrong'),
          h('div',{className:'muted',style:{fontSize:12,marginBottom:14}},'The screen hit an unexpected error. Your saved orders are safe — reload to continue.'),
          h('button',{className:'btn btn-a',style:{width:'100%',justifyContent:'center'},onClick:function(){window.location.reload();}},'↻ Reload app')
        )
      );
    }
    return this.props.children;
  };
  return EB;
})();

// ── ROOT ───────────────────────────────────────────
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
      else{setUser(null);}
    });
    supa.auth.getSession().then(function(r){
      setUser(r.data&&r.data.session?r.data.session.user:null);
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
