// Simple settings saver for the toolbar popup. This view lets the user provide their
// OpenAI API key and preferred model, nothing fancy.
const form = document.getElementById("settings");
const apiKeyInput = document.getElementById("api-key");
const modelSelect = document.getElementById("model");
const status = document.getElementById("status");
const saveButton = document.getElementById("save");
const toggleKeyButton = document.getElementById("toggle-key");
const openOverlayButton = document.getElementById("open-app");
const extensionToggleButton = document.getElementById("extension-toggle");
const contextLimitInput = document.getElementById("context-limit");
const contextLimitHint = document.getElementById("context-limit-hint");
const advancedToggle = document.getElementById("advanced-toggle");
const advancedContent = document.getElementById("advanced-content");
const popupMain = document.querySelector(".popup__main");
let popupShikiHighlighterPromise = null;
const SHIKI_THEMES = {
  dark: "github-dark-default",
  light: "github-light-default"
};
const SHIKI_LANGS = [
  "python",
  "javascript",
  "typescript",
  "java",
  "cpp",
  "c",
  "csharp",
  "go",
  "rust",
  "ruby",
  "php",
  "kotlin",
  "swift",
  "scala",
  "json",
  "yaml",
  "bash",
  "powershell",
  "html",
  "css",
  "markdown"
];
const DEFAULT_MODEL = "gpt-5";
const DEFAULT_CONTEXT_LIMIT = 20000;
const MIN_CONTEXT_LIMIT = 2000;
const MAX_CONTEXT_LIMIT = 100000;
const ADVANCED_STATE_KEY = "lensel-popup-advanced-expanded";
const waitForGlobal = (name) =>
  new Promise((resolve) => {
    const check = () => {
      const value = window?.[name];
      if (value) {
        resolve(value);
      } else {
        setTimeout(check, 30);
      }
    };
    check();
  });

const KATEX_RENDER_OPTIONS = {
  delimiters: [
    { left: "$$", right: "$$", display: true },
    { left: "\[", right: "\]", display: true },
    { left: "$", right: "$", display: false },
    { left: "\(", right: "\)", display: false }
  ],
  throwOnError: false,
  macros: {
    "\text": "\mathrm"
  },
  ignoredTags: ["script", "style", "textarea", "pre", "code"],
  ignoredClasses: ["no-katex"],
  errorCallback: (error, node) => {
  }
};

const ensurePopupShikiHighlighter = () => {
  if (!popupShikiHighlighterPromise) {
    popupShikiHighlighterPromise = import(chrome.runtime.getURL("assets/vendor/shiki/bundle-full.mjs"))
      .then(({ getHighlighter }) => getHighlighter({
        themes: Object.values(SHIKI_THEMES),
        langs: SHIKI_LANGS
      }))
      .catch((error) => {
        console.error("Lensel popup failed to load Shiki", error);
        return null;
      });
  }
  return popupShikiHighlighterPromise;
};

