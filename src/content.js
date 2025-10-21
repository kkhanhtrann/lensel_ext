// Content script: draws the selection bubble, collects context, and coordinates the
// on-page chat experience. All heavy lifting (OpenAI calls) happens in the ckground worker.


const PANEL_ID = "__lensel-panel";
const BUBBLE_ID = "__lensel-bubble";
const DEFAULT_CONTEXT_LIMIT = 20000; // Roughly 3k words.
const MIN_CONTEXT_LIMIT = 2000;
const MAX_CONTEXT_LIMIT = 100000;
const HIGHLIGHT_LABEL_EMPTY = "Highlight text to send with your question";
const HIGHLIGHT_LABEL_ACTIVE = "Will be sent with your question";

const escapeHtml = (value) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const renderInlineMarkdown = (value) => {
  let html = escapeHtml(value);
  html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/\*(.+?)\*/g, "<em>$1</em>");
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  return html;
};

const markdownToHtml = (markdown) => {
  const lines = markdown.split(/\r?\n/);
  const blocks = [];
  let listItems = [];
  let inCodeBlock = false;
  let codeLanguage = "";
  let codeLines = [];
  let fenceToken = "";
  let inIndentedCode = false;
  let indentedLines = [];

  const flushList = () => {
    if (listItems.length > 0) {
      blocks.push(`<ul>${listItems.join("")}</ul>`);
      listItems = [];
    }
  };

  const flushCode = () => {
    if (!inCodeBlock) {
      return;
    }
    const code = codeLines.join("\n");
    const escaped = escapeHtml(code);
    const languageAttr = codeLanguage ? ` class="language-${escapeHtml(codeLanguage)}"` : "";
    blocks.push(`<pre><code${languageAttr}>${escaped}</code></pre>`);
    inCodeBlock = false;
    codeLanguage = "";
    codeLines = [];
    fenceToken = "";
  };

  const flushIndented = () => {
    if (!inIndentedCode) {
      return;
    }
    const code = indentedLines.join("\n");
    const escaped = escapeHtml(code);
    blocks.push(`<pre><code>${escaped}</code></pre>`);
    inIndentedCode = false;
    indentedLines = [];
  };

  lines.forEach((rawLine) => {
    const line = rawLine.trimEnd();

    if (!inCodeBlock && /^```+/.test(line)) {
      flushList();
      flushIndented();
      inCodeBlock = true;
      fenceToken = line.match(/^```+/)[0];
      codeLanguage = line.slice(fenceToken.length).trim();
      codeLines = [];
      return;
    }

    if (inCodeBlock) {
      if (line.startsWith(fenceToken)) {
        flushCode();
      } else {
        codeLines.push(rawLine);
      }
      return;
    }

    const bulletMatch = line.match(/^\s*[-*]\s+(.+)$/);
    if (bulletMatch) {
      const content = bulletMatch[1];
      const indentMatch = rawLine.match(/^\s*/);
      const indentSize = indentMatch ? indentMatch[0].length : 0;
      const indentLevel = Math.min(Math.floor(indentSize / 2), 6);
      const indentAttr = indentLevel > 0 ? ` data-indent-level="${indentLevel}"` : "";
      listItems.push(`<li${indentAttr}>${renderInlineMarkdown(content)}</li>`);
      return;
    }

    if (/^\s{4,}/.test(rawLine)) {
      flushList();
      if (!inIndentedCode) {
        inIndentedCode = true;
        indentedLines = [];
      }
      indentedLines.push(rawLine.replace(/^ {4}/, ""));
      return;
    }

    if (inIndentedCode) {
      flushIndented();
    }

    flushList();

    if (line.trim().length === 0) {
      blocks.push("<br>");
      return;
    }

    if (/^#{1,6}\s+/.test(line)) {
      const level = line.match(/^#{1,6}/)[0].length;
      const text = line.replace(/^#{1,6}\s+/, "");
      const safeLevel = Math.min(Math.max(level, 1), 6);
      blocks.push(`<h${safeLevel}>${renderInlineMarkdown(text)}</h${safeLevel}>`);
      return;
    }

    if (/^>\s*/.test(line)) {
      const text = line.replace(/^>\s*/, "");
      blocks.push(`<blockquote>${renderInlineMarkdown(text)}</blockquote>`);
      return;
    }

    blocks.push(`<p>${renderInlineMarkdown(line)}</p>`);
  });

  flushList();
  flushCode();
  flushIndented();

  return blocks.join("");
};

let conversation = [];
let lastHighlight = "";
let hasSentContext = false;
let ui = null;
let bubble = null;
let bubbleInput = null;
let isSending = false;
let lastSelectionRect = null;
let isMouseDown = false;
let lenselEnabled = true;
let contextCharLimit = DEFAULT_CONTEXT_LIMIT;
let katexLoader = null;
let shikiHighlighterPromise = null;
let streamingMessageElement = null;
let currentStreamingText = "";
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
const KATEX_OPTIONS = {
  delimiters: [
    { left: "$$", right: "$$", display: true },
    { left: "\\[", right: "\\]", display: true },
    { left: "$", right: "$", display: false },
    { left: "\\(", right: "\\)", display: false }
  ],
  throwOnError: false,
  ignoredTags: ["script", "style", "textarea", "pre", "code"],
  ignoredClasses: ["no-katex"],
  errorCallback: (error, node) => {
  }
};

const manualKaTeXRender = (html, katex) => {
  if (!html || !katex) {
    return html;
  }

  // First handle block math ($$...$$) to avoid conflicts with inline math
  // Use non-greedy matching and allow any characters including newlines
  const blockPattern = /\$\$([\s\S]+?)\$\$/g;
  let transformed = html.replace(blockPattern, (match, tex) => {
    try {
      const rendered = katex.renderToString(tex, { displayMode: true, throwOnError: false });
      return rendered;
    } catch (error) {
      return match;
    }
  });

  // Then handle inline math ($...$)
  // Changed pattern to allow newlines and be more permissive
  // Use negative lookahead to avoid matching $$
  const inlinePattern = /\$(?!\$)((?:(?!\$\$).)+?)\$/g;
  transformed = transformed.replace(inlinePattern, (match, tex) => {
    // Skip if empty or only whitespace
    if (!tex || tex.trim() === "") {
      return match;
    }
    try {
      const rendered = katex.renderToString(tex, { displayMode: false, throwOnError: false });
      return rendered;
    } catch (error) {
      return match;
    }
  });

  return transformed;

  return transformed;
};

const ensureKaTeX = () => {
  if (!katexLoader) {
    const wrap = (katexLib, autoRender) => ({
      renderMathInElement: (element, options) => {
        autoRender(element, { ...options });
        return Promise.resolve();
      },
      katex: katexLib
    });

    const tryResolveWithGlobals = (resolve) => {
      if (window.katex && window.renderMathInElement) {
        resolve(wrap(window.katex, window.renderMathInElement));
        return true;
      }
      return false;
    };

    const importKaTeX = async () => {
      const [katexModule, autoRenderModule] = await Promise.all([
        import(chrome.runtime.getURL("assets/vendor/katex.mjs")),
        import(chrome.runtime.getURL("assets/vendor/katex.auto-render.mjs"))
      ]);
      const katexLib = katexModule.default;
      const autoRender = autoRenderModule.default;
      if (!window.katex) {
        window.katex = katexLib;
      }
      if (!window.renderMathInElement) {
        window.renderMathInElement = autoRender;
      }
      return wrap(katexLib, autoRender);
    };

    katexLoader = new Promise((resolve) => {
      if (tryResolveWithGlobals(resolve)) {
        return;
      }
      setTimeout(async () => {
        if (tryResolveWithGlobals(resolve)) {
          return;
        }
        try {
          const loaded = await importKaTeX();
          resolve(loaded);
        } catch (error) {
          console.warn("KaTeX not loaded, using fallback", error);
          resolve({
            renderMathInElement: () => Promise.resolve(),
            katex: null
          });
        }
      }, 120);
    });
  }
  return katexLoader;
};

const ensureShikiHighlighter = () => {
  if (!shikiHighlighterPromise) {
    shikiHighlighterPromise = import(chrome.runtime.getURL("assets/vendor/shiki/bundle-full.mjs"))
      .then(({ getHighlighter }) => getHighlighter({
        themes: Object.values(SHIKI_THEMES),
        langs: SHIKI_LANGS
      }))
      .catch((error) => {
        console.error("Lensel failed to load Shiki", error);
        return null;
      });
  }
  return shikiHighlighterPromise;
};

const renderCodeBlocks = (root, themeOverride) => {
  if (!root) {
    return;
  }
  const unprocessedBlocks = Array.from(root.querySelectorAll("pre code"));
  const processedBlocks = Array.from(root.querySelectorAll('pre[data-shiki="true"]'));
  if (unprocessedBlocks.length === 0 && processedBlocks.length === 0) {
    return;
  }

  ensureShikiHighlighter().then(async (highlighter) => {
    if (!highlighter) {
      return;
    }
    const mode = themeOverride || (document.body.dataset.lenselTheme === "dark" ? "dark" : "light");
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
        console.warn(`Lensel fallback to markdown for language: ${targetLang}`, error);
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

const renderMath = (root) => {
  if (!root) {
    return;
  }

  ensureKaTeX()
    .then((exports) => {

      if (!exports) {
        return;
      }

      try {

        if (exports?.renderMathInElement && exports?.katex) {

          // Find all text-containing elements that might have math
          // Include both block and inline elements, especially list items
          const candidates = Array.from(root.querySelectorAll("p, li, blockquote, h1, h2, h3, h4, h5, h6, td, th, div.lensel-message--assistant"));

          // Process leaf nodes first (nodes with no candidate children)
          // This prevents parent processing from wiping out child changes
          const sortedCandidates = candidates.sort((a, b) => {
            if (a.contains(b)) return 1; // a contains b, so b should be processed first
            if (b.contains(a)) return -1; // b contains a, so a should be processed first
            return 0; // no relationship, maintain order
          });


          sortedCandidates.forEach((node) => {
            // Skip if this node has already been processed (has rendered math)
            if (node.querySelector && node.querySelector(".katex")) {
              return;
            }

            // Normalize some common math formatting issues
            const sanitized = node.innerHTML
              .replaceAll("\uFF5C", "|")
              .replace(/\\\mathbb\s+([A-Za-z])/g, "\\mathbb{$1}");

            if (sanitized !== node.innerHTML) {
              node.innerHTML = sanitized;
            }

            const originalHtml = node.innerHTML;
            // Use more permissive pattern that allows newlines in math
            const hasInlineMath = /\$(?!\$)[^$]+?\$/.test(node.textContent);
            const hasBlockMath = /\$\$[\s\S]+?\$\$/.test(node.textContent);

            if (hasInlineMath || hasBlockMath) {
              try {
                exports.renderMathInElement(node, KATEX_OPTIONS);

                // Check if auto-render actually changed anything
                const stillHasMath = /\$[^$]+?\$/.test(node.textContent);
                if (node.innerHTML === originalHtml || stillHasMath) {
                  const fallback = manualKaTeXRender(node.innerHTML, exports.katex);
                  if (fallback !== node.innerHTML) {
                    node.innerHTML = fallback;
                  }
                }
              } catch (error) {
                const fallback = manualKaTeXRender(originalHtml, exports.katex);
                if (fallback !== originalHtml) {
                  node.innerHTML = fallback;
                }
              }
            }
          });

          // Final catch-all pass: find ANY remaining unrendered math
          const allElements = Array.from(root.querySelectorAll("*:not(script):not(style):not(pre):not(code)"));
          let catchAllCount = 0;
          allElements.forEach((el) => {
            const text = el.textContent || "";
            if (text.includes("$") && /\$[^$]+?\$/.test(text)) {
              // Only process if this element doesn't have rendered math already
              const hasRenderedMath = el.querySelector(".katex");
              if (!hasRenderedMath) {
                const before = el.innerHTML;
                const after = manualKaTeXRender(el.innerHTML, exports.katex);
                if (after !== before) {
                  el.innerHTML = after;
                  catchAllCount++;
                }
              }
            }
          });

          if (exports.katex) {
            const walker = document.createTreeWalker(
              root,
              NodeFilter.SHOW_TEXT,
              {
                acceptNode: (node) => {
                  const value = node.nodeValue || "";
                  if (!value.includes("$") || !/\$[^$]+?\$/.test(value)) {
                    return NodeFilter.FILTER_SKIP;
                  }
                  let current = node.parentNode;
                  while (current) {
                    if (current.classList?.contains("katex")) {
                      return NodeFilter.FILTER_SKIP;
                    }
                    if (current.nodeType === Node.ELEMENT_NODE) {
                      const tagName = current.tagName?.toLowerCase();
                      if (tagName && ["script", "style", "pre", "code", "textarea"].includes(tagName)) {
                        return NodeFilter.FILTER_SKIP;
                      }
                    }
                    current = current.parentNode;
                  }
                  return NodeFilter.FILTER_ACCEPT;
                }
              }
            );

            const pending = [];
            let currentNode = walker.nextNode();
            while (currentNode) {
              pending.push(currentNode);
              currentNode = walker.nextNode();
            }

            pending.forEach((textNode) => {
              const original = textNode.nodeValue || "";
              const rendered = manualKaTeXRender(original, exports.katex);
              if (rendered === original) {
                return;
              }
              const wrapper = document.createElement("span");
              wrapper.innerHTML = rendered;
              const fragment = document.createDocumentFragment();
              while (wrapper.firstChild) {
                fragment.appendChild(wrapper.firstChild);
              }
              textNode.parentNode?.replaceChild(fragment, textNode);
            });
          }
        } else if (exports?.katex) {
          const fallbackHtml = manualKaTeXRender(root.innerHTML, exports.katex);
          if (fallbackHtml !== root.innerHTML) {
            root.innerHTML = fallbackHtml;
          }
        } else {
        }

        // Render code blocks AFTER math to avoid race conditions
        renderCodeBlocks(root);
      } catch (error) {
        console.error("Lensel failed to typeset math", error);
      }
    });
};

const isInsideLenselUI = (node) => {
  if (!node) {
    return false;
  }
  let current = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
  while (current) {
    if (current.id === PANEL_ID || current.id === BUBBLE_ID) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
};

const selectionTouchesLenselUI = (selection) => {
  if (!selection) {
    return false;
  }

  const nodesToInspect = new Set();
  if (selection.anchorNode) {
    nodesToInspect.add(selection.anchorNode);
  }
  if (selection.focusNode) {
    nodesToInspect.add(selection.focusNode);
  }

  for (let i = 0; i < selection.rangeCount; i += 1) {
    const range = selection.getRangeAt(i);
    if (range) {
      if (range.startContainer) {
        nodesToInspect.add(range.startContainer);
      }
      if (range.endContainer) {
        nodesToInspect.add(range.endContainer);
      }
      if (range.commonAncestorContainer) {
        nodesToInspect.add(range.commonAncestorContainer);
      }
    }
  }

  for (const node of nodesToInspect) {
    if (isInsideLenselUI(node)) {
      return true;
    }
  }

  if (selection.rangeCount > 0) {
    const panelElement = document.getElementById(PANEL_ID);
    const bubbleElement = document.getElementById(BUBBLE_ID);

    if (panelElement) {
      try {
        if (selection.containsNode(panelElement, true)) {
          return true;
        }
      } catch (error) {
      }
    }

    if (bubbleElement) {
      try {
        if (selection.containsNode(bubbleElement, true)) {
          return true;
        }
      } catch (error) {
      }
    }
  } else {
    const activeElement = document.activeElement;
    if (activeElement && isInsideLenselUI(activeElement)) {
      return true;
    }
  }

  return false;
};

// Lightweight promise wrapper around chrome.runtime.sendMessage so callers can `await` requests.
const sendMessage = (message) =>
  new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(response);
      });
    } catch (error) {
      reject(error);
    }
  });


