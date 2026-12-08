let deferredInstallPrompt = null;
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  const installButton = document.getElementById('installApp');
  if (installButton) installButton.hidden = false;
});
window.addEventListener('appinstalled', () => {
  const installButton = document.getElementById('installApp');
  if (installButton) installButton.hidden = true;
  deferredInstallPrompt = null;
});
document.addEventListener('DOMContentLoaded', () => {
  const installButton = document.getElementById('installApp');
  if (installButton) {
    installButton.addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      installButton.hidden = true;
    });
  }
});
// MQ-008: never force activation or reload. Report observable status only.
function mqPwaStatus(message, state) {
  const el = document.getElementById('mqPwaStatus');
  if (el) { el.textContent = message; el.dataset.state = state; }
  if (state === 'error') console.warn('[Math-Q PWA]', message);
}
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('./service-worker.js', {updateViaCache:'none'});
      const expected = new URL('./service-worker.js', location.href).href;
      function observe(worker) {
        if (!worker) return;
        function report() {
          if (worker.state === 'redundant') mqPwaStatus('離線更新失敗；保留現有版本，請稍後重試。','error');
          else if (worker.state === 'installed' && navigator.serviceWorker.controller) mqPwaStatus('新版本等待啟用：請關閉所有遊戲分頁後再開啟。','waiting');
          else if (worker.state === 'activated') mqPwaStatus('離線資產已安裝；重新開啟遊戲後使用。','installed');
        }
        worker.addEventListener('statechange', report); report();
      }
      reg.addEventListener('updatefound', () => observe(reg.installing));
      if (reg.waiting) mqPwaStatus('新版本等待啟用：請關閉所有遊戲分頁後再開啟。','waiting');
      else if (reg.installing) { mqPwaStatus('正在檢查離線資產。','installing'); observe(reg.installing); }
      else if (reg.active && reg.active.scriptURL === expected) mqPwaStatus('已有離線服務；版本完整性由瀏覽器快取驗證。','registered');
      else mqPwaStatus('離線服務尚未確認。','pending');
      // A controller with the same script URL may be the old worker; ask for release ID.
      function checkController() {
        const worker = navigator.serviceWorker.controller;
        if (!worker) return;
        const ch = new MessageChannel();
        const timer = setTimeout(() => {ch.port1.close();}, 2000);
        ch.port1.onmessage = e => {
          clearTimeout(timer); ch.port1.close();
          if (e.data && e.data.release === 'mq-v14-r9-r1' && !reg.waiting && !reg.installing) mqPwaStatus('本頁由相符版本的離線服務控制。','controlled');
        };
        worker.postMessage({type:'MQ_RELEASE'}, [ch.port2]);
      }
      navigator.serviceWorker.addEventListener('controllerchange',checkController); checkController();
    } catch (error) {
      mqPwaStatus('離線服務註冊失敗：'+String(error.message || error),'error');
    }
  });
} else if (/^https?:$/.test(location.protocol)) {
  mqPwaStatus('瀏覽器不支援離線服務。','error');
}
