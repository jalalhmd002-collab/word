/* ═══════════════════════════════════════════
   المتغيرات العامة
   ═══════════════════════════════════════════ */
const editor = document.getElementById('editor');
let pendingAction = null;
let recognition = null;
let isRecording = false;
let selectedImage = null;
let activeTableCell = null;
let savedSelection = null;
let isLandscape = false;
let isDirty = false;
const PAGE_GAP = 18;
const undoStack = [];
const redoStack = [];
const MAX_HISTORY = 50;

/* ═══════════════════════════════════════════
   التخزين الدائم عبر IndexedDB (لتجاوز حد 5MB)
   ═══════════════════════════════════════════ */
const DB_NAME = 'MiniWordDB';
const DB_VERSION = 1;
const STORE_NAME = 'docStore';
let dbPromise = null;

function openMiniWordDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!window.indexedDB) {
      reject(new Error('IndexedDB غير مدعوم في هذا المتصفح'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = function(e) {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = function(e) {
      resolve(e.target.result);
    };
    req.onerror = function() {
      dbPromise = null;
      reject(req.error || new Error('تعذر فتح قاعدة البيانات المحلية'));
    };
  });
  return dbPromise;
}

async function idbGet(key) {
  const db = await openMiniWordDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('فشل القراءة من IndexedDB'));
  });
}

async function idbSet(key, value) {
  const db = await openMiniWordDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || req.error || new Error('فشل الكتابة في IndexedDB'));
    tx.onabort = () => reject(tx.error || new Error('تم إلغاء عملية الحفظ'));
  });
}

async function idbDelete(key) {
  const db = await openMiniWordDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('فشل الحذف من IndexedDB'));
  });
}

/* ═══════════════════════════════════════════
   التعقيم الأمني الصارم ضد XSS عند الاستيراد
   ═══════════════════════════════════════════ */
function sanitizeHtml(html) {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  const dangerousTags = ['script', 'iframe', 'object', 'embed', 'svg', 'style', 'meta', 'link', 'base', 'form'];
  dangerousTags.forEach(tag => {
    doc.querySelectorAll(tag).forEach(el => el.remove());
  });

  const urlAttrs = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'poster', 'data', 'background']);
  const allElements = doc.body ? doc.body.querySelectorAll('*') : [];
  allElements.forEach(el => {
    const attrs = Array.from(el.attributes);
    for (const attr of attrs) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (urlAttrs.has(name)) {
        const cleaned = (attr.value || '').replace(/[\u0000-\u0020]+/g, '').toLowerCase();
        if (cleaned.startsWith('javascript:') || cleaned.startsWith('vbscript:') || cleaned.startsWith('data:text/html')) {
          el.removeAttribute(attr.name);
        }
      } else if (name === 'style') {
        const allowedStyles = new Set(['color', 'background-color', 'font-size', 'font-family', 'text-align', 'font-weight', 'font-style', 'text-decoration', 'direction', 'margin', 'margin-left', 'margin-right', 'width', 'max-width', 'border-collapse', 'vertical-align', '--table-column-width']);
        const safe = [];
        for (const declaration of (attr.value || '').split(';')) {
          const colon = declaration.indexOf(':');
          if (colon < 1) continue;
          const prop = declaration.slice(0, colon).trim().toLowerCase();
          const value = declaration.slice(colon + 1).trim();
          const compact = value.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
          if (!allowedStyles.has(prop) || !value || /url\s*\(|expression\s*\(|javascript:|vbscript:|@import/i.test(compact)) continue;
          safe.push(prop + ': ' + value);
        }
        if (safe.length) el.setAttribute('style', safe.join('; '));
        else el.removeAttribute(attr.name);
      }
    }
  });

  return doc.body ? doc.body.innerHTML : '';
}

/* ═══════════════════════════════════════════
   ضغط الصور تلقائياً عبر Canvas (حد أقصى 1200px، جودة 0.82)
   ═══════════════════════════════════════════ */
function compressImageDataUrl(dataUrl) {
  if (/^data:image\/(gif|svg\+xml)/i.test(dataUrl)) {
    return Promise.resolve(dataUrl);
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = function() {
      try {
        const maxW = 1200;
        let targetW = img.naturalWidth || img.width || 800;
        let targetH = img.naturalHeight || img.height || 600;
        if (targetW > maxW) {
          targetH = Math.max(1, Math.round(targetH * (maxW / targetW)));
          targetW = maxW;
        }
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(dataUrl);
          return;
        }
        const mayHaveAlpha = /^data:image\/(png|webp)/i.test(dataUrl);
        if (!mayHaveAlpha) {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, targetW, targetH);
        }
        ctx.drawImage(img, 0, 0, targetW, targetH);

        let keepPng = false;
        if (mayHaveAlpha) {
          try {
            const pixels = ctx.getImageData(0, 0, targetW, targetH).data;
            for (let i = 3; i < pixels.length; i += 4) {
              if (pixels[i] < 250) {
                keepPng = true;
                break;
              }
            }
          } catch (e) {
            keepPng = true;
          }
          if (!keepPng) {
            ctx.globalCompositeOperation = 'destination-over';
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, targetW, targetH);
            ctx.globalCompositeOperation = 'source-over';
          }
        }

        const compressed = keepPng
          ? canvas.toDataURL('image/png')
          : canvas.toDataURL('image/jpeg', 0.82);
        resolve(compressed);
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = function() {
      reject(new Error('تعذر تحميل الصورة لضغطها'));
    };
    img.src = dataUrl;
  });
}

function compressImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async function(e) {
      try {
        const out = await compressImageDataUrl(e.target.result);
        resolve(out);
      } catch (err) {
        reject(err);
      }
    };
    reader.onerror = function() {
      reject(new Error('فشلت قراءة ملف الصورة'));
    };
    reader.readAsDataURL(file);
  });
}

/* ═══════════════════════════════════════════
   تحميل المستند المحفوظ والترحيل التلقائي من localStorage
   ═══════════════════════════════════════════ */
(async function init() {
  try {
    let saved = await idbGet('miniword_content');
    let orient = await idbGet('miniword_orientation');

    // ترحيل البيانات القديمة من localStorage عند أول تشغيل
    let legacyContent = null;
    let legacyOrient = null;
    let legacyTime = null;
    try {
      legacyContent = localStorage.getItem('miniword_content');
      legacyOrient = localStorage.getItem('miniword_orientation');
      legacyTime = localStorage.getItem('miniword_time');
    } catch (lsErr) {
      console.warn('localStorage unavailable:', lsErr);
    }

    if (saved === undefined && legacyContent !== null) {
      saved = legacyContent;
      await idbSet('miniword_content', legacyContent);
      try { localStorage.removeItem('miniword_content'); } catch (e) {}
    }
    if (orient === undefined && legacyOrient !== null) {
      orient = legacyOrient;
      await idbSet('miniword_orientation', legacyOrient);
      try { localStorage.removeItem('miniword_orientation'); } catch (e) {}
    }
    if (legacyTime !== null) {
      const existingTime = await idbGet('miniword_time');
      if (existingTime === undefined) {
        await idbSet('miniword_time', legacyTime);
      }
      try { localStorage.removeItem('miniword_time'); } catch (e) {}
    }

    if (saved) {
      editor.innerHTML = saved;
    }
    if (orient === 'landscape') {
      applyOrientationState(true);
    }
  } catch (e) {
    console.warn('IndexedDB init fallback:', e);
    try {
      const lsSaved = localStorage.getItem('miniword_content');
      if (lsSaved) editor.innerHTML = lsSaved;
      if (localStorage.getItem('miniword_orientation') === 'landscape') {
        applyOrientationState(true);
      }
    } catch (e2) {}
  }
  updatePageGuides();
  syncToolbarState();
  undoStack.length = 0; redoStack.length = 0; clearTimeout(historyTimer);
  pushUndoSnapshot();
  setSaveStatus(true);
})();

function applyOrientationState(landscape) {
  isLandscape = !!landscape;
  document.body.classList.toggle('landscape-mode', isLandscape);
  const btn = document.getElementById('orientationBtn');
  const lbl = document.getElementById('orientationLabel');
  if (btn) btn.classList.toggle('active', isLandscape);
  if (lbl) lbl.textContent = isLandscape ? 'طولي' : 'بالعرض';

  let printStyle = document.getElementById('printOrientationStyle');
  if (!printStyle) {
    printStyle = document.createElement('style');
    printStyle.id = 'printOrientationStyle';
    document.head.appendChild(printStyle);
  }
  printStyle.textContent = `@media print { @page { size: A4 ${isLandscape ? 'landscape' : 'portrait'}; margin: 0; } }`;
}

async function toggleOrientation() {
  applyOrientationState(!isLandscape);
  try {
    await idbSet('miniword_orientation', isLandscape ? 'landscape' : 'portrait');
  } catch (e) {
    console.warn('Failed saving orientation:', e);
    showToast('⚠️ تعذر حفظ إعداد اتجاه الصفحة', 'error');
  }
  updatePageGuides();
  if (selectedImage) showImageToolbar(selectedImage);
  if (activeTableCell) showTableToolbar(activeTableCell);
  showToast(isLandscape ? '↔️ تم تحويل الصفحة إلى العرض (Landscape)' : '↕️ تم تحويل الصفحة إلى الطول (Portrait)', 'success');
}

function getA4PageHeight() {
  const w = editor.clientWidth || (isLandscape ? 1123 : 794);
  const ratio = isLandscape ? (210 / 297) : (297 / 210);
  return Math.max(260, Math.round(w * ratio));
}

const editorHeader = document.getElementById('editorHeader');
const headerControls = document.getElementById('headerControls');
const toolbarHandle = document.getElementById('toolbarHandle');
const mobileHeader = window.matchMedia('(max-width: 768px)');

function setHeaderCollapsed(collapsed) {
  editorHeader.classList.toggle('is-collapsed', collapsed);
  headerControls.inert = collapsed;
  toolbarHandle.tabIndex = collapsed ? 0 : -1;
  toolbarHandle.setAttribute('aria-expanded', String(!collapsed));
}

function collapseMobileHeader() {
  if (mobileHeader.matches && !headerControls.inert) setHeaderCollapsed(true);
}

toolbarHandle.addEventListener('click', function(event) {
  setHeaderCollapsed(false);
  if (event.detail === 0) headerControls.querySelector('.file-bar > button').focus({ preventScroll: true });
});

mobileHeader.addEventListener('change', function() {
  setHeaderCollapsed(false);
});

let headerActionEvent;
for (const eventType of ['click', 'change']) {
  headerControls.addEventListener(eventType, function(event) {
    headerActionEvent = event;
  }, true);
}

function isApplyingHeaderAction() {
  // Formatting commands can synchronously dispatch editor focus and input events.
  return headerActionEvent && headerActionEvent.eventPhase !== Event.NONE;
}

editor.addEventListener('focus', function() {
  if (!isApplyingHeaderAction()) collapseMobileHeader();
});
editor.addEventListener('click', collapseMobileHeader);
editor.addEventListener('input', function(event) {
  if (!isApplyingHeaderAction() && !event.inputType?.startsWith('format')) collapseMobileHeader();
});
editor.addEventListener('wheel', collapseMobileHeader, { passive: true });

let editorTouchStartY = null;
editor.addEventListener('touchstart', function(event) {
  editorTouchStartY = event.touches.length === 1 ? event.touches[0].clientY : null;
}, { passive: true });
editor.addEventListener('touchmove', function(event) {
  if (editorTouchStartY !== null && event.touches.length === 1 &&
      Math.abs(event.touches[0].clientY - editorTouchStartY) > 8) {
    collapseMobileHeader();
  }
}, { passive: true });

editorHeader.addEventListener('transitionend', function(event) {
  if (event.propertyName !== 'grid-template-rows') return;
  if (selectedImage) showImageToolbar(selectedImage);
  if (activeTableCell) showTableToolbar(activeTableCell);
});

function adjustPageBreakSpacing(container, pageHeight) {
  if (!container) return;
  container.querySelectorAll('[data-page-shift]').forEach(el => {
    const orig = el.getAttribute('data-orig-mt');
    el.style.marginTop = orig !== null ? orig : '';
    el.removeAttribute('data-page-shift');
    el.removeAttribute('data-orig-mt');
  });

  const cs = window.getComputedStyle(container);
  const padTop = parseFloat(cs.paddingTop) || 0;
  const stride = pageHeight + PAGE_GAP;
  const candidates = Array.from(container.querySelectorAll('img, table'));

  for (const el of candidates) {
    if (el.closest('table') && el.closest('table') !== el) continue;
    const cRect = container.getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    if (!rect.height || rect.height > pageHeight - Math.min(padTop, 40)) continue;

    const relTop = rect.top - cRect.top;
    const relBottom = relTop + rect.height;
    const pageIdx = Math.max(0, Math.floor(relTop / stride));
    const pageEnd = pageIdx * stride + pageHeight;

    if (relBottom > pageEnd - 4) {
      const nextContentTop = (pageIdx + 1) * stride + Math.min(padTop, 32);
      const shift = Math.ceil(nextContentTop - relTop);
      if (shift > 0) {
        el.setAttribute('data-orig-mt', el.style.marginTop || '');
        el.setAttribute('data-page-shift', '1');
        const currentMt = parseFloat(window.getComputedStyle(el).marginTop) || 0;
        el.style.marginTop = (currentMt + shift) + 'px';
      }
    }
  }
}

function updatePageGuides() {
  const pageHeight = getA4PageHeight();
  adjustPageBreakSpacing(editor, pageHeight);
  editor.style.minHeight = '0px';
  const contentHeight = editor.scrollHeight;
  const totalPages = Math.max(1, Math.ceil((contentHeight + PAGE_GAP) / (pageHeight + PAGE_GAP)));
  const totalHeight = totalPages * pageHeight + (totalPages - 1) * PAGE_GAP;
  editor.style.minHeight = totalHeight + 'px';

  const guides = document.getElementById('pageGuides');
  if (!guides) return;
  const orientText = isLandscape ? ' عرضي' : '';
  let html = '';
  for (let i = 0; i < totalPages; i++) {
    const topY = i * (pageHeight + PAGE_GAP);
    html += `<div class="page-sheet" style="top:${topY}px;height:${pageHeight}px;">
      <div class="page-badge">صفحة ${i + 1} / ${totalPages} (A4${orientText})</div>
    </div>`;
    if (i > 0) {
      html += `<div class="page-gap-label" style="top:${topY - PAGE_GAP / 2}px;">صفحة ${i + 1}</div>`;
    }
  }
  guides.innerHTML = html;
}

let historyTimer = null;
function setSaveStatus(saved) {
  for (const id of ['saveStatus', 'collapsedSaveStatus']) {
    const badge = document.getElementById(id);
    badge.textContent = saved ? 'محفوظ ✓' : 'غير محفوظ...';
    badge.classList.toggle('unsaved', !saved);
  }
}

editor.addEventListener('input', function() {
  isDirty = true;
  setSaveStatus(false);
  updatePageGuides();
  clearTimeout(historyTimer);
  historyTimer = setTimeout(() => pushUndoSnapshot(), 800);
});
window.addEventListener('resize', function() {
  updatePageGuides();
  if (document.getElementById('previewOverlay').classList.contains('show')) {
    updatePreviewGuides();
  }
});

/* ═══════════════════════════════════════════
   حماية منع إغلاق الصفحة بالخطأ
   ═══════════════════════════════════════════ */
window.addEventListener('beforeunload', function(e) {
  const hasActualContent = editor.innerText.trim() !== '' || !!editor.querySelector('img, table');
  if (hasActualContent || isDirty) {
    e.preventDefault();
    e.returnValue = '';
  }
});

/* ═══════════════════════════════════════════
   نظام نوافذ التأكيد الصارم (Modal)
   ═══════════════════════════════════════════ */
function confirmAction(message, action, type, showFilename = false, alertOnly = false) {
  const modal = document.getElementById('confirmModal');
  const icon = document.getElementById('modalIcon');
  const title = document.getElementById('modalTitle');
  const msg = document.getElementById('modalMessage');
  const btn = document.getElementById('modalConfirmBtn');
  const cancelBtn = document.getElementById('modalCancelBtn');
  const fnWrap = document.getElementById('modalFileNameWrap');
  const fnInput = document.getElementById('modalFileNameInput');

  if (type === 'danger') {
    icon.textContent = '⚠️';
    title.textContent = alertOnly ? 'تنبيه' : 'تأكيد الإجراء';
    btn.className = 'btn btn-danger';
  } else {
    icon.textContent = '✅';
    title.textContent = alertOnly ? 'إشعار' : 'تأكيد';
    btn.className = 'btn btn-confirm';
  }

  btn.textContent = alertOnly ? 'حسناً' : 'نعم، متأكد';
  if (cancelBtn) cancelBtn.style.display = alertOnly ? 'none' : '';

  if (fnWrap) {
    fnWrap.classList.toggle('show', !!showFilename);
  }
  if (showFilename && fnInput) {
    if (!fnInput.value.trim()) fnInput.value = 'مستند_Mini_Word';
  }

  msg.textContent = message;
  pendingAction = { fn: action, withFilename: !!showFilename };
  modal.classList.add('show');
  if (showFilename && fnInput) {
    setTimeout(() => { fnInput.focus(); fnInput.select(); }, 50);
  }
}

