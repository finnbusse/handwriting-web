// Runs before the modules of "Meine Schrift" (a classic script, so it is there first).
//
// The writing view in public/ink/ comes from the research app, where a config script sets
// this global before anything loads. Its Hugging Face module reads it while loading, so
// without it none of the page's code runs. Only the keys that code reads are set; the
// model files themselves come from this app (/api/write/repo/...).
self.HW_CONFIG = Object.freeze({
  appName: 'handwriting-web',
  hfBase: 'https://huggingface.co',
  datasetRepo: '',
  modelRepo: '',
});

// If the page's code cannot start at all, say so instead of leaving an empty page.
(() => {
  const fail = () => {
    if (self.__write || self.__writeStarted) return;
    const box = document.getElementById('v-note');
    if (!box || !box.hidden) return;
    document.getElementById('note-title').textContent = 'Das hat nicht geklappt';
    document.getElementById('note-text').textContent = 'Die Schreibseite konnte nicht gestartet werden. Bitte die Seite neu laden.';
    const link = document.getElementById('note-link');
    link.href = '/schreiben'; link.textContent = 'Neu laden';
    box.hidden = false;
  };
  self.addEventListener('error', fail);
  self.addEventListener('unhandledrejection', fail);
})();
