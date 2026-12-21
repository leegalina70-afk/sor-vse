/*
 * Движок СОР: одна страница на все работы.
 *
 * Адрес страницы: index.html?work=pravo-9&v=1
 *   work — id работы (папка предмета = часть id до первого дефиса),
 *   v    — номер варианта.
 *
 * Задания приходят из content/<предмет>/<работа>-v<вариант>.json.
 * Ключа ответов здесь нет и не может быть: баллы за закрытую часть считает сервер,
 * за открытую — сервер по критериям, окончательно — учитель.
 */
(function () {
  "use strict";

  var API_URL = window.EXAM_API_URL || "";
  var NETWORK_TIMEOUT_MS = 12000;
  var CONTENT_DIR = "content";

  /* ---------- адрес: работа и вариант ---------- */

  function readQuery() {
    var params = new URLSearchParams(window.location.search);
    var work = String(params.get("work") || "").trim().toLowerCase();
    var variant = String(params.get("v") || params.get("variant") || "").trim().toLowerCase().replace(/^v/, "");
    return { work: work, variant: variant };
  }

  function isWorkId(value) {
    return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value);
  }

  function isVariant(value) {
    return /^[1-9][0-9]?$/.test(value);
  }

  /** Папка предмета — часть id работы до первого дефиса: pravo-9 → pravo. */
  function subjectOf(work) {
    var dash = work.indexOf("-");
    return dash === -1 ? work : work.slice(0, dash);
  }

  function contentPath(work, variant) {
    return CONTENT_DIR + "/" + subjectOf(work) + "/" + work + "-v" + variant + ".json";
  }

  /* ---------- состояние ---------- */

  var state = {
    work: null,            // объект meta из JSON
    tasks: [],             // задания из JSON
    variant: "",           // «1», «2» — как в адресе
    variantId: "",         // «v1», «v2» — как понимает сервер
    sessionId: null,
    deadline: 0,           // серверное время окончания, мс
    offsetMs: 0,           // серверное время минус локальное
    localStartedAt: 0,
    localDeadline: 0,
    started: false,
    finished: false,
    submitting: false,
    answers: {},
    paste: {},
    order: {},
    tabSwitches: 0,
    hiddenMs: 0,
    hiddenSince: 0,
    remainingMs: 0,
    autoSubmitPaused: false,   // после отказа по открытым ответам ждём кнопку ученика
    timerId: null,
    saveTimer: null,
    lastReceipt: null
  };

  var sessionKey = "";

  /* ---------- утилиты ---------- */

  function $(id) { return document.getElementById(id); }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function plural(n, one, few, many) {
    var mod10 = n % 10;
    var mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
    return many;
  }

  function pointsWord(n) { return plural(n, "балл", "балла", "баллов"); }

  function minutesWord(n) { return plural(n, "минута", "минуты", "минут"); }

  function numberedList(numbers) {
    var sorted = numbers.slice().sort(function (a, b) { return a - b; });
    var parts = [];
    var start = null;
    var previous = null;
    sorted.forEach(function (number) {
      if (start === null) { start = number; previous = number; return; }
      if (number === previous + 1) { previous = number; return; }
      parts.push(start === previous ? "№ " + start : "№ " + start + "–" + previous);
      start = number;
      previous = number;
    });
    if (start !== null) parts.push(start === previous ? "№ " + start : "№ " + start + "–" + previous);
    return parts.join(", ");
  }

  function showToast(message) {
    var toast = $("toast");
    toast.textContent = message;
    toast.style.display = "block";
    clearTimeout(toast._hideTimer);
    toast._hideTimer = setTimeout(function () { toast.style.display = "none"; }, 3000);
  }

  function showScreen(name) {
    var screens = {
      quiet: "quietScreen",
      fatal: "fatalScreen",
      start: "startScreen",
      loading: "loadingScreen",
      exam: "examScreen",
      result: "resultScreen"
    };
    Object.keys(screens).forEach(function (key) {
      $(screens[key]).classList.toggle("hidden", key !== name);
    });
    $("stickyHeader").style.display = name === "exam" ? "block" : "none";
  }

  /* ---------- транспорт ---------- */

  function api(payload) {
    if (!API_URL || API_URL.indexOf("PASTE_") === 0) {
      return Promise.reject({ kind: "config" });
    }
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, NETWORK_TIMEOUT_MS);
    return fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: "follow"
    }).then(function (response) {
      clearTimeout(timer);
      if (!response.ok) throw { kind: "http", status: response.status };
      return response.json();
    }).then(function (data) {
      if (data && data.serverNow) {
        state.offsetMs = Number(data.serverNow) - Date.now();
      }
      return data;
    }).catch(function (error) {
      clearTimeout(timer);
      if (error && error.kind) throw error;
      throw { kind: "network" };
    });
  }

  function errorText(response) {
    var code = response && response.code;
    switch (code) {
      case "WORK_NOT_FOUND":
        return "Ссылка на работу неверна: такой работы нет в списке учителя. Проверьте ссылку или обратитесь к учителю.";
      case "WORK_INACTIVE":
        return "Эта работа сейчас закрыта учителем. Обратитесь к учителю.";
      case "WORK_NOT_SETUP":
        return "Работа ещё не настроена учителем. Обратитесь к учителю.";
      case "WINDOW_CLOSED":
        // Текст окна приходит с сервера: «Работа откроется 20.12 в 09:00» или «Время работы истекло».
        return (response && response.message) || "Работа сейчас закрыта. Обратитесь к учителю.";
      case "ALREADY_SUBMITTED":
        return "Работа по этому варианту с этим кодом уже сдана. Повторная сдача невозможна — обратитесь к учителю.";
      case "UNKNOWN_CODE":
        return "Код не найден в списке класса. Проверьте код или обратитесь к учителю.";
      case "BAD_VARIANT":
        return "Этого варианта у работы нет. Проверьте ссылку или обратитесь к учителю.";
      case "SESSION_CLOSED":
        return "Предыдущая попытка закрыта сервером. Если вы не сдавали работу, обратитесь к учителю.";
      default:
        return "Не удалось начать работу. Проверьте интернет и попробуйте ещё раз; если не помогает — обратитесь к учителю.";
    }
  }

  function answersNoticeText(message) {
    var text = message || "Работа не принята: в открытых ответах слишком мало текста.";
    if (state.remainingMs <= 0) {
      return text + " Время работы вышло: если отправить сейчас, работа будет принята с пометкой «опоздание».";
    }
    return text;
  }

  function showSubmitNotice(text) {
    var box = $("submitNotice");
    if (!text) { box.classList.add("hidden"); box.textContent = ""; return; }
    box.textContent = text;
    box.classList.remove("hidden");
    if (box.scrollIntoView) box.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function hideSubmitNotice() { showSubmitNotice(null); }

  function showStartError(text) {
    var box = $("startError");
    if (!text) { box.classList.add("hidden"); box.textContent = ""; return; }
    box.textContent = text;
    box.classList.remove("hidden");
  }

  /* ---------- локальное состояние ---------- */

  function saveLocal() {
    if (!state.sessionId || !sessionKey) return;
    var payload = {
      sessionId: state.sessionId,
      work: state.work.id,
      variant: state.variant,
      deadline: state.deadline,
      code: $("studentCode").value.trim(),
      cls: $("studentClass").value.trim(),
      startedAt: state.localStartedAt,
      localDeadline: state.localDeadline,
      answers: state.answers,
      paste: state.paste,
      order: state.order,
      tabSwitches: state.tabSwitches,
      hiddenMs: state.hiddenMs,
      savedAt: Date.now(),
      submitted: false
    };
    try { localStorage.setItem(sessionKey, JSON.stringify(payload)); } catch (e) {}
  }

  function saveLocalDebounced() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(saveLocal, 250);
  }

  function loadLocal() {
    try {
      var raw = localStorage.getItem(sessionKey);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function clearLocal() {
    try { localStorage.removeItem(sessionKey); } catch (e) {}
  }

  function markLocalSubmitted(receipt) {
    var saved = loadLocal() || {};
    saved.submitted = true;
    saved.receipt = receipt || null;
    try { localStorage.setItem(sessionKey, JSON.stringify(saved)); } catch (e) {}
  }

  /* ---------- таймер ---------- */

  function serverNow() { return Date.now() + state.offsetMs; }

  function remainingMs() {
    // Минуты ученика (время работы от старта) и жёсткий серверный дедлайн (+2 минуты на сеть).
    var fromLocal = state.localDeadline ? state.localDeadline - Date.now() : Infinity;
    var fromServer = state.deadline ? state.deadline - serverNow() : Infinity;
    if (fromLocal === Infinity && fromServer === Infinity) return 0;
    return Math.max(0, Math.min(fromLocal, fromServer));
  }

  function formatTime(totalSeconds) {
    var sec = Math.max(0, totalSeconds);
    return String(Math.floor(sec / 60)).padStart(2, "0") + ":" + String(sec % 60).padStart(2, "0");
  }

  function updateTimerUI() {
    var seconds = Math.ceil(state.remainingMs / 1000);
    $("timerDisplay").textContent = formatTime(seconds);
    var box = $("timerBox");
    box.classList.remove("warning", "danger");
    if (seconds <= 60) box.classList.add("danger");
    else if (seconds <= 300) box.classList.add("warning");
  }

  function startTimer() {
    clearInterval(state.timerId);
    state.remainingMs = remainingMs();
    updateTimerUI();
    state.timerId = setInterval(function () {
      state.remainingMs = remainingMs();
      updateTimerUI();
      if (state.remainingMs <= 0 && !state.finished && !state.submitting && !state.autoSubmitPaused) {
        submit("timeout");
      }
    }, 500);
  }

  /* ---------- перемешивание ---------- */

  function shuffle(list) {
    var copy = list.slice();
    for (var i = copy.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = copy[i]; copy[i] = copy[j]; copy[j] = tmp;
    }
    return copy;
  }

  function shuffleIds(list) {
    return shuffle(list.map(function (item) { return item.id; }));
  }

  function makeOrder(task) {
    var order = {};
    // В задании «выбор нескольких» варианты не перемешиваются: у них есть буквы (A, B, C…),
    // по которым на них ссылается текст задания и ключ, поэтому порядок должен совпадать с бланком.
    if (task.kind === "match") {
      order.items = shuffleIds(task.items);
      order.options = shuffleIds(task.options);
      // Свой порядок вариантов для каждого пункта: иначе верные ответы
      // выстраиваются «лесенкой» и позиция подсказывает ответ.
      order.perItem = {};
      task.items.forEach(function (item) {
        order.perItem[item.id] = shuffleIds(task.options);
      });
    } else if (task.kind === "choice") {
      order.options = shuffleIds(task.options);
    }
    return order;
  }

  function isOrderValid(order, task) {
    if (!order) return false;
    var check = function (ids, list) {
      if (!Array.isArray(ids) || ids.length !== list.length) return false;
      var a = ids.slice().sort().join("|");
      var b = list.map(function (x) { return x.id; }).sort().join("|");
      return a === b;
    };
    if (task.kind === "match") {
      if (!check(order.items, task.items) || !check(order.options, task.options)) return false;
      if (!order.perItem) return false;
      return task.items.every(function (item) { return check(order.perItem[item.id], task.options); });
    }
    if (task.kind === "choice") return check(order.options, task.options);
    return true;
  }

  function ordered(list, ids) {
    var map = {};
    list.forEach(function (item) { map[item.id] = item; });
    return ids.map(function (id) { return map[id]; }).filter(Boolean);
  }

  /* ---------- шапка работы ---------- */

  function taskPoints(kind) {
    return state.tasks.filter(function (task) { return isOpen(task) === (kind === "open"); })
      .reduce(function (sum, task) { return sum + (Number(task.points) || 0); }, 0);
  }

  function isOpen(task) { return task.kind === "open"; }

  /** Сколько вариантов можно отметить в задании «выбор нескольких». */
  function multiLimit(task) {
    var count = Array.isArray(task.options) ? task.options.length : 0;
    var limit = Number(task.limit) || 1;
    return Math.max(1, Math.min(limit, count || 1));
  }

  /** Отмеченные варианты задания «выбор нескольких» — массив id. */
  function multiChosen(task) {
    var answer = state.answers[task.id];
    if (!answer || typeof answer !== "object") return [];
    return (task.options || []).filter(function (option) { return answer[option.id] === "1"; })
      .map(function (option) { return option.id; });
  }

  function taskNumbers(kind) {
    return state.tasks.filter(function (task) { return isOpen(task) === (kind === "open"); })
      .map(function (task) { return Number(task.number) || 0; });
  }

  function totalPoints() {
    return state.tasks.reduce(function (sum, task) { return sum + (Number(task.points) || 0); }, 0);
  }

  function applyWorkChrome() {
    var meta = state.work;
    var workTitle = meta.title || "СОР";
    var title = workTitle;
    // «СОР» в заголовке — как в прошлых файлах вариантов; если он уже есть в названии, не дублируем.
    if (!/^сор/i.test(title)) title = "СОР: " + title;
    var label = "Вариант " + state.variant;
    var total = Number(meta.totalPoints) || totalPoints();
    var minutes = Number(meta.durationMinutes) || 25;

    document.title = title + " (" + label + ") — СОР";
    $("examMainTitle").textContent = title;
    $("examSubtitle").textContent = [label, "Максимум " + total + " " + pointsWord(total), minutes + " " + minutesWord(minutes)]
      .filter(Boolean).join(" • ");
    $("workCaption").textContent = label + " • " + workTitle;
    $("timerDisplay").textContent = formatTime(minutes * 60);

    $("ruleTime").innerHTML = "<strong>Время выполнения:</strong> " + minutes + " " + minutesWord(minutes) +
      ". Отсчёт начинается на сервере после нажатия кнопки «Начать работу» и продолжается, даже если страница обновится.";

    var closedNumbers = taskNumbers("closed");
    var openNumbers = taskNumbers("open");
    var closed = taskPoints("closed");
    var open = taskPoints("open");

    var text = "<strong>Максимальный балл:</strong> " + total + " " + pointsWord(total) + ".";
    if (closed && open) {
      text += " Задания " + numberedList(closedNumbers) + " (" + closed + " " + pointsWord(closed) +
        ") проверяются автоматически на сервере, задания " + numberedList(openNumbers) + " (" + open + " " +
        pointsWord(open) + ") проверяет учитель по критериям.";
    } else if (closed) {
      text += " Все задания проверяются автоматически на сервере.";
    } else if (open) {
      text += " Задания " + numberedList(openNumbers) + " проверяет учитель по критериям.";
    }
    $("rulePoints").innerHTML = text;
  }

  /* ---------- отрисовка заданий ---------- */

  function renderTasks() {
    var root = $("tasksRoot");
    root.innerHTML = "";
    state.tasks.forEach(function (task) {
      var card = el("div", "card");

      var header = el("div", "task-header");
      header.appendChild(el("h2", null, "Вопрос " + task.number + ". " + task.title));
      header.appendChild(el("span", "points-badge", task.points + " " + pointsWord(Number(task.points) || 0)));
      card.appendChild(header);

      if (task.kind === "match") renderMatch(card, task);
      else if (task.kind === "choice") renderChoice(card, task);
      else if (task.kind === "multi") renderMulti(card, task);
      else renderOpen(card, task);

      root.appendChild(card);
    });
  }

  function renderMatch(card, task) {
    if (task.intro) card.appendChild(el("p", "task-intro", task.intro));
    var items = ordered(task.items, state.order[task.id].items);
    var perItem = state.order[task.id].perItem || {};

    items.forEach(function (item, index) {
      var block = el("div", "period-block");
      block.appendChild(el("div", "period-title", (index + 1) + ") " + item.prompt));

      var list = el("div", "option-list row-options");
      var options = ordered(task.options, perItem[item.id] || state.order[task.id].options);
      options.forEach(function (option) {
        var button = el("button", "option-card");
        button.type = "button";
        button.setAttribute("aria-pressed", "false");

        var radio = el("span", "option-radio");
        radio.setAttribute("aria-hidden", "true");
        button.appendChild(radio);
        button.appendChild(el("span", "option-text", option.text));

        var selected = state.answers[task.id][item.id] === option.id;
        if (selected) {
          button.classList.add("selected");
          button.setAttribute("aria-pressed", "true");
        }

        button.addEventListener("click", function () {
          state.answers[task.id][item.id] = option.id;
          Array.prototype.forEach.call(list.querySelectorAll(".option-card"), function (node) {
            node.classList.remove("selected");
            node.setAttribute("aria-pressed", "false");
          });
          button.classList.add("selected");
          button.setAttribute("aria-pressed", "true");
          updateCompletionStatus();
          saveLocalDebounced();
        });

        list.appendChild(button);
      });

      block.appendChild(list);
      card.appendChild(block);
    });
  }

  function renderChoice(card, task) {
    if (task.prompt) card.appendChild(el("p", "task-intro", task.prompt));
    var options = ordered(task.options, state.order[task.id].options);
    var list = el("div", "option-list");

    options.forEach(function (option) {
      var button = el("button", "option-card");
      button.type = "button";
      button.setAttribute("aria-pressed", "false");

      var radio = el("span", "option-radio");
      radio.setAttribute("aria-hidden", "true");
      button.appendChild(radio);
      button.appendChild(el("span", "option-text", option.text));

      if (state.answers[task.id] === option.id) {
        button.classList.add("selected");
        button.setAttribute("aria-pressed", "true");
      }

      button.addEventListener("click", function () {
        state.answers[task.id] = option.id;
        Array.prototype.forEach.call(list.querySelectorAll(".option-card"), function (node) {
          node.classList.remove("selected");
          node.setAttribute("aria-pressed", "false");
        });
        button.classList.add("selected");
        button.setAttribute("aria-pressed", "true");
        updateCompletionStatus();
        saveLocalDebounced();
      });

      list.appendChild(button);
    });

    card.appendChild(list);
  }

  /**
   * «Выбор нескольких»: в задании с лимитом (limit) ученик отмечает нужное число вариантов.
   * Больше лимита отметить нельзя — свободные варианты блокируются.
   * Ответ уходит объектом { id варианта: "1" }, ровно как пары в соответствии.
   */
  function renderMulti(card, task) {
    if (task.prompt) card.appendChild(el("p", "task-intro", task.prompt));

    var options = Array.isArray(task.options) ? task.options : [];
    var limit = multiLimit(task);
    var words = plural(limit, "вариант", "варианта", "вариантов");
    var list = el("div", "option-list");
    var rows = [];

    var footer = el("div", "textarea-footer");
    var hint = el("span", null, "");
    var counter = el("span", null, "");

    function drawCheck(box, on) {
      box.style.borderColor = on ? "var(--primary)" : "#94a3b8";
      box.style.backgroundColor = on ? "var(--primary)" : "#ffffff";
      box.textContent = on ? "✓" : "";
    }

    function refresh() {
      var chosen = multiChosen(task);
      var full = chosen.length >= limit;
      rows.forEach(function (row) {
        var on = chosen.indexOf(row.id) !== -1;
        var blocked = full && !on;
        row.button.classList.toggle("selected", on);
        row.button.setAttribute("aria-pressed", on ? "true" : "false");
        row.button.disabled = blocked;
        row.button.style.opacity = blocked ? "0.45" : "1";
        row.button.style.cursor = blocked ? "not-allowed" : "pointer";
        row.button.title = blocked ? "Сначала снимите отметку: отметить можно не больше " + limit + " " + words + "." : "";
        drawCheck(row.box, on);
      });
      counter.textContent = "Выбрано " + chosen.length + " из " + limit;
      hint.textContent = full ? "Больше " + limit + " " + words + " отметить нельзя: снимите отметку, чтобы выбрать другое." : "";
    }

    options.forEach(function (option) {
      var button = el("button", "option-card");
      button.type = "button";
      button.setAttribute("aria-pressed", "false");

      var box = el("span", "option-check");
      box.setAttribute("aria-hidden", "true");
      box.style.width = "18px";
      box.style.height = "18px";
      box.style.flex = "0 0 18px";
      box.style.borderRadius = "5px";
      box.style.borderWidth = "2px";
      box.style.borderStyle = "solid";
      box.style.boxSizing = "border-box";
      box.style.display = "flex";
      box.style.alignItems = "center";
      box.style.justifyContent = "center";
      box.style.color = "#ffffff";
      box.style.fontSize = "12px";
      box.style.lineHeight = "1";
      box.style.fontWeight = "700";

      button.appendChild(box);
      button.appendChild(el("span", "option-text", option.text));

      button.addEventListener("click", function () {
        var chosen = multiChosen(task);
        if (chosen.indexOf(option.id) !== -1) {
          delete state.answers[task.id][option.id];
        } else {
          if (chosen.length >= limit) {
            showToast("Можно отметить не больше " + limit + " " + words);
            return;
          }
          state.answers[task.id][option.id] = "1";
        }
        refresh();
        updateCompletionStatus();
        saveLocalDebounced();
      });

      rows.push({ button: button, box: box, id: option.id });
      list.appendChild(button);
    });

    footer.appendChild(hint);
    footer.appendChild(counter);
    card.appendChild(list);
    card.appendChild(footer);
    refresh();
  }

  function renderOpen(card, task) {
    var limit = Number(task.limit) || 400;
    if (task.caseText) card.appendChild(el("div", "thesis-box", task.caseText));
    if (task.question) card.appendChild(el("p", "task-intro", task.question));
    if (task.note) card.appendChild(el("p", "hint", task.note));

    var textarea = el("textarea");
    textarea.id = "answer_" + task.id;
    textarea.setAttribute("maxlength", String(limit));
    textarea.setAttribute("autocomplete", "off");
    textarea.setAttribute("autocorrect", "off");
    textarea.setAttribute("spellcheck", "true");
    textarea.setAttribute("placeholder", "Пишите здесь. Короткими фразами по пунктам.");
    textarea.setAttribute("aria-label", "Ответ на вопрос " + task.number);
    textarea.value = state.answers[task.id] || "";

    var footer = el("div", "textarea-footer");
    footer.appendChild(el("span", null, "Оптимально " + Math.floor(limit * 0.75) + "–" + limit + " знаков"));
    var counter = el("span", null, textarea.value.length + " / " + limit);
    footer.appendChild(counter);

    textarea.addEventListener("input", function () {
      state.answers[task.id] = textarea.value;
      counter.textContent = textarea.value.length + " / " + limit;
      updateCompletionStatus();
      saveLocalDebounced();
    });

    textarea.addEventListener("paste", function () { registerPaste(task); });
    textarea.addEventListener("drop", function () { registerPaste(task); });

    card.appendChild(textarea);
    card.appendChild(footer);
  }

  function registerPaste(task) {
    state.paste[task.id] = (state.paste[task.id] || 0) + 1;
    showToast("Вставка зафиксирована и будет видна учителю");
    saveLocalDebounced();
  }

  function updateCompletionStatus() {
    var incomplete = [];
    state.tasks.forEach(function (task) {
      if (task.kind === "match") {
        var full = task.items.every(function (item) { return !!state.answers[task.id][item.id]; });
        if (!full) incomplete.push("№" + task.number);
      } else if (task.kind === "choice") {
        if (!state.answers[task.id]) incomplete.push("№" + task.number);
      } else if (task.kind === "multi") {
        if (multiChosen(task).length < multiLimit(task)) incomplete.push("№" + task.number);
      } else if ((state.answers[task.id] || "").trim().length < 15) {
        incomplete.push("№" + task.number);
      }
    });

    var statusEl = $("completionStatus");
    if (!incomplete.length) {
      statusEl.innerHTML = '<strong style="color:var(--success);">Все задания заполнены.</strong> Можно перепроверить ответы или завершить работу.';
    } else {
      statusEl.textContent = "Не заполнены полностью: " + incomplete.join(", ") + ". Вы можете вернуться к ним до завершения работы.";
    }
  }

  /* ---------- старт ---------- */

  var codeInput;
  var classInput;
  var startBtn;

  function validateStartInputs() {
    var value = codeInput.value.trim();
    var hasSpace = /\s/.test(value);
    $("codeError").style.display = hasSpace ? "block" : "none";
    startBtn.disabled = !(value.length >= 2 && !hasSpace && classInput.value.trim().length >= 1);
  }

  function setButtonBusy(button, busy, label) {
    button.disabled = busy;
    button.textContent = label;
  }

  function resetAnswers() {
    state.answers = {};
    state.paste = {};
    state.tasks.forEach(function (task) {
      if (task.kind === "match") {
        state.answers[task.id] = {};
        task.items.forEach(function (item) { state.answers[task.id][item.id] = null; });
      } else if (task.kind === "choice") {
        state.answers[task.id] = null;
      } else if (task.kind === "multi") {
        state.answers[task.id] = {};
      } else {
        state.answers[task.id] = "";
        state.paste[task.id] = 0;
      }
    });
  }

  function beginSession(options) {
    state.sessionId = options.sessionId;
    state.deadline = Number(options.deadline);
    state.localStartedAt = options.localStartedAt || Date.now();
    state.localDeadline = Math.min(
      state.deadline,
      options.localDeadline || (state.localStartedAt + (Number(state.work.durationMinutes) || 25) * 60000)
    );
    state.remainingMs = remainingMs();
    state.started = true;
    state.finished = false;

    if (options.order) {
      state.order = options.order;
    } else {
      state.order = {};
      state.tasks.forEach(function (task) { state.order[task.id] = makeOrder(task); });
    }

    if (options.answers) state.answers = sanitizeAnswers(options.answers);
    if (options.paste) state.paste = options.paste;
    if (typeof options.tabSwitches === "number") state.tabSwitches = options.tabSwitches;
    if (typeof options.hiddenMs === "number") state.hiddenMs = options.hiddenMs;

    $("headerStudentInfo").innerHTML = "Код: <strong>" + escapeHtml(codeInput.value.trim()) + "</strong> • " + escapeHtml(classInput.value.trim());

    renderTasks();
    updateCompletionStatus();
    showScreen("exam");
    window.scrollTo({ top: 0, behavior: "auto" });
    startTimer();
    saveLocal();
  }

  function sanitizeAnswers(saved) {
    // Черновик из localStorage мог остаться от прошлой версии файла заданий.
    var clean = {};
    state.tasks.forEach(function (task) {
      var value = saved ? saved[task.id] : null;
      if (task.kind === "match") {
        clean[task.id] = {};
        task.items.forEach(function (item) {
          clean[task.id][item.id] = value && typeof value === "object" ? (value[item.id] || null) : null;
        });
      } else if (task.kind === "choice") {
        clean[task.id] = typeof value === "string" ? value : null;
      } else if (task.kind === "multi") {
        // Черновик мог быть сохранён, когда лимит был другим: оставляем не больше limit отметок.
        clean[task.id] = {};
        var multiCap = multiLimit(task);
        var taken = 0;
        (task.options || []).forEach(function (option) {
          if (taken >= multiCap) return;
          if (value && typeof value === "object" && value[option.id] === "1") {
            clean[task.id][option.id] = "1";
            taken += 1;
          }
        });
      } else {
        clean[task.id] = typeof value === "string" ? value : "";
      }
    });
    return clean;
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  function onStartClick() {
    var code = codeInput.value.trim();
    var cls = classInput.value.trim();
    if (!code || /\s/.test(code) || !cls) return;

    showStartError(null);
    setButtonBusy(startBtn, true, "Подключаемся…");

    api({
      action: "start",
      work: state.work.id,
      variant: state.variantId,
      code: code,
      cls: cls
    }).then(function (response) {
      if (!response || response.status !== "ok" || !response.sessionId) {
        showStartError(errorText(response));
        return;
      }
      beginSession({
        sessionId: response.sessionId,
        deadline: Number(response.deadline),
        order: null
      });
    }).catch(function (error) {
      if (error.kind === "config") {
        showStartError("В файле не указан адрес сервера. Обратитесь к учителю.");
      } else {
        showStartError("Нет связи с сервером. Проверьте интернет и нажмите «Начать работу» ещё раз.");
      }
    }).finally(function () {
      setButtonBusy(startBtn, false, "Начать работу");
    });
  }

  /* ---------- уход со страницы ---------- */

  function onVisibilityChange() {
    if (!state.started || state.finished) return;
    if (document.hidden) {
      state.tabSwitches += 1;
      state.hiddenSince = Date.now();
      saveLocal();
    } else if (state.hiddenSince) {
      state.hiddenMs += Date.now() - state.hiddenSince;
      state.hiddenSince = 0;
      saveLocal();
    }
  }

  /* ---------- сдача ---------- */

  function collectPayload() {
    var open = {};
    state.tasks.forEach(function (task) {
      if (task.kind === "open") open[task.id] = state.answers[task.id] || "";
    });
    return {
      action: "submit",
      sessionId: state.sessionId,
      work: state.work.id,
      variant: state.variantId,
      answers: state.answers,
      open: open,
      paste: state.paste,
      tabSwitches: state.tabSwitches,
      hiddenMs: state.hiddenMs + (state.hiddenSince ? Date.now() - state.hiddenSince : 0),
      spentMs: state.localStartedAt ? Math.max(0, Date.now() - state.localStartedAt) : 0
    };
  }

  function showResult(kind, receipt, text) {
    var banner = $("resultBanner");
    var title = $("resultStatusTitle");
    var desc = $("resultStatusDesc");
    var extra = $("resultExtra");
    var fallback = $("fallbackBlock");

    fallback.classList.add("hidden");
    banner.className = "result-banner";

    if (kind === "ok") {
      title.textContent = "Работа принята и записана в ведомость";
      desc.textContent = "Ответы переданы учителю. Баллы за открытые задания выставит учитель после проверки; итог будет в ведомости.";
      extra.textContent = "";
    } else if (kind === "late") {
      banner.className = "result-banner error";
      title.textContent = "Работа принята, но сдана после отведённого времени";
      desc.textContent = "Ответы переданы учителю. В ведомости будет пометка «опоздание».";
      extra.textContent = "";
    } else if (kind === "already") {
      banner.className = "result-banner pending";
      title.textContent = "Эта работа уже сдана";
      desc.textContent = "Повторная отправка невозможна. Если это ошибка, обратитесь к учителю.";
      extra.textContent = "";
    } else if (kind === "rejected") {
      // Сервер отказал не по ответам: работа закрыта, сессия потеряна, ключ убран.
      banner.className = "result-banner error";
      title.textContent = "Работа не принята сервером";
      desc.textContent = (text || "Сервер не принял работу.") + " Обратитесь к учителю — ответы остались на этом устройстве.";
      extra.textContent = "";
    } else if (kind === "network") {
      banner.className = "result-banner error";
      title.textContent = "Не удалось отправить автоматически";
      desc.textContent = "Проверьте интернет и нажмите «Повторить отправку». Ответы сохранены на этом устройстве.";
      extra.textContent = "";
      fallback.classList.remove("hidden");
    }

    if (receipt && receipt.submittedAt && (kind === "ok" || kind === "late")) {
      extra.textContent = "Время сдачи: " + receipt.submittedAt + ".";
    }

    showScreen("result");
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function submit(reason) {
    if (state.finished || state.submitting) return;
    state.submitting = true;
    hideSubmitNotice();
    clearInterval(state.timerId);
    $("submitBtn").disabled = true;

    showScreen("result");
    $("resultBanner").className = "result-banner pending";
    $("resultStatusTitle").textContent = "Отправляем работу учителю…";
    $("resultStatusDesc").textContent = "Пожалуйста, не закрывайте страницу пару секунд.";
    $("resultExtra").textContent = "";
    $("fallbackBlock").classList.add("hidden");

    saveLocal();

    api(collectPayload()).then(function (response) {
      if (response && response.status === "ok") {
        state.finished = true;
        state.lastReceipt = response.receipt || null;
        markLocalSubmitted(response.receipt || null);
        showResult(response.receipt && response.receipt.status === "опоздание" ? "late" : "ok", response.receipt);
        return;
      }
      if (response && response.code === "ANSWERS_TOO_SHORT") {
        // Работа не принята: сервер сам сказал, в каком номере сколько слов и знаков не хватает.
        state.submitting = false;
        state.finished = false;
        state.autoSubmitPaused = state.remainingMs <= 0;
        $("submitBtn").disabled = false;
        showScreen("exam");
        showSubmitNotice(answersNoticeText(response.message));
        startTimer();
        return;
      }
      if (response && response.code === "ALREADY_SUBMITTED") {
        state.finished = true;
        markLocalSubmitted(null);
        showResult("already");
        return;
      }
      state.submitting = false;
      state.finished = true;
      $("submitBtn").disabled = false;
      if (response && response.code) {
        showResult("rejected", null, response.message || errorText(response));
        return;
      }
      markLocalSubmitted(null);
      showResult("network");
    }).catch(function () {
      state.submitting = false;
      $("submitBtn").disabled = false;
      showResult("network");
    });
  }

  /* ---------- резервный файл: только сырые ответы ---------- */

  function buildRawReport() {
    var label = "Вариант " + state.variant;
    var lines = [];
    lines.push("ОТВЕТЫ СОР (без проверки) — " + state.work.title + ", " + label);
    lines.push("Код: " + codeInput.value.trim() + " | Класс: " + classInput.value.trim());
    lines.push("Сдача: " + new Date().toLocaleString("ru-RU"));
    lines.push("------------------------------------------------------------");

    state.tasks.forEach(function (task) {
      lines.push("");
      lines.push("ВОПРОС " + task.number + ": " + task.title);
      if (task.kind === "match") {
        var optionsById = {};
        task.options.forEach(function (option) { optionsById[option.id] = option.text; });
        task.items.forEach(function (item, index) {
          var chosen = state.answers[task.id][item.id];
          lines.push("  " + (index + 1) + ") " + item.prompt);
          lines.push("     выбор: " + (chosen ? optionsById[chosen] : "нет ответа"));
        });
      } else if (task.kind === "choice") {
        var selected = state.answers[task.id];
        var found = task.options.filter(function (option) { return option.id === selected; })[0];
        lines.push("  выбор: " + (found ? found.text : "нет ответа"));
      } else if (task.kind === "multi") {
        var chosenIds = multiChosen(task);
        var chosenTexts = (task.options || []).filter(function (option) {
          return chosenIds.indexOf(option.id) !== -1;
        }).map(function (option) { return option.text; });
        lines.push("  отмечено (" + chosenIds.length + " из " + multiLimit(task) + "): " +
          (chosenTexts.length ? chosenTexts.join(" | ") : "нет ответа"));
      } else {
        var text = (state.answers[task.id] || "").trim();
        lines.push("  " + (text || "(ответ не дан)"));
      }
    });

    lines.push("");
    lines.push("------------------------------------------------------------");
    lines.push("Баллы не выставлялись. Результат — в ведомости учителя.");
    return lines.join("\n");
  }

  function downloadReport() {
    var blob = new Blob([buildRawReport()], { type: "text/plain;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    var safeCode = codeInput.value.trim().replace(/[^a-zA-Zа-яА-Я0-9_-]/g, "_") || "without-code";
    link.href = url;
    link.download = "SOR_" + state.work.id + "_" + state.variantId + "_" + safeCode + ".txt";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showToast("Файл с ответами сохранён");
  }

  /* ---------- восстановление ---------- */

  function restoreSession(saved) {
    codeInput.value = saved.code || "";
    classInput.value = saved.cls || "";
    validateStartInputs();

    var orders = {};
    state.tasks.forEach(function (task) {
      var candidate = saved.order && saved.order[task.id];
      orders[task.id] = isOrderValid(candidate, task) ? candidate : makeOrder(task);
    });

    beginSession({
      sessionId: saved.sessionId,
      deadline: Number(saved.deadline),
      order: orders,
      answers: saved.answers || null,
      paste: saved.paste || null,
      tabSwitches: saved.tabSwitches || 0,
      hiddenMs: saved.hiddenMs || 0,
      localStartedAt: saved.startedAt || 0,
      localDeadline: saved.localDeadline || 0
    });

    showToast("Работа восстановлена. Таймер продолжается.");
  }

  function showLoadingError(text) {
    var box = $("loadingError");
    box.textContent = text;
    box.classList.remove("hidden");
    $("resumeRetryBtn").classList.remove("hidden");
  }

  function boot() {
    var saved = loadLocal();
    if (!saved || !saved.sessionId || saved.work !== state.work.id || saved.variant !== state.variant) {
      showScreen("start");
      return;
    }
    if (saved.submitted) {
      showResult("already");
      return;
    }

    showScreen("loading");
    $("loadingError").classList.add("hidden");
    $("resumeRetryBtn").classList.add("hidden");

    api({ action: "resume", sessionId: saved.sessionId }).then(function (response) {
      if (response && response.status === "ok") {
        saved.deadline = Number(response.deadline);
        restoreSession(saved);
        return;
      }
      if (response && response.code === "ALREADY_SUBMITTED") {
        markLocalSubmitted(null);
        showResult("already");
        return;
      }
      if (response && response.code === "SESSION_CLOSED") {
        clearLocal();
        showScreen("start");
        showStartError("Предыдущая попытка закрыта сервером. Если вы не сдавали работу, обратитесь к учителю.");
        return;
      }
      showLoadingError("Сервер не ответил. Попробуйте ещё раз.");
    }).catch(function (error) {
      if (error.kind === "config") {
        showLoadingError("В файле не указан адрес сервера. Обратитесь к учителю.");
      } else {
        showLoadingError("Нет связи с сервером. Ответы и дедлайн сохранены — нажмите «Продолжить», когда появится интернет.");
      }
    });
  }

  /* ---------- загрузка работы ---------- */

  function fatal(title, text) {
    $("fatalTitle").textContent = title;
    $("fatalText").textContent = text;
    showScreen("fatal");
  }

  function checkWork(meta, tasks, expectedId) {
    if (!meta || !Array.isArray(tasks) || !tasks.length) return "В файле работы нет заданий.";
    if (meta.id && String(meta.id).toLowerCase() !== expectedId) {
      return "Файл работы не совпадает со ссылкой.";
    }
    var seen = {};
    for (var i = 0; i < tasks.length; i++) {
      var task = tasks[i];
      if (!task || !task.id || !task.number) return "В файле работы не хватает номера или id задания.";
      if (seen[task.id]) return "В файле работы повторяется id задания.";
      seen[task.id] = true;
      if (!task.title) return "У задания " + task.number + " нет названия.";
      if (!(Number(task.points) > 0)) return "У задания " + task.number + " не указаны баллы.";
      if (task.kind === "match") {
        if (!Array.isArray(task.items) || !task.items.length) return "В задании " + task.number + " нет пунктов.";
        if (!Array.isArray(task.options) || !task.options.length) return "В задании " + task.number + " нет вариантов.";
      } else if (task.kind === "choice") {
        if (!Array.isArray(task.options) || !task.options.length) return "В задании " + task.number + " нет вариантов.";
      } else if (task.kind === "multi") {
        if (!Array.isArray(task.options) || !task.options.length) return "В задании " + task.number + " нет вариантов.";
        var multiSeen = {};
        for (var j = 0; j < task.options.length; j++) {
          var option = task.options[j];
          if (!option || !option.id) return "В задании " + task.number + " у варианта нет id.";
          if (multiSeen[option.id]) return "В задании " + task.number + " повторяется id варианта.";
          multiSeen[option.id] = true;
        }
        var wanted = Number(task.limit);
        if (!(wanted >= 1) || wanted > task.options.length) {
          return "У задания " + task.number + " неверно указан лимит выбора.";
        }
      } else if (task.kind === "open") {
        if (!task.question) return "У задания " + task.number + " нет вопроса.";
      } else {
        return "Задание " + task.number + " неизвестного типа: " + task.kind + ".";
      }
    }
    return null;
  }

  function loadWork() {
    var query = readQuery();
    if (!query.work && !query.variant) {
      showScreen("quiet");
      return;
    }
    if (!query.work || !query.variant) {
      fatal("Ссылка неполная",
        "В ссылке нет " + (query.work ? "номера варианта (v=1 или v=2)" : "названия работы (work=…)") +
        ". Попросите у учителя ссылку целиком.");
      return;
    }
    if (!isWorkId(query.work) || !isVariant(query.variant)) {
      fatal("Работа не найдена", "Ссылка неполная или с ошибкой. Попросите у учителя ссылку ещё раз.");
      return;
    }

    state.variant = query.variant;
    state.variantId = "v" + query.variant;
    sessionKey = "sor_" + query.work + "_v" + query.variant;

    var url = contentPath(query.work, query.variant) + "?t=" + Date.now();
    fetch(url, { cache: "no-store" }).then(function (response) {
      if (!response.ok) throw { kind: "missing" };
      return response.json();
    }).then(function (doc) {
      var meta = doc && doc.meta ? doc.meta : null;
      var tasks = doc && Array.isArray(doc.tasks) ? doc.tasks : [];
      var problem = checkWork(meta, tasks, query.work);
      if (problem) {
        fatal("Работа не загрузилась", problem + " Обратитесь к учителю.");
        return;
      }
      state.work = meta;
      state.work.id = String(meta.id || query.work).toLowerCase();
      state.tasks = tasks;

      // Задания идут по номеру: так порядок в файле не влияет на вид работы.
      state.tasks.sort(function (a, b) { return Number(a.number) - Number(b.number); });

      applyWorkChrome();
      resetAnswers();

      codeInput = $("studentCode");
      classInput = $("studentClass");
      startBtn = $("startBtn");
      codeInput.addEventListener("input", validateStartInputs);
      classInput.addEventListener("input", validateStartInputs);
      startBtn.addEventListener("click", onStartClick);
      $("submitBtn").addEventListener("click", function () { submit("manual"); });
      $("retrySendBtn").addEventListener("click", function () {
        state.finished = false;
        state.submitting = false;
        submit("retry");
      });
      $("downloadTxtBtn").addEventListener("click", downloadReport);
      $("resumeRetryBtn").addEventListener("click", boot);
      $("loadingResetBtn").addEventListener("click", function () {
        clearLocal();
        showScreen("start");
        showStartError("Черновик удалён. Новую попытку можно начать, только если работа ещё не сдана.");
      });
      document.addEventListener("visibilitychange", onVisibilityChange);

      boot();
    }).catch(function (error) {
      // Ошибка видна только в консоли браузера: ученику она ничего не говорит.
      console.error("Работа не загрузилась:", error);
      if (window.location.protocol === "file:") {
        fatal("Страница открыта с диска",
          "Так задания не загрузить: страницу нужно открыть по ссылке, которую дал учитель.");
        return;
      }
      fatal("Работа не найдена",
        "По этой ссылке нет файла работы. Проверьте ссылку или попросите у учителя.");
    });
  }

  loadWork();
})();
