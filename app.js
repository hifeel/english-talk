/* Player.
 *
 * The shape of this is travel-english's app.js - one player driving .turn
 * cards, a play-all that walks them, a browser-TTS fallback when an mp3 is
 * missing. Added here:
 *
 *   - saved audio is played straight out of the Cache API as a blob, so a
 *     downloaded category plays offline whether or not the service worker is
 *     in control, and without the Range/206 response it has to build
 *   - the display toggles persist in englishTalk_states
 *   - keyboard control (arrows move, space stops)
 */
(function (global) {
  var AUDIO_CACHE = 'english-talk-audio-v2';   // same store the root app fills
  var GAP_MS = 200;                            // the breath play-all leaves

  var player = null;        // one <audio>, reused for every sentence
  var objectUrl = null;     // blob URL currently held, if any
  var currentTurn = null;
  var playAllMode = false;
  var playAllIndex = 0;
  var advanceTimer = null;
  var playingNow = false;

  var showEn = true, showKo = true, repeatOn = false;
  // v2 has no speaker toggle - the speaker line carries the buttons, so hiding
  // it would hide them. The root app still offers it, and the key is shared, so
  // the value is carried through untouched rather than overwritten.
  var speakerPref = true;

  var FOCUS_GICON = '<svg viewBox="0 0 24 24" aria-hidden="true">' +
    '<path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>' +
    '<path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>' +
    '<path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/>' +
    '<path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>';
  var focusDialog = null;
  var focusIndex = 0;

  /* ---- display state, shared with the root app ---- */

  function loadStates() {
    try {
      var s = JSON.parse(localStorage.getItem('englishTalk_states') || '{}');
      showEn = s.showEnglish !== false;
      showKo = s.showKorean !== false;
      speakerPref = s.showSpeaker !== false;
      repeatOn = s.repeatMode === true;
    } catch (e) {}
  }
  function saveStates() {
    try {
      localStorage.setItem('englishTalk_states', JSON.stringify({
        showEnglish: showEn, showKorean: showKo,
        showSpeaker: speakerPref, repeatMode: repeatOn
      }));
    } catch (e) {}
  }
  function paint() {
    document.body.classList.toggle('hide-en', !showEn);
    document.body.classList.toggle('hide-ko', !showKo);
    setOff('toggleEn', !showEn);
    setOff('toggleKo', !showKo);
    setOff('toggleRepeat', !repeatOn);
    setOff('focusToggleEn', !showEn);
    setOff('focusToggleKo', !showKo);
    setOff('focusToggleRepeat', !repeatOn);
  }
  function setOff(id, off) {
    var el = document.getElementById(id);
    if (el) el.classList.toggle('off', off);
  }
  function applyStates() { loadStates(); paint(); }

  function toggleLang(which) {
    if (which === 'en') showEn = !showEn;
    else showKo = !showKo;
    paint();
    saveStates();
  }
  function toggleRepeat() {
    repeatOn = !repeatOn;
    paint();
    saveStates();
  }

  /* ---- element helpers ---- */

  function turns() {
    return Array.prototype.slice.call(document.querySelectorAll('.turn'));
  }
  function playAllBtn() { return document.getElementById('playAllBtn'); }

  function resetTurnButtons() {
    turns().forEach(function (t) {
      t.classList.remove('playing');
      var b = t.querySelector('.play-btn');
      if (b) { b.classList.remove('playing'); b.textContent = '▶'; }
    });
  }
  function resetAllButtons() {
    playingNow = false;
    resetTurnButtons();
    var a = playAllBtn();
    if (a) { a.classList.remove('playing'); a.textContent = '▶ 전체 재생'; }
    syncFocusState();
  }
  function markPlaying(el) {
    playingNow = !!el;
    resetTurnButtons();
    var a = playAllBtn();
    if (playAllMode && a) { a.classList.add('playing'); a.textContent = '■ 정지'; }
    if (!el) { syncFocusState(); return; }
    el.classList.add('playing');
    var btn = el.querySelector('.play-btn');
    if (btn) { btn.classList.add('playing'); btn.textContent = '■'; }
    if (isFocusOpen()) {
      var idx = turns().indexOf(el);
      if (idx !== -1) focusIndex = idx;
      renderFocus();
    }
  }

  /* ---- audio ---- */

  function clearAdvance() {
    if (advanceTimer) { clearTimeout(advanceTimer); advanceTimer = null; }
  }
  function releaseObjectUrl() {
    if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
  }
  function ensurePlayer() {
    if (!player) {
      player = new Audio();
      player.preload = 'auto';
    }
    return player;
  }
  function killAudio() {
    playingNow = false;
    clearAdvance();
    try { speechSynthesis.cancel(); } catch (e) {}
    if (player) {
      player.onended = null;
      player.onerror = null;
      try { player.pause(); } catch (e) {}
    }
    releaseObjectUrl();
  }
  function stopCurrent() {
    killAudio();
    resetAllButtons();
    currentTurn = null;
    playAllMode = false;
  }

  // Saved audio comes from the cache, everything else straight off the network
  function resolveSrc(url) {
    if (!url) return Promise.resolve('');
    if (typeof caches === 'undefined') return Promise.resolve(url);
    return caches.open(AUDIO_CACHE)
      .then(function (c) { return c.match(url); })
      .then(function (hit) {
        if (!hit) return url;
        return hit.blob().then(function (b) {
          objectUrl = URL.createObjectURL(b);
          return objectUrl;
        });
      })
      .catch(function () { return url; });
  }

  function speakFallback(el, done) {
    try {
      var en = el && el.querySelector('.en');
      if (!en) { done(); return; }
      var u = new SpeechSynthesisUtterance(en.textContent.trim());
      u.lang = 'en-US';
      u.rate = 0.95;
      u.onend = done;
      u.onerror = done;
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
    } catch (e) { done(); }
  }

  function playSrc(el, onDone) {
    var finished = false;
    function done() {
      if (finished) return;
      finished = true;
      clearAdvance();
      if (onDone) onDone();
    }

    killAudio();
    currentTurn = el;
    markPlaying(el);

    var raw = el.getAttribute('data-src');
    if (!raw) { speakFallback(el, done); return; }

    var a = ensurePlayer();
    resolveSrc(raw).then(function (src) {
      if (currentTurn !== el) return;        // moved on while the cache answered
      a.onended = done;
      a.onerror = function () { speakFallback(el, done); };
      a.src = src;
      var p = a.play();
      if (p && p.catch) p.catch(function () { speakFallback(el, done); });
    });
  }

  function startTurn(el) {
    playAllMode = false;
    function afterOne() {
      if (repeatOn && currentTurn === el && !playAllMode) {
        advanceTimer = setTimeout(function () {
          if (repeatOn && currentTurn === el && !playAllMode) playSrc(el, afterOne);
        }, GAP_MS);
        return;
      }
      currentTurn = null;
      resetAllButtons();
    }
    playSrc(el, afterOne);
  }

  function playTurn(el) {
    if (currentTurn === el && playingNow && !playAllMode) {
      stopCurrent();
      return;
    }
    startTurn(el);
  }

  function playNextInAll() {
    if (!playAllMode) return;
    var list = turns();
    if (!list.length) { stopCurrent(); return; }     // nothing to walk
    if (playAllIndex >= list.length) {
      if (repeatOn) { playAllIndex = 0; playNextInAll(); return; }
      stopCurrent();
      return;
    }
    var el = list[playAllIndex];
    try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
    playSrc(el, function () {
      if (!playAllMode) return;
      playAllIndex += 1;
      advanceTimer = setTimeout(function () {
        if (playAllMode) playNextInAll();
      }, GAP_MS);
    });
  }

  function playAll() {
    if (playAllMode) { stopCurrent(); return; }
    playAllMode = true;
    playAllIndex = 0;
    var a = playAllBtn();
    if (a) { a.classList.add('playing'); a.textContent = '■ 정지'; }
    playNextInAll();
  }

  /* ---- keyboard ----
   * Space on a focused button has to keep pressing the button, but the arrows
   * do not - the root app blocks both, so the arrows go dead as soon as you
   * click anything. Only text fields swallow the arrows here.
   */
  function typing(e) {
    var t = e.target;
    if (!t || t === document || t === document.body) return false;
    if (t.isContentEditable) return true;
    return /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '');
  }
  function pressable(e) {
    var t = e.target;
    return t && /^(BUTTON|A|AUDIO)$/.test(t.tagName || '');
  }

  /* ---- fullscreen single-sentence view ---- */

  function isFocusOpen() {
    return !!(focusDialog && focusDialog.open);
  }

  function syncFocusState() {
    if (!isFocusOpen()) return;
    var playBtn = document.getElementById('focusPlay');
    var stopBtn = document.getElementById('focusStop');
    var card = document.getElementById('focusCard');
    if (playBtn) playBtn.classList.toggle('playing', playingNow);
    if (stopBtn) {
      stopBtn.disabled = !playingNow;
      stopBtn.classList.toggle('active', playingNow);
    }
    if (card) card.classList.toggle('playing', playingNow);
  }

  function renderFocus() {
    if (!focusDialog) return;
    var list = turns();
    if (!list.length) {
      if (focusDialog.open) focusDialog.close();
      return;
    }
    if (focusIndex < 0) focusIndex = 0;
    if (focusIndex >= list.length) focusIndex = list.length - 1;

    var el = list[focusIndex];
    var isYou = el.classList.contains('you');
    var speakerEl = el.querySelector('.speaker');
    var enEl = el.querySelector('.en');
    var koEl = el.querySelector('.ko');
    var srcEl = el.querySelector('.source');

    var speakerText = speakerEl ? speakerEl.textContent.trim() : '';
    var enText = enEl ? enEl.textContent.trim() : '';
    var koText = koEl ? koEl.textContent.trim() : '';
    var srcText = srcEl ? srcEl.textContent.trim() : '';

    document.getElementById('focusCounter').textContent = (focusIndex + 1) + ' / ' + list.length;

    var card = document.getElementById('focusCard');
    card.className = 'focus-card ' + (isYou ? 'you' : 'them') + (playingNow ? ' playing' : '');

    var fSrc = document.getElementById('focusSource');
    fSrc.textContent = srcText;
    fSrc.style.display = srcText ? '' : 'none';

    var fSpk = document.getElementById('focusSpeaker');
    fSpk.textContent = speakerText;
    fSpk.className = 'focus-speaker ' + (isYou ? 'you' : 'them');

    document.getElementById('focusEn').textContent = enText;
    document.getElementById('focusKo').textContent = koText;

    var prevBtn = document.getElementById('focusPrev');
    var nextBtn = document.getElementById('focusNext');
    prevBtn.disabled = focusIndex <= 0;
    nextBtn.disabled = focusIndex >= list.length - 1;

    var gBtn = document.getElementById('focusGoogle');
    gBtn.href = 'https://www.google.com/search?q=' +
      encodeURIComponent(enText + ' 이 문장으로 영어 공부시켜줘');

    syncFocusState();
  }

  function stepFocus(delta) {
    var list = turns();
    if (!list.length) return;
    var next = focusIndex + delta;
    if (next < 0 || next >= list.length) return;
    focusIndex = next;
    renderFocus();
    if (playAllMode) {
      playAllIndex = next;
      killAudio();
      playNextInAll();
    } else {
      startTurn(list[next]);
    }
  }

  function ensureFocusDialog() {
    if (focusDialog) return focusDialog;
    var dlg = document.createElement('dialog');
    dlg.className = 'focus-dialog';
    dlg.setAttribute('aria-label', '한 문장 전체화면');
    dlg.innerHTML =
      '<div class="focus-shell">' +
      '  <div class="focus-header">' +
      '    <span class="focus-counter" id="focusCounter"></span>' +
      '    <div class="focus-toggles">' +
      '      <button type="button" class="toggle-btn" id="focusToggleEn" title="영어 표시/숨기기">A</button>' +
      '      <button type="button" class="toggle-btn" id="focusToggleKo" title="한국어 표시/숨기기">가</button>' +
      '      <button type="button" class="toggle-btn" id="focusToggleRepeat" title="반복 재생">반복</button>' +
      '    </div>' +
      '    <button type="button" class="focus-close" id="focusClose" aria-label="전체화면 닫기">✕</button>' +
      '  </div>' +
      '  <div class="focus-body">' +
      '    <div class="focus-card" id="focusCard">' +
      '      <div class="focus-source" id="focusSource"></div>' +
      '      <div class="focus-speaker" id="focusSpeaker"></div>' +
      '      <div class="focus-en en" id="focusEn"></div>' +
      '      <div class="focus-ko ko" id="focusKo"></div>' +
      '    </div>' +
      '  </div>' +
      '  <div class="focus-footer">' +
      '    <div class="focus-controls">' +
      '      <button type="button" class="focus-ctrl" id="focusPrev">◀ 이전</button>' +
      '      <button type="button" class="focus-ctrl primary" id="focusPlay" autofocus>▶ 재생</button>' +
      '      <button type="button" class="focus-ctrl stop" id="focusStop">■ 멈춤</button>' +
      '      <button type="button" class="focus-ctrl" id="focusNext">다음 ▶</button>' +
      '    </div>' +
      '    <a class="focus-google" id="focusGoogle" href="https://www.google.com" target="_blank" rel="noopener noreferrer">' +
           FOCUS_GICON + '<span>이 문장으로 영어 공부</span></a>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(dlg);
    focusDialog = dlg;

    dlg.querySelector('#focusClose').addEventListener('click', function () {
      dlg.close();
    });
    dlg.querySelector('#focusToggleEn').addEventListener('click', function () { toggleLang('en'); });
    dlg.querySelector('#focusToggleKo').addEventListener('click', function () { toggleLang('ko'); });
    dlg.querySelector('#focusToggleRepeat').addEventListener('click', function () { toggleRepeat(); });
    dlg.querySelector('#focusPrev').addEventListener('click', function () { stepFocus(-1); });
    dlg.querySelector('#focusNext').addEventListener('click', function () { stepFocus(1); });
    dlg.querySelector('#focusPlay').addEventListener('click', function () {
      var list = turns();
      var el = list[focusIndex];
      if (el) startTurn(el);
    });
    dlg.querySelector('#focusStop').addEventListener('click', function () {
      stopCurrent();
    });
    dlg.querySelector('#focusCard').addEventListener('click', function () {
      var list = turns();
      var el = list[focusIndex];
      if (!el) return;
      if (playingNow) stopCurrent();
      else startTurn(el);
    });
    dlg.addEventListener('close', function () {
      var list = turns();
      var el = list[focusIndex];
      if (el) {
        try { el.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {}
      }
    });

    return dlg;
  }

  function openFocus(startIdx) {
    var list = turns();
    if (!list.length) return;
    var dlg = ensureFocusDialog();

    if (typeof startIdx === 'number' && startIdx >= 0 && startIdx < list.length) {
      focusIndex = startIdx;
    } else if (currentTurn) {
      var idx = list.indexOf(currentTurn);
      focusIndex = idx !== -1 ? idx : 0;
    } else if (focusIndex >= list.length) {
      focusIndex = 0;
    }

    paint();
    if (!dlg.open) {
      if (dlg.showModal) dlg.showModal();
      else dlg.setAttribute('open', '');
    }
    renderFocus();
  }

  function move(delta) {
    var list = turns();
    if (!list.length) return;
    if (isFocusOpen()) {
      stepFocus(delta);
      return;
    }
    if (playAllMode) {                       // the run owns the order
      var next = playAllIndex + delta;
      if (next < 0 || next >= list.length) return;
      playAllIndex = next;
      killAudio();
      playNextInAll();
      return;
    }
    var i = currentTurn ? list.indexOf(currentTurn) : -1;
    var target = i === -1 ? 0 : i + delta;
    if (target < 0 || target >= list.length) return;
    var el = list[target];
    try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
    playTurn(el);
  }

  function spaceKey() {
    if (playAllMode || playingNow) { stopCurrent(); return; }
    var list = turns();
    var el = currentTurn || (isFocusOpen() ? list[focusIndex] : list[0]);
    if (el) startTurn(el);
  }

  function initKeyboard() {
    document.addEventListener('keydown', function (e) {
      if (e.ctrlKey || e.metaKey || e.altKey || typing(e)) return;
      switch (e.key) {
        case 'ArrowLeft': case 'ArrowUp': move(-1); break;
        case 'ArrowRight': case 'ArrowDown': move(1); break;
        case ' ': case 'Spacebar':
          if (pressable(e)) return;          // let the focused button take it
          spaceKey();
          break;
        default: return;
      }
      e.preventDefault();
    });
  }

  global.V2Player = {
    playTurn: playTurn,
    playAll: playAll,
    openFocus: openFocus,
    toggleLang: toggleLang,
    toggleRepeat: toggleRepeat,
    stopCurrent: stopCurrent,
    applyStates: applyStates,
    initKeyboard: initKeyboard
  };
})(window);
