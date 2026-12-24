// Socius — améliorations progressives (l'application fonctionne aussi sans JavaScript).
(function () {
  'use strict';
  // Messages traduits par le serveur (attributs data-msg-* de <body>), français par défaut
  var msg = function (k, fr) { return (document.body && document.body.getAttribute('data-msg-' + k)) || fr; };

  // Confirmation avant les actions sensibles
  document.addEventListener('submit', function (e) {
    var form = e.target;
    var msg = form.getAttribute('data-confirm') || (e.submitter && e.submitter.getAttribute('data-confirm'));
    if (msg && !window.confirm(msg)) e.preventDefault();
  });

  document.addEventListener('click', function (e) {
    var t = e.target.closest ? e.target : null;
    if (!t) return;

    // Lignes de tableau cliquables
    var row = t.closest('tr[data-href]');
    if (row && !t.closest('a, button, input, select, form, summary, details')) {
      window.location.href = row.getAttribute('data-href');
      return;
    }
    // Fermer un message
    var dismiss = t.closest('[data-dismiss]');
    if (dismiss) { dismiss.parentElement.remove(); return; }
    // Copier dans le presse-papiers
    var copy = t.closest('[data-copy]');
    if (copy && navigator.clipboard) {
      navigator.clipboard.writeText(copy.getAttribute('data-copy')).then(function () {
        copy.classList.add('copied');
        copy.setAttribute('title', msg('copied', 'Copié !'));
      });
      return;
    }
    if (t.closest('[data-print]')) { window.print(); return; }
    if (t.closest('[data-back]')) { if (history.length > 1) history.back(); else window.close(); return; }
    if (t.closest('[data-toggle-sidebar]')) { document.getElementById('sidebar').classList.toggle('open'); return; }

    // Adhésion, don : reprendre des coordonnées déjà connues (seulement si la personne le demande).
    // Le serveur choisit les champs à remplir ; seuls ceux présents dans le formulaire le sont.
    var prefill = t.closest('[data-prefill]');
    if (prefill) {
      var data;
      try { data = JSON.parse(prefill.getAttribute('data-prefill')); } catch (err) { return; }
      var form = prefill.closest('form');
      var filled = 0;
      Object.keys(data).forEach(function (name) {
        var el = form && form.elements[name];
        var v = data[name];
        if (!el || !el.tagName || typeof v !== 'string' || !v) return;
        if (el.tagName === 'SELECT' && !Array.prototype.some.call(el.options, function (o) { return o.value === v; })) return;
        el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.classList.add('is-prefilled');
        filled++;
      });
      var status = prefill.parentElement.querySelector('.prefill-status');
      if (status) status.textContent = filled ? msg('prefilled', 'Coordonnées reprises : vérifiez-les avant d’envoyer.') : msg('prefill-none', 'Aucune coordonnée à reprendre.');
      return;
    }

    // Montants suggérés (page de don)
    var pick = t.closest('.pick[data-amount]');
    if (pick) {
      var input = document.getElementById('f-amount');
      if (input) { input.value = pick.getAttribute('data-amount') + ',00'; input.focus(); }
      document.querySelectorAll('.pick').forEach(function (p) { p.classList.toggle('active', p === pick); });
      return;
    }
    // Lignes de facture
    if (t.closest('[data-add-line]')) {
      var body = document.querySelector('[data-lines] tbody');
      var tpl = body.querySelector('tr');
      var clone = tpl.cloneNode(true);
      clone.querySelectorAll('input').forEach(function (i) { i.value = i.name === 'line_qty' ? '1' : ''; });
      body.appendChild(clone);
      clone.querySelector('input').focus();
      return;
    }
    var rm = t.closest('[data-remove-line]');
    if (rm) {
      var tbody = rm.closest('tbody');
      if (tbody.rows.length > 1) rm.closest('tr').remove();
    }
  });

  // Filtres qui se soumettent automatiquement
  document.addEventListener('change', function (e) {
    if (e.target.matches('[data-autosubmit]')) e.target.form && e.target.form.submit();
    if (e.target.name === 'nature') toggleNature();
  });

  // Un champ repris du portail perd sa surbrillance dès que la personne le modifie
  document.addEventListener('input', function (e) {
    if (e.isTrusted && e.target.classList) e.target.classList.remove('is-prefilled');
  });

  // Champs « personne morale » affichés seulement si utile
  function toggleNature() {
    var sel = document.getElementById('f-nature');
    if (!sel) return;
    document.querySelectorAll('[data-nature=morale]').forEach(function (el) {
      el.classList.toggle('is-hidden', sel.value !== 'morale');
    });
  }
  toggleNature();

  // Fermer les menus déroulants en cliquant ailleurs
  document.addEventListener('click', function (e) {
    document.querySelectorAll('details.menu[open]').forEach(function (d) {
      if (!d.contains(e.target)) d.removeAttribute('open');
    });
  });

  // Connexion unique depuis le portail : /sso#access_token=…
  var sso = document.querySelector('form[data-sso]');
  if (sso) {
    var m = /(?:^#|&)access_token=([\w.-]+)/.exec(window.location.hash);
    history.replaceState(null, '', window.location.pathname); // le jeton disparaît de l'adresse et de l'historique
    if (m) {
      sso.querySelector('[name=access_token]').value = m[1];
      sso.submit();
    } else {
      window.location.replace('/connexion'); // lien sans jeton : page de connexion habituelle
    }
  }
})();

// Menu latéral : chaque clic recharge la page, ce qui ramenait le menu tout en haut
// et faisait disparaître l'onglet ouvert quand il était en bas de la liste.
// On garde la position de défilement du menu d'une page à l'autre (dans l'onglet du
// navigateur) et on s'assure que l'onglet ouvert reste visible.
(function () {
  'use strict';
  var nav = document.querySelector('#sidebar .nav');
  if (!nav) return;
  var KEY = 'menu-lateral-defilement';

  try {
    var saved = sessionStorage.getItem(KEY);
    if (saved !== null) nav.scrollTop = Number(saved) || 0;
  } catch (err) { /* stockage indisponible : le menu repart simplement du haut */ }

  // Lien direct, menu plus court… : l'onglet ouvert est ramené au milieu s'il est caché
  var active = nav.querySelector('.nav-item.active');
  if (active) {
    var box = nav.getBoundingClientRect();
    var item = active.getBoundingClientRect();
    if (item.top < box.top || item.bottom > box.bottom) {
      nav.scrollTop += item.top - box.top - (box.height - item.height) / 2;
    }
  }

  function save() {
    try { sessionStorage.setItem(KEY, String(Math.round(nav.scrollTop))); } catch (err) { /* rien à faire */ }
  }
  nav.addEventListener('click', save);
  window.addEventListener('pagehide', save);
})();

// Affichage dans le portail : le menu de l'application est envoyé au portail, qui l'affiche à gauche.
(function () {
  'use strict';
  if (window.parent === window) return;
  var meta = document.querySelector('meta[name="portail"]');
  if (meta) {
    var page = JSON.parse(meta.content);
    window.parent.postMessage({ type: 'portail:menu', menu: page.menu, login: page.login }, meta.getAttribute('data-origine'));
  }
  // Un nouvel onglet n'aurait pas la session ouverte dans le portail : les pages privées s'ouvrent dans le cadre.
  var PUBLIC = /^\/(adhesion|agenda|soutenir|annuaire|confidentialite|payer|paiement)(\/|$)/;
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[target="_blank"]');
    if (a && a.origin === window.location.origin && !PUBLIC.test(a.pathname)) a.removeAttribute('target');
  }, true);
})();