const applyCodeHighlight = (root = document.body) => {
  if (!root) {
    return;
  }
  const unprocessedBlocks = Array.from(root.querySelectorAll("pre code"));
  const processedBlocks = Array.from(root.querySelectorAll('pre[data-shiki="true"]'));
  if (unprocessedBlocks.length === 0 && processedBlocks.length === 0) {
    return;
  }

  ensurePopupShikiHighlighter().then(async (highlighter) => {
    if (!highlighter) {
      return;
    }
    const mode = document.body.dataset.theme === "dark" ? "dark" : "light";
    const theme = SHIKI_THEMES[mode] || SHIKI_THEMES.dark;

    const renderBlock = (source, lang) => {
      let targetLang = lang;
      if (!SHIKI_LANGS.includes(targetLang)) {
        targetLang = "markdown";
      }
      let html;
      try {
        html = highlighter.codeToHtml(source, { lang: targetLang, theme });
      } catch (error) {
        console.warn(`Lensel popup fallback to markdown for language: ${targetLang}`, error);
        targetLang = "markdown";
        html = highlighter.codeToHtml(source, { lang: targetLang, theme });
      }
      const wrapper = document.createElement("div");
      wrapper.innerHTML = html.trim();
      const shikiPre = wrapper.querySelector("pre");
      if (!shikiPre) {
        return null;
      }
      shikiPre.dataset.shiki = "true";
      shikiPre.dataset.source = source;
      shikiPre.dataset.lang = targetLang;
      shikiPre.classList.add("lensel-code-block");
      shikiPre.style.borderRadius = "14px";
      shikiPre.style.padding = "16px 18px";
      shikiPre.style.margin = "0 0 14px";
      shikiPre.style.overflowX = "auto";
      shikiPre.style.fontFamily = '"JetBrains Mono", "Fira Code", "SFMono-Regular", Menlo, Consolas, monospace';
      shikiPre.style.fontSize = "13px";
      shikiPre.style.lineHeight = "1.6";
      return shikiPre;
    };

    for (const pre of processedBlocks) {
      const source = pre.dataset.source || pre.textContent || "";
      const lang = (pre.dataset.lang || "markdown").toLowerCase();
      if (!highlighter.getLoadedLanguages?.().includes(lang)) {
        try {
          await highlighter.loadLanguage?.(lang);
        } catch (error) {
        }
      }
      const updated = renderBlock(source, lang);
      if (updated) {
        pre.replaceWith(updated);
      }
    }

    for (const codeEl of unprocessedBlocks) {
      const parentPre = codeEl.parentElement;
      if (!parentPre) {
        continue;
      }
      const classMatch = codeEl.className.match(/language-([\w+-]+)/i);
      const dataLang = codeEl.getAttribute("data-lang");
      const lang = (dataLang || (classMatch ? classMatch[1] : "markdown")).toLowerCase();
      if (!highlighter.getLoadedLanguages?.().includes(lang)) {
        try {
          await highlighter.loadLanguage?.(lang);
        } catch (error) {
        }
      }
      const source = codeEl.textContent;
      const rendered = renderBlock(source, lang);
      if (rendered) {
        parentPre.replaceWith(rendered);
      }
    }
  });
};
const applyMathTypesetting = (root = document.body) => {
  if (!root) {
    return;
  }
  waitForGlobal("renderMathInElement")
    .then((renderer) => {
      const candidates = Array.from(root.querySelectorAll("p, li, blockquote, span, div"));
      const uniqueRoots = candidates.filter((node, index, list) => !list.some((other, otherIndex) => otherIndex < index && other.contains(node)));
      uniqueRoots.forEach((node) => {
        const sanitized = node.innerHTML.replaceAll("\uFF5C", "|");
        if (sanitized !== node.innerHTML) {
          node.innerHTML = sanitized;
        }
        try {
          renderer(node, KATEX_RENDER_OPTIONS);
        } catch (error) {
          console.error("Lensel popup failed to typeset math", error);
        }
      });
    })
    .finally(() => {
      applyCodeHighlight(root);
    });
};