function modalConfirm() {
  const pending = pendingAction;
  const fnInput = document.getElementById('modalFileNameInput');
  const rawName = fnInput ? fnInput.value.trim() : '';
  const cleanName = (rawName || 'مستند_Mini_Word').replace(/[\\/:*?"<>|]+/g, '_').replace(/\.(docx|pdf)$/i, '') || 'مستند_Mini_Word';
  closeModal();
  if (pending && typeof pending.fn === 'function') {
    Promise.resolve(pending.withFilename ? pending.fn(cleanName) : pending.fn())
      .catch(err => {
        console.error('Modal action error:', err);
        showToast('❌ حدث خطأ أثناء تنفيذ العملية', 'error');
      });
  }
}

function closeModal() {
  document.getElementById('confirmModal').classList.remove('show');
  const fnWrap = document.getElementById('modalFileNameWrap');
  if (fnWrap) fnWrap.classList.remove('show');
  pendingAction = null;
}

function pushUndoSnapshot() {
  const html = editor.innerHTML;
  if (undoStack.length && undoStack[undoStack.length - 1] === html) return;
  undoStack.push(html);
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  redoStack.length = 0;
}

function restoreHistoryHtml(html) {
  const prevScrollY = window.scrollY;
  editor.innerHTML = html;
  editor.focus();
  window.scrollTo(window.scrollX, prevScrollY);
  hideImageToolbar();
  hideTableToolbar();
  isDirty = true;
  setSaveStatus(false);
  updatePageGuides();
  syncToolbarState();
}

function performUndo() {
  clearTimeout(historyTimer);
  const current = editor.innerHTML;
  if (!undoStack.length) return;
  if (undoStack.length === 1 && undoStack[0] === current) return;
  if (undoStack[undoStack.length - 1] !== current) undoStack.push(current);
  undoStack.pop();
  redoStack.push(current);
  if (redoStack.length > MAX_HISTORY) redoStack.shift();
  const target = undoStack.length ? undoStack[undoStack.length - 1] : '<p><br></p>';
  restoreHistoryHtml(target);
}

function performRedo() {
  clearTimeout(historyTimer);
  if (!redoStack.length) return;
  const next = redoStack.pop();
  if (undoStack[undoStack.length - 1] !== editor.innerHTML) undoStack.push(editor.innerHTML);
  undoStack.push(next);
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  restoreHistoryHtml(next);
}

document.getElementById('confirmModal').addEventListener('click', function(e) {
  if (e.target === this) closeModal();
});

/* ═══════════════════════════════════════════
   رسائل Toast
   ═══════════════════════════════════════════ */
function showToast(message, type = '') {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.className = 'toast ' + type;
  requestAnimationFrame(() => toast.classList.add('show'));
  setTimeout(() => toast.classList.remove('show'), 2800);
}

/* ═══════════════════════════════════════════
   حفظ واسترجاع موضع المؤشر + مزامنة شريط الأدوات
   ═══════════════════════════════════════════ */
function isNodeInsideEditor(node) {
  let curr = node;
  while (curr) {
    if (curr === editor) return true;
    curr = curr.parentNode;
  }
  return false;
}

function saveSelectionState() {
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0) {
    const range = sel.getRangeAt(0);
    if (isNodeInsideEditor(range.startContainer)) {
      savedSelection = range.cloneRange();
      return;
    }
  }
}

function restoreSelectionState() {
  if (savedSelection) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(savedSelection);
  }
}

