// MQ-008: versioned immutable release, scope-local cache, verified atomic activation.
const RELEASE = 'mq-v14-r9-r1';
const SCOPE = new URL(self.registration.scope);
const ASSETS = {
  "index.html": {
    "sha256": "14d0bd7d06bcb427eaa3a60f83e9fad2b72abab9e6cbb09415d133f27afd5b18",
    "type": "text/html"
  },
  "releases/mq-v14-r9-r1/css/style.css": {
    "sha256": "62e96d652b00b4f993496e4dd2d602eadae476c9ae309e8591bfb0a77640ecb1",
    "type": "text/css"
  },
  "releases/mq-v14-r9-r1/js/save.js": {
    "sha256": "0fe0486ca95dd4f9e4910d369b373891f62ceab8737a6e5df795736bd213c3dd",
    "type": "javascript"
  },
  "releases/mq-v14-r9-r1/js/app.js": {
    "sha256": "86c6c87241686434162daf299db1128d277dc7d60e355d2113afb137685995fa",
    "type": "javascript"
  },
  "releases/mq-v14-r9-r1/js/pwa.js": {
    "sha256": "b04f91715b90769ac991d456200c91ce6b5b593ec47b297eb2e758f1063e0dab",
    "type": "javascript"
  },
  "releases/mq-v14-r9-r1/manifest.webmanifest": {
    "sha256": "ab6527050ed69a1a71ae0d08b3112f60bdf24d0cb14506bebdcfe558666d9a3e",
    "type": "manifest"
  },
  "releases/mq-v14-r9-r1/icon-192.svg": {
    "sha256": "bacab0070b57ceb64a082481af51eac5116f06f9ac18e88daca547b74c190356",
    "type": "image/svg+xml"
  },
  "releases/mq-v14-r9-r1/icon-512.svg": {
    "sha256": "821e94ea36a1e277ffe2187857cc6f7636491c4649bb5f8921f96ed9d399d953",
    "type": "image/svg+xml"
  }
};
const CACHE_NAME = 'math-q-release:' + encodeURIComponent(SCOPE.href) + ':' + RELEASE + ':' + ASSETS['index.html'].sha256;
const url = name => new URL(name,SCOPE).href;
function mimeOk(response, type) {
  const mime=(response.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
  if(type==='javascript') return ['text/javascript','application/javascript','application/x-javascript'].includes(mime);
  if(type==='manifest') return ['application/manifest+json','application/json'].includes(mime);
  return mime===type;
}
async function valid(response,spec) {
  if(!response || !response.ok || response.status!==200 || !mimeOk(response,spec.type)) return false;
  const digest=await crypto.subtle.digest('SHA-256',await response.clone().arrayBuffer());
  return [...new Uint8Array(digest)].map(x=>x.toString(16).padStart(2,'0')).join('')===spec.sha256;
}
self.addEventListener('install', event => {
  event.waitUntil((async()=>{
    const names=Object.keys(ASSETS);
    // Download and verify entire release before writing any release cache.
    const responses=await Promise.all(names.map(async name=>{
      const response=await fetch(url(name),{cache:'no-store',redirect:'error'});
      if(!await valid(response,ASSETS[name])) throw new Error('Invalid release asset: '+name);
      return response;
    }));
    const existed=await caches.has(CACHE_NAME);
    const cache=await caches.open(CACHE_NAME);
    try {
      for(let i=0;i<names.length;i++) await cache.put(url(names[i]),responses[i]);
      for(const name of names) if(!await valid(await cache.match(url(name)),ASSETS[name])) throw new Error('Incomplete cache: '+name);
    }catch(error){if(!existed) await caches.delete(CACHE_NAME);throw error;}
  })());
  // Do not skipWaiting: old clients retain old worker until they close.
});
// Intentionally retain older release caches and legacy cache; never delete unrelated caches.
// No clients.claim(): first online page remains tied to its originally loaded document.
self.addEventListener('message',event=>{
  if(event.data && event.data.type==='MQ_RELEASE' && event.ports[0]) event.ports[0].postMessage({release:RELEASE,cache:CACHE_NAME});
});
function unavailable(){return new Response('Math-Q release asset unavailable',{status:503,headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}});}
self.addEventListener('fetch',event=>{
  const request=event.request; const u=new URL(request.url);
  if(request.method!=='GET'||u.origin!==SCOPE.origin||!u.pathname.startsWith(SCOPE.pathname))return;
  const relative=u.pathname.slice(SCOPE.pathname.length);
  const navigation=request.mode==='navigate' && (relative===''||relative==='index.html');
  const name=navigation?'index.html':relative;
  if(Object.prototype.hasOwnProperty.call(ASSETS,name) && (navigation||!u.search)) {
    event.respondWith((async()=>{
      try{const cache=await caches.open(CACHE_NAME);const response=await cache.match(url(name));
      return await valid(response,ASSETS[name])?response:unavailable();}catch(_){return unavailable();}
    })());return;
  }
  // Non-release paths are never cached. Reject wrong types for script/style requests.
  if(request.destination==='script'||request.destination==='style'||/\.(js|css)$/i.test(relative)) {
    event.respondWith((async()=>{try{const response=await fetch(request);const type=request.destination==='style'||/\.css$/i.test(relative)?'text/css':'javascript';return response.ok&&mimeOk(response,type)?response:unavailable();}catch(_){return unavailable();}})());
  }
});