const resolveSystemTheme = () => (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

const updateToggleLabel = (mode) => {
  const toggle = document.getElementById("theme-toggle");
  if (!toggle) {
    return;
  }
  toggle.setAttribute("aria-label", mode === "dark" ? "Switch to light mode" : "Switch to dark mode");
};

const setThemeIconState = (mode) => {
  const toggle = document.getElementById('theme-toggle');
  if (!toggle) {
    return;
  }
  const moon = toggle.querySelector('[data-icon="moon"]');
  const sun = toggle.querySelector('[data-icon="sun"]');
  if (moon && sun) {
    if (mode === 'dark') {
      moon.setAttribute('hidden', '');
      sun.removeAttribute('hidden');
    } else {
      sun.setAttribute('hidden', '');
      moon.removeAttribute('hidden');
    }
  }
};

const updateExtensionToggleUI = (enabled) => {
  if (!extensionToggleButton) {
    return;
  }
  const isEnabled = enabled !== false;
  extensionToggleButton.dataset.enabled = isEnabled ? "true" : "false";
  extensionToggleButton.setAttribute("aria-pressed", isEnabled ? "true" : "false");
  extensionToggleButton.setAttribute("aria-label", isEnabled ? "Disable Lensel" : "Enable Lensel");
  if (openOverlayButton) {
    openOverlayButton.disabled = !isEnabled;
    if (isEnabled) {
      openOverlayButton.removeAttribute("aria-disabled");
    } else {
      openOverlayButton.setAttribute("aria-disabled", "true");
    }
  }
};

const formatWordEstimate = (characters) => {
  const words = Math.max(1, Math.round(characters / 6));
  const formatted = Intl.NumberFormat().format(words);
  return `≈ ${formatted} words${characters === DEFAULT_CONTEXT_LIMIT ? " (default)" : ""}`;
};

const updateContextLimitUI = (limit) => {
  if (!contextLimitInput) {
    return;
  }
  const constrained = Math.min(Math.max(limit, MIN_CONTEXT_LIMIT), MAX_CONTEXT_LIMIT);
  contextLimitInput.value = constrained;
  if (contextLimitHint) {
    contextLimitHint.textContent = formatWordEstimate(constrained);
    applyMathTypesetting(contextLimitHint);
  }
};

const normalizeContextLimit = (value) => {
  const numeric = Number.parseInt(value, 10);
  if (Number.isNaN(numeric)) {
    return DEFAULT_CONTEXT_LIMIT;
  }
  return Math.min(Math.max(numeric, MIN_CONTEXT_LIMIT), MAX_CONTEXT_LIMIT);
};

const setAdvancedExpanded = (expanded, persist = false) => {
  if (!advancedToggle || !advancedContent) {
    return;
  }
  advancedToggle.setAttribute("aria-expanded", expanded ? "true" : "false");
  if (expanded) {
    advancedContent.removeAttribute("hidden");
  } else {
    advancedContent.setAttribute("hidden", "");
  }
  if (popupMain) {
    popupMain.classList.toggle("popup__main--scrollable", expanded);
  }
  if (persist) {
    try {
      localStorage.setItem(ADVANCED_STATE_KEY, expanded ? "true" : "false");
    } catch (error) {
      // Ignore storage failures; visibility is cosmetic.
    }
  }
  if (expanded) {
    applyMathTypesetting(advancedContent);
  }
};

const getStoredAdvancedExpanded = () => {
  try {
    const value = localStorage.getItem(ADVANCED_STATE_KEY);
    if (value === "true") {
      return true;
    }
    if (value === "false") {
      return false;
    }
  } catch (error) {
    // Ignore and fall through to default.
  }
  return null;
};


const applyTheme = (mode) => {
  const target = mode || resolveSystemTheme();
  document.body.dataset.theme = target;
  updateToggleLabel(target);
  setThemeIconState(target);
  applyCodeHighlight(document.body);
};

const attachThemeListener = () => {
  const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
  if (mediaQuery.addEventListener) {
    mediaQuery.addEventListener("change", () => {
      if (!localStorage.getItem("lensel-popup-theme")) {
        applyTheme();
      }
    });
  }
};

const initTheme = () => {
  const storedTheme = localStorage.getItem("lensel-popup-theme");
  if (storedTheme) {
    chrome.storage.local.set({ lenselTheme: storedTheme }).catch(() => { });
  } else {
    chrome.storage.local.remove("lenselTheme").catch(() => { });
  }
  applyTheme(storedTheme);
  setThemeIconState(storedTheme || resolveSystemTheme());
};

const setupThemeToggle = () => {
  const toggle = document.getElementById("theme-toggle");
  if (!toggle) {
    return;
  }

  setThemeIconState(document.body.dataset.theme === 'dark' ? 'dark' : 'light');

  toggle.addEventListener("click", () => {
    const current = document.body.dataset.theme === "dark" ? "dark" : "light";
    const next = current === "dark" ? "light" : "dark";
    localStorage.setItem("lensel-popup-theme", next);
    chrome.storage.local.set({ lenselTheme: next }).catch(() => { });
    applyTheme(next);
  });
};
const showStatus = (message, tone = "info") => {
  // Flash a quick status line below the form to let the user know what's happening.
  status.hidden = false;
  status.textContent = message;
  status.style.color = tone === "error" ? "#dc2626" : "#2563eb";
  applyMathTypesetting(status);
  clearTimeout(showStatus.timerId);
  showStatus.timerId = setTimeout(() => {
    status.hidden = true;
  }, 2400);
};

const loadSettings = async () => {
  // Pre-fill the form with whatever was previously stored.
  const stored = await chrome.storage.local.get(["lenselConfig", "lenselEnabled", "lenselContextLimit"]);
  const config = stored.lenselConfig ?? {};

  apiKeyInput.value = config.apiKey ?? "";
  const currentModel = config.model ?? DEFAULT_MODEL;
  const modelOption = Array.from(modelSelect.options).find((option) => option.value === currentModel);
  modelSelect.value = modelOption ? currentModel : DEFAULT_MODEL;
  updateExtensionToggleUI(stored.lenselEnabled !== false);
  const storedLimit = stored.lenselContextLimit ?? DEFAULT_CONTEXT_LIMIT;
  updateContextLimitUI(storedLimit);
  const storedAdvancedPref = getStoredAdvancedExpanded();
  const shouldExpandAdvanced = storedAdvancedPref ?? (storedLimit !== DEFAULT_CONTEXT_LIMIT);
  setAdvancedExpanded(shouldExpandAdvanced, false);
  applyMathTypesetting(document.body);
};


const toggleKeyVisibility = () => {
  const isHidden = apiKeyInput.type === "password";
  apiKeyInput.type = isHidden ? "text" : "password";
  toggleKeyButton.textContent = isHidden ? "Hide" : "Show";
  apiKeyInput.focus();
};

toggleKeyButton?.addEventListener("click", toggleKeyVisibility);

openOverlayButton?.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "lensel/open-overlay" });
  window.close();
});