// Le mot « UN » est toujours en gras, y compris dans les textes ajoutés après le chargement.
(function () {
  'use strict';
  var UN = /(?<![\p{L}\p{N}_])UN(?![\p{L}\p{N}_])/u;
  var EXCLUS = 'b.un, script, style, option, textarea, code, pre, [contenteditable]';
  function gras(root) {
    if (root.nodeType === 1 ? root.closest(EXCLUS) : !root.parentElement) return;
    var textes = root.nodeType === 3 ? [root] : [];
    var parcours = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (parcours.nextNode()) if (UN.test(parcours.currentNode.data)) textes.push(parcours.currentNode);
    textes.forEach(function (n) {
      if (!UN.test(n.data) || n.parentElement.closest(EXCLUS)) return;
      var bloc = document.createElement('un-mot'); // un seul bloc : la mise en page du parent ne change pas
      n.data.split(new RegExp(UN.source, 'gu')).forEach(function (part, i) {
        if (i) { var b = document.createElement('b'); b.className = 'un'; b.textContent = 'UN'; bloc.append(b); }
        bloc.append(part);
      });
      n.replaceWith(bloc);
    });
  }
  gras(document.body);
  new MutationObserver(function (liste) {
    liste.forEach(function (m) {
      (m.type === 'characterData' ? [m.target] : m.addedNodes).forEach(function (n) { if (n.isConnected) gras(n); });
    });
  }).observe(document.body, { childList: true, characterData: true, subtree: true });
})();
