(() => {
  'use strict';

  const html = document.documentElement;
  const currentLang = html.dataset.guideLang || 'en';
  const copiedLabel = html.dataset.copied || 'Copied';
  const noResultsLabel = html.dataset.noResults || 'No matching sections found';

  // Persist current language to match landing/index.html
  try {
    localStorage.setItem('im_lang', currentLang);
  } catch {}

  // Language switcher preserving current #hash
  const langSelect = document.getElementById('guide-lang-select');
  if (langSelect) {
    langSelect.value = currentLang;
    langSelect.addEventListener('change', () => {
      const next = langSelect.value;
      try { localStorage.setItem('im_lang', next); } catch {}
      const hash = window.location.hash || '';
      window.location.href = `./${encodeURIComponent(next)}.html${hash}`;
    });
  }

  // Mobile sidebar drawer
  const sidebar = document.getElementById('guide-sidebar');
  const backdrop = document.getElementById('sidebar-backdrop');
  const menuBtn = document.getElementById('mobile-menu-btn');
  const closeDrawer = () => {
    sidebar?.classList.remove('open');
    backdrop?.classList.remove('open');
    menuBtn?.setAttribute('aria-expanded', 'false');
  };
  menuBtn?.addEventListener('click', () => {
    const open = sidebar?.classList.toggle('open');
    backdrop?.classList.toggle('open', Boolean(open));
    menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  backdrop?.addEventListener('click', closeDrawer);
  sidebar?.querySelectorAll('a').forEach((a) => {
    a.addEventListener('click', () => {
      if (window.innerWidth <= 960) closeDrawer();
    });
  });

  // Accordion TOC toggles
  document.querySelectorAll('.toc-toggle').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      btn.closest('.toc-group')?.classList.toggle('open');
    });
  });

  // Active TOC scroll-spy via IntersectionObserver
  const tocLinks = Array.from(document.querySelectorAll('.sidebar a[data-target]'));
  const linkById = new Map();
  tocLinks.forEach((a) => linkById.set(a.dataset.target, a));
  const trackedHeadings = Array.from(document.querySelectorAll('.article h2[id], .article h3[id]'));
  if ('IntersectionObserver' in window && trackedHeadings.length > 0) {
    let activeId = null;
    const setActive = (id) => {
      if (!id || id === activeId) return;
      activeId = id;
      tocLinks.forEach((a) => a.classList.remove('active'));
      const link = linkById.get(id);
      if (link) {
        link.classList.add('active');
        const group = link.closest('.toc-group');
        if (group) group.classList.add('open');
      }
    };
    const obs = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((en) => en.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible.length > 0) {
          setActive(visible[0].target.id);
        }
      },
      { rootMargin: '-76px 0px -68% 0px', threshold: 0.01 },
    );
    trackedHeadings.forEach((h) => obs.observe(h));
    if (window.location.hash) {
      setActive(window.location.hash.slice(1));
    } else if (trackedHeadings[0]) {
      setActive(trackedHeadings[0].id);
    }
  }

  // Instant full-text/section search
  const searchInput = document.getElementById('guide-search');
  const searchBox = document.getElementById('search-results');
  const indexNodes = trackedHeadings.map((h) => {
    const snippets = [];
    let el = h.nextElementSibling;
    while (el && el.tagName !== 'H2' && el.tagName !== 'H3' && !el.classList.contains('chapter-pager')) {
      snippets.push(el.textContent || '');
      el = el.nextElementSibling;
    }
    const text = (h.textContent + ' ' + snippets.join(' ')).replace(/\s+/g, ' ').trim();
    return { id: h.id, title: (h.childNodes[0]?.textContent || h.textContent || '').trim(), text, lower: text.toLowerCase(), el: h };
  });

  const renderSearch = (raw) => {
    if (!searchBox) return;
    const q = raw.trim().toLowerCase();
    if (!q) {
      searchBox.classList.remove('open');
      searchBox.innerHTML = '';
      return;
    }
    const hits = [];
    for (const item of indexNodes) {
      const idx = item.lower.indexOf(q);
      if (idx === -1) continue;
      const start = Math.max(0, idx - 26);
      const end = Math.min(item.text.length, idx + q.length + 54);
      const snip = (start > 0 ? '…' : '') + item.text.slice(start, end) + (end < item.text.length ? '…' : '');
      hits.push({ ...item, snip, score: item.title.toLowerCase().includes(q) ? 0 : 1 });
    }
    hits.sort((a, b) => a.score - b.score);
    searchBox.innerHTML = '';
    if (hits.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'search-empty';
      empty.textContent = noResultsLabel;
      searchBox.appendChild(empty);
    } else {
      hits.slice(0, 12).forEach((h) => {
        const a = document.createElement('a');
        a.className = 'search-item';
        a.href = `#${h.id}`;
        const t = document.createElement('div');
        t.className = 'search-item-title';
        t.textContent = h.title;
        const s = document.createElement('div');
        s.className = 'search-item-snip';
        s.textContent = h.snip;
        a.appendChild(t);
        a.appendChild(s);
        a.addEventListener('click', (e) => {
          e.preventDefault();
          searchBox.classList.remove('open');
          closeDrawer();
          h.el.scrollIntoView({ behavior: 'smooth', block: 'start' });
          history.replaceState(null, '', `#${h.id}`);
          h.el.classList.remove('search-hit');
          void h.el.offsetWidth;
          h.el.classList.add('search-hit');
        });
        searchBox.appendChild(a);
      });
    }
    searchBox.classList.add('open');
  };

  searchInput?.addEventListener('input', () => renderSearch(searchInput.value));
  searchInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      searchBox?.classList.remove('open');
      searchInput.blur();
    } else if (e.key === 'Enter') {
      const first = searchBox?.querySelector('.search-item');
      if (first) {
        e.preventDefault();
        first.click();
      }
    }
  });
  document.addEventListener('click', (e) => {
    if (!searchBox || !searchInput) return;
    if (!searchBox.contains(e.target) && e.target !== searchInput) {
      searchBox.classList.remove('open');
    }
  });

  // One-click code block copy
  const fallbackCopy = (text) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    document.body.removeChild(ta);
    return ok;
  };
  document.querySelectorAll('.copy-btn').forEach((btn) => {
    const orig = btn.textContent;
    btn.addEventListener('click', async () => {
      const code = btn.closest('.code-block')?.querySelector('code')?.textContent || '';
      let copied = false;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(code);
          copied = true;
        }
      } catch {}
      if (!copied) copied = fallbackCopy(code);
      if (copied) {
        btn.textContent = copiedLabel;
        btn.classList.add('copied');
        setTimeout(() => {
          btn.textContent = orig;
          btn.classList.remove('copied');
        }, 1600);
      }
    });
  });

  // Image lightbox
  const lb = document.getElementById('guide-lightbox');
  const lbImg = document.getElementById('lightbox-img');
  const lbCap = document.getElementById('lightbox-cap');
  const lbClose = document.getElementById('lightbox-close');
  const closeLb = () => lb?.classList.remove('open');
  document.querySelectorAll('.guide-figure img').forEach((img) => {
    img.addEventListener('click', () => {
      if (!lb || !lbImg || !lbCap) return;
      lbImg.src = img.currentSrc || img.src;
      lbImg.alt = img.alt || '';
      const fig = img.closest('figure');
      lbCap.textContent = fig?.querySelector('figcaption')?.textContent || img.alt || '';
      lb.classList.add('open');
    });
  });
  lb?.addEventListener('click', (e) => { if (e.target === lb) closeLb(); });
  lbClose?.addEventListener('click', closeLb);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLb(); });

  // Back to top button
  const backTop = document.getElementById('back-top');
  const syncTop = () => backTop?.classList.toggle('visible', window.scrollY > 420);
  window.addEventListener('scroll', syncTop, { passive: true });
  syncTop();
  backTop?.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
})();