const applyContentTheme = (mode) => {
  const body = document.body;
  if (!body) {
    return;
  }
  if (!mode || mode === "auto") {
    const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    body.dataset.lenselTheme = prefersDark ? "dark" : "light";
  } else {
    body.dataset.lenselTheme = mode;
  }
  renderCodeBlocks(document.body, body.dataset.lenselTheme === "dark" ? "dark" : "light");
  if (selectionOverlay && lastSelectionRect) {
    updateSelectionOverlay(lastSelectionRect);
  }
};

const initContentTheme = async () => {
  try {
    const response = await chrome.storage.local.get("lenselTheme");
    const stored = response?.lenselTheme;
    applyContentTheme(stored || "auto");
  } catch (error) {
    applyContentTheme("auto");
  }
};

const setupContentThemeListener = () => {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  if (media.addEventListener) {
    media.addEventListener("change", () => {
      const body = document.body;
      if (!body) {
        return;
      }
      if (!body.dataset.lenselTheme || body.dataset.lenselTheme === "auto") {
        applyContentTheme("auto");
      }
    });
  }
};

setupContentThemeListener();
initContentTheme().catch(() => { });


let selectionOverlay = null;

const getOverlayColor = () => {
  const theme = document.body.dataset.lenselTheme;
  return theme === "dark" ? "rgba(129, 140, 248, 0.28)" : "rgba(59, 130, 246, 0.18)";
};

