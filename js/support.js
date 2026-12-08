// Support form: validates, sends the report to the Kladd support Worker, which files
// a GitHub issue, and shows the result inline. Shared by the English and Norwegian
// pages; the text comes from the page's <script type="application/json" id="support-strings">.
(function () {
  "use strict";

  var form = document.getElementById("support-form");
  var stringsElement = document.getElementById("support-strings");
  if (!form || !stringsElement || !window.fetch) return;

  var strings = {};
  try {
    strings = JSON.parse(stringsElement.textContent);
  } catch (error) {
    return; // Keep the form hidden; the no-script note is the fallback.
  }

  function t(key, values) {
    var text = strings[key] || strings["error.unknown"] || "";
    if (values) {
      Object.keys(values).forEach(function (name) {
        text = text.replace("{" + name + "}", String(values[name]));
      });
    }
    return text;
  }

  var endpoint = form.getAttribute("data-endpoint");
  // Kluss's support page: the report is marked with the app, and the title gets a prefix
  // so the issue is recognisable even where the Worker doesn't know the `app` field.
  var app = form.getAttribute("data-app") === "kluss" ? "kluss" : undefined;
  var titlePrefix = form.getAttribute("data-title-prefix") || "";
  var lang = form.getAttribute("data-lang") === "nb" ? "nb" : "en";
  var status = document.getElementById("form-status");
  var button = form.querySelector('button[type="submit"]');
  var sending = false;

  form.hidden = false;

  function showStatus(message, kind) {
    status.className = "status is-" + kind;
    status.textContent = "";
    var paragraph = document.createElement("p");
    paragraph.textContent = message;
    status.appendChild(paragraph);
  }

  function clearStatus() {
    status.className = "status";
    status.textContent = "";
  }

  function markInvalid(field, message) {
    field.setAttribute("aria-invalid", "true");
    field.focus();
    showStatus(message, "error");
  }

  function clearInvalid() {
    var fields = form.querySelectorAll('[aria-invalid="true"]');
    for (var i = 0; i < fields.length; i++) fields[i].removeAttribute("aria-invalid");
  }

  function value(name) {
    var field = form.elements[name];
    if (!field) return "";
    return String(field.value || "").trim();
  }

  function optional(name) {
    var text = value(name);
    return text === "" ? undefined : text;
  }

  function withPrefix(title) {
    if (!titlePrefix || title === "" || title.indexOf(titlePrefix) === 0) return title;
    return titlePrefix + title;
  }

  function checkedKind() {
    var checked = form.querySelector('input[name="kind"]:checked');
    return checked ? checked.value : "bug";
  }

  function turnstileToken() {
    var field = form.querySelector('[name="cf-turnstile-response"]');
    return field ? String(field.value || "") : "";
  }

  function resetTurnstile() {
    // Tokens can be used once, so every attempt needs a fresh one.
    if (window.turnstile && typeof window.turnstile.reset === "function") {
      try {
        window.turnstile.reset(form.querySelector(".cf-turnstile"));
      } catch (error) {
        /* The widget may not have rendered; nothing to reset. */
      }
    }
  }

  function setSending(isSending) {
    sending = isSending;
    button.disabled = isSending;
    button.textContent = isSending ? t("sending") : t("send");
    form.setAttribute("aria-busy", isSending ? "true" : "false");
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (sending) return;

    clearInvalid();
    clearStatus();

    var payload = {
      kind: checkedKind(),
      title: withPrefix(value("title")),
      description: value("description"),
      platform: value("platform") || "other",
      osVersion: optional("osVersion"),
      appVersion: optional("appVersion"),
      email: optional("email"),
      lang: lang,
      app: app,
      website: form.elements.website ? form.elements.website.value : "",
      turnstileToken: turnstileToken()
    };

    if (value("title").length < 3) {
      markInvalid(form.elements.title, t("missingTitle"));
      return;
    }
    if (payload.description.length < 10) {
      markInvalid(form.elements.description, t("missingDescription"));
      return;
    }
    if (payload.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)) {
      markInvalid(form.elements.email, t("invalidEmail"));
      return;
    }
    if (!payload.turnstileToken) {
      showStatus(t("turnstileMissing"), "error");
      return;
    }

    setSending(true);

    fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      credentials: "omit",
      referrerPolicy: "strict-origin"
    })
      .then(function (response) {
        return response.json().then(
          function (body) { return { response: response, body: body }; },
          function () { return { response: response, body: null }; }
        );
      })
      .then(function (result) {
        var body = result.body;
        if (result.response.ok && body && body.ok) {
          form.reset();
          showStatus(body.number ? t("success", { number: body.number }) : t("successNoNumber"), "success");
          return;
        }
        var code = body && typeof body.error === "string" ? body.error : "unknown";
        var key = "error." + code;
        showStatus(strings[key] ? t(key) : t("error.unknown"), "error");
      })
      .catch(function () {
        showStatus(t("error.network"), "error");
      })
      .then(function () {
        setSending(false);
        resetTurnstile();
      });
  });
})();