function syncToolbarState() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !isNodeInsideEditor(sel.anchorNode)) {
    return;
  }

  saveSelectionState();

  const cmds = [
    'bold', 'italic', 'underline', 'strikeThrough',
    'justifyRight', 'justifyCenter', 'justifyLeft', 'justifyFull',
    'insertUnorderedList', 'insertOrderedList'
  ];
  cmds.forEach(cmd => {
    const btn = document.querySelector(`[data-cmd="${cmd}"]`);
    if (!btn) return;
    let active = false;
    try {
      active = document.queryCommandState(cmd);
    } catch (e) {}
    btn.classList.toggle('active', !!active);
  });

  // تحديث شريط أدوات الجدول عند التنقل بلوحة المفاتيح أو المؤشر
  const cellEl = sel.anchorNode.nodeType === 1
    ? sel.anchorNode.closest('td, th')
    : (sel.anchorNode.parentElement ? sel.anchorNode.parentElement.closest('td, th') : null);
  if (cellEl && isNodeInsideEditor(cellEl)) {
    if (activeTableCell !== cellEl) {
      showTableToolbar(cellEl);
    }
  } else if (activeTableCell) {
    hideTableToolbar();
  }

  // مزامنة نوع الخط وحجمه مع موضع المؤشر الحالي
  let anchorEl = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
  if (anchorEl && isNodeInsideEditor(anchorEl)) {
    const cs = window.getComputedStyle(anchorEl);
    const fontSelect = document.getElementById('fontFamily');
    if (fontSelect) {
      let qFont = '';
      try { qFont = (document.queryCommandValue('fontName') || '').replace(/['"]/g, '').split(',')[0].trim(); } catch (e) {}
      const computedFont = (cs.fontFamily || '').replace(/['"]/g, '').split(',')[0].trim();
      const targetFont = (qFont || computedFont).toLowerCase();
      for (const opt of fontSelect.options) {
        if (opt.value.toLowerCase() === targetFont) {
          fontSelect.value = opt.value;
          break;
        }
      }
    }

    const sizeSelect = document.getElementById('fontSize');
    if (sizeSelect) {
      let qSize = '';
      try { qSize = String(document.queryCommandValue('fontSize') || '').trim(); } catch (e) {}
      if (/^[1-7]$/.test(qSize)) {
        sizeSelect.value = qSize;
      } else {
        const px = parseFloat(cs.fontSize) || 15;
        const sizeMap = [
          { val: '1', px: 10 },
          { val: '2', px: 13 },
          { val: '3', px: 16 },
          { val: '4', px: 18 },
          { val: '5', px: 24 },
          { val: '6', px: 32 },
          { val: '7', px: 48 }
        ];
        let best = sizeMap[2];
        let minDiff = Infinity;
        for (const item of sizeMap) {
          const diff = Math.abs(px - item.px);
          if (diff < minDiff) {
            minDiff = diff;
            best = item;
          }
        }
        sizeSelect.value = best.val;
      }
    }
  }
}

document.addEventListener('selectionchange', syncToolbarState);
editor.addEventListener('keyup', syncToolbarState);
editor.addEventListener('mouseup', syncToolbarState);

// حفظ موضع التحديد عند لمس أو النقر على قوائم الخطوط والألوان (للهواتف)
['fontFamily', 'fontSize', 'foreColor', 'hiliteColor', 'foreColorBtn', 'hiliteColorBtn'].forEach(id => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('touchstart', saveSelectionState, { passive: true });
  el.addEventListener('mousedown', saveSelectionState);
});

/* ═══════════════════════════════════════════
   عمليات الملفات والتصدير
   ═══════════════════════════════════════════ */

// 0. فتح ملف بالصيغ الأساسية النظيفة

function triggerOpenFile() {
  const input = document.getElementById('openFileInput');
  input.value = '';
  input.click();
}

function handleOpenFile(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;

  const hasContent = editor.innerText.trim() !== '' || editor.querySelector('img, table');
  if (hasContent) {
    confirmAction(
      'هل تريد فتح الملف "' + file.name + '"؟\nسيتم استبدال المحتوى الحالي.',
      function() { processOpenFile(file); },
      'confirm'
    );
  } else {
    processOpenFile(file);
  }
}

function escapeHtmlStr(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function decodeTextBuffer(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (e) {
    try {
      return new TextDecoder('windows-1256').decode(bytes);
    } catch (e2) {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}

async function applyOpenedHtml(htmlContent, fileName, shouldSanitize = true) {
  clearTimeout(historyTimer);
  savedSelection = null;
  const safeHtml = shouldSanitize ? sanitizeHtml(htmlContent) : htmlContent;
  editor.innerHTML = safeHtml || '<p><br></p>';
  hideImageToolbar();
  hideTableToolbar();
  updatePageGuides();
  syncToolbarState();
  undoStack.length = 0;
  redoStack.length = 0;
  pushUndoSnapshot();
  try {
    await idbSet('miniword_content', editor.innerHTML);
    isDirty = false;
    setSaveStatus(true);
  } catch (e) {
    console.warn('Failed auto-saving opened file:', e);
    showToast('⚠️ تم فتح الملف ولكن تعذر حفظه تلقائياً', 'error');
    return;
  }
  showToast('📂 تم فتح الملف: ' + fileName, 'success');
}

async function inflateRawBytes(compressed) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('المتصفح لا يدعم فك ضغط الملفات الحديثة (DecompressionStream)');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(compressed);
  writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

async function readZipEntries(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const dec = new TextDecoder('utf-8');

  let eocdOffset = -1;
  const minOff = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOff; i--) {
    if (view.getUint32(i, true) === 0x06054B50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error('ملف ZIP غير صالح');

  const cdCount = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  const entries = {};
  let ptr = cdOffset;
  for (let i = 0; i < cdCount && ptr + 46 <= bytes.length; i++) {
    if (view.getUint32(ptr, true) !== 0x02014B50) break;
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localOffset = view.getUint32(ptr + 42, true);
    const name = dec.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/') || localOffset + 30 > bytes.length) continue;
    if (view.getUint32(localOffset, true) !== 0x04034B50) continue;
    const lNameLen = view.getUint16(localOffset + 26, true);
    const lExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const rawSlice = bytes.subarray(dataStart, dataStart + compSize);

    let outBytes;
    if (method === 0) {
      outBytes = rawSlice;
    } else if (method === 8) {
      outBytes = await inflateRawBytes(rawSlice);
    } else {
      continue;
    }
    entries[name] = outBytes;
  }
  return entries;
}

function uint8ToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function guessImageMime(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (ext === 'png') return 'image/png';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'svg') return 'image/svg+xml';
  if (ext === 'bmp') return 'image/bmp';
  return 'image/jpeg';
}

function resolveZipPath(baseDir, relTarget) {
  if (!relTarget) return '';
  if (relTarget.startsWith('/')) {
    return relTarget.replace(/^\/+/, '');
  }
  const parts = (baseDir ? baseDir.split('/').filter(Boolean) : []).concat(relTarget.split('/'));
  const stack = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

async function parseDocxToHtml(buffer) {
  const entries = await readZipEntries(buffer);
  const docBytes = entries['word/document.xml'];
  if (!docBytes) throw new Error('لم يتم العثور على word/document.xml');

  const dec = new TextDecoder('utf-8');
  const parser = new DOMParser();

  const relMap = {};
  if (entries['word/_rels/document.xml.rels']) {
    const relDoc = parser.parseFromString(dec.decode(entries['word/_rels/document.xml.rels']), 'application/xml');
    const rels = relDoc.getElementsByTagName('Relationship');
    for (const r of rels) {
      const id = r.getAttribute('Id');
      const target = r.getAttribute('Target') || '';
      if (id && target) {
        const normalized = resolveZipPath('word', target);
        if (entries[normalized]) {
          relMap[id] = normalized;
        } else if (entries['word/' + normalized]) {
          relMap[id] = 'word/' + normalized;
        } else {
          const baseName = normalized.split('/').pop();
          const fallbackKey = Object.keys(entries).find(k => k.endsWith('/' + baseName) || k === baseName);
          relMap[id] = fallbackKey || normalized;
        }
      }
    }
  }

  const xmlDoc = parser.parseFromString(dec.decode(docBytes), 'application/xml');
  const body = xmlDoc.getElementsByTagNameNS('*', 'body')[0] || xmlDoc.documentElement;
  const compressedMedia = {};
  for (const mediaPath of new Set(Object.values(relMap))) {
    const bytes = entries[mediaPath];
    if (!bytes || !/^word\/media\//i.test(mediaPath)) continue;
    try {
      const originalUrl = `data:${guessImageMime(mediaPath)};base64,${uint8ToBase64(bytes)}`;
      compressedMedia[mediaPath] = await compressImageDataUrl(originalUrl);
    } catch (e) {
      console.warn('DOCX image compression failed:', mediaPath, e);
    }
  }

  function firstChildByLocal(parent, localName) {
    for (const ch of parent.childNodes) {
      if (ch.nodeType === 1 && ch.localName === localName) return ch;
    }
    return null;
  }

  function getAttrVal(el, attrName) {
    if (!el) return '';
    return el.getAttribute('w:' + attrName) || el.getAttribute(attrName) || '';
  }

  function renderRun(rEl) {
    const rPr = firstChildByLocal(rEl, 'rPr');
    let styles = [];
    let bold = false, italic = false, underline = false, strike = false;

    if (rPr) {
      for (const prop of rPr.childNodes) {
        if (prop.nodeType !== 1) continue;
        const ln = prop.localName;
        if (ln === 'b' || ln === 'bCs') {
          const v = getAttrVal(prop, 'val');
          if (v !== '0' && v !== 'false') bold = true;
        } else if (ln === 'i' || ln === 'iCs') {
          const v = getAttrVal(prop, 'val');
          if (v !== '0' && v !== 'false') italic = true;
        } else if (ln === 'u') {
          const v = getAttrVal(prop, 'val');
          if (v && v !== 'none') underline = true;
        } else if (ln === 'strike' || ln === 'dstrike') {
          const v = getAttrVal(prop, 'val');
          if (v !== '0' && v !== 'false') strike = true;
        } else if (ln === 'color') {
          const v = getAttrVal(prop, 'val');
          if (v && v !== 'auto' && /^[0-9a-fA-F]{6}$/.test(v)) styles.push('color:#' + v);
        } else if (ln === 'highlight') {
          const v = getAttrVal(prop, 'val');
          if (v && v !== 'none') styles.push('background-color:' + escapeHtmlStr(v));
        } else if (ln === 'shd') {
          const fill = getAttrVal(prop, 'fill');
          if (fill && fill !== 'auto' && /^[0-9a-fA-F]{6}$/.test(fill)) {
            styles.push('background-color:#' + fill);
          }
        } else if (ln === 'sz' || ln === 'szCs') {
          const v = parseInt(getAttrVal(prop, 'val'), 10);
          if (v > 0) styles.push('font-size:' + Math.round(v / 2) + 'pt');
        } else if (ln === 'rFonts') {
          const f = prop.getAttribute('w:cs') || prop.getAttribute('w:ascii') || prop.getAttribute('w:hAnsi');
          if (f) styles.push("font-family:'" + escapeHtmlStr(f) + "',Cairo,sans-serif");
        }
      }
    }

    let inner = '';
    for (const ch of rEl.childNodes) {
      if (ch.nodeType !== 1) continue;
      if (ch.localName === 't') {
        inner += escapeHtmlStr(ch.textContent || '');
      } else if (ch.localName === 'tab') {
        inner += '&emsp;';
      } else if (ch.localName === 'br') {
        inner += '<br>';
      } else if (ch.localName === 'drawing' || ch.localName === 'pict') {
        const blips = ch.getElementsByTagNameNS('*', 'blip');
        for (const blip of blips) {
          const rId = blip.getAttribute('r:embed') || blip.getAttribute('embed') || '';
          const mediaPath = relMap[rId];
          if (mediaPath && entries[mediaPath]) {
            const originalUrl = `data:${guessImageMime(mediaPath)};base64,${uint8ToBase64(entries[mediaPath])}`;
            const imageUrl = compressedMedia[mediaPath] || originalUrl;
            inner += `<img src="${imageUrl}" style="max-width:100%;height:auto;border-radius:4px;display:block;margin:8px auto;">`;
          }
        }
      }
    }

    if (!inner) return '';
    if (bold) inner = '<strong>' + inner + '</strong>';
    if (italic) inner = '<em>' + inner + '</em>';
    if (underline) inner = '<u>' + inner + '</u>';
    if (strike) inner = '<s>' + inner + '</s>';
    if (styles.length) inner = `<span style="${styles.join(';')}">${inner}</span>`;
    return inner;
  }

  function renderParagraph(pEl) {
    const pPr = firstChildByLocal(pEl, 'pPr');
    let align = 'right';
    let isList = false;
    let tag = 'p';

    if (pPr) {
      const jc = firstChildByLocal(pPr, 'jc');
      if (jc) {
        const v = getAttrVal(jc, 'val');
        const bidi = firstChildByLocal(pPr, 'bidi');
        const isRtl = bidi && !['0', 'false', 'off'].includes(getAttrVal(bidi, 'val'));
        if (v === 'center') align = 'center';
        else if (v === 'left') align = 'left';
        else if (v === 'start') align = isRtl ? 'right' : 'left';
        else if (v === 'end') align = isRtl ? 'left' : 'right';
        else if (v === 'both' || v === 'distribute') align = 'justify';
      }
      if (firstChildByLocal(pPr, 'numPr')) isList = true;
      const pStyle = firstChildByLocal(pPr, 'pStyle');
      if (pStyle) {
        const sv = getAttrVal(pStyle, 'val');
        const hm = sv.match(/^Heading([1-6])$/i);
        if (hm) tag = 'h' + hm[1];
        else if (/^Quote$/i.test(sv)) tag = 'blockquote';
      }
    }

    let content = '';
    for (const ch of pEl.childNodes) {
      if (ch.nodeType !== 1) continue;
      if (ch.localName === 'r') {
        content += renderRun(ch);
      } else if (ch.localName === 'hyperlink') {
        for (const hr of ch.childNodes) {
          if (hr.nodeType === 1 && hr.localName === 'r') content += renderRun(hr);
        }
      }
    }

    if (!content.trim()) return '<p><br></p>';
    if (isList) content = '• ' + content;
    return `<${tag} style="text-align:${align};">${content}</${tag}>`;
  }

  function renderTable(tblEl) {
    const tblPr = firstChildByLocal(tblEl, 'tblPr');
    const tblGrid = firstChildByLocal(tblEl, 'tblGrid');
    const gridCols = [];
    let totalGridW = 0;
    if (tblGrid) {
      for (const gc of tblGrid.childNodes) {
        if (gc.nodeType === 1 && gc.localName === 'gridCol') {
          const w = parseInt(getAttrVal(gc, 'w'), 10) || 0;
          gridCols.push(w);
          totalGridW += w;
        }
      }
    }

    const tblStyles = ['border-collapse:collapse', 'max-width:100%'];
    let tblWidthPct = '100%';
    if (tblPr) {
      const tblW = firstChildByLocal(tblPr, 'tblW');
      if (tblW) {
        const wVal = parseInt(getAttrVal(tblW, 'w'), 10) || 0;
        const wType = getAttrVal(tblW, 'type');
        if (wType === 'pct' && wVal > 0) tblWidthPct = Math.min(100, Math.round(wVal / 50)) + '%';
        else if (wType === 'dxa' && wVal > 0) tblStyles.push('width:' + Math.round(wVal / 15) + 'px');
      }
      if (!tblStyles.some(s => s.startsWith('width:'))) tblStyles.push('width:' + tblWidthPct);
      const jc = firstChildByLocal(tblPr, 'jc');
      if (jc) {
        const jv = getAttrVal(jc, 'val');
        if (jv === 'center') tblStyles.push('margin:10px auto');
        else if (jv === 'left') tblStyles.push('margin:10px auto 10px 0');
        else tblStyles.push('margin:10px 0 10px auto');
      }
      const bidiVis = firstChildByLocal(tblPr, 'bidiVisual');
      if (bidiVis) tblStyles.push('direction:rtl');
    } else {
      tblStyles.push('width:100%');
    }

    const trEls = [];
    for (const ch of tblEl.childNodes) {
      if (ch.nodeType === 1 && ch.localName === 'tr') trEls.push(ch);
    }

    const gridRows = [];
    const openVMerge = {};
    trEls.forEach((trEl, rIdx) => {
      const rowCells = [];
      const trPr = firstChildByLocal(trEl, 'trPr');
      const isHeaderRow = trPr && !!firstChildByLocal(trPr, 'tblHeader');
      let colIdx = 0;

      for (const tc of trEl.childNodes) {
        if (tc.nodeType !== 1 || tc.localName !== 'tc') continue;
        const tcPr = firstChildByLocal(tc, 'tcPr');
        let colspan = 1;
        let vMerge = null;
        const tcStyles = [];

        if (tcPr) {
          const gs = firstChildByLocal(tcPr, 'gridSpan');
          if (gs) colspan = Math.max(1, parseInt(getAttrVal(gs, 'val'), 10) || 1);

          const vm = firstChildByLocal(tcPr, 'vMerge');
          if (vm) {
            const vVal = getAttrVal(vm, 'val');
            vMerge = vVal === 'restart' ? 'restart' : 'continue';
          }

          const tcW = firstChildByLocal(tcPr, 'tcW');
          if (tcW) {
            const wVal = parseInt(getAttrVal(tcW, 'w'), 10) || 0;
            const wType = getAttrVal(tcW, 'type');
            if (wType === 'pct' && wVal > 0) tcStyles.push('width:' + Math.round(wVal / 50) + '%');
            else if (wType === 'dxa' && wVal > 0 && totalGridW > 0) {
              tcStyles.push('width:' + Math.round((wVal / totalGridW) * 100) + '%');
            }
          } else if (totalGridW > 0 && gridCols[colIdx]) {
            let spanW = 0;
            for (let k = 0; k < colspan; k++) spanW += (gridCols[colIdx + k] || 0);
            if (spanW > 0) tcStyles.push('width:' + Math.round((spanW / totalGridW) * 100) + '%');
          }

          const shd = firstChildByLocal(tcPr, 'shd');
          if (shd) {
            const fill = getAttrVal(shd, 'fill');
            if (fill && fill !== 'auto' && /^[0-9a-fA-F]{6}$/.test(fill)) {
              tcStyles.push('background-color:#' + fill);
            }
          }

          const vAlign = firstChildByLocal(tcPr, 'vAlign');
          if (vAlign) {
            const va = getAttrVal(vAlign, 'val');
            if (va === 'center') tcStyles.push('vertical-align:middle');
            else if (va === 'bottom') tcStyles.push('vertical-align:bottom');
            else if (va === 'top') tcStyles.push('vertical-align:top');
          }

          const tcBorders = firstChildByLocal(tcPr, 'tcBorders');
          if (tcBorders) {
            ['top', 'right', 'bottom', 'left'].forEach(side => {
              const bEl = firstChildByLocal(tcBorders, side);
              if (bEl) {
                const bVal = getAttrVal(bEl, 'val');
                if (bVal === 'none' || bVal === 'nil') {
                  tcStyles.push(`border-${side}:none`);
                } else {
                  const bColor = getAttrVal(bEl, 'color');
                  const cHex = (bColor && bColor !== 'auto' && /^[0-9a-fA-F]{6}$/.test(bColor)) ? '#' + bColor : '#cbd5e1';
                  tcStyles.push(`border-${side}:1px solid ${cHex}`);
                }
              }
            });
          }
        }

        if (vMerge === 'continue' && openVMerge[colIdx]) {
          openVMerge[colIdx].rowspan += 1;
          colIdx += colspan;
          continue;
        }

        let cellContent = '';
        for (const child of tc.childNodes) {
          if (child.nodeType !== 1) continue;
          if (child.localName === 'p') cellContent += renderParagraph(child);
          else if (child.localName === 'tbl') cellContent += renderTable(child);
        }

        const cellObj = {
          tag: isHeaderRow ? 'th' : 'td',
          colspan,
          rowspan: 1,
          style: tcStyles.join(';'),
          html: cellContent || '&nbsp;'
        };
        rowCells.push(cellObj);

        if (vMerge === 'restart') {
          openVMerge[colIdx] = cellObj;
        } else {
          delete openVMerge[colIdx];
        }
        colIdx += colspan;
      }
      gridRows.push(rowCells);
    });

    let rowsHtml = '';
    for (const r of gridRows) {
      let cellsHtml = '';
      for (const c of r) {
        const attrs = [];
        if (c.colspan > 1) attrs.push(`colspan="${c.colspan}"`);
        if (c.rowspan > 1) attrs.push(`rowspan="${c.rowspan}"`);
        if (c.style) attrs.push(`style="${c.style}"`);
        cellsHtml += `<${c.tag}${attrs.length ? ' ' + attrs.join(' ') : ''}>${c.html}</${c.tag}>`;
      }
      rowsHtml += '<tr>' + cellsHtml + '</tr>';
    }
    const classes = [];
    let colgroup = '';
    if (tblPr) {
      const layout = firstChildByLocal(tblPr, 'tblLayout');
      const equalGrid = gridCols.length && gridCols.every(w => w > 0 && Math.abs(w - totalGridW / gridCols.length) < 1);
      if (layout && getAttrVal(layout, 'type') === 'fixed' && equalGrid) {
        classes.push('fixed-columns');
        tblStyles.push(`--table-column-width:${100 / gridCols.length}%`);
        colgroup = `<colgroup data-equal-columns="" span="${gridCols.length}"></colgroup>`;
      }
      if (!firstChildByLocal(tblPr, 'tblBorders') && !firstChildByLocal(tblPr, 'tblStyle')) {
        classes.push('no-border');
      }
    }
    const classAttr = classes.length ? ` class="${classes.join(' ')}"` : '';
    return `<table${classAttr} style="${tblStyles.join(';')}">${colgroup}${rowsHtml}</table>`;
  }

  let out = '';
  for (const ch of body.childNodes) {
    if (ch.nodeType !== 1) continue;
    if (ch.localName === 'p') out += renderParagraph(ch);
    else if (ch.localName === 'tbl') out += renderTable(ch);
  }
  return sanitizeHtml(out || '<p><br></p>');
}

async function parseOdtToHtml(buffer) {
  const entries = await readZipEntries(buffer);
  const contentBytes = entries['content.xml'];
  if (!contentBytes) throw new Error('ملف ODT غير صالح');
  const xmlDoc = new DOMParser().parseFromString(new TextDecoder('utf-8').decode(contentBytes), 'application/xml');
  const textBody = xmlDoc.getElementsByTagNameNS('*', 'text')[0] || xmlDoc.documentElement;
  const compressedMedia = {};
  for (const [mediaPath, bytes] of Object.entries(entries)) {
    if (!/^Pictures\//i.test(mediaPath) || !/\.(png|jpe?g|gif|webp|bmp)$/i.test(mediaPath)) continue;
    try {
      const originalUrl = `data:${guessImageMime(mediaPath)};base64,${uint8ToBase64(bytes)}`;
      compressedMedia[mediaPath] = await compressImageDataUrl(originalUrl);
    } catch (e) {
      console.warn('ODT image compression failed:', mediaPath, e);
    }
  }

  let out = '';
  function walkOdt(node) {
    let html = '';
    for (const ch of node.childNodes) {
      if (ch.nodeType === 3) {
        html += escapeHtmlStr(ch.nodeValue);
      } else if (ch.nodeType === 1) {
        const ln = ch.localName;
        if (ln === 'h') {
          const lvl = Math.min(6, Math.max(1, parseInt(ch.getAttribute('text:outline-level') || '2', 10)));
          html += `<h${lvl}>${walkOdt(ch)}</h${lvl}>`;
        } else if (ln === 'p') {
          const inner = walkOdt(ch);
          html += `<p>${inner || '<br>'}</p>`;
        } else if (ln === 'list') {
          html += `<ul>${walkOdt(ch)}</ul>`;
        } else if (ln === 'list-item') {
          html += `<li>${walkOdt(ch)}</li>`;
        } else if (ln === 'table') {
          html += `<table>${walkOdt(ch)}</table>`;
        } else if (ln === 'table-row') {
          html += `<tr>${walkOdt(ch)}</tr>`;
        } else if (ln === 'table-cell') {
          html += `<td>${walkOdt(ch) || '&nbsp;'}</td>`;
        } else if (ln === 'image') {
          const href = ch.getAttribute('xlink:href') || '';
          if (href && entries[href]) {
            const originalUrl = `data:${guessImageMime(href)};base64,${uint8ToBase64(entries[href])}`;
            const imageUrl = compressedMedia[href] || originalUrl;
            html += `<img src="${imageUrl}" style="max-width:100%;height:auto;display:block;margin:8px auto;">`;
          }
        } else if (ln === 'line-break') {
          html += '<br>';
        } else if (ln === 'tab') {
          html += '&emsp;';
        } else {
          html += walkOdt(ch);
        }
      }
    }
    return html;
  }
  out = walkOdt(textBody);
  return sanitizeHtml(out || '<p><br></p>');
}


function parseMarkdownToHtml(md) {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let html = '';
  let inCode = false;
  let codeBuf = [];
  let inList = false;

  function inlineMd(s) {
    let t = escapeHtmlStr(s);
    t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
    t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    t = t.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    t = t.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    t = t.replace(/~~([^~]+)~~/g, '<s>$1</s>');
    t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank">$1</a>');
    return t;
  }

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      if (inList) { html += '</ul>'; inList = false; }
      if (!inCode) {
        inCode = true;
        codeBuf = [];
      } else {
        inCode = false;
        html += '<pre>' + escapeHtmlStr(codeBuf.join('\n')) + '</pre>';
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }
    const hm = line.match(/^(#{1,6})\s+(.*)$/);
    if (hm) {
      if (inList) { html += '</ul>'; inList = false; }
      html += `<h${hm[1].length}>${inlineMd(hm[2])}</h${hm[1].length}>`;
      continue;
    }
    if (/^>\s?/.test(line)) {
      if (inList) { html += '</ul>'; inList = false; }
      html += `<blockquote>${inlineMd(line.replace(/^>\s?/, ''))}</blockquote>`;
      continue;
    }
    const ulMatch = line.match(/^\s*[-*+]\s+(.*)$/);
    const olMatch = line.match(/^\s*\d+\.\s+(.*)$/);
    if (ulMatch || olMatch) {
      const listTag = olMatch ? 'ol' : 'ul';
      const itemText = olMatch ? olMatch[1] : ulMatch[1];
      if (inList && inList !== listTag) { html += `</${inList}>`; inList = false; }
      if (!inList) { html += `<${listTag}>`; inList = listTag; }
      html += `<li>${inlineMd(itemText)}</li>`;
      continue;
    }
    if (inList) { html += `</${inList}>`; inList = false; }
    if (/^---+$/.test(line.trim())) {
      html += '<hr class="pdf-page-sep">';
    } else if (line.trim() === '') {
      html += '<p><br></p>';
    } else {
      html += `<p>${inlineMd(line)}</p>`;
    }
  }
  if (inList) html += `</${inList}>`;
  if (inCode) html += '<pre>' + escapeHtmlStr(codeBuf.join('\n')) + '</pre>';
  return html;
}

function parseCsvToHtml(text, delimiter) {
  const rows = [];
  let row = [], cell = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') inQuotes = true;
      else if (ch === delimiter) { row.push(cell); cell = ''; }
      else if (ch === '\r' && text[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++; }
      else if (ch === '\n' || ch === '\r') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += ch;
    }
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  if (!rows.length) return '<p><br></p>';

  let html = '<table>';
  rows.forEach((r, idx) => {
    const tag = idx === 0 ? 'th' : 'td';
    html += '<tr>' + r.map(c => `<${tag}>${escapeHtmlStr(c)}</${tag}>`).join('') + '</tr>';
  });
  html += '</table>';
  return html;
}


async function processOpenFile(file) {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const type = (file.type || '').toLowerCase();

  if (type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico'].includes(ext)) {
    showToast('⏳ جاري ضغط الصورة وفتحها...', '');
    try {
      const compressedDataUrl = await compressImageFile(file);
      await applyOpenedHtml(`<p style="text-align:center;"><img src="${compressedDataUrl}" style="max-width:100%;height:auto;border-radius:4px;display:block;margin:10px auto;"></p>`, file.name, false);
    } catch (err) {
      console.error('Image open error:', err);
      showToast('❌ فشلت قراءة أو ضغط الصورة', 'error');
    }
    return;
  }

  showToast('⏳ جاري فتح الملف...', '');

  try {
    const buffer = await file.arrayBuffer();

    if (ext === 'docx') {
      const htmlOut = await parseDocxToHtml(buffer);
      await applyOpenedHtml(htmlOut, file.name, false);
    } else if (ext === 'odt') {
      const htmlOut = await parseOdtToHtml(buffer);
      await applyOpenedHtml(htmlOut, file.name, false);
    } else if (ext === 'md' || ext === 'markdown') {
      const txt = decodeTextBuffer(buffer);
      await applyOpenedHtml(parseMarkdownToHtml(txt), file.name, false);
    } else if (ext === 'html' || ext === 'htm' || ext === 'xhtml') {
      const txt = decodeTextBuffer(buffer);
      const sanitized = sanitizeHtml(txt);
      await applyOpenedHtml(sanitized || escapeHtmlStr(txt), file.name, false);
    } else if (ext === 'csv' || ext === 'tsv') {
      const txt = decodeTextBuffer(buffer);
      const delim = ext === 'tsv' ? '\t' : (txt.split('\n')[0].includes(';') && !txt.split('\n')[0].includes(',') ? ';' : ',');
      await applyOpenedHtml(parseCsvToHtml(txt, delim), file.name, false);
    } else if (ext === 'json') {
      const txt = decodeTextBuffer(buffer);
      let formatted = txt;
      try { formatted = JSON.stringify(JSON.parse(txt), null, 2); } catch (e) {}
      await applyOpenedHtml(`<pre>${escapeHtmlStr(formatted)}</pre>`, file.name, false);
    } else if (ext === 'xml' || ext === 'svg' || ext === 'yaml' || ext === 'yml' || ext === 'css' || ext === 'js') {
      const txt = decodeTextBuffer(buffer);
      await applyOpenedHtml(`<pre>${escapeHtmlStr(txt)}</pre>`, file.name, false);
    } else {
      const txt = decodeTextBuffer(buffer);
      const htmlOut = txt.replace(/\r\n/g, '\n').split('\n').map(l => l.trim() ? `<p>${escapeHtmlStr(l)}</p>` : '<p><br></p>').join('');
      await applyOpenedHtml(htmlOut, file.name, false);
    }
  } catch (err) {
    console.error('Open file error:', err);
    showToast('❌ تعذر فتح الملف: ' + (err.message || 'صيغة غير مدعومة'), 'error');
  }
}

// 1. مستند جديد
async function newDocument() {
  clearTimeout(historyTimer);
  pushUndoSnapshot();
  savedSelection = null;
  editor.innerHTML = '';
  isDirty = true; setSaveStatus(false);
  try {
    await idbDelete('miniword_content');
    await idbDelete('miniword_time');
    isDirty = false;
    setSaveStatus(true);
    try {
      localStorage.removeItem('miniword_content');
      localStorage.removeItem('miniword_time');
    } catch (e) {}
  } catch (e) {
    console.warn('IndexedDB delete error:', e);
    showToast('⚠️ تعذر مسح النسخة المحفوظة محلياً', 'error');
  }
  hideImageToolbar();
  hideTableToolbar();
  updatePageGuides();
  syncToolbarState();
  showToast('📄 تم فتح مستند جديد', 'success');
}

// 2. حفظ محلي عبر IndexedDB
async function saveDocument() {
  try {
    await idbSet('miniword_content', editor.innerHTML);
    const now = new Date();
    const timeStr = now.toLocaleString('ar-EG', {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit'
    });
    await idbSet('miniword_time', timeStr);
    isDirty = false;
    setSaveStatus(true);
    showToast('✅ تم الحفظ بنجاح في ذاكرة المتصفح (IndexedDB)', 'success');
  } catch (e) {
    console.error('Save error:', e);
    showToast('❌ تعذر الحفظ في المتصفح (المساحة ممتلئة أو التخزين محظور)', 'error');
  }
}

// مساعدات بناء ملف DOCX حقيقي (ZIP Store + OOXML) يفتح على أي جوال
function xmlEscape(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

let _colorProbeCtx = null;
function rgbToHex(color) {
  if (!color) return null;
  const trimmed = color.trim().toLowerCase();
  if (trimmed === 'transparent' || trimmed === 'none' || trimmed === 'inherit' || trimmed === 'initial') return null;
  if (trimmed.startsWith('#')) {
    let h = trimmed.slice(1);
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    return /^[0-9a-f]{6}$/i.test(h) ? h.toUpperCase() : null;
  }
  const rgbaMatch = trimmed.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/i);
  if (rgbaMatch) {
    if (rgbaMatch[4] !== undefined && parseFloat(rgbaMatch[4]) === 0) return null;
    return [rgbaMatch[1], rgbaMatch[2], rgbaMatch[3]]
      .map(n => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();
  }
  if (!_colorProbeCtx) {
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    _colorProbeCtx = c.getContext('2d');
  }
  if (_colorProbeCtx) {
    _colorProbeCtx.fillStyle = '#010203';
    _colorProbeCtx.fillStyle = trimmed;
    const first = _colorProbeCtx.fillStyle;
    _colorProbeCtx.fillStyle = '#040506';
    _colorProbeCtx.fillStyle = trimmed;
    const second = _colorProbeCtx.fillStyle;
    if (first === second) {
      if (first === 'rgba(0, 0, 0, 0)' || first === 'transparent') return null;
      if (first.startsWith('#') && first.length === 7) return first.slice(1).toUpperCase();
      return rgbToHex(first);
    }
  }
  return null;
}

function cssSizeToHalfPoints(sizeStr) {
  if (!sizeStr) return null;
  const m = String(sizeStr).trim().match(/^([\d.]+)\s*(px|pt)$/i);
  if (!m) return null;
  const val = parseFloat(m[1]);
  if (!(val > 0)) return null;
  const pt = m[2].toLowerCase() === 'px' ? (val * 0.75) : val;
  return Math.max(12, Math.round(pt * 2));
}

function buildZipStore(entries) {
  const enc = new TextEncoder();
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  entries.forEach(entry => {
    const nameBytes = enc.encode(entry.name);
    const data = entry.data instanceof Uint8Array ? entry.data : enc.encode(entry.data);
    const crc = crc32(data);
    const size = data.length;

    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034B50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);

    localParts.push(lh, data);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014B50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);

    centralParts.push(ch);
    offset += lh.length + size;
  });

  const centralSize = centralParts.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054B50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  });
}

// 3. تصدير Word حقيقي (.docx) بمقاس A4 واتجاه عربي يفتح على أي جوال
async function convertWebpForDocx(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = function() {
      try {
        const w = img.naturalWidth || 400;
        const h = img.naturalHeight || 300;
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) { resolve(dataUrl); return; }
        ctx.drawImage(img, 0, 0, w, h);
        let hasAlpha = false;
        try {
          const px = ctx.getImageData(0, 0, w, h).data;
          for (let i = 3; i < px.length; i += 4) {
            if (px[i] < 250) { hasAlpha = true; break; }
          }
        } catch (e) {}
        if (!hasAlpha) {
          ctx.globalCompositeOperation = 'destination-over';
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.globalCompositeOperation = 'source-over';
        }
        resolve(hasAlpha ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.88));
      } catch (e) {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

async function exportWord(fileName) {
  const landscape = isLandscape;
  const pageWidth = landscape ? 16838 : 11906;
  const pageHeight = landscape ? 11906 : 16838;
  // The print page has zero outer margin and .paper supplies 20 mm of padding.
  const marginMm = 20;
  const margin = Math.round(marginMm * 1440 / 25.4);
  const contentWidth = pageWidth - 2 * margin;
  const contentHeight = pageHeight - 2 * margin;
  const twipsPerPx = 15;
  const emusPerTwip = 635;
  const emusPerPx = twipsPerPx * emusPerTwip;
  const liveImgs = Array.from(editor.querySelectorAll('img'));
  const clone = editor.cloneNode(true);
  clone.removeAttribute('id');
  clone.removeAttribute('contenteditable');
  Object.assign(clone.style, {
    position: 'fixed', top: '0', left: '0', visibility: 'hidden', pointerEvents: 'none',
    width: `${landscape ? 297 : 210}mm`, maxWidth: 'none', minHeight: '0',
    margin: '0', padding: `${marginMm}mm`, borderRadius: '0'
  });
  clone.querySelectorAll('[data-page-shift]').forEach(el => {
    el.style.marginTop = '0';
    el.removeAttribute('data-page-shift');
    el.removeAttribute('data-orig-mt');
  });

  const cloneImgs = Array.from(clone.querySelectorAll('img'));
  const imageSizes = new Map(cloneImgs.map((img, index) => [img, {
    width: liveImgs[index].naturalWidth,
    height: liveImgs[index].naturalHeight
  }]));
  for (const img of cloneImgs) {
    img.classList.remove('img-selected');
    img.style.outline = 'none';
    img.loading = 'eager';
    const src = img.getAttribute('src') || '';
    if (/^data:image\/(webp|svg\+xml);base64,/i.test(src)) {
      const converted = await convertWebpForDocx(src);
      img.setAttribute('src', converted);
    }
  }
  await Promise.all(cloneImgs.filter(img => /^data:image\//i.test(img.getAttribute('src') || '') && img.decode)
    .map(img => img.decode().catch(() => {})));

  const paragraphMetrics = new Map();
  const tableWidths = new Map();
  const defaultMetrics = { fontSize: 23, line: 416, before: 0, after: 0 };
  const pageHeightPx = contentHeight / twipsPerPx;
  const pageWidthPx = contentWidth / twipsPerPx;
  const readPx = (style, key) => parseFloat(style[key]) || 0;
  const hasPageBreakBefore = el => el.tagName === 'HR' ||
    el.style.pageBreakBefore === 'always' || el.style.breakBefore === 'page';

  document.body.appendChild(clone);
  try {
    // Measure at the physical print width, independent of screen size and page guides.
    for (const el of [clone, ...clone.querySelectorAll('p, div, li, pre, blockquote, h1, h2, h3, h4, h5, h6, td, th')]) {
      const css = getComputedStyle(el);
      const fontPx = readPx(css, 'fontSize') || 15;
      const includePadding = el.tagName === 'PRE' || el.tagName === 'BLOCKQUOTE';
      paragraphMetrics.set(el, {
        fontSize: Math.round(fontPx * 1.5),
        line: Math.round((readPx(css, 'lineHeight') || fontPx * 1.85) * twipsPerPx),
        before: Math.max(0, Math.round((readPx(css, 'marginTop') +
          (includePadding ? readPx(css, 'paddingTop') : 0)) * twipsPerPx)),
        after: Math.max(0, Math.round((readPx(css, 'marginBottom') +
          (includePadding ? readPx(css, 'paddingBottom') : 0)) * twipsPerPx))
      });
    }
    let pageStart = clone.getBoundingClientRect().top + margin / twipsPerPx;
    for (const el of clone.querySelectorAll('img, table, tr, hr, [style]')) {
      const isImage = el.tagName === 'IMG';
      const isTable = el.tagName === 'TABLE';
      const isRow = el.tagName === 'TR';
      const startsPage = hasPageBreakBefore(el);
      if (!isImage && !isTable && !isRow && !startsPage) continue;
      const rect = el.getBoundingClientRect();
      if (isTable) tableWidths.set(el, Math.min(contentWidth, Math.round(rect.width * twipsPerPx)) || contentWidth);
      if (startsPage) pageStart = el.tagName === 'HR' ? rect.bottom : rect.top;
      const offset = Math.max(0, rect.top - pageStart);
      let remaining = pageHeightPx - offset % pageHeightPx;
      // Print and Word keep table rows together when a row fits on one page.
      if (isRow && rect.height <= pageHeightPx && rect.height > remaining) pageStart = rect.top;
      if (!isImage) continue;

      const image = imageSizes.get(el);
      const width = image.width || el.naturalWidth || rect.width || 400;
      const height = image.height || el.naturalHeight || rect.height || 300;
      const css = getComputedStyle(el);
      const parentCss = getComputedStyle(el.parentElement);
      const marginTop = readPx(css, 'marginTop');
      const marginBottom = readPx(css, 'marginBottom');
      const lineHeight = readPx(parentCss, 'lineHeight') || 15 * 1.85;
      const cell = el.closest('td, th');
      const cellCss = cell && getComputedStyle(cell);
      const cellWidth = cell ? cell.getBoundingClientRect().width -
        readPx(cellCss, 'paddingLeft') - readPx(cellCss, 'paddingRight') : pageWidthPx;
      const bottomSpacing = Math.max(0, marginBottom + readPx(parentCss, 'marginBottom') +
        (cellCss ? readPx(cellCss, 'paddingBottom') : 0));
      const reserve = Math.min(pageHeightPx - 1, lineHeight + bottomSpacing);
      if (remaining <= reserve) {
        // Let Word move the line to a fresh page when there is no usable space left.
        pageStart = rect.top;
        remaining = pageHeightPx;
      }
      const maxWidth = Math.max(1, Math.min(pageWidthPx, cellWidth));
      const scale = Math.min((rect.width || width) / width, maxWidth / width, (remaining - reserve) / height);
      image.cx = Math.max(1, Math.floor(width * scale * emusPerPx));
      image.cy = Math.max(1, Math.floor(height * scale * emusPerPx));
      image.before = css.display === 'block' ? Math.max(0, Math.round(marginTop * twipsPerPx)) : 0;
      image.after = css.display === 'block' ? Math.max(0, Math.round(marginBottom * twipsPerPx)) : 0;
      // Subsequent positions must reflect the scaled image, including inside a table.
      el.style.width = `${image.cx / emusPerPx}px`;
      el.style.height = `${image.cy / emusPerPx}px`;
    }
  } finally {
    clone.remove();
  }

  const mediaFiles = [];
  const fontSizeMap = { '1': 20, '2': 24, '3': 28, '4': 36, '5': 48, '6': 64, '7': 96 };
  const metricsFor = el => paragraphMetrics.get(el) || defaultMetrics;

  function getImageAlignment(imgEl) {
    const cs = imgEl.style || {};
    const ml = (cs.marginLeft || '').trim();
    const mr = (cs.marginRight || '').trim();
    if (ml === 'auto' && mr === 'auto') return 'center';
    if (ml === 'auto' && (mr === '0' || mr === '0px')) return 'right';
    if ((ml === '0' || ml === '0px') && mr === 'auto') return 'left';
    return null;
  }

  function buildRunProps(st, rtl) {
    const font = xmlEscape(st.font || 'Cairo');
    let rPr = `<w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}"/>`;
    if (st.bold) rPr += '<w:b/><w:bCs/>';
    if (st.italic) rPr += '<w:i/><w:iCs/>';
    if (st.strike) rPr += '<w:strike/>';
    if (st.color) rPr += `<w:color w:val="${st.color}"/>`;
    const sz = st.size || defaultMetrics.fontSize;
    rPr += `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>`;
    if (st.underline) rPr += '<w:u w:val="single"/>';
    if (st.bgColor) rPr += `<w:shd w:val="clear" w:color="auto" w:fill="${st.bgColor}"/>`;
    if (rtl) rPr += '<w:rtl/><w:lang w:bidi="ar-SA"/>';
    return `<w:rPr>${rPr}</w:rPr>`;
  }

  function makeTextRun(text, style, rtl) {
    return `<w:r>${buildRunProps(style, rtl)}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r>`;
  }

  function extractRuns(node, st, runs, meta) {
    if (node.nodeType === Node.TEXT_NODE) {
      const txt = node.nodeValue;
      if (txt) {
        if (meta && txt.trim()) meta.hasText = true;
        // Only strong RTL letters and their attached marks need the run-level override.
        // Leave numbers, punctuation and spaces to the bidi algorithm.
        const parts = txt.split(/((?:(?=\p{Letter})[\p{Script=Arabic}\p{Script=Hebrew}][\p{Mark}\u200c\u200d]*)+)/u);
        parts.forEach((part, index) => {
          if (part) runs.push(makeTextRun(part, st, index % 2 === 1));
        });
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;

    const tag = node.tagName.toUpperCase();
    if (tag === 'BR') {
      const p = node.parentNode;
      const isSolePlaceholder = p && p.nodeType === 1 && /^(P|DIV|H[1-6]|BLOCKQUOTE|TD|TH|LI)$/.test(p.tagName.toUpperCase())
        && !p.textContent.trim() && p.querySelectorAll('br, img').length === 1;
      if (!isSolePlaceholder) {
        runs.push('<w:r><w:br/></w:r>');
      }
      return;
    }
    if (tag === 'IMG') {
      const src = node.getAttribute('src') || '';
      const m = src.match(/^data:image\/(png|jpeg|jpg|gif|webp|bmp);base64,(.+)$/i);
      if (m) {
        let bytes;
        try {
          const bin = atob(m[2].replace(/\s+/g, ''));
          bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        } catch (err) {
          console.warn('Invalid base64 image skipped in DOCX export:', err);
          return;
        }
        const ext = m[1].toLowerCase() === 'jpg' ? 'jpeg' : m[1].toLowerCase();
        const idx = mediaFiles.length + 1;
        const rId = 'rIdImg' + idx;
        mediaFiles.push({ name: `word/media/image${idx}.${ext}`, ext, rId, data: bytes });
        const { cx, cy, before, after } = imageSizes.get(node);
        const imgAlign = getImageAlignment(node);
        if (meta) meta.image = { before, after };
        if (meta && imgAlign && !meta.imgAlign) {
          meta.imgAlign = imgAlign;
        }
        runs.push(`<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${idx}" name="Picture ${idx}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${idx}" name="Picture ${idx}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`);
      }
      return;
    }

    const next = Object.assign({}, st);
    if (tag === 'B' || tag === 'STRONG' || tag === 'TH') next.bold = true;
    if (tag === 'I' || tag === 'EM') next.italic = true;
    if (tag === 'U') next.underline = true;
    if (tag === 'S' || tag === 'STRIKE' || tag === 'DEL') next.strike = true;
    if (tag === 'MARK') next.bgColor = next.bgColor || 'FFFF00';
    if (tag === 'FONT') {
      if (node.getAttribute('face')) next.font = node.getAttribute('face');
      if (node.getAttribute('color')) next.color = rgbToHex(node.getAttribute('color')) || next.color;
      if (node.getAttribute('size') && fontSizeMap[node.getAttribute('size')]) next.size = fontSizeMap[node.getAttribute('size')];
    }
    const cs = node.style;
    if (cs) {
      if (cs.fontWeight === 'bold' || Number(cs.fontWeight) >= 600) next.bold = true;
      if (cs.fontStyle === 'italic') next.italic = true;
      if (cs.textDecoration && cs.textDecoration.includes('underline')) next.underline = true;
      if (cs.textDecoration && cs.textDecoration.includes('line-through')) next.strike = true;
      if (cs.color) next.color = rgbToHex(cs.color) || next.color;
      if (cs.backgroundColor) next.bgColor = rgbToHex(cs.backgroundColor) || next.bgColor;
      if (cs.fontSize) {
        const hp = cssSizeToHalfPoints(cs.fontSize);
        if (hp) next.size = hp;
      }
      if (cs.fontFamily) next.font = cs.fontFamily.replace(/['"]/g, '').split(',')[0].trim();
    }

    for (const child of node.childNodes) {
      extractRuns(child, next, runs, meta);
    }
  }

  function getDir(el) {
    let curr = el;
    while (curr && curr.nodeType === 1) {
      const d = (curr.style && curr.style.direction) || (curr.getAttribute && curr.getAttribute('dir'));
      if (d === 'ltr' || d === 'rtl') return d;
      if (curr.tagName === 'PRE') return 'ltr';
      curr = curr.parentNode;
    }
    return 'rtl';
  }

  function getAlign(el, defaultAlign) {
    let curr = el;
    while (curr && curr.nodeType === 1) {
      const a = (curr.style && curr.style.textAlign) || (curr.getAttribute && curr.getAttribute('align')) || '';
      if (a === 'center') return 'center';
      if (a === 'justify') return 'both';
      if (a === 'right') return 'right';
      if (a === 'left') return 'left';
      if (a === 'start') return getDir(el) === 'ltr' ? 'left' : 'right';
      if (a === 'end') return getDir(el) === 'ltr' ? 'right' : 'left';
      curr = curr.parentNode;
    }
    return defaultAlign || 'right';
  }

  function makeParagraphXml(runs, align, dir, el, meta = {}, properties = {}) {
    const isRtl = dir === 'rtl';
    let jc = align;
    // Word can interpret legacy left/right values relative to the RTL paragraph.
    if (isRtl && align === 'right') jc = 'start';
    if (isRtl && align === 'left') jc = 'end';
    const { style = '', border = '', shading = '', indent = '' } = properties;
    const bidi = isRtl ? '<w:bidi/>' : '';
    const metrics = metricsFor(el);
    const image = meta.hasText ? null : meta.image;
    const before = metrics.before + (image ? image.before : 0);
    const after = metrics.after + (image ? image.after : 0);
    const spacing = `<w:spacing w:before="${before}" w:after="${after}" w:line="${metrics.line}" w:lineRule="atLeast"/>`;
    return `<w:p><w:pPr>${style}${border}${shading}${bidi}${spacing}${indent}<w:jc w:val="${jc}"/></w:pPr>${runs.join('')}</w:p>`;
  }

  const bodyBlocks = [];
  let lastContentBlock = 0;
  function pushParagraph(runs, align, dir, el, meta, properties) {
    bodyBlocks.push(makeParagraphXml(runs, align, dir, el, meta, properties));
    if (meta.hasText || meta.image) lastContentBlock = bodyBlocks.length;
  }

  function buildTableXml(tblEl) {
    const tblDir = getDir(tblEl);
    const bidiVisual = tblDir === 'ltr' ? '' : '<w:bidiVisual/>';
    const { rows, columnCount: cellColumns } = getTableGrid(tblEl);
    if (!rows.length) return '';

    const fixed = tblEl.classList.contains('fixed-columns');
    const columnCount = Math.max(1, cellColumns, getAuthoredTableColumns(tblEl));
    const tableWidth = tableWidths.get(tblEl) || contentWidth;
    const gridColWidth = Math.floor(tableWidth / columnCount);
    const extraTwips = tableWidth % columnCount;
    const tblGridXml = `<w:tblGrid>${Array.from({length: columnCount}, (_, i) =>
      `<w:gridCol w:w="${gridColWidth + (i < extraTwips ? 1 : 0)}"/>`).join('')}</w:tblGrid>`;
    let trXml = '';

    rows.forEach((row, rIdx) => {
      let tcXml = '';
      for (const { cell, column, colspan, rowspan, rowIndex } of row) {
        const cTag = cell.tagName;
        const continued = rowIndex !== rIdx;
        const cs = cell.style || {};
        let fill = rgbToHex(cs.backgroundColor);
        if (!fill && cTag === 'TH') fill = 'F1F5F9';
        const cellDir = getDir(cell);
        const cellAlign = getAlign(cell);

        const pct = cs.width?.endsWith('%') ? Math.round(parseFloat(cs.width) * 50) : 0;
        const fixedWidth = colspan * gridColWidth + Math.max(0, Math.min(colspan, extraTwips - column));
        let tcPr = '<w:tcW w:w="0" w:type="auto"/>';
        if (fixed) tcPr = `<w:tcW w:w="${fixedWidth}" w:type="dxa"/>`;
        else if (pct > 0) tcPr = `<w:tcW w:w="${pct}" w:type="pct"/>`;
        if (colspan > 1) tcPr += `<w:gridSpan w:val="${colspan}"/>`;
        if (rowspan > 1) tcPr += continued ? '<w:vMerge/>' : '<w:vMerge w:val="restart"/>';
        if (fill) tcPr += `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>`;
        if (cs.verticalAlign === 'middle') tcPr += '<w:vAlign w:val="center"/>';
        else if (cs.verticalAlign === 'bottom') tcPr += '<w:vAlign w:val="bottom"/>';
        else tcPr += '<w:vAlign w:val="top"/>';
        if (continued) {
          tcXml += `<w:tc><w:tcPr>${tcPr}</w:tcPr>${makeParagraphXml([], cellAlign, cellDir, cell)}</w:tc>`;
          continue;
        }

        const cellBlocks = [];
        const baseStyle = { size: metricsFor(cell).fontSize, bold: cTag === 'TH' };

        let cellInline = [];
        let cellInlineMeta = {};
        function flushCellInline() {
          if (cellInline.length) {
            const align = (!cellInlineMeta.hasText && cellInlineMeta.imgAlign) || cellAlign;
            cellBlocks.push(makeParagraphXml(cellInline, align, cellDir, cell, cellInlineMeta));
            cellInline = [];
            cellInlineMeta = {};
          }
        }

        for (const ch of cell.childNodes) {
          if (ch.nodeType === Node.TEXT_NODE) {
            if (ch.nodeValue.trim() || ch.nodeValue.includes(' ')) {
              extractRuns(ch, baseStyle, cellInline, cellInlineMeta);
            }
          } else if (ch.nodeType === Node.ELEMENT_NODE) {
            const chTag = ch.tagName.toUpperCase();
            if (chTag === 'P' || chTag === 'DIV' || /^H[1-6]$/.test(chTag)) {
              flushCellInline();
              const runs = [];
              const pMeta = {};
              extractRuns(ch, { ...baseStyle, size: metricsFor(ch).fontSize }, runs, pMeta);
              const align = (!pMeta.hasText && pMeta.imgAlign) || getAlign(ch);
              cellBlocks.push(makeParagraphXml(runs, align, getDir(ch), ch, pMeta));
            } else if (chTag === 'TABLE') {
              flushCellInline();
              const nestedTable = buildTableXml(ch);
              if (nestedTable) cellBlocks.push(nestedTable);
            } else {
              extractRuns(ch, baseStyle, cellInline, cellInlineMeta);
            }
          }
        }
        flushCellInline();
        if (!cellBlocks.length || cellBlocks[cellBlocks.length - 1].endsWith('</w:tbl>')) {
          cellBlocks.push(makeParagraphXml([], cellAlign, cellDir, cell));
        }

        tcXml += `<w:tc><w:tcPr>${tcPr}</w:tcPr>${cellBlocks.join('')}</w:tc>`;
      }

      trXml += `<w:tr><w:trPr><w:cantSplit/></w:trPr>${tcXml}</w:tr>`;
    });

    return `<w:tbl>
      <w:tblPr>
        ${bidiVisual}
        <w:tblW w:w="5000" w:type="pct"/>
        ${tblEl.classList.contains('no-border') ? '' : `<w:tblBorders>
          <w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
        </w:tblBorders>`}
        ${fixed ? '<w:tblLayout w:type="fixed"/>' : ''}
        <w:tblCellMar>
          <w:top w:w="90" w:type="dxa"/>
          <w:left w:w="120" w:type="dxa"/>
          <w:bottom w:w="90" w:type="dxa"/>
          <w:right w:w="120" w:type="dxa"/>
        </w:tblCellMar>
      </w:tblPr>
      ${tblGridXml}
      ${trXml}
    </w:tbl>`;
  }

  let inlineBuffer = [];
  let inlineMeta = {};
  function flushInline(container) {
    if (inlineBuffer.length) {
      const align = (!inlineMeta.hasText && inlineMeta.imgAlign) || getAlign(container);
      pushParagraph(inlineBuffer, align, getDir(container), container, inlineMeta);
      inlineBuffer = [];
      inlineMeta = {};
    }
  }

  function hasBlockChild(el) {
    for (const ch of el.childNodes) {
      if (ch.nodeType === 1) {
        const t = ch.tagName.toUpperCase();
        if (['P', 'DIV', 'TABLE', 'UL', 'OL', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'].includes(t)) {
          return true;
        }
      }
    }
    return false;
  }

  function processList(listEl, level) {
    const isOrd = listEl.tagName.toUpperCase() === 'OL';
    let idx = 1;
    const listDir = getDir(listEl);
    const indAttr = listDir === 'ltr' ? `w:left="${(level + 1) * 360}"` : `w:right="${(level + 1) * 360}"`;
    for (const li of listEl.children) {
      if (!li.tagName || li.tagName.toUpperCase() !== 'LI') continue;
      const prefix = isOrd ? `${idx++}. ` : '• ';
      const liDir = getDir(li);
      const baseStyle = { size: metricsFor(li).fontSize };
      const runs = [makeTextRun(prefix, baseStyle, liDir === 'rtl')];
      const liMeta = {};
      const nestedLists = [];
      for (const ch of li.childNodes) {
        if (ch.nodeType === 1 && (ch.tagName.toUpperCase() === 'UL' || ch.tagName.toUpperCase() === 'OL')) {
          nestedLists.push(ch);
        } else {
          extractRuns(ch, baseStyle, runs, liMeta);
        }
      }
      const pAlign = (!liMeta.hasText && liMeta.imgAlign) ? liMeta.imgAlign : getAlign(li);
      liMeta.hasText = true;
      pushParagraph(runs, pAlign, liDir, li, liMeta, { indent: `<w:ind ${indAttr}/>` });
      nestedLists.forEach(nl => processList(nl, level + 1));
    }
  }

  const pageBreak = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
  function walkBlocks(container) {
    const inlineStyle = { size: metricsFor(container).fontSize };
    for (const node of container.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (node.nodeValue.trim() || node.nodeValue.includes(' ')) {
          extractRuns(node, inlineStyle, inlineBuffer, inlineMeta);
        }
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = node.tagName.toUpperCase();

      if (hasPageBreakBefore(node)) {
        flushInline(container);
        if (lastContentBlock && bodyBlocks.indexOf(pageBreak, lastContentBlock) === -1) {
          bodyBlocks.push(pageBreak);
        }
        if (tag === 'HR') continue;
      }

      if (tag === 'TABLE') {
        flushInline(container);
        const tblXml = buildTableXml(node);
        if (tblXml) {
          bodyBlocks.push(tblXml);
          lastContentBlock = bodyBlocks.length;
        }
      } else if (tag === 'UL' || tag === 'OL') {
        flushInline(container);
        processList(node, 0);
      } else if (tag === 'DIV' && hasBlockChild(node)) {
        flushInline(container);
        walkBlocks(node);
      } else if (tag === 'P' || tag === 'DIV' || tag === 'BLOCKQUOTE' || tag === 'PRE' || /^H[1-6]$/.test(tag)) {
        flushInline(container);
        const runs = [];
        const pMeta = {};
        const base = { size: metricsFor(node).fontSize };
        const properties = {};
        if (/^H[1-6]$/.test(tag)) {
          base.bold = true;
          properties.style = `<w:pStyle w:val="Heading${tag.slice(1)}"/>`;
        } else if (tag === 'BLOCKQUOTE') {
          base.color = '475569';
          properties.border = '<w:pBdr><w:right w:val="single" w:sz="18" w:space="8" w:color="2563EB"/></w:pBdr>';
          properties.shading = '<w:shd w:val="clear" w:color="auto" w:fill="F8FAFC"/>';
          properties.indent = '<w:ind w:right="360"/>';
        } else if (tag === 'PRE') {
          base.font = 'Courier New';
        }
        const mlVal = parseFloat(node.style && (node.style.marginLeft || node.style.paddingLeft)) || 0;
        if (mlVal > 0 && !properties.indent) {
          properties.indent = `<w:ind w:left="${Math.round(mlVal * 15)}"/>`;
        }
        extractRuns(node, base, runs, pMeta);
        const defAlign = tag === 'PRE' ? 'left' : undefined;
        const pDir = getDir(node);
        const pAlign = (!pMeta.hasText && pMeta.imgAlign) ? pMeta.imgAlign : getAlign(node, defAlign);
        pushParagraph(runs, pAlign, pDir, node, pMeta, properties);
      } else {
        extractRuns(node, inlineStyle, inlineBuffer, inlineMeta);
      }
    }
    flushInline(container);
  }

  walkBlocks(clone);
  bodyBlocks.length = lastContentBlock;
  if (!bodyBlocks.length) bodyBlocks.push(makeParagraphXml([], 'right', 'rtl'));

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
  <w:body>
    ${bodyBlocks.join('')}
    <w:sectPr>
      <w:pgSz w:w="${pageWidth}" w:h="${pageHeight}"${landscape ? ' w:orient="landscape"' : ''}/>
      <w:pgMar w:top="${margin}" w:right="${margin}" w:bottom="${margin}" w:left="${margin}" w:header="0" w:footer="0" w:gutter="0"/>
      <w:bidi/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Cairo" w:hAnsi="Cairo" w:cs="Cairo"/>
        <w:sz w:val="${defaultMetrics.fontSize}"/>
        <w:szCs w:val="${defaultMetrics.fontSize}"/>
        <w:lang w:val="en-US" w:bidi="ar-SA"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:jc w:val="right"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:pPr>
      <w:jc w:val="right"/>
    </w:pPr>
    <w:rPr>
      <w:lang w:bidi="ar-SA"/>
    </w:rPr>
  </w:style>
  ${[1,2,3,4,5,6].map(n => `<w:style w:type="paragraph" w:styleId="Heading${n}">
    <w:name w:val="heading ${n}"/>
    <w:basedOn w:val="Normal"/>
    <w:rPr><w:b/><w:bCs/></w:rPr>
  </w:style>`).join('')}
</w:styles>`;

  const settingsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:defaultTabStop w:val="720"/>
  <w:compat>
    <w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/>
  </w:compat>
</w:settings>`;

  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>
  ${mediaFiles.map(m => `<Relationship Id="${m.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${m.name.split('/').pop()}"/>`).join('')}
</Relationships>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="jpeg" ContentType="image/jpeg"/>
  <Default Extension="gif" ContentType="image/gif"/>
  <Default Extension="webp" ContentType="image/webp"/>
  <Default Extension="bmp" ContentType="image/bmp"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
</Types>`;

  const entries = [
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'word/_rels/document.xml.rels', data: docRelsXml },
    { name: 'word/styles.xml', data: stylesXml },
    { name: 'word/settings.xml', data: settingsXml },
    { name: 'word/document.xml', data: documentXml },
    ...mediaFiles.map(m => ({ name: m.name, data: m.data }))
  ];

  const blob = buildZipStore(entries);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const finalName = (fileName && String(fileName).trim()) ? String(fileName).trim() : 'مستند_Mini_Word';
  a.download = finalName + '.docx';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  showToast('📥 تم تنزيل ملف Word (.docx)', 'success');
}

// 4. الطباعة المباشرة / حفظ بصيغة PDF عبر المتصفح
function printDocument() {
  showToast('اختر (حفظ بتنسيق PDF) من قائمة الطابعات', '');
  const prevTitle = document.title;
  document.title = '';
  const restoreTitle = () => {
    document.title = prevTitle;
    window.removeEventListener('afterprint', restoreTitle);
  };
  window.addEventListener('afterprint', restoreTitle);
  setTimeout(() => {
    window.print();
    setTimeout(restoreTitle, 1000);
  }, 180);
}

/* ═══════════════════════════════════════════
   معاينة المستند — A4
   ═══════════════════════════════════════════ */
function updatePreviewGuides() {
  const previewBody = document.getElementById('previewBody');
  const guides = document.getElementById('previewGuides');
  if (!previewBody || !guides) return;

  const w = previewBody.clientWidth || (isLandscape ? 1123 : 794);
  const ratio = isLandscape ? (210 / 297) : (297 / 210);
  const pageHeight = Math.max(260, Math.round(w * ratio));

  adjustPageBreakSpacing(previewBody, pageHeight);
  previewBody.style.minHeight = '0px';
  const contentHeight = previewBody.scrollHeight;
  const totalPages = Math.max(1, Math.ceil((contentHeight + PAGE_GAP) / (pageHeight + PAGE_GAP)));
  previewBody.style.minHeight = (totalPages * pageHeight + (totalPages - 1) * PAGE_GAP) + 'px';

  const orientText = isLandscape ? ' عرضي' : '';
  let html = '';
  for (let i = 0; i < totalPages; i++) {
    const topY = i * (pageHeight + PAGE_GAP);
    html += `<div class="page-sheet" style="top:${topY}px;height:${pageHeight}px;">
      <div class="page-badge">صفحة ${i + 1} / ${totalPages} (A4${orientText})</div>
    </div>`;
    if (i > 0) {
      html += `<div class="page-gap-label" style="top:${topY - PAGE_GAP / 2}px;">صفحة ${i + 1}</div>`;
    }
  }
  guides.innerHTML = html;
}

function openPreview() {
  const previewContent = editor.innerHTML || '<p style="color:#94a3b8;">المستند فارغ</p>';
  const previewBody = document.getElementById('previewBody');
  const previewTitle = document.getElementById('previewTitle');
  if (previewTitle) {
    previewTitle.textContent = `📄 معاينة الطباعة (A4${isLandscape ? ' عرضي' : ''})`;
  }
  previewBody.innerHTML = previewContent;
  previewBody.querySelectorAll('img').forEach(img => {
    img.classList.remove('img-selected');
    img.style.cursor = 'default';
    img.style.outline = 'none';
  });
  document.getElementById('previewOverlay').classList.add('show');
  document.body.style.overflow = 'hidden';
  requestAnimationFrame(updatePreviewGuides);
}

function closePreview() {
  document.getElementById('previewOverlay').classList.remove('show');
  document.body.style.overflow = '';
}

document.getElementById('previewOverlay').addEventListener('click', function(e) {
  if (e.target === this) closePreview();
});

document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape') {
    closePreview();
    closeModal();
    closeTableModal();
    hideImageToolbar();
    hideTableToolbar();
  }
});

/* ═══════════════════════════════════════════
   أدوات التنسيق
   ═══════════════════════════════════════════ */
function clearFormatting() {
  clearTimeout(historyTimer);
  pushUndoSnapshot();
  restoreSelectionState();
  document.execCommand('removeFormat', false, null);
  const selection = window.getSelection();
  const activeRange = selection && selection.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
  const styleProps = ['font-family', 'font-size', 'color', 'background-color'];
  if (activeRange && !activeRange.collapsed) {
    const root = activeRange.commonAncestorContainer.nodeType === 1 ? activeRange.commonAncestorContainer : activeRange.commonAncestorContainer.parentElement;
    const targets = [];
    if (root && root !== editor && isNodeInsideEditor(root) && root.matches && root.matches('[style]')) targets.push(root);
    if (root && root.querySelectorAll) {
      root.querySelectorAll('[style]').forEach(el => {
        try { if (activeRange.intersectsNode(el)) targets.push(el); } catch (e) {}
      });
    }
    targets.forEach(el => {
      styleProps.forEach(prop => el.style.removeProperty(prop));
      if (!el.getAttribute('style') || !el.getAttribute('style').trim()) el.removeAttribute('style');
    });
  } else if (activeRange && activeRange.collapsed) {
    let curr = activeRange.startContainer.nodeType === 1 ? activeRange.startContainer : activeRange.startContainer.parentElement;
    while (curr && curr !== editor && isNodeInsideEditor(curr)) {
      if (curr.style) {
        styleProps.forEach(prop => curr.style.removeProperty(prop));
        if (!curr.getAttribute('style') || !curr.getAttribute('style').trim()) curr.removeAttribute('style');
      }
      curr = curr.parentElement;
    }
  }
  editor.focus();
  if (activeRange) {
    try {
      selection.removeAllRanges();
      selection.addRange(activeRange);
    } catch (e) {}
  }
  isDirty = true;
  setSaveStatus(false);
  saveSelectionState();
  syncToolbarState();
  updatePageGuides();
}

function fmt(command, value) {
  clearTimeout(historyTimer);
  pushUndoSnapshot();

  restoreSelectionState();
  document.execCommand(command, false, value || null);
  editor.focus();
  isDirty = true;
  setSaveStatus(false);
  saveSelectionState();
  syncToolbarState();
  updatePageGuides();
}

function applyFontFamily(font) {
  clearTimeout(historyTimer);
  pushUndoSnapshot();

  restoreSelectionState();
  document.execCommand('fontName', false, font);
  editor.focus();
  isDirty = true;
  setSaveStatus(false);
  saveSelectionState();
  syncToolbarState();
  updatePageGuides();
}

function applyFontSize(size) {
  clearTimeout(historyTimer);
  pushUndoSnapshot();

  restoreSelectionState();
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0 && isNodeInsideEditor(sel.anchorNode)) {
    const range = sel.getRangeAt(0);
    const targetTags = new Set(['SPAN', 'P', 'DIV', 'TD', 'TH']);
    if (!range.collapsed) {
      const common = range.commonAncestorContainer;
      const rootEl = common.nodeType === 1 ? common : common.parentElement;
      if (rootEl && isNodeInsideEditor(rootEl)) {
        if (targetTags.has(rootEl.tagName) && rootEl !== editor && rootEl.style && rootEl.style.fontSize) {
          rootEl.style.fontSize = '';
        }
        rootEl.querySelectorAll('span, p, div, td, th').forEach(el => {
          try {
            if (range.intersectsNode(el) && el.style && el.style.fontSize) {
              el.style.fontSize = '';
            }
          } catch (e) {}
        });
      }
    } else {
      let curr = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
      while (curr && curr !== editor && isNodeInsideEditor(curr)) {
        if (targetTags.has(curr.tagName) && curr.style && curr.style.fontSize) {
          curr.style.fontSize = '';
        }
        curr = curr.parentElement;
      }
    }
  }
  document.execCommand('fontSize', false, size);
  editor.focus();
  isDirty = true;
  setSaveStatus(false);
  saveSelectionState();
  syncToolbarState();
  updatePageGuides();
}

function changeFontSizeStep(step) {
  const sel = document.getElementById('fontSize');
  let idx = sel.selectedIndex + step;
  if (idx < 0) idx = 0;
  if (idx >= sel.options.length) idx = sel.options.length - 1;
  sel.selectedIndex = idx;
  applyFontSize(sel.value);
}

function applyColor(command, color) {
  clearTimeout(historyTimer);
  pushUndoSnapshot();

  restoreSelectionState();
  if (command === 'hiliteColor') {
    try { document.execCommand('styleWithCSS', false, true); } catch (e) {}
    let ok = false;
    try { ok = document.execCommand('hiliteColor', false, color); } catch (e) {}
    if (!ok) {
      try { document.execCommand('backColor', false, color); } catch (e) {}
    }
    try { document.execCommand('styleWithCSS', false, false); } catch (e) {}
  } else {
    document.execCommand('foreColor', false, color);
  }
  editor.focus();
  isDirty = true;
  setSaveStatus(false);
  saveSelectionState();
  syncToolbarState();
}

/* ═══════════════════════════════════════════
   أدوات الجداول (إدراج + شريط عائم)
   ═══════════════════════════════════════════ */
function openTableModal() {
  saveSelectionState();
  document.getElementById('tableRowsInput').value = '3';
  document.getElementById('tableColsInput').value = '3';
  document.getElementById('tableInsertModal').classList.add('show');
}

function closeTableModal() {
  document.getElementById('tableInsertModal').classList.remove('show');
}

document.getElementById('tableInsertModal').addEventListener('click', function(e) {
  if (e.target === this) closeTableModal();
});

function confirmInsertTable() {
  const rows = Math.max(1, Math.min(50, parseInt(document.getElementById('tableRowsInput').value, 10) || 3));
  const cols = Math.max(1, Math.min(20, parseInt(document.getElementById('tableColsInput').value, 10) || 3));
  closeTableModal();

  clearTimeout(historyTimer);
  pushUndoSnapshot();
  restoreSelectionState();
  editor.focus();

  const table = document.createElement('table');
  const tbody = document.createElement('tbody');
  for (let r = 0; r < rows; r++) {
    const tr = document.createElement('tr');
    for (let c = 0; c < cols; c++) {
      const cell = document.createElement(r === 0 ? 'th' : 'td');
      cell.innerHTML = r === 0 ? `عنوان ${c + 1}` : '<br>';
      tr.appendChild(cell);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);

  const afterP = document.createElement('p');
  afterP.innerHTML = '<br>';

  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0 && isNodeInsideEditor(sel.anchorNode)) {
    const range = sel.getRangeAt(0);
    range.deleteContents();
    let containerEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    let blockAncestor = null;
    while (containerEl && containerEl !== editor) {
      if (containerEl.tagName === 'TD' || containerEl.tagName === 'TH') break;
      if (/^(P|H[1-6]|BLOCKQUOTE|PRE)$/.test(containerEl.tagName)) {
        blockAncestor = containerEl;
      }
      containerEl = containerEl.parentElement;
    }
    if (blockAncestor && blockAncestor.parentNode) {
      const parent = blockAncestor.parentNode;
      const isBlockEmpty = !blockAncestor.textContent.trim() && !blockAncestor.querySelector('img, table');
      if (isBlockEmpty) {
        parent.insertBefore(table, blockAncestor);
        parent.insertBefore(afterP, blockAncestor);
        blockAncestor.remove();
      } else {
        parent.insertBefore(afterP, blockAncestor.nextSibling);
        parent.insertBefore(table, afterP);
      }
    } else {
      range.insertNode(afterP);
      range.insertNode(table);
    }
  } else {
    editor.appendChild(table);
    editor.appendChild(afterP);
  }

  const firstCell = table.querySelector('th, td');
  if (firstCell) {
    const r = document.createRange();
    r.selectNodeContents(firstCell);
    r.collapse(true);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
    showTableToolbar(firstCell);
  }

  isDirty = true;
  setSaveStatus(false);
  updatePageGuides();
  showToast(`📊 تم إدراج جدول (${rows} × ${cols})`, 'success');
}

function getTableGrid(table) {
  const rows = Array.from(table.rows);
  const groupEnds = new Map(rows.map((row, index) => [row.parentElement, index + 1]));
  const grid = rows.map(() => []);
  let columnCount = 0;

  rows.forEach((row, rowIndex) => {
    let column = 0;
    for (const cell of row.cells) {
      const colspan = cell.colSpan;
      while (grid[rowIndex].slice(column, column + colspan).some(Boolean)) column++;
      const rowsInGroup = groupEnds.get(row.parentElement) - rowIndex;
      const rowspan = Math.min(cell.rowSpan || rowsInGroup, rowsInGroup);
      const entry = { cell, column, colspan, rowspan, rowIndex };
      for (let r = rowIndex; r < rowIndex + rowspan; r++) {
        for (let c = column; c < column + colspan; c++) grid[r][c] = entry;
      }
      column += colspan;
      columnCount = Math.max(columnCount, column);
    }
  });
  return {
    columnCount,
    rows: grid.map(slots => slots.filter((entry, column) => entry.column === column))
  };
}

function getAuthoredTableColumns(table) {
  let count = 0;
  for (const group of table.querySelectorAll(':scope > colgroup:not([data-equal-columns])')) {
    const cols = group.querySelectorAll(':scope > col');
    count += cols.length ? Array.from(cols).reduce((total, col) => total + col.span, 0) : group.span;
  }
  return count;
}

function updateFixedTableColumns(table) {
  if (!table.classList.contains('fixed-columns')) return;
  const authoredColumns = getAuthoredTableColumns(table);
  const columnCount = Math.max(1, authoredColumns, getTableGrid(table).columnCount);
  table.style.setProperty('--table-column-width', `${100 / columnCount}%`);

  let generated = table.querySelector(':scope > colgroup[data-equal-columns]');
  if (authoredColumns >= columnCount) {
    if (generated) generated.remove();
    return;
  }
  if (!generated) {
    generated = document.createElement('colgroup');
    generated.setAttribute('data-equal-columns', '');
    const groups = table.querySelectorAll(':scope > colgroup');
    const previous = groups[groups.length - 1] || table.caption;
    if (previous) previous.after(generated);
    else table.prepend(generated);
  }
  generated.span = columnCount - authoredColumns;
}

function getTableMergeNeighbor(cell, table) {
  const next = cell.nextElementSibling;
  if (!table || !next || !['TD', 'TH'].includes(next.tagName) || cell.rowSpan !== next.rowSpan) return null;
  if (!table.querySelector('[rowspan]')) return next;
  const grid = getTableGrid(table);
  const row = grid.rows[cell.parentElement.rowIndex];
  const start = row.find(entry => entry.cell === cell);
  const neighbor = row.find(entry => entry.cell === next);
  return start && neighbor && start.column + start.colspan === neighbor.column ? next : null;
}

const tableCellAlignments = ['top', 'middle', 'bottom'];
const tableCellAlignmentLabels = ['أعلى', 'وسط', 'أسفل'];

function getTableCellAlignment(cell) {
  const index = tableCellAlignments.indexOf(getComputedStyle(cell).verticalAlign);
  return Math.max(0, index);
}

function showTableToolbar(cell) {
  const toolbar = document.getElementById('tableToolbar');
  const table = cell.closest('table');
  if (!table || !editor.contains(cell)) {
    hideTableToolbar();
    return;
  }
  activeTableCell = cell;
  document.getElementById('tableMergeBtn').disabled = !getTableMergeNeighbor(cell, table);
  document.getElementById('tableSplitBtn').disabled = cell.colSpan <= 1;
  const fill = rgbToHex(getComputedStyle(cell).backgroundColor);
  document.getElementById('tableCellColor').value = fill ? '#' + fill : '#ffffff';
  document.getElementById('tableFixedBtn').setAttribute('aria-pressed', table.classList.contains('fixed-columns'));
  document.getElementById('tableBorderBtn').setAttribute('aria-pressed', !table.classList.contains('no-border'));
  document.getElementById('tableVerticalBtn').textContent = `عمودي: ${tableCellAlignmentLabels[getTableCellAlignment(cell)]}`;
  toolbar.classList.add('show');

  const rect = cell.getBoundingClientRect();
  const vv = window.visualViewport;
  const vvTop = vv ? vv.offsetTop : 0;
  const vvLeft = vv ? vv.offsetLeft : 0;
  const vvWidth = vv ? vv.width : window.innerWidth;
  const vvHeight = vv ? vv.height : window.innerHeight;
  const minTop = Math.max(vvTop + 8, editorHeader.getBoundingClientRect().bottom + 8);
  let top = rect.top - toolbar.offsetHeight - 8;
  const left = rect.left + (rect.width - toolbar.offsetWidth) / 2;
  if (top < minTop) top = rect.bottom + 8;
  const maxTop = vvTop + vvHeight - toolbar.offsetHeight - 6;
  const maxLeft = vvLeft + vvWidth - toolbar.offsetWidth - 6;
  toolbar.style.top = Math.max(minTop, Math.min(top, maxTop)) + 'px';
  toolbar.style.left = Math.max(vvLeft + 6, Math.min(left, maxLeft)) + 'px';
}

function hideTableToolbar() {
  document.getElementById('tableToolbar').classList.remove('show');
  activeTableCell = null;
}

function editActiveTable(change, focusCell = false) {
  const cell = activeTableCell;
  if (!cell || !editor.contains(cell)) return;
  clearTimeout(historyTimer);
  pushUndoSnapshot();
  change(cell, cell.closest('table'));
  if (focusCell) {
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(cell);
    range.collapse(true);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    saveSelectionState();
  }
  isDirty = true;
  setSaveStatus(false);
  updatePageGuides();
  showTableToolbar(cell);
}

function tableShadeCell(color) {
  if (/^#[0-9a-f]{6}$/i.test(color)) {
    editActiveTable(cell => { cell.style.backgroundColor = color; });
  }
}

function tableMergeCell() {
  if (!activeTableCell) return;
  const next = getTableMergeNeighbor(activeTableCell, activeTableCell.closest('table'));
  if (!next) return;
  editActiveTable(cell => {
    const hasContent = el => el.textContent.trim() || el.querySelector('img, table, hr');
    const startsOrEndsLine = node => /^(P|DIV|H[1-6]|PRE|BLOCKQUOTE|UL|OL|TABLE|BR)$/.test(node.nodeName);
    if (hasContent(next)) {
      if (!hasContent(cell)) cell.replaceChildren();
      else if (!startsOrEndsLine(cell.lastChild) && !startsOrEndsLine(next.firstChild)) {
        cell.append(document.createElement('br'));
      }
      cell.append(...next.childNodes);
    }
    const widthPattern = /^([\d.]+)(%|px)$/;
    const firstWidth = cell.style.width.match(widthPattern);
    const nextWidth = next.style.width.match(widthPattern);
    if (firstWidth && nextWidth && firstWidth[2] === nextWidth[2]) {
      cell.style.width = `${Number(firstWidth[1]) + Number(nextWidth[1])}${firstWidth[2]}`;
    }
    cell.colSpan += next.colSpan;
    next.remove();
  }, true);
}

function tableSplitCell() {
  if (!activeTableCell || activeTableCell.colSpan <= 1) return;
  editActiveTable(cell => {
    const span = cell.colSpan;
    const newCells = document.createDocumentFragment();
    const width = cell.style.width.match(/^([\d.]+)(%|px)$/);
    if (width) cell.style.width = `${Number(width[1]) / span}${width[2]}`;
    cell.removeAttribute('colspan');
    for (let i = 1; i < span; i++) {
      const newCell = document.createElement(cell.localName);
      newCell.style.cssText = cell.style.cssText;
      if (cell.rowSpan !== 1) newCell.rowSpan = cell.rowSpan;
      newCell.append(document.createElement('br'));
      newCells.append(newCell);
    }
    cell.after(newCells);
  }, true);
}

function tableToggleFixedColumns() {
  editActiveTable((cell, table) => {
    if (table.classList.toggle('fixed-columns')) updateFixedTableColumns(table);
    else {
      table.style.removeProperty('--table-column-width');
      const generated = table.querySelector(':scope > colgroup[data-equal-columns]');
      if (generated) generated.remove();
    }
  });
}

function tableCycleCellAlignment() {
  editActiveTable(cell => {
    cell.style.verticalAlign = tableCellAlignments[(getTableCellAlignment(cell) + 1) % tableCellAlignments.length];
  });
}

function tableToggleBorders() {
  editActiveTable((cell, table) => { table.classList.toggle('no-border'); });
}

function tableAddRow() {
  if (!activeTableCell) return;
  const tr = activeTableCell.closest('tr');
  const table = activeTableCell.closest('table');
  if (!tr || !table) return;
  clearTimeout(historyTimer);
  pushUndoSnapshot();
  const colCount = Math.max(1, Array.from(tr.children).reduce((s, c) => s + (parseInt(c.getAttribute('colspan') || '1', 10) || 1), 0));
  const newTr = document.createElement('tr');
  for (let i = 0; i < colCount; i++) {
    const td = document.createElement('td');
    td.innerHTML = '<br>';
    newTr.appendChild(td);
  }
  if (tr.parentNode && tr.parentNode.tagName === 'THEAD') {
    let tbody = table.querySelector('tbody');
    if (!tbody) {
      tbody = document.createElement('tbody');
      table.appendChild(tbody);
    }
    tbody.insertBefore(newTr, tbody.firstChild);
  } else {
    tr.parentNode.insertBefore(newTr, tr.nextSibling);
  }
  const firstNewCell = newTr.children[0] || activeTableCell;
  updateFixedTableColumns(table);
  if (firstNewCell) {
    const r = document.createRange();
    r.selectNodeContents(firstNewCell);
    r.collapse(true);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
    showTableToolbar(firstNewCell);
  }
  isDirty = true;
  setSaveStatus(false);
  updatePageGuides();
}

function tableDeleteRow() {
  if (!activeTableCell) return;
  const tr = activeTableCell.closest('tr');
  const table = activeTableCell.closest('table');
  if (!tr || !table) return;
  const allRows = table.querySelectorAll('tr');
  if (allRows.length <= 1) {
    tableDelete();
    return;
  }
  clearTimeout(historyTimer);
  pushUndoSnapshot();
  const nextFocusRow = tr.nextElementSibling || tr.previousElementSibling;
  tr.remove();
  updateFixedTableColumns(table);
  if (nextFocusRow && nextFocusRow.children[0]) {
    const targetCell = nextFocusRow.children[0];
    editor.focus();
    const r = document.createRange();
    r.selectNodeContents(targetCell);
    r.collapse(true);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
    showTableToolbar(targetCell);
  } else {
    hideTableToolbar();
  }
  isDirty = true;
  setSaveStatus(false);
  updatePageGuides();
}

function getVisualColOffset(row, targetCell) {
  let offset = 0;
  for (const ch of row.children) {
    if (ch === targetCell) return offset;
    offset += Math.max(1, parseInt(ch.getAttribute('colspan') || '1', 10) || 1);
  }
  return offset;
}

function findCellAtVisualCol(row, targetOffset) {
  let offset = 0;
  for (const ch of row.children) {
    const span = Math.max(1, parseInt(ch.getAttribute('colspan') || '1', 10) || 1);
    if (targetOffset >= offset && targetOffset < offset + span) {
      return { cell: ch, span, startsAt: offset };
    }
    offset += span;
  }
  return null;
}

function tableAddCol() {
  if (!activeTableCell) return;
  const tr = activeTableCell.closest('tr');
  const table = activeTableCell.closest('table');
  if (!tr || !table) return;
  clearTimeout(historyTimer);
  pushUndoSnapshot();
  const activeSpan = Math.max(1, parseInt(activeTableCell.getAttribute('colspan') || '1', 10) || 1);
  const insertAfterOffset = getVisualColOffset(tr, activeTableCell) + activeSpan - 1;
  const allRows = table.querySelectorAll(':scope > tr, :scope > thead > tr, :scope > tbody > tr, :scope > tfoot > tr');
  let firstNewColCell = null;
  allRows.forEach((row, idx) => {
    const isHeaderRow = row.children[0] && row.children[0].tagName === 'TH';
    const hit = findCellAtVisualCol(row, insertAfterOffset);
    if (hit && hit.span > 1 && insertAfterOffset < hit.startsAt + hit.span - 1) {
      hit.cell.setAttribute('colspan', String(hit.span + 1));
      return;
    }
    const newCell = document.createElement(isHeaderRow ? 'th' : 'td');
    newCell.innerHTML = isHeaderRow ? 'عنوان' : '<br>';
    const refCell = hit ? hit.cell.nextElementSibling : null;
    row.insertBefore(newCell, refCell);
    if (row === tr) firstNewColCell = newCell;
    else if (idx === 0 && !firstNewColCell) firstNewColCell = newCell;
  });
  updateFixedTableColumns(table);
  if (firstNewColCell) {
    const r = document.createRange();
    r.selectNodeContents(firstNewColCell);
    r.collapse(true);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
    showTableToolbar(firstNewColCell);
  }
  isDirty = true;
  setSaveStatus(false);
  updatePageGuides();
}

function tableDeleteCol() {
  if (!activeTableCell) return;
  const tr = activeTableCell.closest('tr');
  const table = activeTableCell.closest('table');
  if (!tr || !table) return;
  const totalColsInRow = Array.from(tr.children).reduce((s, c) => s + (parseInt(c.getAttribute('colspan') || '1', 10) || 1), 0);
  if (totalColsInRow <= 1) {
    tableDelete();
    return;
  }
  clearTimeout(historyTimer);
  pushUndoSnapshot();
  const targetOffset = getVisualColOffset(tr, activeTableCell);
  const nextCell = activeTableCell.nextElementSibling || activeTableCell.previousElementSibling;
  const allRows = table.querySelectorAll(':scope > tr, :scope > thead > tr, :scope > tbody > tr, :scope > tfoot > tr');
  allRows.forEach(row => {
    const hit = findCellAtVisualCol(row, targetOffset);
    if (!hit) return;
    if (hit.span > 1) {
      hit.cell.setAttribute('colspan', String(hit.span - 1));
    } else {
      hit.cell.remove();
    }
  });
  updateFixedTableColumns(table);
  if (nextCell && isNodeInsideEditor(nextCell)) {
    editor.focus();
    const r = document.createRange();
    r.selectNodeContents(nextCell);
    r.collapse(true);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
    showTableToolbar(nextCell);
  } else {
    hideTableToolbar();
  }
  isDirty = true;
  setSaveStatus(false);
  updatePageGuides();
}

function tableDelete() {
  if (!activeTableCell) return;
  const table = activeTableCell.closest('table');
  if (!table) return;
  confirmAction('هل تريد حذف الجدول بالكامل؟', function() {
    clearTimeout(historyTimer);
  pushUndoSnapshot();
    if (table.parentNode) table.remove();
    hideTableToolbar();
    isDirty = true;
  setSaveStatus(false);
    updatePageGuides();
    showToast('🗑️ تم حذف الجدول', '');
  }, 'danger');
}

/* ═══════════════════════════════════════════
   إدراج الصور وضغطها والتحكم بها
   ═══════════════════════════════════════════ */
function triggerImageUpload() {
  saveSelectionState();
  document.getElementById('imageInput').value = '';
  document.getElementById('imageInput').click();
}

async function handleImageUpload(event) {
  const file = event.target.files[0];
  if (!file) return;

  if (!file.type.startsWith('image/')) {
    showToast('❌ يرجى اختيار ملف صورة صالح', 'error');
    return;
  }

  if (file.size > 20 * 1024 * 1024) {
    showToast('❌ حجم الصورة كبير جداً (الحد الأقصى 20 ميغابايت)', 'error');
    return;
  }

  showToast('⏳ جاري ضغط الصورة وإدراجها...', '');
  try {
    const compressedDataUrl = await compressImageFile(file);
    clearTimeout(historyTimer);
  pushUndoSnapshot();
    restoreSelectionState();
    editor.focus();

    const img = document.createElement('img');
    img.src = compressedDataUrl;
    img.style.maxWidth = '100%';
    img.style.height = 'auto';
    img.style.borderRadius = '4px';
    img.style.display = 'block';
    img.style.margin = '10px auto';

    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && isNodeInsideEditor(sel.anchorNode)) {
      const range = sel.getRangeAt(0);
      range.deleteContents();
      const br = document.createElement('br');
      range.insertNode(br);
      range.insertNode(img);
      range.setStartAfter(br);
      range.setEndAfter(br);
      sel.removeAllRanges();
      sel.addRange(range);
      savedSelection = range.cloneRange();
      isDirty = true;
  setSaveStatus(false);
      updatePageGuides();
      showToast('🖼️ تم ضغط وإدراج الصورة بنجاح', 'success');
      return;
    }

    editor.appendChild(img);
    editor.appendChild(document.createElement('br'));
    placeCaretAtEnd();
    isDirty = true;
  setSaveStatus(false);
    updatePageGuides();
    showToast('🖼️ تم ضغط وإدراج الصورة بنجاح', 'success');
  } catch (err) {
    console.error('Image upload/compress error:', err);
    showToast('❌ فشلت قراءة أو ضغط الصورة', 'error');
  }
}

/* ═══════════════════════════════════════════
   شريط أدوات الصورة العائم
   ═══════════════════════════════════════════ */
function showImageToolbar(img) {
  selectedImage = img;
  editor.querySelectorAll('img.img-selected').forEach(i => i.classList.remove('img-selected'));
  img.classList.add('img-selected');

  const toolbar = document.getElementById('imgToolbar');
  const rect = img.getBoundingClientRect();
  const vv = window.visualViewport;
  const vvTop = vv ? vv.offsetTop : 0;
  const vvLeft = vv ? vv.offsetLeft : 0;
  const vvWidth = vv ? vv.width : window.innerWidth;
  const vvHeight = vv ? vv.height : window.innerHeight;
  const minTop = Math.max(vvTop + 8, editorHeader.getBoundingClientRect().bottom + 8);
  let top = rect.top - 46;
  let left = rect.left + (rect.width / 2) - 165;

  if (top < minTop) top = rect.bottom + 8;
  const maxTop = vvTop + vvHeight - 54;
  if (top > maxTop) top = Math.max(minTop, maxTop);
  if (left < vvLeft + 6) left = vvLeft + 6;
  if (left + 330 > vvLeft + vvWidth) left = Math.max(vvLeft + 6, vvLeft + vvWidth - 336);

  toolbar.style.top = top + 'px';
  toolbar.style.left = left + 'px';
  toolbar.classList.add('show');
}

function hideImageToolbar() {
  document.getElementById('imgToolbar').classList.remove('show');
  if (selectedImage) {
    selectedImage.classList.remove('img-selected');
    selectedImage = null;
  }
}

function resizeSelectedImage(size) {
  if (!selectedImage) return;
  clearTimeout(historyTimer);
  pushUndoSnapshot();
  selectedImage.style.maxWidth = size;
  selectedImage.style.width = size;
  selectedImage.style.height = 'auto';
  isDirty = true;
  setSaveStatus(false);
  updatePageGuides();
  setTimeout(() => { if (selectedImage) showImageToolbar(selectedImage); }, 50);
}

function alignSelectedImage(align) {
  if (!selectedImage) return;
  clearTimeout(historyTimer);
  pushUndoSnapshot();
  if (align === 'center') {
    selectedImage.style.display = 'block';
    selectedImage.style.marginLeft = 'auto';
    selectedImage.style.marginRight = 'auto';
    selectedImage.style.float = 'none';
  } else if (align === 'right') {
    selectedImage.style.display = 'block';
    selectedImage.style.marginLeft = 'auto';
    selectedImage.style.marginRight = '0';
    selectedImage.style.float = 'none';
  } else if (align === 'left') {
    selectedImage.style.display = 'block';
    selectedImage.style.marginLeft = '0';
    selectedImage.style.marginRight = 'auto';
    selectedImage.style.float = 'none';
  }
  isDirty = true;
  setSaveStatus(false);
  updatePageGuides();
  setTimeout(() => { if (selectedImage) showImageToolbar(selectedImage); }, 50);
}

function deleteSelectedImage() {
  if (!selectedImage) return;
  clearTimeout(historyTimer);
  pushUndoSnapshot();
  selectedImage.remove();
  hideImageToolbar();
  isDirty = true;
  setSaveStatus(false);
  updatePageGuides();
  showToast('🗑️ تم حذف الصورة', '');
}

editor.addEventListener('click', function(e) {
  if (e.target.tagName === 'IMG') {
    e.preventDefault();
    e.stopPropagation();
    hideTableToolbar();
    showImageToolbar(e.target);
    return;
  }
  hideImageToolbar();
  const cell = e.target.closest('td, th');
  if (cell && isNodeInsideEditor(cell)) {
    showTableToolbar(cell);
  } else {
    hideTableToolbar();
  }
});

document.addEventListener('click', function(e) {
  if (selectedImage && !e.target.closest('#imgToolbar') && !e.target.closest('#editor')) {
    hideImageToolbar();
  }
  if (activeTableCell && !e.target.closest('#tableToolbar') && !e.target.closest('#editor')) {
    hideTableToolbar();
  }
});

window.addEventListener('scroll', function() {
  if (selectedImage) showImageToolbar(selectedImage);
  if (activeTableCell) showTableToolbar(activeTableCell);
}, { passive: true });

window.addEventListener('resize', function() {
  if (selectedImage) showImageToolbar(selectedImage);
  if (activeTableCell) showTableToolbar(activeTableCell);
});

if (window.visualViewport) {
  const syncFloatingToolbars = function() {
    if (selectedImage) showImageToolbar(selectedImage);
    if (activeTableCell) showTableToolbar(activeTableCell);
  };
  window.visualViewport.addEventListener('scroll', syncFloatingToolbars, { passive: true });
  window.visualViewport.addEventListener('resize', syncFloatingToolbars, { passive: true });
}

/* ═══════════════════════════════════════════
   اعتراض حدث اللصق (ضغط الصور + تعقيم HTML)
   ═══════════════════════════════════════════ */
editor.addEventListener('paste', async function(e) {
  const cd = e.clipboardData || window.clipboardData;
  if (!cd) return;

  // 1. التحقق من وجود صورة في الحافظة
  let imageFile = null;
  if (cd.items && cd.items.length) {
    for (const item of cd.items) {
      if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
        imageFile = item.getAsFile();
        break;
      }
    }
  }
  if (!imageFile && cd.files && cd.files.length) {
    for (const f of cd.files) {
      if (f.type && f.type.startsWith('image/')) {
        imageFile = f;
        break;
      }
    }
  }

  if (imageFile) {
    e.preventDefault();
    saveSelectionState();
    showToast('⏳ جاري ضغط الصورة الملصقة...', '');
    try {
      const compressedDataUrl = await compressImageFile(imageFile);
      clearTimeout(historyTimer);
  pushUndoSnapshot();
      restoreSelectionState();
      editor.focus();

      const img = document.createElement('img');
      img.src = compressedDataUrl;
      img.style.maxWidth = '100%';
      img.style.height = 'auto';
      img.style.borderRadius = '4px';
      img.style.display = 'block';
      img.style.margin = '10px auto';

      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && isNodeInsideEditor(sel.anchorNode)) {
        const range = sel.getRangeAt(0);
        range.deleteContents();
        const br = document.createElement('br');
        range.insertNode(br);
        range.insertNode(img);
        range.setStartAfter(br);
        range.setEndAfter(br);
        sel.removeAllRanges();
        sel.addRange(range);
        savedSelection = range.cloneRange();
      } else {
        editor.appendChild(img);
        editor.appendChild(document.createElement('br'));
        placeCaretAtEnd();
      }
      isDirty = true;
  setSaveStatus(false);
      updatePageGuides();
      showToast('🖼️ تم ضغط ولصق الصورة بنجاح', 'success');
    } catch (err) {
      console.error('Paste image error:', err);
      showToast('❌ تعذر معالجة الصورة الملصقة', 'error');
    }
    return;
  }

  // 2. التحقق من وجود محتوى HTML في الحافظة وتعقيمه
  const htmlData = cd.getData('text/html');
  if (htmlData && htmlData.trim()) {
    e.preventDefault();
    saveSelectionState();
    clearTimeout(historyTimer);
    pushUndoSnapshot();
    const plainText = cd.getData('text/plain') || '';
    let cleaned = sanitizeHtml(htmlData);
    const temp = document.createElement('div');
    temp.innerHTML = cleaned;
    for (const img of Array.from(temp.querySelectorAll('img'))) {
      const src = img.getAttribute('src') || '';
      if (/^data:image\//i.test(src)) {
        try { img.setAttribute('src', await compressImageDataUrl(src)); }
        catch (err) { console.warn('Embedded paste image compression failed:', err); }
      }
    }
    // حذف الصور ذات الروابط الخارجية غير المضمّنة بـ data:image
    temp.querySelectorAll('img').forEach(img => {
      const src = (img.getAttribute('src') || '').trim().toLowerCase();
      if (!src.startsWith('data:image/')) {
        img.remove();
      }
    });
    const safeHtml = temp.innerHTML;
    restoreSelectionState();
    editor.focus();
    if (safeHtml.trim()) {
      document.execCommand('insertHTML', false, safeHtml);
    } else if (plainText) {
      document.execCommand('insertText', false, plainText);
    } else {
      return;
    }
    isDirty = true;
    setSaveStatus(false);
    updatePageGuides();
    syncToolbarState();
  }
});

/* ═══════════════════════════════════════════
   الإملاء الصوتي (متوافق مع Chrome وسامسونج بدون getUserMedia)
   ═══════════════════════════════════════════ */
let noSpeechRestarts = 0;

function toggleSpeech() {
  if (isRecording) {
    stopSpeech();
    return;
  }

  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    confirmAction(
      'متصفحك لا يدعم ميزة الإملاء الصوتي.\n\nيرجى استخدام متصفح Google Chrome أو متصفح سامسونج.',
      null,
      'danger',
      false,
      true
    );
    return;
  }

  saveSelectionState();

  try {
    recognition = new SpeechRecognition();
  } catch(e) {
    confirmAction('تعذر تهيئة التعرف على الصوت: ' + e.message, null, 'danger', false, true);
    return;
  }

  noSpeechRestarts = 0;
  recognition.lang = 'ar-SA';
  recognition.continuous = false;
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;

  recognition.onstart = function() {
    if (!isRecording) {
      clearTimeout(historyTimer);
      pushUndoSnapshot();
    }
    isRecording = true;
    const micBtn = document.getElementById('micBtn');
    if (micBtn) micBtn.classList.add('recording');
    const micLabel = document.getElementById('micLabel');
    if (micLabel) micLabel.textContent = 'استماع..';
    showToast('🎙️ بدأ الاستماع.. تحدّث الآن', 'success');
  };

  recognition.onresult = function(event) {
    noSpeechRestarts = 0;
    let transcript = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      if (event.results[i] && event.results[i][0]) {
        transcript += event.results[i][0].transcript;
      }
    }
    if (transcript.trim()) {
      insertTextAtCursor(transcript.trim() + ' ');
    }
  };

  recognition.onerror = function(event) {
    console.warn('Speech Recognition error:', event.error);
    if (event.error === 'no-speech') {
      noSpeechRestarts++;
      if (noSpeechRestarts >= 3) {
        stopSpeech(true);
        showToast('🔇 تم إيقاف المايكروفون لعدم وجود صوت', '');
      }
      return;
    }
    if (event.error === 'aborted') {
      stopSpeech(true);
      return;
    }

    let reason = '';
    switch (event.error) {
      case 'not-allowed':
        reason = 'لم يتم منح إذن المايكروفون.\n\nيرجى الضغط على علامة القفل أو الإعدادات في شريط عنوان المتصفح والسماح بالمايكروفون.';
        break;
      case 'network':
        reason = 'خطأ في الاتصال بالإنترنت.\nالتعرف الصوتي يحتاج اتصالاً نشطاً بالشبكة.';
        break;
      case 'audio-capture':
        reason = 'تعذر التقاط الصوت من المايكروفون.\nتأكد من عدم استخدام المايكروفون بواسطة تطبيق آخر.';
        break;
      case 'service-not-allowed':
        reason = 'خدمة التعرف الصوتي غير مسموح بها في المتصفح حالياً.';
        break;
      case 'language-not-supported':
        reason = 'اللغة العربية غير مدعومة للتعرف الصوتي في هذا الجهاز.';
        break;
      default:
        reason = 'خطأ في التعرف على الصوت: ' + event.error;
    }

    stopSpeech(true);
    confirmAction(reason, null, 'danger', false, true);
  };

  recognition.onend = function() {
    if (isRecording) {
      setTimeout(function() {
        if (isRecording && recognition) {
          try {
            recognition.start();
          } catch(e) {
            console.warn('Restart speech error:', e);
            stopSpeech(true);
            showToast('🔇 تعذر استمرار الإملاء الصوتي', 'error');
          }
        }
      }, 200);
    }
  };

  try {
    recognition.start();
  } catch(err) {
    console.error('Recognition start error:', err);
    isRecording = false;
    confirmAction('تعذر بدء تشغيل المايكروفون:\n' + (err.message || err), null, 'danger', false, true);
  }
}

function stopSpeech(silent = false) {
  isRecording = false;
  noSpeechRestarts = 0;
  if (recognition) {
    try {
      recognition.onend = null;
      recognition.onerror = null;
      recognition.stop();
    } catch(e) {}
    recognition = null;
  }
  const micBtn = document.getElementById('micBtn');
  if (micBtn) micBtn.classList.remove('recording');
  const micLabel = document.getElementById('micLabel');
  if (micLabel) micLabel.textContent = 'مايك';
  if (!silent) showToast('🔇 تم إيقاف المايكروفون', '');
}

function insertTextAtCursor(text) {
  if (!isRecording) {
    clearTimeout(historyTimer);
    pushUndoSnapshot();
  }

  if (savedSelection) restoreSelectionState();
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !isNodeInsideEditor(sel.anchorNode)) {
    editor.focus();
  }

  const curSel = window.getSelection();
  if (curSel && curSel.rangeCount > 0 && isNodeInsideEditor(curSel.anchorNode)) {
    const range = curSel.getRangeAt(0);
    range.deleteContents();
    const textNode = document.createTextNode(text);
    range.insertNode(textNode);
    range.setStartAfter(textNode);
    range.setEndAfter(textNode);
    curSel.removeAllRanges();
    curSel.addRange(range);
    savedSelection = range.cloneRange();
    isDirty = true;
    setSaveStatus(false);
    updatePageGuides();
    return;
  }

  const textNode = document.createTextNode(text);
  editor.appendChild(textNode);
  placeCaretAtEnd();
  isDirty = true;
  setSaveStatus(false);
  updatePageGuides();
}

function placeCaretAtEnd() {
  editor.focus();
  const sel = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(editor);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
  savedSelection = range.cloneRange();
}

/* ═══════════════════════════════════════════
   اختصارات لوحة المفاتيح
   ═══════════════════════════════════════════ */
document.addEventListener('keydown', function(e) {
  // التنقل بـ Tab و Shift+Tab داخل خلايا الجداول
  if (e.key === 'Tab') {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && isNodeInsideEditor(sel.anchorNode)) {
      const anchorEl = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
      const cell = anchorEl ? anchorEl.closest('td, th') : null;
      if (cell && isNodeInsideEditor(cell)) {
        const table = cell.closest('table');
        if (table) {
          e.preventDefault();
          const cells = Array.from(table.querySelectorAll('td, th'));
          const idx = cells.indexOf(cell);
          if (e.shiftKey) {
            if (idx > 0) {
              const prevCell = cells[idx - 1];
              const r = document.createRange();
              r.selectNodeContents(prevCell);
              r.collapse(true);
              sel.removeAllRanges();
              sel.addRange(r);
              showTableToolbar(prevCell);
            }
          } else {
            if (idx >= 0 && idx < cells.length - 1) {
              const nextCell = cells[idx + 1];
              const r = document.createRange();
              r.selectNodeContents(nextCell);
              r.collapse(true);
              sel.removeAllRanges();
              sel.addRange(r);
              showTableToolbar(nextCell);
            } else if (idx === cells.length - 1) {
              // آخر خلية في الجدول: إضافة صف جديد تلقائياً ونقل المؤشر إليه
              activeTableCell = cell;
              tableAddRow();
            }
          }
          return;
        }
      }
    }
  }

  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    performRedo();
    return;
  }

  if ((e.ctrlKey || e.metaKey) && !e.shiftKey) {
    switch(e.key.toLowerCase()) {
      case 's':
        e.preventDefault();
        saveDocument();
        break;
      case 'b':
        e.preventDefault();
        fmt('bold');
        break;
      case 'i':
        e.preventDefault();
        fmt('italic');
        break;
      case 'u':
        e.preventDefault();
        fmt('underline');
        break;
      case 'z':
        e.preventDefault();
        performUndo();
        break;
      case 'y':
        e.preventDefault();
        performRedo();
        break;
    }
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && selectedImage) {
    e.preventDefault();
    deleteSelectedImage();
  } else if (selectedImage && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== 'Shift' && e.key !== 'Escape') {
    hideImageToolbar();
  }
});

['tableRowsInput', 'tableColsInput'].forEach(id => {
  const el = document.getElementById(id);
  if (el) el.addEventListener('keydown', function(e) {
    if (e.key === 'Enter') { e.preventDefault(); confirmInsertTable(); }
  });
});

const modalFnInput = document.getElementById('modalFileNameInput');
if (modalFnInput) {
  modalFnInput.addEventListener('keydown', function(e) {
    if (e.key === 'Enter') { e.preventDefault(); modalConfirm(); }
  });
}

/* ═══════════════════════════════════════════
   حفظ تلقائي في الخلفية كل 30 ثانية عبر IndexedDB
   ═══════════════════════════════════════════ */
setInterval(async function() {
  if (isDirty && editor.innerHTML.trim()) {
    try {
      await idbSet('miniword_content', editor.innerHTML);
      const now = new Date();
      const timeStr = now.toLocaleString('ar-EG', {
        year: 'numeric', month: 'short', day: 'numeric',
        hour: '2-digit', minute: '2-digit'
      });
      await idbSet('miniword_time', timeStr);
      isDirty = false;
      setSaveStatus(true);
    } catch (e) {
      console.error('Auto-save failed:', e);
      showToast('⚠️ فشل الحفظ التلقائي: تعذر الوصول لذاكرة المتصفح', 'error');
    }
  }
}, 30000);

/* ═══════════════════════════════════════════
   PWA: شاشة الترحيب + Service Worker + التثبيت التلقائي
   ═══════════════════════════════════════════ */
let deferredInstallPrompt = null;

function isRunningStandalone() {
  return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
    || window.navigator.standalone === true;
}

function updateInstallUiVisibility() {
  const btn = document.getElementById('installAppBtn');
  if (btn) btn.classList.toggle('hidden', isRunningStandalone());
  if (isRunningStandalone()) dismissInstallBanner();
}

function showInstallBanner() {
  if (isRunningStandalone()) return;
  try {
    if (sessionStorage.getItem('miniword_install_dismissed') === '1') return;
  } catch (e) {}
  const banner = document.getElementById('pwaInstallBanner');
  if (banner) banner.classList.add('show');
}

function dismissInstallBanner() {
  const banner = document.getElementById('pwaInstallBanner');
  if (banner) banner.classList.remove('show');
  try {
    sessionStorage.setItem('miniword_install_dismissed', '1');
  } catch (e) {}
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  updateInstallUiVisibility();
  setTimeout(showInstallBanner, 650);
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  dismissInstallBanner();
  const btn = document.getElementById('installAppBtn');
  if (btn) btn.classList.add('hidden');
  showToast('✅ تم تثبيت Mini Word بنجاح على جهازك', 'success');
});

async function triggerPwaInstall() {
  if (deferredInstallPrompt) {
    dismissInstallBanner();
    deferredInstallPrompt.prompt();
    try {
      const choice = await deferredInstallPrompt.userChoice;
      if (choice && choice.outcome === 'accepted') {
        showToast('📲 جاري تثبيت البرنامج...', 'success');
      }
    } catch (e) {}
    deferredInstallPrompt = null;
    return;
  }

  if (location.protocol === 'file:') {
    confirmAction(
      'لتفعيل التثبيت المباشر كبرنامج سطح مكتب (PWA)، افتح التطبيق عبر خادم محلي (localhost) أو رابط HTTPS.\n\nأو من قائمة المتصفح (⋮) اختر: حفظ ومشاركة ← تثبيت الصفحة كتطبيق / إنشاء اختصار.',
      null,
      'confirm',
      false,
      true
    );
    return;
  }

  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (isIos) {
    confirmAction(
      'لتثبيت Mini Word على جهازك:\nاضغط على زر المشاركة (Share) في Safari ثم اختر "إضافة إلى الشاشة الرئيسية" (Add to Home Screen).',
      null,
      'confirm',
      false,
      true
    );
    return;
  }

  confirmAction(
    'لتثبيت Mini Word على سطح المكتب:\nاضغط على أيقونة التثبيت في شريط عنوان المتصفح أو افتح قائمة المتصفح (⋮) واختر "تثبيت Mini Word".',
    null,
    'confirm',
    false,
    true
  );
}

window.addEventListener('load', () => {
  updateInstallUiVisibility();
  const splash = document.getElementById('appSplash');
  if (splash) {
    setTimeout(() => {
      splash.classList.add('hide');
      setTimeout(() => splash.remove(), 380);
    }, 380);
  }
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('SW registration failed:', err);
    });
  }
});