const isRectWithinViewport = (rect) => {
  if (!rect) {
    return false;
  }
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
  return rect.bottom > 0 && rect.top < viewportHeight && rect.right > 0 && rect.left < viewportWidth;
};

const updateSelectionOverlay = (rect) => {
  if (!lenselEnabled) {
    return;
  }
  if (!rect || rect.width === 0 || rect.height === 0) {
    clearSelectionOverlay();
    return;
  }

  if (!isRectWithinViewport(rect)) {
    hideBubble();
    clearSelectionOverlay();
    return;
  }
  if (!selectionOverlay) {
    selectionOverlay = document.createElement("div");
    selectionOverlay.id = "__lensel-selection-overlay";
    selectionOverlay.style.position = "fixed";
    selectionOverlay.style.pointerEvents = "none";
    selectionOverlay.style.zIndex = "2147483646";
    selectionOverlay.style.borderRadius = "10px";
    selectionOverlay.style.boxShadow = "0 10px 24px rgba(15, 23, 42, 0.18)";
    document.body.appendChild(selectionOverlay);
  }
  selectionOverlay.style.background = getOverlayColor();
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
  const clampedLeft = Math.max(rect.left, 0);
  const clampedTop = Math.max(rect.top, 0);
  const clampedRight = Math.min(rect.right, viewportWidth);
  const clampedBottom = Math.min(rect.bottom, viewportHeight);
  const padding = 2;
  const top = Math.max(clampedTop - padding, 0);
  const left = Math.max(clampedLeft - padding, 0);
  const width = Math.max(0, clampedRight - clampedLeft) + padding * 2;
  const height = Math.max(0, clampedBottom - clampedTop) + padding * 2;
  selectionOverlay.style.top = `${top}px`;
  selectionOverlay.style.left = `${left}px`;
  selectionOverlay.style.width = `${width}px`;
  selectionOverlay.style.height = `${height}px`;
  selectionOverlay.style.opacity = "1";
};