extensionToggleButton?.addEventListener("click", async () => {
  const currentEnabled = extensionToggleButton.dataset.enabled !== "false";
  const next = !currentEnabled;
  extensionToggleButton.disabled = true;
  try {
    await chrome.storage.local.set({ lenselEnabled: next });
    updateExtensionToggleUI(next);
    showStatus(next ? "Lensel is active." : "Lensel is paused.");

    // Notify all tabs directly to ensure immediate update
    try {
      const tabs = await chrome.tabs.query({});
      tabs.forEach((tab) => {
        chrome.tabs.sendMessage(tab.id, {
          type: "lensel/toggle-enabled",
          enabled: next
        }).catch(() => {
          // Ignore errors for tabs without content script
        });
      });
    } catch (error) {
      console.warn("Could not notify tabs of toggle change", error);
    }
  } catch (error) {
    console.error("Lensel popup failed to toggle extension", error);
    showStatus("Could not update Lensel state.", "error");
  } finally {
    extensionToggleButton.disabled = false;
  }
});

contextLimitInput?.addEventListener("input", () => {
  if (!contextLimitHint) {
    return;
  }
  const preview = normalizeContextLimit(contextLimitInput.value);
  contextLimitHint.textContent = formatWordEstimate(preview);
});

contextLimitInput?.addEventListener("change", async () => {
  const normalized = normalizeContextLimit(contextLimitInput.value);
  updateContextLimitUI(normalized);
  try {
    await chrome.storage.local.set({ lenselContextLimit: normalized });
    showStatus(`Lensel will read the first ${Intl.NumberFormat().format(normalized)} characters.`);
  } catch (error) {
    console.error("Lensel popup failed to update context limit", error);
    showStatus("Could not update context limit.", "error");
  }
});

advancedToggle?.addEventListener("click", () => {
  const currentlyExpanded = advancedToggle.getAttribute("aria-expanded") === "true";
  setAdvancedExpanded(!currentlyExpanded, true);
});

const validateApiKey = async (apiKey) => {
  // Ask the background worker to hit OpenAI and confirm the key works.
  try {
    const response = await chrome.runtime.sendMessage({
      type: "lensel/validate-api-key",
      payload: { apiKey }
    });
    if (response?.ok) {
      return { ok: true };
    }
    return {
      ok: false,
      error: response?.error ?? "Validation failed."
    };
  } catch (error) {
    console.error("Lensel popup failed to validate API key", error);
    return {
      ok: false,
      error: error?.message ?? "Validation failed."
    };
  }
};

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const apiKey = apiKeyInput.value.trim();
  const model = modelSelect.value;

  if (!apiKey) {
    // Fail-fast rather than firing off a network request.
    showStatus("API key is required.", "error");
    apiKeyInput.focus();
    return;
  }

  saveButton.disabled = true;
  showStatus("Validating API key...");

  try {
    const validation = await validateApiKey(apiKey);
    if (!validation.ok) {
      showStatus(validation.error ?? "Invalid API key.", "error");
      return;
    }

    await chrome.storage.local.set({
      lenselConfig: {
        apiKey,
        model
      }
    });
    showStatus("API key validated and saved.");
  } catch (error) {
    console.error("Lensel popup failed to save settings", error);
    showStatus("Could not save. Try again.", "error");
  } finally {
    saveButton.disabled = false;
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") {
    return;
  }

  if (changes.lenselConfig) {
    // Keep this popup in sync if another Lensel view updates the config.
    const { newValue } = changes.lenselConfig;
    if (newValue?.apiKey !== undefined) {
      apiKeyInput.value = newValue.apiKey;
    }
    if (newValue?.model !== undefined) {
      const modelOption = Array.from(modelSelect.options).find((option) => option.value === newValue.model);
      modelSelect.value = modelOption ? newValue.model : DEFAULT_MODEL;
    }
  }

  if (changes.lenselEnabled) {
    updateExtensionToggleUI(changes.lenselEnabled.newValue !== false);
  }

  if (changes.lenselContextLimit) {
    updateContextLimitUI(changes.lenselContextLimit.newValue ?? DEFAULT_CONTEXT_LIMIT);
  }
});

initTheme();
attachThemeListener();
setupThemeToggle();
ensurePopupShikiHighlighter().catch(() => { });
loadSettings()
  .then(() => {
    applyMathTypesetting(document.body);
    applyCodeHighlight(document.body);
  })
  .catch((error) => {
    console.error("Lensel popup failed to load settings", error);
    showStatus("Failed to load saved settings.", "error");
  });
