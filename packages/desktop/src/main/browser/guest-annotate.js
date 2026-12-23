// packages/desktop/src/main/browser/guest-annotate.js
// Слой меток — адаптация Orca `src/shared/browser-annotation-viewport-bridge.ts` (stablyai/orca b1cd858, MIT).
// Copyright (c) 2026 Lovecast Inc.; полный текст лицензии — в NOTICE в корне репозитория.
//
// Скрипт аннотаций (спека браузера 4.7). Main ставит его вслед за `guest-dom.js` одной строкой в изолированный мир 1001
// (annotate.ts) — тот же мир, что у guest-pick.js: страница не видит его переменных и не может ни поставить метку за
// человека, ни снять её. DOM общий: всё, что скрипт отдаёт, — данные страницы, main их проверяет
// (annotate.ts#validateAnnotationPick).
//
// Метки живут дольше одного вызова: первый запуск кладёт в мир объект `globalThis.__parleyAnnotate`, следующие берут
// его. Значение строки — промис одной метки: клик — метка на элементе, протяжка больше 4 px — рамка области, клик по
// номеру готовой метки — её правка, Esc — null и режим выключен.
//
// В документе фрейма (мир `parley-mark`, page-fns.ts#MARK_INSTALL_FN) перехват ставят со сроком: `pick(until)`,
// `hold(until)`, `renew(until)`. Связь main с таким миром может пропасть, поэтому срок сверяется на каждом событии, без
// таймеров: вышел — событие идёт странице, перехватчики сняты, ждавший получает `{ kind: 'expired' }`. Вызовы без срока
// (главный кадр, мир участника) не истекают.
//
// Слой меток — как у Orca: хост `position: fixed` с `pointer-events: none` и закрытым shadow-корнем (страница меток не
// видит и стилями их не задевает), положение пересчитывается раз в кадр (requestAnimationFrame) на прокрутке любого
// контейнера (capture) и на ресайзе, метки за краем вьюпорта спрятаны. Отличия от Orca:
// - метка на элементе стоит по живому getBoundingClientRect() своего элемента (по ключу), а не по прямоугольнику
//   документа, снятому при создании: так она идёт и за элементом во вложенном прокручиваемом контейнере; рамка
//   области — в координатах документа (спека 4.7);
// - мир 1001, без токена и без console.debug: инспектор пишет все console.* страницы в журнал Console человека;
// - стили узлов — style.cssText на каждом узле, а не <style> в shadow-корне: страница с CSP без 'unsafe-inline' в style-src
//   режет <style>, но не CSSOM (номера остались бы без стиля, а нарушение легло бы в Console человека);
// - на beforeunload слой не снимается: мир умирает вместе с документом, а скачивание и отменённый переход документ не
//   меняют — метки должны остаться;
// - у цели есть рамка (у элемента сплошная, у области пунктир), номер — кружок с центром в её левом верхнем углу, прижатый
//   внутрь вьюпорта (у цели вплотную к краю иначе слой обрезал бы его); скрытый display:none элемент — пропавший;
// - под курсором, как у Select, — рамка элемента, который получит метку по клику (с лёгкой заливкой, чтобы не спутать
//   с поставленной меткой). Ухода курсора с <webview> гость не видит — Chromium не шлёт ему ни mouseout, ни mouseleave
//   (проба Electron 44): рамку снимает main вызовом unhover(), увидев мышь у окна Parley (annotate.ts). У страницы
//   сервиса окна-хозяина нет и main ухода не видит, зато зеркало шлёт движение в точку вне кадра, и страница получает
//   mouseleave у <html>: на ней уход приходит событием (onLeave), как и вызов unhover — снимает рамку.
//
// Мир приглашённого участника (G50a) помечен `globalThis.__parleyGuest` — main кладёт его перед этим файлом. Перехватчиков
// ввода там нет: миры слушают один window, и `stopImmediatePropagation` одного глушил бы другой, а клики участника и
// владельца одинаково isTrusted. Main зовёт по долям вьюпорта `hover` и `at`; цвет номеров свой, номер — у правого
// верхнего угла цели, чтобы не накрыть номер владельца на том же элементе.
(() => {
  if (globalThis.__parleyAnnotate === undefined) {
    // Помощники DOM — guest-dom.js в той же строке перед этим файлом (задача 2).
    const dom = globalThis.__parleyDom;
    const guest = globalThis.__parleyGuest;
    // HTML метки — CONTEXT_LIMITS.annotationHtml (1 КБ, спека 4.7): в пачке до 20 меток. main проверяет его заново.
    const MAX_HTML = 1024;
    const MAX_UNDER = 3;
    const DRAG_PX = 4;
    const BADGE_PX = 24;
    const COLOR = guest ? guest.color : '#f59e0b';
    // Ключевые стили метки (спека 4.7): короче, чем у Select.
    const STYLE_KEYS = ['display', 'position', 'width', 'height', 'margin', 'padding', 'color', 'background-color', 'font-size', 'font-weight'];
    // mousedown и mouseup ведут жест сами; остальное гасится, чтобы клик не сработал на странице.
    const BLOCKED = ['click', 'pointerdown', 'pointerup', 'dblclick', 'auxclick', 'contextmenu'];
    // Эти два страница не получает, но отменять их нельзя: pointerdown с preventDefault отменяет и последующие mousedown,
    // mousemove и mouseup (совместимые события мыши, Pointer Events), а жест ведут именно они — метка не ставилась бы.
    const HIDDEN_ONLY = ['pointerdown', 'pointerup'];
    // Стили узлов слоя кладутся на каждый узел через style.cssText (CSSOM), а не <style> в shadow-корне: страница с CSP, где
    // в style-src нет 'unsafe-inline', режет <style> и setAttribute('style'), но не CSSOM. Иначе номера остались бы без
    // стиля, а нарушение CSP легло бы в Console человека (инспектор пишет туда все console.* и нарушения страницы).
    const OUTLINE_CSS = `position:absolute;left:0;top:0;box-sizing:border-box;border:2px solid ${COLOR};border-radius:2px;will-change:transform;`;
    // Рамка области — пунктиром; идёт после OUTLINE_CSS: border-style после border, иначе сокращённая запись его перекрыла бы.
    const REGION_CSS = 'border-style:dashed;';
    const BADGE_CSS =
      `position:absolute;left:0;top:0;box-sizing:border-box;width:${BADGE_PX}px;height:${BADGE_PX}px;display:flex;` +
      `align-items:center;justify-content:center;border-radius:9999px;border:1px solid rgba(255,255,255,0.95);background:${COLOR};` +
      'color:#fff;font:600 11px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;box-shadow:0 10px 24px rgba(0,0,0,.18);' +
      'will-change:transform;user-select:none;';

    // Рамка протяжки — пока человек тянет; вне слоя, чтобы рисоваться без кадра.
    const box = document.createElement('div');
    box.style.cssText = `position:fixed;display:none;box-sizing:border-box;border:2px dashed ${COLOR};z-index:2147483647;pointer-events:none;`;
    // Подсветка под курсором — тоже вне слоя: слой вынут, пока меток нет. Под слоем меток (z-index ниже хоста): заливка
    // большого элемента не ложится на номера соседних меток.
    const hover = document.createElement('div');
    hover.style.cssText =
      `position:fixed;display:none;left:0;top:0;box-sizing:border-box;border:2px solid ${COLOR};border-radius:2px;` +
      `background:${guest ? `${COLOR}14` : 'rgba(245,158,11,0.08)'};z-index:2147483645;pointer-events:none;`;

    const targets = new Map(); // ключ → { el } у элемента или { rect } у рамки (координаты документа)
    const nodes = new Map(); // ключ → { outline, badge } в shadow-корне
    let host = null;
    let root = null;
    let pins = []; // [{ n, key }] — по лотку окна (sync)
    let provisional = null; // новая метка до ответа окна
    // Участник присылает свои метки после смены документа: случайное начало не даёт старому ключу назвать новую цель.
    let seq = guest ? Math.floor(Math.random() * 900000) : 0;
    let armed = false;
    let lease = Infinity; // срок взвода, время Date.now()
    // Граница жеста, только у документа со сроком: seen — после взвода было нажатие (без него отпускание и клик — от жеста,
    // начатого до взвода, они идут странице), held — перехваченный жест не отпущен: его срок не прерывает.
    let seen = false;
    let held = false;
    let pending = null;
    let down = null;
    let dragging = false;
    let hoverAt = null; // последняя точка курсора человека над страницей
    let leftAt = -Infinity; // когда main сказал, что курсор ушёл со страницы (unhover), — время performance.now()
    let frame = 0;

    /** Хост слоя: `position: fixed` на весь вьюпорт, закрытый shadow-корень (Orca ensureOverlay). */
    function ensureLayer() {
      if (host === null) {
        host = document.createElement('div');
        host.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none;contain:layout style paint;overflow:hidden;';
        root = host.attachShadow({ mode: 'closed' });
      }
      // Страница могла вынуть хост из DOM (перерисовала body) — вернуть.
      const parent = document.body || document.documentElement;
      if (!host.isConnected && parent) parent.appendChild(host);
    }

    /**
     * Прямоугольник цели во вьюпорте: элемент — живой, рамка — из координат документа. Элемента больше нет в DOM или он
     * скрыт (display:none: вкладка, v-show, свёрнутый блок) — null: у скрытого узла коробок нет, а getBoundingClientRect
     * даёт нули в (0, 0), и метка торчала бы в углу вьюпорта.
     */
    function viewRect(key) {
      const target = targets.get(key);
      if (target === undefined) return null;
      if (target.rect !== undefined) {
        return { x: target.rect.x - window.scrollX, y: target.rect.y - window.scrollY, width: target.rect.width, height: target.rect.height };
      }
      if (!target.el.isConnected || target.el.getClientRects().length === 0) return null;
      const r = target.el.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    }

    /** Цель хотя бы краем во вьюпорте: иначе метка спрятана (Orca positionMarkers). */
    function inView(rect) {
      return rect !== null && rect.x + rect.width >= 0 && rect.y + rect.height >= 0 && rect.x <= window.innerWidth && rect.y <= window.innerHeight;
    }

    /**
     * Левый верхний угол кружка: центр на левом верхнем углу цели, но кружок целиком во вьюпорте. У цели вплотную к краю
     * (шапка, боковая панель, main, body) слой с overflow:hidden обрезал бы его, и номера не было бы видно ни на странице,
     * ни на снимке для агента. Клик по номеру (hitPin) считается по тому же месту.
     */
    function badgeAt(rect) {
      return {
        x: Math.max(0, Math.min(rect.x + (guest ? rect.width : 0) - BADGE_PX / 2, window.innerWidth - BADGE_PX)),
        y: Math.max(0, Math.min(rect.y - BADGE_PX / 2, window.innerHeight - BADGE_PX)),
      };
    }

    function shown() {
      return provisional === null ? pins : [...pins, provisional];
    }

    /** Положение меток по живым прямоугольникам; без элемента и за краем вьюпорта — спрятаны (Orca positionMarkers). */
    function positionMarkers() {
      for (const pin of shown()) {
        const node = nodes.get(pin.key);
        if (node === undefined) continue;
        const rect = viewRect(pin.key);
        const visible = inView(rect);
        node.outline.style.display = visible ? 'block' : 'none';
        node.badge.style.display = visible ? 'flex' : 'none';
        if (!visible) continue;
        node.outline.style.width = `${rect.width}px`;
        node.outline.style.height = `${rect.height}px`;
        node.outline.style.transform = `translate3d(${rect.x}px,${rect.y}px,0)`;
        const at = badgeAt(rect);
        node.badge.style.transform = `translate3d(${at.x}px,${at.y}px,0)`;
      }
    }

    /** Узлы меток по списку: новые созданы, лишние убраны, номера обновлены; меток нет — хост вынут (Orca updateMarkers). */
    function updateMarkers() {
      const list = shown();
      if (list.length === 0) {
        for (const node of nodes.values()) {
          node.outline.remove();
          node.badge.remove();
        }
        nodes.clear();
        if (host !== null) host.remove();
        return;
      }
      ensureLayer();
      const live = new Set();
      for (const pin of list) {
        live.add(pin.key);
        let node = nodes.get(pin.key);
        if (node === undefined) {
          // Классы — имена узлов (тесты, отладка), стилей за ними нет: весь вид лежит на самом узле.
          const region = targets.get(pin.key).rect !== undefined;
          const outline = document.createElement('div');
          outline.className = region ? 'outline region' : 'outline';
          outline.style.cssText = region ? OUTLINE_CSS + REGION_CSS : OUTLINE_CSS;
          const badge = document.createElement('span');
          badge.className = 'badge';
          badge.style.cssText = BADGE_CSS;
          root.append(outline, badge);
          node = { outline, badge };
          nodes.set(pin.key, node);
        }
        node.badge.textContent = String(pin.n);
        node.badge.dataset.pin = String(pin.n);
      }
      for (const [key, node] of nodes) {
        if (live.has(key)) continue;
        node.outline.remove();
        node.badge.remove();
        nodes.delete(key);
      }
      positionMarkers();
    }

    /** Прокрутка любого контейнера и ресайз: положение — раз в кадр (Orca requestUpdate). */
    function requestUpdate() {
      if (frame !== 0 || nodes.size === 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        positionMarkers();
      });
    }

    function own(el) {
      return el === host || el === box || el === hover;
    }

    function viewport() {
      return { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio };
    }

    function anchor(x, y) {
      return { fx: x / window.innerWidth, fy: y / window.innerHeight };
    }

    function settle(value) {
      const resolve = pending;
      pending = null;
      if (resolve !== null) resolve(value);
    }

    /** Новая цель: ключ в мире скрипта и временный номер, пока окно не перерисует метки по лотку (sync). */
    function remember(target) {
      seq += 1;
      const key = `a${seq}`;
      targets.set(key, target);
      provisional = { n: pins.length + 1, key };
      updateMarkers();
      return key;
    }

    /** Номер готовой метки под точкой: кружок BADGE_PX там, где он нарисован (badgeAt); спрятанная метка не кликается. */
    function hitPin(x, y) {
      for (const pin of pins) {
        const rect = viewRect(pin.key);
        if (!inView(rect)) continue;
        const at = badgeAt(rect);
        if (x >= at.x && x <= at.x + BADGE_PX && y >= at.y && y <= at.y + BADGE_PX) return pin.n;
      }
      return null;
    }

    /**
     * Рамка под курсором: элемент, который получит метку по клику. Её нет, пока метка у окна (открыт редактор — клик
     * ничего не ставит), во время жеста (там рамка протяжки) и над номером готовой метки (клик — правка).
     */
    function showHover() {
      const el =
        hoverAt === null || (pending === null && !guest) || down !== null || hitPin(hoverAt.x, hoverAt.y) !== null
          ? null
          : document.elementFromPoint(hoverAt.x, hoverAt.y);
      if (!el || own(el)) {
        hover.style.display = 'none';
        return;
      }
      const r = el.getBoundingClientRect();
      if (!hover.isConnected) document.documentElement.appendChild(hover);
      hover.style.display = 'block';
      hover.style.left = `${r.left}px`;
      hover.style.top = `${r.top}px`;
      hover.style.width = `${r.width}px`;
      hover.style.height = `${r.height}px`;
    }

    function hideHover() {
      hoverAt = null;
      hover.style.display = 'none';
    }

    function pinElement(x, y) {
      const el = document.elementFromPoint(x, y);
      if (!el || own(el)) return null;
      const key = remember({ el });
      return {
        kind: 'element',
        key,
        selector: dom.selectorOf(el),
        text: dom.textOf(el),
        html: dom.htmlOf(el, MAX_HTML),
        styles: dom.stylesOf(el, STYLE_KEYS),
        point: { x, y },
        // Прокрутка документа: main ищет узел по точке документа (DOM.getNodeForLocation, спайк 0.4).
        scroll: { x: window.scrollX, y: window.scrollY },
        anchor: anchor(x, y),
        viewport: viewport(),
      };
    }

    function pinRegion(x0, y0, x1, y1) {
      const left = Math.min(x0, x1);
      const top = Math.min(y0, y1);
      const width = Math.abs(x1 - x0);
      const height = Math.abs(y1 - y0);
      const elements = [];
      for (const el of document.elementsFromPoint(left + width / 2, top + height / 2)) {
        if (elements.length >= MAX_UNDER) break;
        if (own(el) || el === document.documentElement || el === document.body) continue;
        elements.push({ selector: dom.selectorOf(el), text: dom.textOf(el) });
      }
      const rect = { x: left + window.scrollX, y: top + window.scrollY, width, height };
      const key = remember({ rect });
      return { kind: 'region', key, rect, elements, anchor: anchor(left, top), viewport: viewport() };
    }

    function block(event) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    /**
     * true — событие не трогать: создано страницей (метки ставит только человек), срок взвода вышел (перехватчики
     * снимаются здесь же) или это конец жеста, начатого до взвода.
     */
    function passes(event) {
      if (!event.isTrusted) return true;
      if (lease === Infinity) return false;
      const { type } = event;
      // Клик мышью (detail > 0) — конец уже решённого жеста, срок его не делит; detail 0 — клавиатура.
      const clicked = (type === 'click' || type === 'auxclick' || type === 'dblclick') && event.detail > 0;
      // Новый жест: отпускание прежнего могло не прийти.
      if (type === 'pointerdown') held = false;
      if (!held && !clicked && Date.now() >= lease) {
        settle({ kind: 'expired' });
        provisional = null;
        updateMarkers();
        disarm();
        return true;
      }
      if (type === 'pointerdown' || type === 'mousedown') {
        seen = true;
        held = true;
      }
      if (type === 'mouseup') held = false;
      return !seen && (clicked || type === 'pointerup' || type === 'mouseup');
    }

    function onBlocked(event) {
      if (passes(event)) return;
      if (HIDDEN_ONLY.includes(event.type)) event.stopImmediatePropagation();
      else block(event);
    }

    function onDown(event) {
      if (passes(event)) return;
      block(event);
      if (event.button !== 0) return;
      down = { x: event.clientX, y: event.clientY };
      dragging = false;
      hover.style.display = 'none';
    }

    function onMove(event) {
      if (passes(event)) return;
      if (down === null) {
        // Движение старше ухода курсора: ввод гостя выровнен по кадру и может прийти позже вызова unhover — рамка ожила
        // бы у края и осталась висеть.
        if (event.timeStamp <= leftAt) return;
        hoverAt = { x: event.clientX, y: event.clientY };
        showHover();
        return;
      }
      if (!dragging && Math.hypot(event.clientX - down.x, event.clientY - down.y) <= DRAG_PX) return;
      dragging = true;
      if (!box.isConnected) document.documentElement.appendChild(box);
      box.style.display = 'block';
      box.style.left = `${Math.min(down.x, event.clientX)}px`;
      box.style.top = `${Math.min(down.y, event.clientY)}px`;
      box.style.width = `${Math.abs(event.clientX - down.x)}px`;
      box.style.height = `${Math.abs(event.clientY - down.y)}px`;
    }

    function onUp(event) {
      if (passes(event)) return;
      block(event);
      if (event.button !== 0 || down === null) return;
      const start = down;
      const region = dragging || Math.hypot(event.clientX - start.x, event.clientY - start.y) > DRAG_PX;
      down = null;
      dragging = false;
      box.style.display = 'none';
      // Режим включён, а метка уже отдана окну (открыт редактор): жест гасится и ничего не ставит.
      if (pending === null) return;
      if (region) {
        settle(pinRegion(start.x, start.y, event.clientX, event.clientY));
        return;
      }
      const n = hitPin(event.clientX, event.clientY);
      if (n !== null) {
        settle({ kind: 'edit', n });
        return;
      }
      const pick = pinElement(event.clientX, event.clientY);
      if (pick !== null) settle(pick);
    }

    /**
     * Курсор ушёл с кадра страницы сервиса: mouseleave у <html> от человека (зеркало шлёт движение вне кадра). Внутренние
     * элементы и события страницы пропускаются; при зажатой кнопке (идёт жест) событие жест не ломает.
     */
    function onLeave(event) {
      if (passes(event) || event.target !== document.documentElement || down !== null) return;
      leftAt = event.timeStamp;
      hideHover();
    }

    /** Курсор вошёл на элемент фрейма: клик там достанется документу фрейма, рамке здесь не место. */
    function onOver(event) {
      if (passes(event)) return;
      const tag = event.target.tagName;
      if (tag === 'IFRAME' || tag === 'FRAME') hideHover();
    }

    /** Прокрутка под неподвижным курсором: под ним уже другое место страницы. */
    function onScroll(event) {
      // Недоверенная прокрутка тоже двигает страницу — рамку она пересчитывает, а срок на ней не сверяется.
      if (event.isTrusted && passes(event)) return;
      if (hoverAt !== null) showHover();
    }

    function onKey(event) {
      if (passes(event) || event.key !== 'Escape') return;
      block(event);
      settle(null);
      disarm();
    }

    function arm(until) {
      lease = until ?? Infinity;
      if (armed) return;
      armed = true;
      seen = false;
      held = false;
      for (const type of BLOCKED) window.addEventListener(type, onBlocked, true);
      window.addEventListener('mousedown', onDown, true);
      window.addEventListener('mousemove', onMove, true);
      window.addEventListener('mouseup', onUp, true);
      window.addEventListener('mouseover', onOver, true);
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('keydown', onKey, true);
      document.documentElement.addEventListener('mouseleave', onLeave, true);
    }

    function disarm() {
      if (!armed) return;
      armed = false;
      for (const type of BLOCKED) window.removeEventListener(type, onBlocked, true);
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onUp, true);
      window.removeEventListener('mouseover', onOver, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKey, true);
      document.documentElement.removeEventListener('mouseleave', onLeave, true);
      down = null;
      dragging = false;
      box.style.display = 'none';
      hideHover();
    }

    // Метки идут за элементами: прокрутка любого контейнера (capture) и ресайз — пересчёт в следующем кадре.
    window.addEventListener('scroll', requestUpdate, true);
    window.addEventListener('resize', requestUpdate);
    // Без arm() за прокруткой под подсветкой участника следит этот слушатель: он ничего не гасит.
    if (guest) window.addEventListener('scroll', onScroll, true);

    globalThis.__parleyAnnotate = {
      pick(until) {
        settle(null);
        // Вызов дошёл позже своего срока: ничего не взводить.
        if (Date.now() >= (until ?? Infinity)) return Promise.resolve({ kind: 'expired' });
        arm(until);
        // Курсор с прошлого ожидания мог уйти в окно (редактор, лоток), а слежки main тогда не было: старой точке не верить.
        hideHover();
        return new Promise((resolve) => {
          pending = resolve;
        });
      },
      // Метку ждёт другой документ или открыт редактор: жесты гасятся и ничего не ставят.
      hold(until) {
        settle(null);
        provisional = null;
        updateMarkers();
        this.unhover();
        if (Date.now() < (until ?? Infinity)) arm(until);
      },
      // Прошедшее время не продлевает и не взводит.
      renew(until) {
        if (armed && until > Date.now()) lease = until;
      },
      // Элемент метки: main берёт его ссылкой и читает роль, имя и React.
      target(key) {
        return targets.get(key)?.el ?? null;
      },
      cancel() {
        settle(null);
        disarm();
      },
      sync(list) {
        pins = list.filter((pin) => targets.has(pin.key));
        provisional = null;
        updateMarkers();
        return list.map((pin) => {
          const rect = viewRect(pin.key);
          if (rect === null) return { n: pin.n, rect: null };
          return {
            n: pin.n,
            rect: { x: rect.x / window.innerWidth, y: rect.y / window.innerHeight, width: rect.width / window.innerWidth, height: rect.height / window.innerHeight },
          };
        });
      },
      count() {
        return pins.filter((pin) => viewRect(pin.key) !== null).length;
      },
      armed() {
        return armed;
      },
      waiting() {
        return pending !== null;
      },
      // Курсор ушёл со страницы на окно Parley (редактор, лоток, чат), или main снимает страницу с номерами для чата:
      // рамке не висеть и не попасть на снимок. Вернётся с первым движением курсора после этого.
      unhover() {
        leftAt = performance.now();
        hideHover();
      },
      // Входы мира участника: координаты — доли вьюпорта из кадра, разбор жеста — тот же, что у onUp.
      hover(fx, fy) {
        hoverAt = { x: fx * window.innerWidth, y: fy * window.innerHeight };
        showHover();
      },
      at(fx0, fy0, fx1, fy1) {
        const x0 = fx0 * window.innerWidth;
        const y0 = fy0 * window.innerHeight;
        const x1 = fx1 * window.innerWidth;
        const y1 = fy1 * window.innerHeight;
        hideHover();
        if (Math.hypot(x1 - x0, y1 - y0) > DRAG_PX) return pinRegion(x0, y0, x1, y1);
        const n = hitPin(x1, y1);
        return n !== null ? { kind: 'edit', n } : pinElement(x1, y1);
      },
    };
  }
  // pick() ставит перехватчики — в мире участника его не зовут.
  return globalThis.__parleyGuest ? null : globalThis.__parleyAnnotate.pick();
})();