const clearSelectionOverlay = () => {
  if (selectionOverlay) {
    selectionOverlay.remove();
    selectionOverlay = null;
  }
};

const ensureBubble = () => {
  if (bubble) {
    return bubble;
  }

  const form = document.createElement("form");
  form.id = BUBBLE_ID;
  form.autocomplete = "off";

  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = "Ask Lensel…";
  input.autocomplete = "off";
  input.spellcheck = false;

  form.append(input);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const value = input.value.trim();
    hideBubble();
    openPanel();
    if (!value) {
      const panel = ensureUI();
      panel.textarea.focus();
      return;
    }

    const panel = ensureUI();
    panel.textarea.value = value;
    (async () => {
      try {
        await submitQuestion();
      } catch (error) {
        console.error("Lensel quick prompt failed", error);
      } finally {
        input.value = "";
      }
    })();
  });

  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
  });

  document.body.appendChild(form);
  bubble = form;
  bubbleInput = input;
  return form;
};

const ensureUI = () => {
  if (!document.body.dataset.lenselTheme) {
    initContentTheme().catch(() => { });
  }

  if (ui) {
    return ui;
  }

  // Build the full panel lazily so the DOM stays untouched until the user opens it.
  const panel = document.createElement("section");
  panel.id = PANEL_ID;
  panel.className = "lensel-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Lensel assistant");

  const header = document.createElement("header");
  header.className = "lensel-panel__header";

  const title = document.createElement("span");
  title.className = "lensel-panel__title";
  title.textContent = "Lensel";

  const headerActions = document.createElement("div");
  headerActions.className = "lensel-panel__actions";

  const expandButton = document.createElement("button");
  expandButton.type = "button";
  expandButton.className = "lensel-button lensel-button--ghost";
  expandButton.dataset.action = "expand";
  expandButton.textContent = "Expand";

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "lensel-button lensel-button--ghost";
  closeButton.dataset.action = "close";
  closeButton.setAttribute("aria-label", "Close Lensel");
  closeButton.textContent = "Close";

  headerActions.append(expandButton, closeButton);
  header.append(title, headerActions);

  const highlight = document.createElement("div");
  highlight.className = "lensel-highlight";
  highlight.dataset.empty = "true";
  highlight.hidden = false;

  const highlightActions = document.createElement("div");
  highlightActions.className = "lensel-highlight__actions";

  const highlightLabel = document.createElement("span");
  highlightLabel.className = "lensel-highlight__label";
  highlightLabel.textContent = HIGHLIGHT_LABEL_EMPTY;

  const clearHighlightButton = document.createElement("button");
  clearHighlightButton.type = "button";
  clearHighlightButton.className = "lensel-button lensel-button--ghost lensel-highlight__clear";
  clearHighlightButton.textContent = "Remove";
  clearHighlightButton.hidden = true;

  const highlightContent = document.createElement("p");
  highlightContent.className = "lensel-highlight__content";
  highlightContent.textContent = "";

  highlightActions.append(highlightLabel, clearHighlightButton);
  highlight.append(highlightActions, highlightContent);

  const history = document.createElement("div");
  history.className = "lensel-history";

  const form = document.createElement("form");
  form.className = "lensel-form";

  const textarea = document.createElement("textarea");
  textarea.className = "lensel-input";
  textarea.name = "question";
  textarea.placeholder = "Ask Lensel about this page...";
  textarea.rows = 3;
  textarea.required = true;

  textarea.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  const controls = document.createElement("div");
  controls.className = "lensel-form__controls";

  const leftControls = document.createElement("div");
  leftControls.className = "lensel-form__controls-left";

  const rereadLabel = document.createElement("label");
  rereadLabel.className = "lensel-reread-label";

  const rereadCheckbox = document.createElement("input");
  rereadCheckbox.type = "checkbox";
  rereadCheckbox.className = "lensel-reread-checkbox";
  rereadCheckbox.id = "lensel-reread-page";
  // Start with toggle ON if no context has been sent yet
  rereadCheckbox.checked = !hasSentContext;

  const rereadToggle = document.createElement("span");
  rereadToggle.className = "lensel-toggle-switch";

  const rereadText = document.createElement("span");
  rereadText.className = "lensel-reread-text";
  rereadText.textContent = "Re-read page";

  const rereadNote = document.createElement("span");
  rereadNote.className = "lensel-reread-note";
  rereadNote.textContent = "Lensel will read your page again on the next request";
  rereadNote.hidden = hasSentContext; // Show note initially if toggle is ON

  rereadCheckbox.addEventListener("change", () => {
    rereadNote.hidden = !rereadCheckbox.checked;
  }); rereadLabel.append(rereadCheckbox, rereadToggle, rereadText);
  leftControls.append(rereadLabel, rereadNote);

  const rightControls = document.createElement("div");
  rightControls.className = "lensel-form__controls-right"; const status = document.createElement("span");
  status.className = "lensel-status";
  status.hidden = true;

  const loader = document.createElement("div");
  loader.className = "lensel-loader";
  loader.dataset.active = "false";

  const sendButton = document.createElement("button");
  sendButton.type = "submit";
  sendButton.className = "lensel-button lensel-button--primary";
  sendButton.textContent = "Send";

  rightControls.append(loader, status, sendButton);
  controls.append(leftControls, rightControls);
  form.append(textarea, controls);

  panel.append(header, highlight, history, form);
  document.body.appendChild(panel);
  renderMath(panel);

  closeButton.addEventListener("click", () => {
    closePanel();
  });

  expandButton.addEventListener("click", () => {
    const expanded = panel.classList.toggle("lensel-panel--expanded");
    expandButton.textContent = expanded ? "Collapse" : "Expand";
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submitQuestion();
  });

  clearHighlightButton.addEventListener("click", () => {
    lastHighlight = "";
    highlight.dataset.empty = "true";
    highlightLabel.textContent = HIGHLIGHT_LABEL_EMPTY;
    highlightContent.textContent = "";
    clearHighlightButton.hidden = true;
    lastSelectionRect = null;
    hideBubble();
    clearSelectionOverlay();
    const selection = window.getSelection();
    if (selection && selection.rangeCount > 0) {
      selection.removeAllRanges();
    }
  });

  ui = {
    panel,
    highlight,
    highlightLabel,
    highlightContent,
    clearHighlightButton,
    history,
    textarea,
    status,
    loader,
    sendButton,
    expandButton,
    rereadCheckbox
  };
  return ui;
};

const setStatus = (message, tone = "info") => {
  // Update the little status chip under the textarea (errors, success, thinking...).
  const { status } = ensureUI();
  if (!message) {
    status.hidden = true;
    status.textContent = "";
    status.dataset.tone = "";
    return;
  }
  status.hidden = false;
  status.textContent = message;
  status.dataset.tone = tone;
  renderMath(status);
};

const renderHistory = () => {
  const { history } = ensureUI();
  history.textContent = "";

  // Recreate the conversation bubbles from the `conversation` array.
  conversation.forEach((entry) => {
    const bubbleEl = document.createElement("div");
    bubbleEl.className = `lensel-message lensel-message--${entry.role}`;
    if (entry.role === "assistant") {
      const raw = entry.content ?? "";
      // Special handling for thinking placeholder
      if (raw === "__THINKING__") {
        const thinkingSpan = document.createElement("span");
        thinkingSpan.className = "lensel-thinking-dots";
        thinkingSpan.textContent = "Thinking";
        bubbleEl.appendChild(thinkingSpan);
      } else {
        const html = markdownToHtml(raw);
        bubbleEl.innerHTML = html;
      }
    } else {
      bubbleEl.textContent = entry.content ?? "";
    }
    history.appendChild(bubbleEl);
  });

  history.scrollTop = history.scrollHeight;

  // Give the DOM a moment to settle before rendering math
  requestAnimationFrame(() => {
    renderMath(history);
  });
};

const showBubble = (rect) => {
  if (!lenselEnabled) {
    return;
  }
  if (ui?.panel?.classList.contains("lensel-panel--visible")) {
    hideBubble();
    return;
  }
  const trigger = ensureBubble();
  if (!trigger) {
    return;
  }
  trigger.classList.add("lensel-visible");
  if (bubbleInput) {
    bubbleInput.value = "";
  }
  const bubbleBox = trigger.getBoundingClientRect();

  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;

  let top = rect.top - bubbleBox.height - 8;
  if (top < 8) {
    top = rect.bottom + 8;
  }
  top = Math.min(top, viewportHeight - bubbleBox.height - 8);

  let left = rect.right - bubbleBox.width;
  if (left < 8) {
    left = rect.left;
  }
  left = Math.min(left, viewportWidth - bubbleBox.width - 8);

  trigger.style.top = `${top}px`;
  trigger.style.left = `${left}px`;
};

const hideBubble = () => {
  if (!bubble) {
    return;
  }
  bubble.classList.remove("lensel-visible");
  if (bubbleInput) {
    bubbleInput.value = "";
    bubbleInput.blur();
  }
};

const openPanel = () => {
  if (!lenselEnabled) {
    return;
  }
  hideBubble();
  const elements = ensureUI();
  if (!elements) {
    return;
  }
  elements.panel.classList.add("lensel-panel--visible");
  elements.panel.classList.remove("lensel-panel--expanded");
  elements.expandButton.textContent = "Expand";

  if (lastHighlight) {
    // Render the persisted highlight preview so viewers see exactly what is sent.
    elements.highlight.hidden = false;
    elements.highlight.dataset.empty = "false";
    elements.highlightLabel.textContent = HIGHLIGHT_LABEL_ACTIVE;
    elements.clearHighlightButton.hidden = false;
    elements.highlightContent.textContent = lastHighlight;
  } else {
    // Keep the placeholder visible as an instructional reminder for adding context.
    elements.highlight.hidden = false;
    elements.highlight.dataset.empty = "true";
    elements.highlightLabel.textContent = HIGHLIGHT_LABEL_EMPTY;
    elements.clearHighlightButton.hidden = true;
    elements.highlightContent.textContent = "";
  }

  elements.textarea.focus();
};

const closePanel = () => {
  if (!ui) {
    return;
  }
  ui.panel.classList.remove("lensel-panel--visible");
  ui.panel.classList.remove("lensel-panel--expanded");
  ui.expandButton.textContent = "Expand";
  setStatus("", "info");
  clearSelectionOverlay();
};

const applyLenselEnabled = (value) => {
  const next = value !== false;
  lenselEnabled = next;
  if (!next) {
    hideBubble();
    closePanel();
    clearSelectionOverlay();
  }
};

const clampContextLimit = (value) => {
  if (!Number.isFinite(value)) {
    return DEFAULT_CONTEXT_LIMIT;
  }
  const rounded = Math.round(value);
  if (Number.isNaN(rounded)) {
    return DEFAULT_CONTEXT_LIMIT;
  }
  return Math.min(Math.max(rounded, MIN_CONTEXT_LIMIT), MAX_CONTEXT_LIMIT);
};

const applyContextLimit = (limit) => {
  const nextLimit = clampContextLimit(typeof limit === "number" ? limit : Number(limit));
  if (nextLimit !== contextCharLimit) {
    contextCharLimit = nextLimit;
  }
};

const initContextLimit = async () => {
  try {
    const { lenselContextLimit } = await chrome.storage.local.get("lenselContextLimit");
    if (lenselContextLimit !== undefined) {
      applyContextLimit(lenselContextLimit);
    } else {
      applyContextLimit(DEFAULT_CONTEXT_LIMIT);
    }
  } catch (error) {
    applyContextLimit(DEFAULT_CONTEXT_LIMIT);
  }
};

const initLenselEnabled = async () => {
  try {
    const { lenselEnabled: stored } = await chrome.storage.local.get("lenselEnabled");
    applyLenselEnabled(stored);
  } catch (error) {
    applyLenselEnabled(true);
  }
};

initLenselEnabled().catch(() => { });
initContextLimit().catch(() => { });
ensureShikiHighlighter().catch(() => { });

const getSelectionDetails = () => {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    return null;
  }

  if (selectionTouchesLenselUI(selection)) {
    return null;
  }

  const selectionIsInLensel = isInsideLenselUI(selection.anchorNode) && isInsideLenselUI(selection.focusNode);

  if (selectionIsInLensel) {
    // Allow selecting text inside the panel without overriding the stored highlight.
    return null;
  }

  if (isInsideLenselUI(selection.anchorNode) || isInsideLenselUI(selection.focusNode)) {
    return null;
  }

  const text = selection.toString().trim();
  if (!text) {
    return null;
  }

  const range = selection.getRangeAt(0).cloneRange();
  if (range.collapsed) {
    return null;
  }

  let rect = null;
  const rects = Array.from(range.getClientRects()).filter((candidate) => candidate.width > 0 && candidate.height > 0);

  if (rects.length > 0) {
    let minTop = rects[0].top;
    let minLeft = rects[0].left;
    let maxRight = rects[0].right;
    let maxBottom = rects[0].bottom;
    for (let i = 1; i < rects.length; i += 1) {
      const candidate = rects[i];
      if (candidate.top < minTop) {
        minTop = candidate.top;
      }
      if (candidate.left < minLeft) {
        minLeft = candidate.left;
      }
      if (candidate.right > maxRight) {
        maxRight = candidate.right;
      }
      if (candidate.bottom > maxBottom) {
        maxBottom = candidate.bottom;
      }
    }
    rect = {
      top: minTop,
      left: minLeft,
      right: maxRight,
      bottom: maxBottom,
      width: Math.max(0, maxRight - minLeft),
      height: Math.max(0, maxBottom - minTop)
    };
  } else {
    const fallback = range.getBoundingClientRect();
    if (fallback && (fallback.width > 0 || fallback.height > 0)) {
      rect = {
        top: fallback.top,
        left: fallback.left,
        right: fallback.right,
        bottom: fallback.bottom,
        width: fallback.width,
        height: fallback.height
      };
    }
  }

  if (!rect || rect.width === 0 || rect.height === 0) {
    return null;
  }

  return { text, rect };
};

const capturePageContext = () => {
  // Read the page content directly - no caching
  const source = document.body || document.documentElement;
  const chunk = source ? source.innerText : "";
  const sanitized = chunk.replace(/\s+/g, " ").trim();
  return sanitized.slice(0, contextCharLimit);
};

const submitQuestion = async () => {
  if (!lenselEnabled) {
    return;
  }
  if (isSending) {
    return;
  }

  // Bundle the UI references once so the rest of the function is easy to follow.
  const elements = ensureUI();
  const question = elements.textarea.value.trim();

  if (!question) {
    setStatus("Enter a question first.", "error");
    elements.textarea.focus();
    return;
  }

  // Highlight banner active → prepend highlighted text to the typed question.
  const highlightBlock = !elements.highlight.hidden && elements.highlight.dataset.empty !== "true"
    ? elements.highlightContent.textContent
    : "";

  const questionWithHighlight = highlightBlock
    ? `${highlightBlock}\n\n${question}`
    : question;

  conversation.push({ role: "user", content: questionWithHighlight });
  renderHistory();

  // Clear the textarea immediately so the user sees the send action.
  elements.textarea.value = "";

  elements.sendButton.disabled = true;
  isSending = true;
  const highlightActive = elements.highlight.dataset.empty === "false";
  setStatus("");
  elements.loader.dataset.active = "true";

  const historySnapshot = conversation.map((item) => ({ ...item }));

  // Use the toggle state to determine if we should include page context
  const shouldIncludeContext = elements.rereadCheckbox.checked;

  // Create a placeholder message for streaming with animated "Thinking..." text
  conversation.push({ role: "assistant", content: "__THINKING__" });
  renderHistory();

  // Get reference to the streaming message element
  const messageBubbles = elements.history.querySelectorAll(".lensel-message--assistant");
  streamingMessageElement = messageBubbles[messageBubbles.length - 1];
  streamingMessageElement.classList.add("lensel-streaming");
  currentStreamingText = "";

  try {
    // Background worker will add secrets and actually call OpenAI.
    const response = await sendMessage({
      type: "lensel/ask",
      payload: {
        question: questionWithHighlight,
        history: historySnapshot,
        includeContext: shouldIncludeContext,
        pageContext: shouldIncludeContext ? capturePageContext() : undefined
      }
    });

    if (!response?.ok) {
      conversation.pop(); // Remove the empty streaming message
      renderHistory();
      const errorMessage = response?.error ?? "Lensel could not reach OpenAI.";
      setStatus(errorMessage, "error");
      elements.textarea.value = question;
      streamingMessageElement = null;
      currentStreamingText = "";
      return;
    }

    // Mark that we've sent context at least once
    if (shouldIncludeContext) {
      hasSentContext = true;
    }

    if (response.answer) {
      // Update the last message with the final answer
      conversation[conversation.length - 1].content = response.answer;
      currentStreamingText = response.answer;

      // Re-render to ensure final state is correct
      if (streamingMessageElement) {
        streamingMessageElement.classList.remove("lensel-streaming");
        const html = markdownToHtml(response.answer);
        streamingMessageElement.innerHTML = html;
        renderMath(streamingMessageElement);
      } else {
        renderHistory();
      }
    }

    streamingMessageElement = null;
    currentStreamingText = "";

    elements.textarea.value = "";
    // Reset the banner to the instructional placeholder after each send.
    lastHighlight = "";
    elements.highlight.hidden = false;
    elements.highlight.dataset.empty = "true";
    elements.highlightLabel.textContent = HIGHLIGHT_LABEL_EMPTY;
    elements.clearHighlightButton.hidden = true;
    elements.highlightContent.textContent = "";
    clearSelectionOverlay();

    // Turn off the toggle and hide the note after sending
    if (elements.rereadCheckbox.checked) {
      elements.rereadCheckbox.checked = false;
      elements.rereadCheckbox.dispatchEvent(new Event('change')); // Trigger to hide note
    }

    setStatus("Answered.", "success");
    setTimeout(() => {
      setStatus("", "info");
    }, 1600);
  } catch (error) {
    conversation.pop();
    renderHistory();
    console.error("Lensel failed to fetch completion", error);
    setStatus(error?.message ?? "Lensel hit a snag.", "error");
    elements.textarea.value = question;
  } finally {
    isSending = false;
    elements.sendButton.disabled = false;
    elements.loader.dataset.active = "false";
  }
};

const handleSelection = () => {
  if (!lenselEnabled) {
    return;
  }
  // Recalculate the bubble position and highlight preview whenever the selection changes.
  const currentSelection = window.getSelection();
  if (selectionTouchesLenselUI(currentSelection)) {
    // Selection originated inside the Lensel UI; keep the existing highlight untouched.
    return;
  }

  const details = getSelectionDetails();

  if (!details) {
    lastSelectionRect = null;
    hideBubble();
    clearSelectionOverlay();
    if (ui) {
      // No active selection; keep the last captured highlight visible if one exists.
      if (lastHighlight) {
        ui.highlight.hidden = false;
        ui.highlight.dataset.empty = "false";
        ui.highlightLabel.textContent = HIGHLIGHT_LABEL_ACTIVE;
        ui.clearHighlightButton.hidden = false;
        ui.highlightContent.textContent = lastHighlight;
      } else {
        ui.highlight.hidden = false;
        ui.highlight.dataset.empty = "true";
        ui.highlightLabel.textContent = HIGHLIGHT_LABEL_EMPTY;
        ui.clearHighlightButton.hidden = true;
        ui.highlightContent.textContent = "";
      }
    }
    return;
  }

  lastHighlight = details.text;
  lastSelectionRect = details.rect;

  const trimmed = lastHighlight.trim();
  if (!trimmed) {
    clearSelectionOverlay();
    hideBubble();
    return;
  }

  const elements = ensureUI();
  // Highlight is active; mark the banner and stash the text for the outgoing question.
  elements.highlight.hidden = false;
  elements.highlight.dataset.empty = "false";
  elements.highlightLabel.textContent = HIGHLIGHT_LABEL_ACTIVE;
  elements.clearHighlightButton.hidden = false;
  elements.highlightContent.textContent = lastHighlight;
  lastSelectionRect = details.rect;
  updateSelectionOverlay(details.rect);
  if (!isRectWithinViewport(details.rect)) {
    hideBubble();
    return;
  }
  if (!isMouseDown && trimmed.length > 0) {
    showBubble(details.rect);
  }
};

const handleScroll = () => {
  if (!lenselEnabled) {
    return;
  }
  // Text can move when the user scrolls, so recompute shortly afterwards.
  if (!lastSelectionRect) {
    hideBubble();
    clearSelectionOverlay();
  } else {
    setTimeout(() => {
      handleSelection();
      if (!lastSelectionRect) {
        clearSelectionOverlay();
      }
    }, 16);
  }
};

document.addEventListener("mouseup", () => {
  isMouseDown = false;
  setTimeout(() => {
    handleSelection();
  }, 10);
});

document.addEventListener("keyup", (event) => {
  if (event.key === "Escape") {
    hideBubble();
    closePanel();
    clearSelectionOverlay();
  } else {
    setTimeout(handleSelection, 10);
  }
});

document.addEventListener("selectionchange", () => {
  setTimeout(handleSelection, 10);
});

document.addEventListener("mousedown", () => {
  isMouseDown = true;
});

window.addEventListener("scroll", handleScroll, true);
window.addEventListener("resize", () => {
  hideBubble();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "lensel/toggle-enabled") {
    // Direct toggle message from popup for immediate response
    applyLenselEnabled(message.enabled);
    sendResponse?.({ ok: true });
    return;
  }

  if (message?.type === "lensel/stream-chunk") {
    // Handle streaming chunks from background worker
    if (streamingMessageElement && isSending) {
      const { chunk, fullText } = message;
      currentStreamingText = fullText || (currentStreamingText + chunk);

      // Update the conversation array
      if (conversation.length > 0 && conversation[conversation.length - 1].role === "assistant") {
        conversation[conversation.length - 1].content = currentStreamingText;
      }

      // Render markdown incrementally
      const html = markdownToHtml(currentStreamingText);
      streamingMessageElement.innerHTML = html;

      // Scroll to bottom as content streams in
      const { history } = ensureUI();
      history.scrollTop = history.scrollHeight;

      // Render math and code after a brief delay to avoid too many re-renders
      // Only do full render every few chunks
      if (currentStreamingText.length % 100 < 20) {
        renderMath(streamingMessageElement);
      }
    }
    return;
  }

  if (message?.type === "lensel/show-overlay") {
    if (!lenselEnabled) {
      sendResponse?.({ ok: false, disabled: true });
      return;
    }
    openPanel();
    sendResponse?.({ ok: true });
    return;
  }

  if (message?.type === "lensel/activate-highlight") {
    if (!lenselEnabled) {
      sendResponse?.({ ok: false, disabled: true });
      return;
    }
    openPanel();
    const view = ensureUI();
    view?.textarea.focus();
    sendResponse?.({ ok: true });
    return;
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") {
    return;
  }
  if (changes.lenselTheme) {
    applyContentTheme(changes.lenselTheme.newValue || "auto");
  }
  if (changes.lenselEnabled) {
    applyLenselEnabled(changes.lenselEnabled.newValue);
  }
  if (changes.lenselContextLimit) {
    applyContextLimit(changes.lenselContextLimit.newValue ?? DEFAULT_CONTEXT_LIMIT);
  }
});
